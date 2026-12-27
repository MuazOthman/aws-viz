/**
 * The file `runtime.ts` that is written next to the generated contracts: a small interpreter for the
 * checks a contract describes. It is kept here as text, because it is part of the generated project,
 * not of aws-viz. It uses nothing but the language, so the generated project needs no package for it.
 */
export const CONTRACT_RUNTIME = `// Rewritten by aws-viz on every run. Do not edit.
// Checks values against the contracts in this folder. It needs no package.

export type Schema =
  | { k: 'any' }
  | { k: 'never' }
  | { k: 'type'; t: 'string' | 'number' | 'integer' | 'boolean' | 'null'; min?: number; max?: number; xmin?: number; xmax?: number; minLen?: number; maxLen?: number }
  | { k: 'enum'; values: unknown[] }
  | { k: 'array'; items?: Schema; prefix?: Schema[]; minItems?: number; maxItems?: number }
  | { k: 'object'; props: Array<[name: string, schema: Schema, required: 0 | 1]>; extra: boolean | Schema }
  | { k: 'anyOf' | 'oneOf' | 'allOf'; of: Schema[] }
  | { k: 'ref'; to: string };

export interface Contract {
  root: Schema;
  defs: { [name: string]: Schema };
}

const MAX_DEPTH = 200;
const own = (o: object, key: string): boolean => Object.prototype.hasOwnProperty.call(o, key);
const isObject = (v: unknown): v is { [key: string]: unknown } => typeof v === 'object' && v !== null && !Array.isArray(v);

function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((x, i) => same(x, b[i]));
  if (isObject(a) && isObject(b)) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((k) => own(b, k) && same(a[k], b[k]));
  }
  return false;
}

/** Characters as JSON Schema counts them: an emoji is one, although JavaScript stores it as two. */
const textLength = (text: string): number => Array.from(text).length;

function typeProblem(s: Extract<Schema, { k: 'type' }>, v: unknown): string | undefined {
  switch (s.t) {
    case 'null':
      return v === null ? undefined : 'expected null';
    case 'boolean':
      return typeof v === 'boolean' ? undefined : 'expected true or false';
    case 'string':
      if (typeof v !== 'string') return 'expected text';
      if (s.minLen !== undefined && textLength(v) < s.minLen) return 'expected at least ' + s.minLen + ' characters';
      if (s.maxLen !== undefined && textLength(v) > s.maxLen) return 'expected at most ' + s.maxLen + ' characters';
      return undefined;
    default:
      if (typeof v !== 'number' || !Number.isFinite(v)) return 'expected a number';
      if (s.t === 'integer' && !Number.isInteger(v)) return 'expected a whole number';
      if (s.min !== undefined && v < s.min) return 'expected at least ' + s.min;
      if (s.max !== undefined && v > s.max) return 'expected at most ' + s.max;
      if (s.xmin !== undefined && v <= s.xmin) return 'expected more than ' + s.xmin;
      if (s.xmax !== undefined && v >= s.xmax) return 'expected less than ' + s.xmax;
      return undefined;
  }
}

function visit(c: Contract, s: Schema, v: unknown, path: string, depth: number): string | undefined {
  if (depth > MAX_DEPTH) return path + ': nested too deeply to check';
  switch (s.k) {
    case 'any':
      return undefined;
    case 'never':
      return path + ': no value is allowed here';
    case 'type': {
      const problem = typeProblem(s, v);
      return problem === undefined ? undefined : path + ': ' + problem;
    }
    case 'enum':
      return s.values.some((x) => same(x, v)) ? undefined : path + ': not one of the allowed values';
    case 'array': {
      if (!Array.isArray(v)) return path + ': expected a list';
      if (s.minItems !== undefined && v.length < s.minItems) return path + ': expected at least ' + s.minItems + ' items';
      if (s.maxItems !== undefined && v.length > s.maxItems) return path + ': expected at most ' + s.maxItems + ' items';
      const prefix = s.prefix ?? [];
      for (let i = 0; i < v.length; i++) {
        const item = i < prefix.length ? prefix[i] : s.items;
        if (item === undefined) continue;
        const problem = visit(c, item, v[i], path + '[' + i + ']', depth + 1);
        if (problem !== undefined) return problem;
      }
      return undefined;
    }
    case 'object': {
      if (!isObject(v)) return path + ': expected an object';
      const known = new Set<string>();
      for (const [name, schema, required] of s.props) {
        known.add(name);
        if (!own(v, name) || v[name] === undefined) {
          if (required) return path + '.' + name + ': is required';
          continue;
        }
        const problem = visit(c, schema, v[name], path + '.' + name, depth + 1);
        if (problem !== undefined) return problem;
      }
      if (s.extra === true) return undefined;
      for (const key of Object.keys(v)) {
        if (known.has(key)) continue;
        if (s.extra === false) return path + '.' + key + ': is not allowed';
        const problem = visit(c, s.extra, v[key], path + '.' + key, depth + 1);
        if (problem !== undefined) return problem;
      }
      return undefined;
    }
    case 'allOf':
      for (const part of s.of) {
        const problem = visit(c, part, v, path, depth + 1);
        if (problem !== undefined) return problem;
      }
      return undefined;
    case 'anyOf':
    case 'oneOf': {
      let matches = 0;
      let first: string | undefined;
      for (const part of s.of) {
        const problem = visit(c, part, v, path, depth + 1);
        if (problem === undefined) matches++;
        else first = first ?? problem;
        if (matches > 0 && s.k === 'anyOf') return undefined;
      }
      if (matches === 1) return undefined;
      if (matches > 1) return path + ': matches ' + matches + ' alternatives, and exactly one is allowed';
      return path + ': matches none of the ' + s.of.length + ' alternatives' + (first !== undefined ? ' (the first: ' + first + ')' : '');
    }
    case 'ref': {
      const target = s.to === '' ? c.root : own(c.defs, s.to) ? c.defs[s.to] : undefined;
      if (target === undefined) return path + ': the contract refers to a definition it does not have';
      return visit(c, target, v, path, depth + 1);
    }
  }
}

/** Describes the first way in which the value does not fit the contract, or returns undefined if it fits. */
export function check(contract: Contract, value: unknown): string | undefined {
  return visit(contract, contract.root, value, '$', 0);
}
`;
