import { Diagnostics } from './diagnostics.js';
import { isPlainObject, pathOf, stableStringify } from './util.js';

export interface LockShape {
  file: string;
  page: string;
  cell: string;
}

export interface LockResource {
  kind: string;
  label: string;
  logicalId: string;
  handlerDir?: string;
  shapes: LockShape[];
  /** The last values aws-viz wrote to the template for this resource, by JSON pointer. */
  generated: Record<string, unknown>;
}

/** A box that creates something itself: a VPC, or a nested stack. */
export interface LockContainer {
  kind: string;
  label: string;
  logicalId: string;
  /** For a stack box: the logical ID of the nested stack. */
  stackId?: string;
  shapes: LockShape[];
}

export type LockFileEntry = { owner: 'user'; scaffoldHash: string } | { owner: 'aws-viz'; hash: string };

export interface LockFile {
  lockVersion: 1;
  diagrams: string[];
  project: { build: 'esbuild' | 'webpack' };
  resources: Record<string, LockResource>;
  /** Missing if there are no such boxes, and in files written before boxes were recorded. */
  containers?: Record<string, LockContainer>;
  /** Template values that belong to no single resource: globals, parameters, outputs. */
  shared: { generated: Record<string, unknown> };
  /** Values written to the templates of nested stacks, by file and then by JSON pointer. */
  stacks?: Record<string, Record<string, unknown>>;
  files: Record<string, LockFileEntry>;
}

export const LOCK_FILE_NAME = 'aws-viz.lock.json';

export function emptyLock(): LockFile {
  return { lockVersion: 1, diagrams: [], project: { build: 'esbuild' }, resources: {}, shared: { generated: {} }, files: {} };
}

/** Sorted keys and one value per line, so Git diffs and merges stay readable. */
export function serialiseLock(lock: LockFile): string {
  return stableStringify(lock, 2) + '\n';
}

function readShapes(list: unknown): LockShape[] {
  const shapes: LockShape[] = [];
  for (const s of Array.isArray(list) ? list : []) {
    if (isPlainObject(s) && typeof s['file'] === 'string' && typeof s['page'] === 'string' && typeof s['cell'] === 'string') {
      shapes.push({ file: s['file'], page: s['page'], cell: s['cell'] });
    }
  }
  return shapes;
}

/**
 * Reads a lock file. Older versions are upgraded. A file that can't be used (for example after a bad merge)
 * gives AVZ405 and an undefined result, and `aws-viz lock --repair` rebuilds it.
 */
export function parseLock(text: string | undefined, diagnostics?: Diagnostics): LockFile | undefined {
  if (text === undefined || text.trim() === '') return undefined;
  const bad = (message: string) => {
    diagnostics?.add({
      code: 'AVZ405',
      file: LOCK_FILE_NAME,
      message,
      hint: "Run 'aws-viz lock --repair' to rebuild it from the diagram and the template.",
    });
    return undefined;
  };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return bad(`${LOCK_FILE_NAME} is not valid JSON${/<<<<<<<|>>>>>>>/.test(text) ? ' (it contains merge conflict markers)' : ''}.`);
  }
  if (!isPlainObject(raw)) return bad(`${LOCK_FILE_NAME} must contain a JSON object.`);
  const version = raw['lockVersion'];
  if (typeof version !== 'number' || version < 1) return bad(`${LOCK_FILE_NAME} has no lockVersion.`);
  if (version > 1) return bad(`${LOCK_FILE_NAME} was written by a newer aws-viz (lockVersion ${version}).`);
  const lock = emptyLock();
  if (Array.isArray(raw['diagrams'])) lock.diagrams = raw['diagrams'].filter((d): d is string => typeof d === 'string');
  if (isPlainObject(raw['project']) && raw['project']['build'] === 'webpack') lock.project.build = 'webpack';
  if (isPlainObject(raw['resources'])) {
    for (const [id, value] of Object.entries(raw['resources'])) {
      if (!isPlainObject(value) || typeof value['kind'] !== 'string' || typeof value['logicalId'] !== 'string') {
        return bad(`${LOCK_FILE_NAME}: resource '${id}' is incomplete.`);
      }
      lock.resources[id] = {
        kind: value['kind'],
        label: typeof value['label'] === 'string' ? value['label'] : value['logicalId'],
        logicalId: value['logicalId'],
        ...(typeof value['handlerDir'] === 'string' ? { handlerDir: value['handlerDir'] } : {}),
        shapes: readShapes(value['shapes']),
        generated: isPlainObject(value['generated']) ? value['generated'] : {},
      };
    }
  }
  if (isPlainObject(raw['containers'])) {
    const containers: Record<string, LockContainer> = {};
    for (const [id, value] of Object.entries(raw['containers'])) {
      if (!isPlainObject(value) || typeof value['kind'] !== 'string' || typeof value['logicalId'] !== 'string') {
        return bad(`${LOCK_FILE_NAME}: box '${id}' is incomplete.`);
      }
      containers[id] = {
        kind: value['kind'],
        label: typeof value['label'] === 'string' ? value['label'] : value['logicalId'],
        logicalId: value['logicalId'],
        ...(typeof value['stackId'] === 'string' ? { stackId: value['stackId'] } : {}),
        shapes: readShapes(value['shapes']),
      };
    }
    if (Object.keys(containers).length > 0) lock.containers = containers;
  }
  if (isPlainObject(raw['shared']) && isPlainObject(raw['shared']['generated'])) lock.shared.generated = raw['shared']['generated'];
  if (isPlainObject(raw['stacks'])) {
    const stacks: Record<string, Record<string, unknown>> = {};
    for (const [file, values] of Object.entries(raw['stacks'])) if (isPlainObject(values)) stacks[file] = values;
    if (Object.keys(stacks).length > 0) lock.stacks = stacks;
  }
  if (isPlainObject(raw['files'])) {
    for (const [path, value] of Object.entries(raw['files'])) {
      if (!isPlainObject(value)) continue;
      if (value['owner'] === 'user' && typeof value['scaffoldHash'] === 'string') {
        lock.files[path] = { owner: 'user', scaffoldHash: value['scaffoldHash'] };
      } else if (value['owner'] === 'aws-viz' && typeof value['hash'] === 'string') {
        lock.files[path] = { owner: 'aws-viz', hash: value['hash'] };
      }
    }
  }
  return lock;
}

/** Logical ID → type, for every resource the lock file says is in a template, nested stacks included. */
export function recordedTypes(lock: LockFile | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const values of [allGenerated(lock), ...Object.values(lock?.stacks ?? {})]) {
    for (const [pointer, value] of Object.entries(values)) {
      const path = pathOf(pointer);
      if (path.length === 3 && path[0] === 'Resources' && path[2] === 'Type' && typeof value === 'string') out.set(path[1], value);
    }
  }
  return out;
}

/** Every template value recorded in the lock, in one map. */
export function allGenerated(lock: LockFile | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!lock) return out;
  Object.assign(out, lock.shared.generated);
  for (const r of Object.values(lock.resources)) Object.assign(out, r.generated);
  return out;
}
