import { Config } from './config.js';
import { Diagnostics } from './diagnostics.js';
import { isIntrinsic, Template } from './emit/template.js';
import { flattenTemplate, keyedBy } from './merge.js';
import { deepEqual, isPlainObject, pathOf, setAt } from './util.js';

/** The config as it applies in one environment: its defaults are laid over the common ones. */
export function configFor(config: Config, environment: string | undefined): Config {
  const env = environment ? config.environments[environment] : undefined;
  if (!env) return config;
  const defaults: Record<string, Record<string, unknown>> = { ...config.defaults };
  for (const [kind, values] of Object.entries(env.defaults ?? {})) {
    const merged: Record<string, unknown> = { ...(defaults[kind] ?? {}) };
    // One key of a map, such as one variable, leaves the others as they are.
    for (const [k, v] of Object.entries(values)) merged[k] = isPlainObject(v) && isPlainObject(merged[k]) ? { ...merged[k], ...v } : v;
    defaults[kind] = merged;
  }
  return { ...config, defaults };
}

const isScalar = (v: unknown) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';

/** The tags of a resource, each with its value in every environment. Undefined if it is no such list, or if they have different tags. */
function everyItem(pointer: string, list: unknown, lists: unknown[]): Array<{ item: Record<string, unknown>; others: unknown[] }> | undefined {
  if (keyedBy(pathOf(pointer)) !== 'Key' || !Array.isArray(list) || !lists.every((l): l is unknown[] => Array.isArray(l) && l.length === list.length)) return undefined;
  const out = list.map((item: unknown) => ({ item, others: lists.map((l) => (isPlainObject(item) ? l.find((x) => isPlainObject(x) && x['Key'] === item['Key']) : undefined)).map((x) => (isPlainObject(x) ? x['Value'] : undefined)) }));
  return out.every((x): x is { item: Record<string, unknown>; others: unknown[] } => isPlainObject(x.item) && [x.item['Value'], ...x.others].every((v) => isScalar(v) || deepEqual(v, (x.item as Record<string, unknown>)['Value']))) ? out : undefined;
}

/**
 * Turns values that differ by environment into one template: each becomes a lookup in a `Mappings`
 * table keyed by the `EnvironmentName` parameter, so the same template deploys to every environment.
 */
export function applyEnvironments(base: Template, perEnvironment: Record<string, Template>, diagnostics: Diagnostics): Template {
  const names = Object.keys(perEnvironment);
  if (names.length === 0) return base;
  const flatBase = flattenTemplate(base);
  const flats = Object.fromEntries(names.map((n) => [n, flattenTemplate(perEnvironment[n])]));
  const mappings: Record<string, Record<string, unknown>> = Object.fromEntries(names.map((n) => [n, {}]));
  const used = new Set<string>();
  const pointers = [...new Set([...Object.keys(flatBase), ...names.flatMap((n) => Object.keys(flats[n]))])].sort();
  const describe = (pointer: string) => pathOf(pointer).filter((p) => p !== 'Resources' && p !== 'Properties').join('.');
  /** Puts the values of the environments in the table, and returns what looks them up. */
  const lookup = (path: string[], values: unknown[]) => {
    let key = path.filter((p) => p !== 'Resources' && p !== 'Properties').join('').replace(/[^A-Za-z0-9]/g, '');
    for (let n = 2; used.has(key); n++) key = `${key.replace(/\d+$/, '')}${n}`;
    used.add(key);
    names.forEach((n, i) => (mappings[n][key] = values[i]));
    return { 'Fn::FindInMap': ['Environments', { Ref: 'EnvironmentName' }, key] };
  };
  for (const pointer of pointers) {
    const values = names.map((n) => flats[n][pointer]);
    if (values.every((v) => deepEqual(v, flatBase[pointer]))) continue;
    const list = everyItem(pointer, flatBase[pointer], values);
    if (list) {
      setAt(base, pathOf(pointer), list.map(({ item, others }) => (others.every((o) => deepEqual(o, item['Value'])) ? item : { ...item, Value: lookup([...pathOf(pointer), String(item['Key'])], others) })));
      continue;
    }
    const everywhere = pointer in flatBase && names.every((n) => pointer in flats[n]);
    if (!everywhere || ![flatBase[pointer], ...values].every(isScalar)) {
      diagnostics.add({
        code: 'AVZ214',
        file: 'aws-viz.config.json',
        message: `'${describe(pointer)}' can't differ by environment: only single values that exist in every environment can.`,
        hint:
          keyedBy(pathOf(pointer))
            ? 'A tag can have another value in each environment, but every environment must have it: also give it a value on the shape.'
            : pointer in flatBase
            ? 'Environments can change numbers and text such as memory, timeout and capacity. They cannot add or remove resources, permissions or lists.'
            : 'If it is a setting, also give it a value on the shape, for the environments that do not change it. Environments cannot add or remove resources, permissions or lists.',
      });
      continue;
    }
    setAt(base, pathOf(pointer), lookup(pathOf(pointer), values));
  }
  if (used.size > 0) base['Mappings'] = { ...((base['Mappings'] as Record<string, unknown>) ?? {}), Environments: mappings };
  // The parameter can only be one of the configured environments, whether or not anything differs.
  const parameter = (base['Parameters'] as Record<string, Record<string, unknown>> | undefined)?.['EnvironmentName'];
  if (parameter && !isIntrinsic(parameter)) {
    parameter['AllowedValues'] = names;
    parameter['Default'] = names[0];
  }
  return base;
}
