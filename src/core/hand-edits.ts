import { flattenTemplate, isSetList, sameValue } from './merge.js';
import { covers } from './moves.js';
import { deepEqual, getAt, isPlainObject, pathOf, pointerOf } from './util.js';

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

/**
 * Compares a template that other targets left alone with the diagram. `recorded` is what the last run of such a
 * target worked out: it was never written to this file. A value that is neither that nor what the diagram asks for
 * now is from an earlier run or a hand edit, which nothing can tell apart, so someone has to decide.
 */
export function readOldTemplate(file: string, recorded: Record<string, unknown>, current: unknown, desired: Record<string, unknown>, decided: { acceptDiagram?: string[] | undefined; keepMine?: string[] | undefined }): OldTemplate {
  const resourceOf = (pointer: string) => (pathOf(pointer)[0] === 'Resources' ? pathOf(pointer)[1] : undefined);
  const wanted = new Set(Object.keys(desired).map(resourceOf));
  const isGone = (pointer: string) => resourceOf(pointer) !== undefined && !wanted.has(resourceOf(pointer));
  const gone = new Set(Object.keys(recorded).filter(isGone).map(resourceOf));

  const base: Record<string, unknown> = {};
  for (const [p, value] of Object.entries(recorded)) {
    // A shape that is no longer drawn takes its resource with it, as always.
    if (isGone(p) || same(pathOf(p), getAt(current, pathOf(p)), value)) base[p] = value;
  }
  const missing = new Set<string>();
  for (const [p, value] of Object.entries(desired)) {
    const path = pathOf(p);
    if (getAt(current, path) !== undefined) {
      if (!(p in base) && same(path, getAt(current, path), value)) base[p] = value;
      continue;
    }
    let depth = 1;
    while (depth < path.length && getAt(current, path.slice(0, depth)) !== undefined) depth++;
    missing.add(pointerOf(path.slice(0, depth)));
  }

  const edits = findHandEdits(file, base, current, desired).filter((e) => !gone.has(resourceOf(e.path)));
  const levels = new Set(Object.keys(desired).flatMap((p) => pathOf(p).map((_, i, path) => pointerOf(path.slice(0, i + 1)))));
  const inDiagram = (pointer: string) => levels.has(pointer) || pathOf(pointer).some((_, i, path) => pointerOf(path.slice(0, i + 1)) in desired);
  const named = (list: string[] | undefined) => (list ?? []).filter((p) => p !== '*');
  const values = Object.entries(flattenTemplate(current));
  const result: OldTemplate = { base, open: [], kept: [], missing: [...missing].sort() };
  for (const e of edits) {
    const below = values.filter(([p]) => p === e.path || p.startsWith(`${e.path}/`));
    const change: HandEdit = { ...e, change: below.some(([p]) => inDiagram(p)) ? 'changed' : 'added' };
    let stays = false;
    for (const [p, value] of below) {
      const mine = covers(named(decided.keepMine), p);
      // What only the file has goes when it is named, not with everything else.
      if (covers(named(decided.acceptDiagram), p) || (!mine && inDiagram(p) && covers(decided.acceptDiagram, p))) base[p] = value;
      else {
        if (p in desired) base[p] = desired[p];
        if (!mine) stays = true;
      }
    }
    if (below.some(([p]) => !covers(decided.keepMine, p) && !covers(decided.acceptDiagram, p))) result.open.push(change);
    else if (stays && !covers(decided.keepMine, e.path)) result.kept.push(change);
  }
  return result;
}
