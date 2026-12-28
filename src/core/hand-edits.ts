import { flattenTemplate, isSetList, keyedBy, sameValue } from './merge.js';
import { covers } from './moves.js';
import { deepEqual, getAt, isPlainObject, pathOf, pointerOf, sha256, stableStringify } from './util.js';

/** A value of a template that someone added, changed or removed after aws-viz wrote it. */
export interface HandEdit {
  file: string;
  /** JSON pointer in the template. For something new, the highest level that is new. */
  path: string;
  change: 'added' | 'changed' | 'removed';
}

const same = (path: string[], a: unknown, b: unknown): boolean => {
  if (Array.isArray(a) && Array.isArray(b) && isSetList(path)) return a.length === b.length && a.every((x) => b.some((y) => deepEqual(x, y)));
  // An empty map only says that the map exists.
  return sameValue(path, a, b) || (isPlainObject(a) && isPlainObject(b) && Object.keys(b).length === 0);
};

/**
 * The hand edits in a template that `desired`, what aws-viz would write now, does not have. `recorded` is what it
 * wrote last time; undefined if that is not known, and then everything that differs counts.
 */
export function findHandEdits(file: string, recorded: Record<string, unknown> | undefined, current: unknown, desired: Record<string, unknown>): HandEdit[] {
  const written = recorded ?? desired;
  const found = new Map<string, HandEdit['change']>();
  // Every level of what aws-viz wrote, so that a whole new section or resource is one entry.
  const levels = new Set(Object.keys(written).flatMap((p) => pathOf(p).map((_, i, path) => pointerOf(path.slice(0, i + 1)))));
  for (const [pointer, before] of Object.entries(written)) {
    const path = pathOf(pointer);
    const now = getAt(current, path);
    if (same(path, now, before) || same(path, now, desired[pointer])) continue;
    if (now !== undefined) found.set(pointer, 'changed');
    else if (recorded) {
      let depth = 1;
      while (depth < path.length && getAt(current, path.slice(0, depth)) !== undefined) depth++;
      found.set(pointerOf(path.slice(0, depth)), 'removed');
    }
  }
  for (const [pointer, now] of Object.entries(flattenTemplate(current))) {
    const path = pathOf(pointer);
    if (pointer in written || same(path, now, desired[pointer])) continue;
    let depth = 1;
    while (depth < path.length && levels.has(pointerOf(path.slice(0, depth)))) depth++;
    const top = pointerOf(path.slice(0, depth));
    if (!found.has(top)) found.set(top, 'added');
  }
  return [...found].map(([path, change]) => ({ file, path, change })).sort((a, b) => (a.path < b.path ? -1 : 1));
}

/** True for an edit that may decide who can use an API or a resource. */
export function touchesAccess(e: HandEdit): boolean {
  return /\/(\w*Auth|Authorizers?|\w*Authorizer|\w*Polic(y|ies)|PublicAccessBlockConfiguration|AuthorizationType)(\/|$)/.test(e.path);
}

export interface OldTemplate {
  /** What to merge with, instead of what the lock file recorded. */
  base: Record<string, unknown>;
  /** What differs from the diagram and nobody decided about. The merge keeps it as it is in the file. */
  open: HandEdit[];
  /** What only the file has, and stays although the diagram was accepted for everything. */
  kept: HandEdit[];
  /** What the diagram asks for and the file does not have, by the highest level that is missing. It is added. */
  missing: string[];
}

/** What is known about an old template beyond the values themselves. */
export interface OldTemplateOptions {
  acceptDiagram?: string[] | undefined;
  keepMine?: string[] | undefined;
  /** Hashes of the list items that aws-viz wrote to it, by pointer. */
  written?: Record<string, string[]> | undefined;
  /** What the diagram wants and does not get, because that was decided when the template was taken over. Nobody is asked again. */
  settled?: Set<string>;
  /** Properties that were left alone as a whole then. */
  leftAlone?: string[];
  /** What the diagram shows and aws-viz leaves alone. */
  shown?: string[];
}

export const itemHash = (item: unknown): string => sha256(stableStringify(item)).slice(0, 16);

/** The list items of a template that aws-viz wrote, to know them again when the template comes back into use. */
export function writtenItems(recorded: Record<string, unknown>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [p, value] of Object.entries(recorded)) if (isSetList(pathOf(p)) && Array.isArray(value) && value.length > 0) out[p] = value.map(itemHash).sort();
  return out;
}

/** The items of a list in the file that the diagram does not have and aws-viz is not known to have written. */
export function onlyInFile(pointer: string, now: unknown, wanted: unknown, written: Record<string, string[]> | undefined): unknown[] {
  const path = pathOf(pointer);
  if (now === undefined || now === null) return [];
  const list = Array.isArray(now) ? now : [now];
  const wants = Array.isArray(wanted) ? (wanted as unknown[]) : [];
  if (isSetList(path)) return list.filter((x) => !wants.some((y) => deepEqual(x, y)) && !written?.[pointer]?.includes(itemHash(x)));
  const key = keyedBy(path);
  if (key !== undefined) return list.filter((x) => !wants.some((y) => isPlainObject(x) && isPlainObject(y) && x[key] === y[key]));
  if (!Array.isArray(now) || !Array.isArray(wanted)) return [];
  // Rules, indexes and the like: matched by name. Without names, more items than wanted are more than a changed value.
  const name = (x: unknown) => (isPlainObject(x) ? ['IndexName', 'Id', 'Sid', 'PolicyName', 'Name'].map((k) => x[k]).find((v) => typeof v === 'string') : undefined);
  return list.filter((x) => isPlainObject(x) && !wants.some((y) => deepEqual(x, y) || (name(x) !== undefined && name(x) === name(y))) && (name(x) !== undefined || list.length > wants.length));
}

/** The properties of a table that only make sense together. */
const TABLE_KEYS = ['AttributeDefinitions', 'KeySchema', 'GlobalSecondaryIndexes', 'LocalSecondaryIndexes'];

/**
 * Compares a template that other targets left alone with the diagram. `recorded` is what the last run of such a
 * target worked out: it was never written to this file. A value that is neither that nor what the diagram asks for
 * now is from an earlier run or a hand edit, which nothing can tell apart, so someone has to decide.
 */
export function readOldTemplate(file: string, recorded: Record<string, unknown>, current: unknown, desired: Record<string, unknown>, options: OldTemplateOptions): OldTemplate {
  const resourceOf = (pointer: string) => (pathOf(pointer)[0] === 'Resources' ? pathOf(pointer)[1] : undefined);
  const wanted = new Set(Object.keys(desired).map(resourceOf));
  const isGone = (pointer: string) => resourceOf(pointer) !== undefined && !wanted.has(resourceOf(pointer));
  const gone = new Set(Object.keys(recorded).filter(isGone).map(resourceOf));
  const settled = (pointer: string) => options.settled?.has(pointer) === true;
  /** Whether a value of the file is one that stays because of that. It can be above or below what the diagram wants. */
  const isSettled = (pointer: string) => settled(pointer) || (!(pointer in desired) && (covers(options.leftAlone, pointer) || [...(options.settled ?? [])].some((p) => covers([p], pointer) || covers([pointer], p))));
  const named = (list: string[] | undefined) => (list ?? []).filter((p) => p !== '*');
  const accepted = (p: string) => covers(named(options.acceptDiagram), p) || (!covers(named(options.keepMine), p) && covers(options.acceptDiagram, p));
  /** Resources that are of another type here: what one type has means nothing for the other, so they stay or go as a whole. */
  const otherType = new Set<string>();
  for (const [p, value] of Object.entries(desired)) {
    const path = pathOf(p);
    const type = getAt(current, path);
    if (path.length === 3 && path[0] === 'Resources' && path[2] === 'Type' && type !== undefined && type !== value) otherType.add(path[1]);
  }
  const typeOf = (id: string) => pointerOf(['Resources', id, 'Type']);
  const values = Object.entries(flattenTemplate(current));
  /** Tables with an index that only the file has. */
  const ownIndexes = new Set(
    values
      .filter(([p, value]) => pathOf(p).length === 4 && ['GlobalSecondaryIndexes', 'LocalSecondaryIndexes'].includes(pathOf(p)[3]) && onlyInFile(p, value, desired[p] ?? [], undefined).length > 0)
      .map(([p]) => resourceOf(p)),
  );
  const isTableKey = (path: string[]) => path.length === 4 && path[0] === 'Resources' && TABLE_KEYS.includes(path[3]);
  /** An index can't be added to a table that keeps attributes without its keys. */
  const attributesStay = (id: string) => {
    const p = pointerOf(['Resources', id, 'Properties', 'AttributeDefinitions']);
    const now = getAt(current, pathOf(p));
    return now !== undefined && !same(pathOf(p), now, desired[p]) && !covers(named(options.acceptDiagram), p) && (ownIndexes.has(id) || !accepted(p));
  };

  const base: Record<string, unknown> = {};
  for (const [p, value] of Object.entries(recorded)) {
    // A shape that is no longer drawn takes its resource with it, as always.
    if (isGone(p) || same(pathOf(p), getAt(current, pathOf(p)), value)) base[p] = value;
  }
  const missing = new Set<string>();
  const notAdded: HandEdit[] = [];
  for (const [p, value] of Object.entries(desired)) {
    const path = pathOf(p);
    if (settled(p)) {
      base[p] = value;
      continue;
    }
    if (getAt(current, path) !== undefined) {
      if (!(p in base) && same(path, getAt(current, path), value)) base[p] = value;
      continue;
    }
    if (path[0] === 'Resources' && otherType.has(path[1])) {
      if (!accepted(typeOf(path[1]))) base[p] = value;
      continue;
    }
    if (isTableKey(path) && attributesStay(path[1])) {
      base[p] = value;
      notAdded.push({ file, path: p, change: 'removed' });
      continue;
    }
    let depth = 1;
    while (depth < path.length && getAt(current, path.slice(0, depth)) !== undefined) depth++;
    missing.add(pointerOf(path.slice(0, depth)));
  }

  const edits = findHandEdits(file, base, current, desired).filter((e) => !gone.has(resourceOf(e.path)) && !otherType.has(resourceOf(e.path) ?? '') && !(options.shown ?? []).some((p) => covers([p], e.path)));
  const levels = new Set(Object.keys(desired).flatMap((p) => pathOf(p).map((_, i, path) => pointerOf(path.slice(0, i + 1)))));
  // An empty map only says that the map exists, not what is in it.
  const isValue = (pointer: string) => pointer in desired && !(isPlainObject(desired[pointer]) && Object.keys(desired[pointer]).length === 0);
  const inDiagram = (pointer: string) => levels.has(pointer) || pathOf(pointer).some((_, i, path) => isValue(pointerOf(path.slice(0, i + 1))));
  const result: OldTemplate = { base, open: [], kept: [], missing: [...missing].sort() };
  for (const id of [...otherType].filter((x) => !settled(typeOf(x))).sort()) {
    const all = values.filter(([p]) => p.startsWith(`${pointerOf(['Resources', id])}/`));
    const take = accepted(typeOf(id));
    if (take) for (const [p, value] of all) base[p] = value;
    else for (const [p] of all) if (p in desired) base[p] = desired[p];
    if (!take && !covers(options.keepMine, typeOf(id))) result.open.push({ file, path: typeOf(id), change: 'changed' });
  }
  for (const e of edits) {
    const below = values.filter(([p]) => (p === e.path || p.startsWith(`${e.path}/`)) && !isSettled(p));
    if (below.length === 0 && options.settled !== undefined && getAt(current, pathOf(e.path)) !== undefined) continue;
    const change: HandEdit = { ...e, change: below.some(([p]) => inDiagram(p)) ? 'changed' : 'added' };
    let stays = false;
    for (const [p, value] of below) {
      const mine = covers(named(options.keepMine), p);
      const path = pathOf(p);
      const extra = onlyInFile(p, value, desired[p], options.written);
      if (covers(named(options.acceptDiagram), p)) base[p] = isSetList(path) && !Array.isArray(value) ? [value] : value;
      else if (!mine && inDiagram(p) && covers(options.acceptDiagram, p) && !(isTableKey(path) && ownIndexes.has(path[1])) && (extra.length === 0 || isSetList(path) || keyedBy(path) !== undefined)) {
        // What only the file has goes when it is named, not with everything else.
        base[p] = extra.length === 0 ? value : Array.isArray(value) ? value.filter((x) => !extra.includes(x)) : [];
        if (extra.length > 0) stays = true;
      } else {
        if (p in desired) base[p] = desired[p];
        if (!mine) stays = true;
      }
    }
    if (below.some(([p]) => !covers(options.keepMine, p) && !covers(options.acceptDiagram, p))) result.open.push(change);
    else if (stays && !covers(options.keepMine, e.path)) result.kept.push(change);
  }
  result.kept.push(...notAdded);
  const byPath = (a: HandEdit, b: HandEdit) => (a.path < b.path ? -1 : 1);
  result.open.sort(byPath);
  return result;
}
