import { deepEqual, isPlainObject } from '../util.js';

export type Template = Record<string, unknown>;

/** True for `{ Ref: x }`, `{ 'Fn::Sub': x }` and the other CloudFormation functions, which are single values. */
export function isIntrinsic(v: unknown): boolean {
  if (!isPlainObject(v)) return false;
  const keys = Object.keys(v);
  return keys.length === 1 && (keys[0] === 'Ref' || keys[0] === 'Condition' || keys[0].startsWith('Fn::'));
}

/**
 * Collects the template aws-viz wants, and which resource each part belongs to.
 * Emitters call this; they never write YAML themselves.
 */
export class TemplateBuilder {
  readonly template: Template = {};
  /** Logical ID in the template → Resource.id in the model. */
  readonly owners: Record<string, string> = Object.create(null) as Record<string, string>;
  /** Logical IDs that two different resources, or two arrows of one, were written under: [logical ID, Resource.id of the first, of the second]. */
  readonly clashes: Array<[string, string | undefined, string | undefined]> = [];

  /** Deep-merges `value` into the template at `path`. */
  merge(path: string[], value: unknown): void {
    let node: Record<string, unknown> = this.template;
    for (let i = 0; i < path.length - 1; i++) {
      if (!Object.hasOwn(node, path[i]) || !isPlainObject(node[path[i]])) node[path[i]] = {};
      node = node[path[i]] as Record<string, unknown>;
    }
    const key = path[path.length - 1];
    if (path.length === 2 && path[0] === 'Resources') {
      const [old, now] = [node[key], value].map((v) => (isPlainObject(v) ? v['Type'] : undefined));
      if (old !== undefined && now !== undefined && old !== now) this.clash(key, undefined);
    }
    node[key] = mergeValues(node[key], value);
  }

  /** Adds or extends a resource, and records which model resource owns it. */
  resource(ownerId: string, logicalId: string, body: Record<string, unknown>): void {
    // Parts of one resource add up. Two parts that disagree are two resources with one name.
    if (this.has(logicalId) && (this.owners[logicalId] !== ownerId || disagree(this.get(['Resources', logicalId]), body))) this.clash(logicalId, ownerId);
    this.owners[logicalId] ??= ownerId;
    this.merge(['Resources', logicalId], body);
  }

  private clash(logicalId: string, ownerId: string | undefined): void {
    if (!this.clashes.some((c) => c[0] === logicalId)) this.clashes.push([logicalId, this.owners[logicalId], ownerId]);
  }

  /** Appends to a list unless an equal item is already there. */
  push(path: string[], item: unknown): void {
    let node: Record<string, unknown> = this.template;
    for (let i = 0; i < path.length - 1; i++) {
      if (!Object.hasOwn(node, path[i]) || !isPlainObject(node[path[i]])) node[path[i]] = {};
      node = node[path[i]] as Record<string, unknown>;
    }
    const key = path[path.length - 1];
    const list = Array.isArray(node[key]) ? (node[key] as unknown[]) : (node[key] = []);
    if (!(list as unknown[]).some((x) => deepEqual(x, item))) (list as unknown[]).push(item);
  }

  get(path: string[]): unknown {
    let node: unknown = this.template;
    for (const p of path) {
      if (!isPlainObject(node) || !Object.hasOwn(node, p)) return undefined;
      node = node[p];
    }
    return node;
  }

  has(logicalId: string): boolean {
    return this.get(['Resources', logicalId]) !== undefined;
  }
}

/** True when `b` has another value than `a` in a place where both have one. */
function disagree(a: unknown, b: unknown): boolean {
  if (isPlainObject(a) && isPlainObject(b) && !isIntrinsic(a) && !isIntrinsic(b)) return Object.keys(b).some((k) => k in a && disagree(a[k], b[k]));
  return !deepEqual(a, b);
}

function mergeValues(a: unknown, b: unknown): unknown {
  if (isPlainObject(a) && isPlainObject(b) && !isIntrinsic(a) && !isIntrinsic(b)) {
    const out: Record<string, unknown> = { ...a };
    for (const [k, v] of Object.entries(b)) out[k] = k in out ? mergeValues(out[k], v) : v;
    return out;
  }
  return b;
}
