import { Diagnostics } from './diagnostics.js';
import { isPlainObject, stableStringify } from './util.js';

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

export type LockFileEntry = { owner: 'user'; scaffoldHash: string } | { owner: 'aws-viz'; hash: string };

export interface LockFile {
  lockVersion: 1;
  diagrams: string[];
  project: { build: 'esbuild' | 'webpack' };
  resources: Record<string, LockResource>;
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
      const shapes: LockShape[] = [];
      for (const s of Array.isArray(value['shapes']) ? value['shapes'] : []) {
        if (isPlainObject(s) && typeof s['file'] === 'string' && typeof s['page'] === 'string' && typeof s['cell'] === 'string') {
          shapes.push({ file: s['file'], page: s['page'], cell: s['cell'] });
        }
      }
      lock.resources[id] = {
        kind: value['kind'],
        label: typeof value['label'] === 'string' ? value['label'] : value['logicalId'],
        logicalId: value['logicalId'],
        ...(typeof value['handlerDir'] === 'string' ? { handlerDir: value['handlerDir'] } : {}),
        shapes,
        generated: isPlainObject(value['generated']) ? value['generated'] : {},
      };
    }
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

const recorded = new WeakMap<object, Record<string, unknown>>();

/** Keeps what the lock file recorded at hand for the emitters of `model`, so that a name already in use stays as it is. */
export function rememberRecorded(model: object, lock: LockFile): void {
  recorded.set(model, Object.assign(allGenerated(lock), ...Object.values(lock.stacks ?? {})));
}

/** The value written at a JSON pointer in the last run, in the main template or a nested one. */
export function recordedValue(model: object, pointer: string): unknown {
  return recorded.get(model)?.[pointer];
}

/** Every template value recorded in the lock, in one map. */
export function allGenerated(lock: LockFile | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!lock) return out;
  Object.assign(out, lock.shared.generated);
  for (const r of Object.values(lock.resources)) Object.assign(out, r.generated);
  return out;
}
