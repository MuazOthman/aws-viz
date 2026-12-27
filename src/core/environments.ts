import { Config } from './config.js';
import { Diagnostics } from './diagnostics.js';
import { isIntrinsic, Template } from './emit/template.js';
import { flattenTemplate } from './merge.js';
import { deepEqual, pathOf, setAt } from './util.js';

/** The config as it applies in one environment: its defaults are laid over the common ones. */
export function configFor(config: Config, environment: string | undefined): Config {
  const env = environment ? config.environments[environment] : undefined;
  if (!env) return config;
  const defaults: Record<string, Record<string, unknown>> = { ...config.defaults };
  for (const [kind, values] of Object.entries(env.defaults ?? {})) defaults[kind] = { ...(defaults[kind] ?? {}), ...values };
  return { ...config, defaults };
}

const isScalar = (v: unknown) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';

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
  for (const pointer of pointers) {
    const values = names.map((n) => flats[n][pointer]);
    if (values.every((v) => deepEqual(v, flatBase[pointer]))) continue;
    const everywhere = pointer in flatBase && names.every((n) => pointer in flats[n]);
    if (!everywhere || ![flatBase[pointer], ...values].every(isScalar)) {
      diagnostics.add({
        code: 'AVZ214',
        file: 'aws-viz.config.json',
        message: `'${describe(pointer)}' can't differ by environment: only single values that exist in every environment can.`,
        hint:
          pointer in flatBase
            ? 'Environments can change numbers and text such as memory, timeout and capacity. They cannot add or remove resources, permissions or lists.'
            : 'If it is a setting, also give it a value on the shape, for the environments that do not change it. Environments cannot add or remove resources, permissions or lists.',
      });
      continue;
    }
    let key = pathOf(pointer).filter((p) => p !== 'Resources' && p !== 'Properties').join('').replace(/[^A-Za-z0-9]/g, '');
    for (let n = 2; used.has(key); n++) key = `${key.replace(/\d+$/, '')}${n}`;
    used.add(key);
    names.forEach((n, i) => (mappings[n][key] = values[i]));
    setAt(base, pathOf(pointer), { 'Fn::FindInMap': ['Environments', { Ref: 'EnvironmentName' }, key] });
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
