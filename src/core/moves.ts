import { isMap, visit } from 'yaml';
import type { Node } from 'yaml';
import { mergeTemplate, MergeOptions, MergeResult } from './merge.js';
import { Conflict, ValueChange } from './model.js';
import { deepEqual, getAt, isPlainObject, pathOf, pointerOf } from './util.js';
import type { YamlDoc } from './yaml/cfn.js';
import { applyEditToValue } from './yaml/edit.js';

/** Resources that change template file, or name, with what someone added to them by hand. */

/** True if one of the pointers (or prefixes) in `list` covers `pointer`. `*` covers all. */
export function covers(list: string[] | undefined, pointer: string): boolean {
  return (list ?? []).some((p) => p === '*' || pointer === p || pointer.startsWith(p.endsWith('/') ? p : `${p}/`));
}

/** Logical ID → its values, by JSON pointer, renamed to `as`. */
function valuesOf(values: Record<string, unknown>, name: string, as = name): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [pointer, value] of Object.entries(values)) {
    const path = pathOf(pointer);
    if (path[0] === 'Resources' && path[1] === name) out[pointerOf(['Resources', as, ...path.slice(2)])] = value;
  }
  return out;
}

export interface MovedResource {
  /** The resource as it should be in its new place. */
  value: unknown;
  /** True if `value` has something in it that aws-viz would not write. */
  edited: boolean;
  changes: ValueChange[];
  conflicts: Conflict[];
  notes: MergeResult['notes'];
}

/** Merges a resource as it is in its old place with what is wanted in the new one. Undefined if it is not in the old place. */
export function moveResource(
  options: { from: string; to: string; recorded: Record<string, unknown>; current: unknown } & Pick<MergeOptions, 'desired' | 'file' | 'acceptDiagram' | 'keepMine'>,
): MovedResource | undefined {
  const { from, to, recorded, current, file, acceptDiagram, keepMine } = options;
  const source = getAt(current, ['Resources', from]);
  if (!isPlainObject(source)) return undefined;
  const base = valuesOf(recorded, from, to);
  // One that aws-viz never wrote only has the same name.
  if (Object.keys(base).length === 0) return undefined;
  const desired = valuesOf(options.desired, to);
  const start: unknown = { Resources: { [to]: source } };
  const merge = mergeTemplate({ base, current: start, desired, file, ...(acceptDiagram ? { acceptDiagram } : {}), ...(keepMine ? { keepMine } : {}) });
  const at = ['Resources', to];
  const value = getAt(merge.edits.reduce(applyEditToValue, start), at);
  const fresh = getAt(Object.entries(desired).reduce((v, [p, x]) => applyEditToValue(v, { op: 'set', path: pathOf(p), value: x }), {} as unknown), at);
  return { value, edited: !deepEqual(value, fresh), changes: merge.changes, conflicts: merge.conflicts, notes: merge.notes };
}

/** True if there is a comment in the resource. */
export function hasComments(doc: YamlDoc, name: string): boolean {
  const resources = doc.get('Resources', true) as unknown;
  if (!isMap(resources)) return false;
  const node = resources.get(name, true) as Node | undefined;
  if (!node) return false;
  let found = false;
  visit(node, {
    Node(_key, n) {
      if (n.comment || n.commentBefore) {
        found = true;
        return visit.BREAK;
      }
      return undefined;
    },
  });
  return found;
}

/** Every name a template can refer to. */
export function namesIn(template: unknown): Set<string> {
  const out = new Set<string>();
  for (const section of ['Resources', 'Parameters', 'Conditions', 'Mappings']) {
    const entries = getAt(template, [section]);
    if (isPlainObject(entries)) for (const name of Object.keys(entries)) out.add(name);
  }
  return out;
}

/** The names a value refers to: resources, parameters, conditions and mappings. */
export function referencesOf(value: unknown): Set<string> {
  const out = new Set<string>();
  const add = (name: unknown) => {
    if (typeof name === 'string' && name !== '' && !name.startsWith('AWS::')) out.add(name);
  };
  const sub = (text: unknown, own: string[]) => {
    if (typeof text !== 'string') return;
    for (const m of text.matchAll(/\$\{([A-Za-z0-9:]+)(?:\.[A-Za-z0-9.]+)?\}/g)) if (!own.includes(m[1])) add(m[1]);
  };
  const walk = (node: unknown) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!isPlainObject(node)) return;
    for (const [key, v] of Object.entries(node)) {
      if (key === 'Ref' || (key === 'Condition' && typeof v === 'string')) add(v);
      else if (key === 'DependsOn') ([] as unknown[]).concat(v).forEach(add);
      else if (key === 'Fn::GetAtt') add(Array.isArray(v) ? v[0] : String(v).split('.')[0]);
      else if (key === 'Fn::Sub') {
        if (Array.isArray(v)) sub(v[0], isPlainObject(v[1]) ? Object.keys(v[1]) : []);
        else sub(v, []);
      } else if ((key === 'Fn::If' || key === 'Fn::FindInMap') && Array.isArray(v)) add(v[0]);
      walk(v);
    }
  };
  walk(value);
  return out;
}
