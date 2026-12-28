import { isPlainObject, isReservedName, nearest } from './util.js';

/**
 * A small schema language for settings on shapes and options on arrows.
 * It is data, not code, so the config schema, the docs and the validator are all generated from it.
 */
export type SettingSpec =
  | { type: 'string'; pattern?: string; enum?: string[]; default?: string; doc: string; example?: string }
  | { type: 'number'; min?: number; max?: number; integer?: boolean; default?: number; doc: string; example?: string }
  | { type: 'boolean'; default?: boolean; doc: string; example?: string }
  /** A length of time: `90`, `90s`, `5m`, `2h`, `14d`. Stored in seconds. */
  | { type: 'duration'; min?: number; max?: number; default?: number; doc: string; example?: string }
  /** `true`, `false`, or the name of another resource. */
  | { type: 'booleanOrName'; default?: boolean | string; doc: string; example?: string }
  /** A group written as `prefix.key=value`, for example `env.LOG_LEVEL=debug`. */
  | { type: 'map'; doc: string; example?: string };

export type SettingsSchema = Record<string, SettingSpec>;

export interface SettingProblem {
  key: string;
  message: string;
  hint?: string;
}

const UNITS: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400, w: 604800 };

export function parseDuration(text: string): number | undefined {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(s|sec|secs|seconds?|m|min|mins|minutes?|h|hours?|d|days?|w|weeks?)?\s*$/i.exec(text);
  if (!m) return undefined;
  const unit = (m[2] ?? 's')[0].toLowerCase();
  return Math.round(Number(m[1]) * UNITS[unit]);
}

function parseBoolean(text: string): boolean | undefined {
  const t = text.trim().toLowerCase();
  if (['true', 'yes', 'on', '1'].includes(t)) return true;
  if (['false', 'no', 'off', '0'].includes(t)) return false;
  return undefined;
}

function coerce(spec: SettingSpec, raw: unknown): { value?: unknown; error?: string } {
  const text = typeof raw === 'string' ? raw.trim() : raw;
  switch (spec.type) {
    case 'string': {
      if (typeof text !== 'string' && typeof text !== 'number') return { error: 'must be text' };
      const s = String(text);
      if (spec.enum && !spec.enum.includes(s)) {
        const guess = nearest(s, spec.enum);
        return { error: `must be one of ${spec.enum.join(', ')}${guess ? ` (did you mean '${guess}'?)` : ''}` };
      }
      if (spec.pattern && !new RegExp(spec.pattern).test(s)) return { error: `must match ${spec.pattern}` };
      return { value: s };
    }
    case 'number': {
      const n = typeof text === 'number' ? text : typeof text === 'string' && text !== '' ? Number(text) : NaN;
      if (!Number.isFinite(n)) return { error: 'must be a number' };
      if (spec.integer && !Number.isInteger(n)) return { error: 'must be a whole number' };
      if (spec.min !== undefined && n < spec.min) return { error: `must be at least ${spec.min}` };
      if (spec.max !== undefined && n > spec.max) return { error: `must be at most ${spec.max}` };
      return { value: n };
    }
    case 'boolean': {
      const b = typeof text === 'boolean' ? text : typeof text === 'string' ? parseBoolean(text) : undefined;
      return b === undefined ? { error: 'must be true or false' } : { value: b };
    }
    case 'duration': {
      const n = typeof text === 'number' ? text : typeof text === 'string' ? parseDuration(text) : undefined;
      if (n === undefined) return { error: 'must be a length of time such as 90, 5m or 14d' };
      if (spec.min !== undefined && n < spec.min) return { error: `must be at least ${spec.min} seconds` };
      if (spec.max !== undefined && n > spec.max) return { error: `must be at most ${spec.max} seconds` };
      return { value: n };
    }
    case 'booleanOrName': {
      if (typeof text === 'boolean') return { value: text };
      if (typeof text !== 'string' || text === '') return { error: 'must be true, false or a resource name' };
      const b = parseBoolean(text);
      return { value: b === undefined ? text : b };
    }
    case 'map':
      return { value: raw };
  }
}

/**
 * Checks raw `key=value` settings against a schema. Keys of `map` settings are written `prefix.key`.
 * Returns the typed values and a list of problems; never throws.
 */
export function validateSettings(
  schema: SettingsSchema,
  raw: Record<string, unknown>,
): { values: Record<string, unknown>; problems: SettingProblem[] } {
  const values: Record<string, unknown> = {};
  const problems: SettingProblem[] = [];
  for (const key of Object.keys(raw).sort()) {
    if (isReservedName(key)) {
      problems.push({ key, message: `'${key}' can't be used as a name.` });
      continue;
    }
    const dot = key.indexOf('.');
    const prefix = dot > 0 ? key.slice(0, dot) : undefined;
    if (prefix !== undefined && Object.hasOwn(schema, prefix) && schema[prefix].type === 'map') {
      const group = (values[prefix] as Record<string, unknown> | undefined) ?? {};
      group[key.slice(dot + 1)] = raw[key];
      values[prefix] = group;
      continue;
    }
    const spec = Object.hasOwn(schema, key) ? schema[key] : undefined;
    if (!spec) {
      const guess = nearest(key, Object.keys(schema));
      problems.push({
        key,
        message: `'${key}' is not a setting here.`,
        hint: guess ? `Did you mean '${guess}'?` : `Settings available: ${Object.keys(schema).sort().join(', ') || 'none'}.`,
      });
      continue;
    }
    if (spec.type === 'map') {
      if (typeof raw[key] === 'object' && raw[key] !== null) values[key] = raw[key];
      else problems.push({ key, message: `'${key}' needs a name: write ${key}.name=value.` });
      continue;
    }
    const result = coerce(spec, raw[key]);
    if (result.error) problems.push({ key, message: `'${key}' ${result.error}.` });
    else values[key] = result.value;
  }
  return { values, problems };
}

/** `{ env: { A: 1 } }` becomes `{ 'env.A': 1 }`, the way settings are written on shapes. */
export function flattenSettings(values: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(values)) {
    if (isPlainObject(v)) for (const [k2, v2] of Object.entries(v)) out[`${k}.${k2}`] = v2;
    else out[k] = v;
  }
  return out;
}

export function settingDefaults(schema: SettingsSchema): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, spec] of Object.entries(schema)) {
    if (spec.type !== 'map' && spec.default !== undefined) out[key] = spec.default;
  }
  return out;
}

/** JSON Schema for one settings object, used to build the published config schema. */
export function settingsToJsonSchema(schema: SettingsSchema): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  for (const [key, spec] of Object.entries(schema)) {
    switch (spec.type) {
      case 'string':
        properties[key] = { type: 'string', description: spec.doc, ...(spec.enum ? { enum: spec.enum } : {}) };
        break;
      case 'number':
        properties[key] = {
          type: spec.integer ? 'integer' : 'number',
          description: spec.doc,
          ...(spec.min !== undefined ? { minimum: spec.min } : {}),
          ...(spec.max !== undefined ? { maximum: spec.max } : {}),
        };
        break;
      case 'boolean':
        properties[key] = { type: 'boolean', description: spec.doc };
        break;
      case 'duration':
        properties[key] = { type: ['integer', 'string'], description: `${spec.doc} A number of seconds, or text such as "5m".` };
        break;
      case 'booleanOrName':
        properties[key] = { type: ['boolean', 'string'], description: spec.doc };
        break;
      case 'map':
        properties[key] = { type: 'object', description: spec.doc, additionalProperties: true };
        break;
    }
  }
  return { type: 'object', properties, additionalProperties: false };
}
