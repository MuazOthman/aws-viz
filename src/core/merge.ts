import { isIntrinsic } from './emit/template.js';
import { Conflict, ValueChange } from './model.js';
import { clone, deepEqual, getAt, isPlainObject, pathOf, pointerOf } from './util.js';
import type { Edit } from './yaml/edit.js';

/**
 * The three-way comparison from section 4.6 of the plan. For each value aws-viz manages it compares
 * the last one it generated (base), the one in the file now (current) and the one it wants (desired).
 */

/** Lists whose items are added and removed one by one, matched by content. Other lists are one value. */
export function isSetList(path: string[]): boolean {
  const last = path[path.length - 1];
  return last === 'Policies' || last === 'DependsOn' || last === 'ManagedPolicyArns' || last === 'Layers';
}

/** Lists matched by a key in each item. */
function keyedBy(path: string[]): string | undefined {
  return path[path.length - 1] === 'Tags' && path.length >= 2 ? 'Key' : undefined;
}

/** Flattens a template into the values aws-viz manages, by JSON pointer. */
export function flattenTemplate(template: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const walk = (value: unknown, path: string[]) => {
    if (isPlainObject(value) && !isIntrinsic(value) && Object.keys(value).length > 0) {
      for (const [k, v] of Object.entries(value)) if (v !== undefined) walk(v, [...path, k]);
      return;
    }
    if (path.length > 0) out[pointerOf(path)] = value;
  };
  walk(template, []);
  return out;
}

export interface MergeOptions {
  base: Record<string, unknown>;
  current: unknown;
  desired: Record<string, unknown>;
  /** Pointers (or prefixes) where the diagram's value should replace a hand edit. `*` means all. */
  acceptDiagram?: string[];
  /** Pointers (or prefixes) where the hand edit should be recorded as intended. `*` means all. */
  keepMine?: string[];
  /** Logical IDs that must not be removed in this run. Their values stay recorded. */
  keepResources?: Set<string>;
  file: string;
}

export interface MergeResult {
  edits: Edit[];
  newBase: Record<string, unknown>;
  conflicts: Conflict[];
  changes: ValueChange[];
  /** Logical IDs removed from the template. */
  removed: string[];
}

function matches(list: string[] | undefined, pointer: string): boolean {
  if (!list) return false;
  return list.some((p) => p === '*' || pointer === p || pointer.startsWith(p.endsWith('/') ? p : `${p}/`));
}

const resourceOf = (pointer: string): string | undefined => {
  const path = pathOf(pointer);
  return path[0] === 'Resources' && path.length >= 2 ? path[1] : undefined;
};

export function mergeTemplate(options: MergeOptions): MergeResult {
  const { base, current, desired, file } = options;
  const result: MergeResult = { edits: [], newBase: {}, conflicts: [], changes: [], removed: [] };
  const sets: Array<{ path: string[]; value: unknown }> = [];
  const deletes: string[][] = [];
  const listEdits: Edit[] = [];

  // Whole resources that are no longer wanted.
  const wantedResources = new Set<string>();
  for (const p of Object.keys(desired)) {
    const r = resourceOf(p);
    if (r) wantedResources.add(r);
  }
  const goneResources = new Set<string>();
  for (const p of Object.keys(base)) {
    const r = resourceOf(p);
    if (r && !wantedResources.has(r)) goneResources.add(r);
  }
  for (const r of [...goneResources].sort()) {
    if (options.keepResources?.has(r)) continue;
    if (getAt(current, ['Resources', r]) !== undefined) {
      deletes.push(['Resources', r]);
      result.changes.push({ path: pointerOf(['Resources', r]), before: getAt(current, ['Resources', r]), note: 'resource removed' });
    }
    result.removed.push(r);
  }

  const pointers = [...new Set([...Object.keys(base), ...Object.keys(desired)])].sort();
  for (const pointer of pointers) {
    const path = pathOf(pointer);
    const owner = resourceOf(pointer);
    if (owner && goneResources.has(owner)) {
      if (options.keepResources?.has(owner)) result.newBase[pointer] = base[pointer];
      continue;
    }
    const b = base[pointer];
    const d = desired[pointer];
    const c = getAt(current, path);
    const hasB = pointer in base;
    const hasD = pointer in desired;

    if ((Array.isArray(d) || (!hasD && Array.isArray(b))) && isSetList(path)) {
      const bList = Array.isArray(b) ? b : [];
      const dList = Array.isArray(d) ? d : [];
      const cList = Array.isArray(c) ? c : undefined;
      const has = (list: unknown[], x: unknown) => list.some((y) => deepEqual(x, y));
      const toRemove = bList.filter((x) => !has(dList, x) && cList !== undefined && has(cList, x));
      const toAdd = dList.filter((x) => (!has(bList, x) || cList === undefined) && !(cList && has(cList, x)));
      if (hasD) result.newBase[pointer] = clone(dList);
      if (cList === undefined) {
        if (c !== undefined) {
          // Not a list in the file (for example a single policy name): leave it alone.
          continue;
        }
        if (toAdd.length > 0 && (!hasB || bList.length === 0 || dList.some((x) => !has(bList, x)))) {
          sets.push({ path, value: clone(hasB ? toAdd.filter((x) => !has(bList, x)) : toAdd) });
          result.changes.push({ path: pointer, after: toAdd });
        }
        continue;
      }
      for (const x of toRemove) {
        listEdits.push({ op: 'remove', path, value: x });
        result.changes.push({ path: pointer, before: x, note: 'list item removed' });
      }
      for (const x of toAdd) {
        listEdits.push({ op: 'add', path, value: clone(x) });
        result.changes.push({ path: pointer, after: x, note: 'list item added' });
      }
      if (!hasD && cList.length - toRemove.length === 0) deletes.push(path);
      continue;
    }

    const key = keyedBy(path);
    if (key && Array.isArray(d) && Array.isArray(c) && !deepEqual(c, d)) {
      // Tags: keep the ones you added, update the ones aws-viz manages.
      const bList = Array.isArray(b) ? (b as Array<Record<string, unknown>>) : [];
      const managed = new Set([...bList, ...(d as Array<Record<string, unknown>>)].map((x) => x[key]));
      const merged = [...(c as Array<Record<string, unknown>>).filter((x) => !managed.has(x[key])), ...(d as unknown[])];
      result.newBase[pointer] = clone(d);
      if (!deepEqual(merged, c)) {
        sets.push({ path, value: merged });
        result.changes.push({ path: pointer, before: c, after: merged });
      }
      continue;
    }

    if (hasD) {
      if (!hasB) {
        result.newBase[pointer] = clone(d);
        if (c === undefined) {
          sets.push({ path, value: clone(d) });
          result.changes.push({ path: pointer, after: d });
        } else if (!deepEqual(c, d)) {
          if (matches(options.acceptDiagram, pointer)) {
            sets.push({ path, value: clone(d) });
            result.changes.push({ path: pointer, before: c, after: d });
          } else {
            result.changes.push({ path: pointer, before: c, after: c, note: `kept your value; aws-viz would have written ${JSON.stringify(d)}` });
          }
        }
        continue;
      }
      const currentSame = deepEqual(c, b);
      const desiredSame = deepEqual(d, b);
      if (currentSame && desiredSame) {
        result.newBase[pointer] = clone(b);
      } else if (currentSame) {
        result.newBase[pointer] = clone(d);
        sets.push({ path, value: clone(d) });
        result.changes.push({ path: pointer, before: c, after: d });
      } else if (desiredSame || deepEqual(c, d)) {
        result.newBase[pointer] = clone(d);
      } else if (matches(options.acceptDiagram, pointer)) {
        result.newBase[pointer] = clone(d);
        sets.push({ path, value: clone(d) });
        result.changes.push({ path: pointer, before: c, after: d, note: 'your edit was replaced, as asked' });
      } else if (matches(options.keepMine, pointer)) {
        result.newBase[pointer] = clone(d);
      } else {
        result.newBase[pointer] = clone(b);
        result.conflicts.push({
          path: pointer,
          file,
          base: b,
          current: c,
          desired: d,
          message:
            c === undefined
              ? `You removed ${pointer}, and the diagram now wants ${JSON.stringify(d)} (it was ${JSON.stringify(b)}).`
              : `You changed ${pointer} to ${JSON.stringify(c)}, and the diagram now wants ${JSON.stringify(d)} (it was ${JSON.stringify(b)}).`,
        });
      }
      continue;
    }

    // aws-viz no longer wants this value.
    if (c === undefined) continue;
    if (deepEqual(c, b)) {
      deletes.push(path);
      result.changes.push({ path: pointer, before: c });
    } else {
      result.changes.push({ path: pointer, before: c, after: c, note: 'kept, because you changed it; aws-viz no longer manages it' });
    }
  }

  // Remove maps that deletions left empty, unless something is still wanted inside them.
  const simulated = isPlainObject(current) ? clone(current) : {};
  const removeAt = (path: string[]) => {
    const parent = getAt(simulated, path.slice(0, -1));
    if (isPlainObject(parent)) delete parent[path[path.length - 1]];
  };
  for (const p of deletes) removeAt(p);
  for (const e of listEdits) {
    if (e.op !== 'remove') continue;
    const list = getAt(simulated, e.path);
    if (Array.isArray(list)) {
      const i = list.findIndex((x) => deepEqual(x, e.value));
      if (i >= 0) list.splice(i, 1);
    }
  }
  const wantedPrefixes = [...Object.keys(desired), ...sets.map((s) => pointerOf(s.path)), ...listEdits.filter((e) => e.op === 'add').map((e) => pointerOf(e.path))];
  const stillWanted = (path: string[]) => {
    const prefix = pointerOf(path);
    return wantedPrefixes.some((p) => p === prefix || p.startsWith(`${prefix}/`));
  };
  const queue = [...deletes, ...listEdits.filter((e) => e.op === 'remove').map((e) => e.path)];
  while (queue.length > 0) {
    const path = queue.pop()!;
    const parentPath = path.slice(0, -1);
    if (parentPath.length < 1 || (parentPath.length === 1 && parentPath[0] === 'Resources')) continue;
    const parent = getAt(simulated, parentPath);
    const empty = (isPlainObject(parent) && Object.keys(parent).length === 0) || (Array.isArray(parent) && parent.length === 0 && isSetList(parentPath));
    const self = getAt(simulated, path);
    if (Array.isArray(self) && self.length === 0 && isSetList(path) && !stillWanted(path)) {
      removeAt(path);
      deletes.push(path);
      queue.push(path);
      continue;
    }
    if (empty && !stillWanted(parentPath)) {
      removeAt(parentPath);
      deletes.push(parentPath);
      queue.push(parentPath);
    }
  }
  const deletePointers = [...new Set(deletes.map(pointerOf))];
  const maximal = deletePointers.filter((p) => !deletePointers.some((q) => q !== p && p.startsWith(`${q}/`)));
  const covered = (path: string[]) => maximal.some((q) => pointerOf(path) === q || pointerOf(path).startsWith(`${q}/`));

  // Group additions under the highest missing ancestor, so a new resource is one edit.
  const order = new Map(Object.keys(desired).map((p, i) => [p, i]));
  sets.sort((a, b) => (order.get(pointerOf(a.path)) ?? 0) - (order.get(pointerOf(b.path)) ?? 0));
  const groups = new Map<string, { path: string[]; value: unknown }>();
  const direct: Edit[] = [];
  for (const s of sets) {
    let depth = 1;
    while (depth < s.path.length && getAt(current, s.path.slice(0, depth)) !== undefined) depth++;
    if (depth === s.path.length) {
      direct.push({ op: 'set', path: s.path, value: s.value });
      continue;
    }
    const ancestor = s.path.slice(0, depth);
    const key = pointerOf(ancestor);
    const group = groups.get(key) ?? groups.set(key, { path: ancestor, value: {} }).get(key)!;
    let node = group.value as Record<string, unknown>;
    const rest = s.path.slice(depth);
    for (let i = 0; i < rest.length - 1; i++) node = (node[rest[i]] ??= {}) as Record<string, unknown>;
    node[rest[rest.length - 1]] = s.value;
  }
  result.edits.push(
    ...direct,
    ...[...groups.values()].map((g): Edit => ({ op: 'set', path: g.path, value: g.value })),
    ...listEdits.filter((e) => !covered(e.path)),
    ...maximal.map((p): Edit => ({ op: 'delete', path: pathOf(p) })),
  );
  return result;
}
