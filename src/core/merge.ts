import { isIntrinsic } from './emit/template.js';
import { Conflict, ValueChange } from './model.js';
import { clone, deepEqual, getAt, isPlainObject, pathOf, pointerOf, setAt } from './util.js';
import { applyEditToValue } from './yaml/edit.js';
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

/** Lists of a table whose order means nothing. They are one value: another order is the same value, not an edit. */
const UNORDERED = new Set(['AttributeDefinitions', 'GlobalSecondaryIndexes', 'LocalSecondaryIndexes']);

/** Whether two values at one place of a template mean the same. */
export function sameValue(path: string[], a: unknown, b: unknown): boolean {
  if (deepEqual(a, b)) return true;
  if (!UNORDERED.has(path[path.length - 1]) || path[0] !== 'Resources' || !Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  const left = [...(b as unknown[])];
  return a.every((x) => {
    const i = left.findIndex((y) => deepEqual(x, y));
    if (i >= 0) left.splice(i, 1);
    return i >= 0;
  });
}

/** Lists matched by a key in each item. */
export function keyedBy(path: string[]): string | undefined {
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
  /** Whether the diagram says a value itself. One that was in the file before aws-viz wrote it is then a conflict. */
  asked?: (pointer: string) => boolean;
  file: string;
}

export interface MergeResult {
  edits: Edit[];
  newBase: Record<string, unknown>;
  conflicts: Conflict[];
  changes: ValueChange[];
  /** Logical IDs removed from the template. */
  removed: string[];
  /** Hand edits that were kept or removed although nobody was asked. */
  notes: Array<{ code: string; path: string; file: string; message: string }>;
  /** The template after the edits. */
  merged: Record<string, unknown>;
}

function matches(list: string[] | undefined, pointer: string): boolean {
  if (!list) return false;
  return list.some((p) => p === '*' || pointer === p || pointer.startsWith(p.endsWith('/') ? p : `${p}/`));
}

const resourceOf = (pointer: string): string | undefined => {
  const path = pathOf(pointer);
  return path[0] === 'Resources' && path.length >= 2 ? path[1] : undefined;
};

const show = (v: unknown): string => {
  const text = JSON.stringify(v) ?? 'nothing';
  return text.length > 200 ? `${text.slice(0, 197)}...` : text;
};

/**
 * The part of the template that only makes sense as a whole: a resource, an event of a function, an output or
 * a parameter. `key` is the property it can't do without.
 */
function entryOf(path: string[]): Array<{ path: string[]; key: string }> {
  const out: Array<{ path: string[]; key: string }> = [];
  if (path.length < 3) return out;
  if (path[0] === 'Resources' || path[0] === 'Parameters') out.push({ path: path.slice(0, 2), key: 'Type' });
  if (path[0] === 'Outputs') out.push({ path: path.slice(0, 2), key: 'Value' });
  if (path[0] === 'Resources' && path[2] === 'Properties' && path[3] === 'Events' && path.length > 5) out.push({ path: path.slice(0, 5), key: 'Type' });
  return out;
}

/** For every pointer above a value: the pointers of the values below it. */
function indexBelow(values: Record<string, unknown>): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const pointer of Object.keys(values)) {
    for (let i = pointer.lastIndexOf('/'); i > 0; i = pointer.lastIndexOf('/', i - 1)) {
      const above = pointer.slice(0, i);
      (out.get(above) ?? out.set(above, []).get(above)!).push(pointer);
    }
  }
  return out;
}

/** The value at `prefix` that these flattened values describe. */
function valueBelow(values: Record<string, unknown>, pointers: string[], prefix: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const p of pointers) setAt(out, pathOf(p.slice(prefix.length)), clone(values[p]));
  return out;
}

/** A single value where a list is also accepted. A function such as `Fn::If` can stand for a whole list, so it is not one. */
function isSingleItem(path: string[], value: unknown): boolean {
  const last = path[path.length - 1];
  if (last !== 'Policies' && last !== 'DependsOn') return false;
  return typeof value === 'string' || (isPlainObject(value) && (!isIntrinsic(value) || ['Ref', 'Fn::Sub', 'Fn::GetAtt', 'Fn::ImportValue', 'Fn::Join'].includes(Object.keys(value)[0])));
}

/** What a policy names: its actions and resources, or the name of a SAM policy template. */
function policyParts(policy: unknown): Set<string> {
  if (!isPlainObject(policy)) return new Set();
  const document = isPlainObject(policy['PolicyDocument']) ? policy['PolicyDocument'] : policy;
  const statements = ([] as unknown[]).concat(document['Statement'] ?? []);
  if (statements.length === 0) return new Set(Object.keys(policy));
  const parts = statements.flatMap((s) => (isPlainObject(s) ? [s['Action'], s['Resource']] : []));
  return new Set(parts.flatMap((x) => ([] as unknown[]).concat(x ?? [])).map((x) => JSON.stringify(x)));
}

/** The policies of every resource in a template, by JSON pointer. A single policy counts as a list of one. */
export function policiesIn(template: unknown): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {};
  const resources = getAt(template, ['Resources']);
  for (const id of isPlainObject(resources) ? Object.keys(resources) : []) {
    const path = ['Resources', id, 'Properties', 'Policies'];
    const value = getAt(template, path);
    if (value !== undefined && value !== null) out[pointerOf(path)] = Array.isArray(value) ? value : [value];
  }
  return out;
}

export function mergeTemplate(options: MergeOptions): MergeResult {
  const { current, desired, file } = options;
  // A template that is missing or empty is written whole, so nothing in it can have been edited.
  const base = isPlainObject(current) && Object.keys(current).length > 0 ? options.base : {};
  const result: MergeResult = { edits: [], newBase: {}, conflicts: [], changes: [], removed: [], notes: [], merged: {} };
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
  for (const p of Object.keys(options.base)) {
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

  const baseBelow = indexBelow(base);
  const desiredBelow = indexBelow(desired);
  /** Pointers whose values below them were already merged as one value. */
  const handled = new Set<string>();
  const isHandled = (pointer: string) => {
    for (let i = pointer.length; i > 0; i = pointer.lastIndexOf('/', i - 1)) if (handled.has(pointer.slice(0, i))) return true;
    return false;
  };
  const note = (code: string, path: string, message: string) => result.notes.push({ code, path, file, message });
  const conflict = (path: string, b: unknown, c: unknown, d: unknown, message?: string) => {
    const was = b === undefined ? '' : ` (it was ${show(b)})`;
    result.conflicts.push({
      path,
      file,
      base: b,
      current: c,
      desired: d,
      message: message ?? (c === undefined ? `You removed ${path}, and the diagram now wants ${show(d)}${was}.` : `You changed ${path} to ${show(c)}, and the diagram now wants ${show(d)}${was}.`),
    });
  };
  const notOurs = (path: string, c: unknown, d: unknown) => `${path} is ${show(c)} in the template, which aws-viz did not write, and the diagram wants ${show(d)}.`;
  /**
   * Merges everything the diagram wants below `prefix` as one value, because the file has something there that
   * single values can't be added to.
   */
  const mergeWhole = (prefix: string, message?: (changed: string[]) => string) => {
    const below = desiredBelow.get(prefix) ?? [];
    const path = pathOf(prefix);
    const c = getAt(current, path) ?? undefined;
    const old = baseBelow.get(prefix) ?? [];
    const b = prefix in base ? base[prefix] : old.length > 0 ? valueBelow(base, old, prefix) : undefined;
    const d = valueBelow(desired, below, prefix);
    const changed = below.filter((p) => !(p in base) || !deepEqual(base[p], desired[p]));
    const some = (list: string[] | undefined) => matches(list, prefix) || changed.some((p) => matches(list, p));
    const unedited = prefix in base && c !== undefined && deepEqual(c, b);
    handled.add(prefix);
    if (changed.length > 0 && !unedited && !some(options.acceptDiagram) && !(matches(options.keepMine, prefix) || changed.every((p) => matches(options.keepMine, p)))) {
      for (const p of [prefix, ...old]) if (p in base) result.newBase[p] = clone(base[p]);
      conflict(prefix, b, c, d, message?.(changed));
      return;
    }
    for (const p of below) result.newBase[p] = clone(desired[p]);
    if (changed.length > 0 && (unedited || some(options.acceptDiagram))) {
      sets.push({ path, value: d });
      result.changes.push({ path: prefix, ...(c === undefined ? {} : { before: c }), after: d, ...(unedited ? {} : { note: 'your edit was replaced, as asked' }) });
    }
  };

  /** Lists such as `Tags`: each key is a value of its own, and the order in the file stays. */
  const mergeKeyed = (pointer: string, key: string, cList: unknown[], bList: unknown[], dList: unknown[] | undefined) => {
    const path = pathOf(pointer);
    const item = (list: unknown[] | undefined, k: string) => list?.find((x) => isPlainObject(x) && x[key] === k) as Record<string, unknown> | undefined;
    const keys = [...new Set([...(dList ?? []), ...bList].map((x) => String((x as Record<string, unknown>)[key])))];
    const merged = clone(cList);
    const nextBase: unknown[] = [];
    const removed: unknown[] = [];
    for (const k of keys) {
      const [b, c, d] = [item(bList, k), item(cList, k), item(dList, k)];
      const itemPointer = pointer + pointerOf([k]);
      const accepted = matches(options.acceptDiagram, itemPointer);
      if (d === undefined) {
        if (c === undefined) continue;
        if (deepEqual(c, b)) removed.push(c);
        else note('AVZ420', itemPointer, `The diagram no longer asks for ${itemPointer}. Yours is kept, because you changed it: ${show(c)}.`);
        continue;
      }
      if (b !== undefined && !deepEqual(b, d) && !deepEqual(c, b) && !deepEqual(c, d) && !accepted && !matches(options.keepMine, itemPointer)) {
        nextBase.push(clone(b));
        conflict(itemPointer, b, c, d);
        continue;
      }
      if (b === undefined && c !== undefined && !deepEqual(c, d) && !accepted && !matches(options.keepMine, itemPointer) && options.asked?.(pointer)) {
        conflict(itemPointer, undefined, c, d, notOurs(itemPointer, c, d));
        continue;
      }
      nextBase.push(clone(d));
      const write = b === undefined ? c === undefined || accepted : !deepEqual(b, d) && (deepEqual(c, b) || accepted);
      if (!write || deepEqual(c, d)) continue;
      const at = c === undefined ? -1 : cList.indexOf(c);
      if (at < 0) {
        listEdits.push({ op: 'add', path, value: clone(d) });
        merged.push(clone(d));
        continue;
      }
      for (const [name, value] of Object.entries(d)) if (!deepEqual(c![name], value)) sets.push({ path: [...path, String(at), name], value: clone(value) });
      merged[at] = { ...c, ...clone(d) };
    }
    if (dList) result.newBase[pointer] = nextBase;
    const after = merged.filter((x) => !removed.some((r) => deepEqual(r, x)));
    if (deepEqual(after, cList)) return;
    result.changes.push({ path: pointer, before: cList, ...(after.length > 0 ? { after } : {}) });
    if (after.length === 0) deletes.push(path);
    else for (const x of removed) listEdits.push({ op: 'remove', path, value: x });
  };

  const entries = new Map<string, { path: string[]; key: string }>();
  for (const p of Object.keys(base)) for (const e of entryOf(pathOf(p))) entries.set(pointerOf(e.path), e);
  for (const [pointer, { path, key }] of [...entries].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (isHandled(pointer) || (path[0] === 'Resources' && goneResources.has(path[1]))) continue;
    const c = getAt(current, path) ?? undefined;
    if (desiredBelow.has(pointer)) {
      // Deleted by hand. Writing only the values that changed would leave a piece without its `Type`.
      if (c === undefined) {
        mergeWhole(pointer, (changed) => `You removed ${pointer}, and the diagram now wants something else in it: ${changed.slice(0, 3).join(', ')}${changed.length > 3 ? ` and ${changed.length - 3} more` : ''}. Taking the diagram's writes all of ${pointer} again.`);
      }
      continue;
    }
    if (!isPlainObject(c)) continue;
    const keyPointer = pointerOf([...path, key]);
    if (!(keyPointer in base)) continue;
    const now = flattenTemplate(c);
    if (Object.keys(now).every((p) => pointer + p in base && deepEqual(now[p], base[pointer + p]))) continue;
    handled.add(pointer);
    if (c[key] !== undefined && !deepEqual(c[key], base[keyPointer])) {
      note('AVZ420', pointer, `${pointer} is no longer in the diagram. It is kept, because you changed its ${key}; aws-viz no longer manages it.`);
      continue;
    }
    // What is left of it without its `Type` or `Value` would not be valid, so it goes as a whole, like a resource.
    deletes.push(path);
    result.changes.push({ path: pointer, before: c });
    note('AVZ421', pointer, `${pointer} is no longer in the diagram, so it is removed with what you changed or added in it: ${show(c)}.`);
  }
  // Values can't be added below something that isn't a map, or beside a function such as `Fn::If`.
  for (const pointer of Object.keys(desired)) {
    if (isHandled(pointer)) continue;
    const path = pathOf(pointer);
    for (let depth = 1; depth < path.length; depth++) {
      const above = getAt(current, path.slice(0, depth));
      if (above === undefined || above === null) break;
      if (isPlainObject(above) && !(depth > 2 && isIntrinsic(above))) continue;
      mergeWhole(pointerOf(path.slice(0, depth)));
      break;
    }
  }

  const pointers = [...new Set([...Object.keys(options.base), ...Object.keys(desired)])].sort();
  for (const pointer of pointers) {
    const path = pathOf(pointer);
    const owner = resourceOf(pointer);
    if (owner && goneResources.has(owner)) {
      if (options.keepResources?.has(owner)) result.newBase[pointer] = options.base[pointer];
      continue;
    }
    if (isHandled(pointer)) continue;
    let b = base[pointer];
    const d = desired[pointer];
    const c = getAt(current, path);
    let hasB = pointer in base;
    const hasD = pointer in desired;
    if (!hasB && !hasD) continue;

    // An empty map only says that the map exists. What is in it is merged value by value.
    if (hasD && isPlainObject(d) && Object.keys(d).length === 0 && isPlainObject(c)) {
      result.newBase[pointer] = {};
      continue;
    }
    if (!hasD && desiredBelow.has(pointer)) {
      // A single value becomes a map. If the file has a map there already, its values are compared one by one.
      if (c === undefined && !(isPlainObject(b) && Object.keys(b).length === 0)) mergeWhole(pointer);
      continue;
    }
    const oldBelow = hasD && !hasB ? baseBelow.get(pointer) : undefined;
    if (oldBelow) {
      // A map becomes a single value: compare the whole map.
      b = valueBelow(base, oldBelow, pointer);
      hasB = true;
      handled.add(pointer);
    }

    if ((Array.isArray(d) || (!hasD && Array.isArray(b))) && isSetList(path)) {
      const bList = Array.isArray(b) ? b : [];
      const dList = Array.isArray(d) ? d : [];
      const single = isSingleItem(path, c);
      const cList = Array.isArray(c) ? c : single ? [c] : undefined;
      const has = (list: unknown[], x: unknown) => list.some((y) => deepEqual(x, y));
      const toRemove = bList.filter((x) => !has(dList, x) && cList !== undefined && has(cList, x));
      const toAdd = dList.filter((x) => (!has(bList, x) || cList === undefined) && !(cList && has(cList, x)));
      if (hasD) result.newBase[pointer] = clone(dList);
      if (cList === undefined) {
        if (c !== undefined && c !== null) {
          // Something that may stand for a whole list, such as `Fn::If`. No item can be added to it.
          if (toAdd.length === 0 || matches(options.keepMine, pointer)) continue;
          if (matches(options.acceptDiagram, pointer)) {
            sets.push({ path, value: clone(dList) });
            result.changes.push({ path: pointer, before: c, after: dList, note: 'your edit was replaced, as asked' });
          } else {
            if (hasB) result.newBase[pointer] = clone(b);
            else delete result.newBase[pointer];
            conflict(pointer, b, c, d);
          }
          continue;
        }
        if (toAdd.length > 0 && (!hasB || bList.length === 0 || dList.some((x) => !has(bList, x)))) {
          sets.push({ path, value: clone(hasB ? toAdd.filter((x) => !has(bList, x)) : toAdd) });
          result.changes.push({ path: pointer, after: toAdd });
        }
        continue;
      }
      for (const x of bList) {
        if (has(dList, x) || has(cList, x)) continue;
        const parts = policyParts(x);
        const edited = cList.find((y) => !has(bList, y) && !has(dList, y) && [...policyParts(y)].some((p) => parts.has(p)));
        if (edited !== undefined) note('AVZ420', pointer, `The diagram no longer asks for a policy of ${pointer} that you changed. Your version is kept and still gives access: ${show(edited)}.`);
      }
      // Replacing the one value that is there is not an edit of a list.
      const replaced = single && toRemove.length > 0;
      if (replaced && toAdd.length > 0) sets.push({ path, value: clone(toAdd) });
      for (const x of toRemove) {
        if (!replaced) listEdits.push({ op: 'remove', path, value: x });
        result.changes.push({ path: pointer, before: x, note: 'list item removed' });
      }
      for (const x of toAdd) {
        if (!replaced) listEdits.push({ op: 'add', path, value: clone(x) });
        result.changes.push({ path: pointer, after: x, note: 'list item added' });
      }
      if ((!hasD || (replaced && toAdd.length === 0)) && cList.length - toRemove.length === 0) deletes.push(path);
      continue;
    }

    const key = keyedBy(path);
    if (key && Array.isArray(c) && (hasD ? Array.isArray(d) : Array.isArray(b))) {
      mergeKeyed(pointer, key, c, Array.isArray(b) ? b : [], hasD ? (d as unknown[]) : undefined);
      continue;
    }

    if (hasD) {
      if (!hasB) {
        result.newBase[pointer] = clone(d);
        if (c === undefined) {
          sets.push({ path, value: clone(d) });
          result.changes.push({ path: pointer, after: d });
        } else if (!sameValue(path, c, d)) {
          if (matches(options.acceptDiagram, pointer)) {
            sets.push({ path, value: clone(d) });
            result.changes.push({ path: pointer, before: c, after: d });
          } else if (options.asked?.(pointer) && !matches(options.keepMine, pointer)) {
            delete result.newBase[pointer];
            conflict(pointer, undefined, c, d, notOurs(pointer, c, d));
          } else {
            result.changes.push({ path: pointer, before: c, after: c, note: `kept your value; aws-viz would have written ${JSON.stringify(d)}` });
          }
        }
        continue;
      }
      const currentSame = sameValue(path, c, b);
      const desiredSame = sameValue(path, d, b);
      if (currentSame && desiredSame) {
        result.newBase[pointer] = clone(b);
      } else if (currentSame) {
        result.newBase[pointer] = clone(d);
        sets.push({ path, value: clone(d) });
        result.changes.push({ path: pointer, before: c, after: d });
      } else if (desiredSame || sameValue(path, c, d)) {
        result.newBase[pointer] = clone(d);
      } else if (matches(options.acceptDiagram, pointer)) {
        result.newBase[pointer] = clone(d);
        sets.push({ path, value: clone(d) });
        result.changes.push({ path: pointer, before: c, after: d, note: 'your edit was replaced, as asked' });
      } else if (matches(options.keepMine, pointer)) {
        result.newBase[pointer] = clone(d);
      } else {
        if (oldBelow) for (const p of oldBelow) result.newBase[p] = clone(base[p]);
        else result.newBase[pointer] = clone(b);
        conflict(pointer, b, c, d);
      }
      continue;
    }

    // aws-viz no longer wants this value.
    if (c === undefined) continue;
    if (sameValue(path, c, b)) {
      deletes.push(path);
      result.changes.push({ path: pointer, before: c });
    } else {
      result.changes.push({ path: pointer, before: c, after: c, note: 'kept, because you changed it; aws-viz no longer manages it' });
      if (!isPlainObject(c) || isIntrinsic(c)) note('AVZ420', pointer, `The diagram no longer asks for ${pointer}. Your value ${show(c)} is kept, because you changed it; aws-viz no longer manages it.`);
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
  result.merged = isPlainObject(current) ? clone(current) : {};
  for (const e of result.edits) result.merged = applyEditToValue(result.merged, e) as Record<string, unknown>;
  return result;
}
