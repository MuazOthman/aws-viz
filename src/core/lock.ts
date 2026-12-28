import { Diagnostics } from './diagnostics.js';
import { isPlainObject, normalisePath, pathOf, stableStringify } from './util.js';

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
  project: {
    build: 'esbuild' | 'webpack';
    /** The target of the last run, if it writes files of its own instead of editing the SAM template. */
    target?: string;
    /** How the CDK app describes the HTTP API. Changing it would give a deployed API a new address. */
    httpApi?: 'routes' | 'openapi';
  };
  resources: Record<string, LockResource>;
  /** Missing if there are no such boxes, and in files written before boxes were recorded. */
  containers?: Record<string, LockContainer>;
  /** Template values that belong to no single resource: globals, parameters, outputs. */
  shared: { generated: Record<string, unknown> };
  /** Values written to the templates of nested stacks, by file and then by JSON pointer. */
  stacks?: Record<string, Record<string, unknown>>;
  files: Record<string, LockFileEntry>;
  /** Values that were in the template when it was taken over and were kept: pointer → hash. They are not hand edits. */
  kept?: Record<string, string>;
  /** Only while a target without a template of its own is used: hashes of the list items, such as policies, that aws-viz wrote to the SAM template, by pointer. */
  written?: Record<string, string[]>;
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
      // Older versions stored a path as it was typed.
      shapes.push({ file: normalisePath(s['file']), page: s['page'], cell: s['cell'] });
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
  if (Array.isArray(raw['diagrams'])) lock.diagrams = raw['diagrams'].filter((d): d is string => typeof d === 'string').map(normalisePath);
  if (isPlainObject(raw['project']) && raw['project']['build'] === 'webpack') lock.project.build = 'webpack';
  if (isPlainObject(raw['project']) && typeof raw['project']['target'] === 'string') lock.project.target = raw['project']['target'];
  const httpApi = isPlainObject(raw['project']) ? raw['project']['httpApi'] : undefined;
  if (httpApi === 'routes' || httpApi === 'openapi') lock.project.httpApi = httpApi;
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
  if (isPlainObject(raw['kept'])) {
    const kept = Object.entries(raw['kept']).filter((e): e is [string, string] => typeof e[1] === 'string');
    if (kept.length > 0) lock.kept = Object.fromEntries(kept);
  }
  if (isPlainObject(raw['written'])) {
    const written = Object.entries(raw['written']).filter((e): e is [string, string[]] => Array.isArray(e[1]) && e[1].every((x) => typeof x === 'string'));
    if (written.length > 0) lock.written = Object.fromEntries(written);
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

/** Every diagram that something in the lock file comes from, whether or not the last run read it. */
export function recordedDiagrams(lock: LockFile): string[] {
  return [...new Set([...lock.diagrams, ...Object.values(lock.resources).flatMap((r) => r.shapes.map((s) => s.file))])].sort();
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

const recorded = new WeakMap<object, Record<string, unknown>>();

/** Keeps what the lock file recorded at hand for the emitters of `model`, so that a name already in use stays as it is. */
export function rememberRecorded(model: object, lock: LockFile): void {
  recorded.set(model, Object.assign(allGenerated(lock), ...Object.values(lock.stacks ?? {})));
}

/** The same without a lock file: what the templates have now, by JSON pointer. */
export function rememberExisting(model: object, values: Record<string, unknown>): void {
  recorded.set(model, values);
}

/** Lets a model that is made from another one use the same recorded values. */
export function shareRecorded(from: object, to: object): void {
  const values = recorded.get(from);
  if (values) recorded.set(to, values);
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

/** What can still be read of a lock file that is being rebuilt: the file, or both sides of a merge conflict. */
export function salvageLock(text: string | undefined): LockFile[] {
  if (text === undefined) return [];
  const whole = parseLock(text);
  if (whole) return [whole];
  const sides: [string[], string[]] = [[], []];
  let part: 'both' | 'ours' | 'base' | 'theirs' = 'both';
  for (const line of text.split(/\r?\n/)) {
    if (/^<{7}( |$)/.test(line)) part = 'ours';
    else if (/^\|{7}( |$)/.test(line) && part === 'ours') part = 'base';
    else if (/^={7}$/.test(line) && part !== 'both') part = 'theirs';
    else if (/^>{7}( |$)/.test(line)) part = 'both';
    else {
      if (part === 'both' || part === 'ours') sides[0].push(line);
      if (part === 'both' || part === 'theirs') sides[1].push(line);
    }
  }
  return sides.map((lines) => parseLock(lines.join('\n'))).filter((l) => l !== undefined);
}

/**
 * Which shape became which resource, from one or more versions of a lock file, without the values. Where they
 * disagree about a shape, the name that is in the template counts.
 */
export function identities(locks: LockFile[], inTemplate: (logicalId: string) => boolean): LockFile {
  const out = emptyLock();
  for (const lock of locks) {
    for (const [id, r] of Object.entries(lock.resources)) {
      const known = out.resources[id];
      // Two branches can draw the same resource, each with its own entry.
      const twin = Object.values(out.resources).find((x) => x.kind === r.kind && x.logicalId === r.logicalId);
      if (twin) twin.shapes.push(...r.shapes.filter((s) => !twin.shapes.some((t) => t.file === s.file && t.page === s.page && t.cell === s.cell)));
      else if (!known || (!inTemplate(known.logicalId) && inTemplate(r.logicalId))) out.resources[id] = { ...r, shapes: [...r.shapes], generated: {} };
    }
    for (const [id, box] of Object.entries(lock.containers ?? {})) (out.containers ??= {})[id] ??= box;
  }
  return out;
}
