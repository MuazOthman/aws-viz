import { flattenTemplate, isSetList } from './merge.js';
import { deepEqual, getAt, pathOf, pointerOf } from './util.js';

/** A value of a template that someone added, changed or removed after aws-viz wrote it. */
export interface HandEdit {
  file: string;
  /** JSON pointer in the template. For something new, the highest level that is new. */
  path: string;
  change: 'added' | 'changed' | 'removed';
}

const same = (path: string[], a: unknown, b: unknown): boolean => {
  if (Array.isArray(a) && Array.isArray(b) && isSetList(path)) return a.length === b.length && a.every((x) => b.some((y) => deepEqual(x, y)));
  return deepEqual(a, b);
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
