/**
 * A small JSON Schema reader. One schema becomes a tree of nodes; the TypeScript type, the run-time check
 * and the Python type are all written from that tree, so they always agree.
 *
 * Covered: type (also as a list, which is how null is allowed), properties, required, items, tuples
 * (prefixItems, or items as a list), enum, const, oneOf, anyOf, allOf, additionalProperties, `$ref` to
 * `#/definitions/...` or `#/$defs/...` or `#`, and the simple limits on numbers, text and lists.
 * Formats are plain text. Every other keyword is left out, and reported, never guessed.
 *
 * A schema is untrusted text. Nothing from it is written as code: names and descriptions only ever
 * appear as quoted property names, as comments with their terminators removed, and inside one string.
 */
import { isPlainObject } from '../util.js';

export type Node =
  | { k: 'any'; doc?: string }
  | { k: 'never'; doc?: string }
  | { k: 'type'; t: 'string' | 'number' | 'integer' | 'boolean' | 'null'; min?: number; max?: number; xmin?: number; xmax?: number; minLen?: number; maxLen?: number; doc?: string }
  | { k: 'enum'; values: unknown[]; doc?: string }
  | { k: 'array'; items?: Node; prefix?: Node[]; minItems?: number; maxItems?: number; doc?: string }
  | { k: 'object'; props: Array<{ name: string; node: Node; required: boolean }>; extra: boolean | Node; open?: boolean; doc?: string }
  | { k: 'anyOf' | 'oneOf' | 'allOf'; of: Node[]; doc?: string }
  | { k: 'ref'; to: string; doc?: string };

export interface SchemaNote {
  severity: 'info' | 'warning';
  /** JSON pointer into the schema. */
  pointer: string;
  message: string;
}

export interface Compiled {
  /** The name of the root type. Definitions are named after it: `OrderPlaced` and `OrderPlacedAddress`. */
  name: string;
  root: Node;
  /** Definitions, by the name of their type. */
  defs: Array<{ name: string; node: Node }>;
  notes: SchemaNote[];
}

const MAX_DEPTH = 40;
const MAX_NODES = 20000;

/** Keywords that say nothing about which values are allowed. */
const ANNOTATIONS = new Set(['$schema', '$id', 'id', '$anchor', '$comment', 'title', 'description', 'default', 'examples', 'example', 'deprecated', 'readOnly', 'writeOnly', 'format', 'contentEncoding', 'contentMediaType', 'definitions', '$defs', 'nullable', 'discriminator', 'xml', 'externalDocs']);
const HANDLED = new Set(['type', 'properties', 'required', 'items', 'prefixItems', 'additionalItems', 'enum', 'const', 'oneOf', 'anyOf', 'allOf', 'additionalProperties', '$ref', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'minLength', 'maxLength', 'minItems', 'maxItems']);
const OBJECT_KEYWORDS = ['properties', 'required', 'additionalProperties'];
const ARRAY_KEYWORDS = ['items', 'prefixItems', 'additionalItems'];

/** Names that mean something in TypeScript or Python, or that aws-viz uses in the files it writes. */
const RESERVED = new Set(
  [
    'Object', 'String', 'Number', 'Boolean', 'Symbol', 'BigInt', 'Array', 'Function', 'Record', 'Partial', 'Required', 'Readonly', 'Pick', 'Omit', 'Exclude', 'Extract',
    'Promise', 'Date', 'Error', 'TypeError', 'Map', 'Set', 'JSON', 'Math', 'RegExp', 'Schema', 'Contract', 'Index', 'Runtime', 'Contracts',
    'Any', 'Unknown', 'Never', 'Void', 'Null', 'Undefined', 'None', 'True', 'False', 'List', 'Dict', 'Union', 'Literal', 'TypedDict', 'NotRequired', 'Optional', 'Type',
  ].map((n) => n.toLowerCase()),
);

/** A valid, capitalised identifier made of the letters and digits of the text: "order-placed" gives "OrderPlaced". */
export function typeName(text: string, fallback = 'Event'): string {
  const words = text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .split(/[^A-Za-z0-9]+/)
    .filter((w) => w !== '');
  let name = words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join('').slice(0, 80);
  if (name === '') name = fallback;
  if (/^[0-9]/.test(name)) name = `T${name}`;
  if (RESERVED.has(name.toLowerCase())) name = `${name}Contract`;
  return name;
}

function unique(wanted: string, taken: Set<string>): string {
  let name = wanted;
  for (let i = 2; taken.has(name.toLowerCase()); i++) name = `${wanted}${i}`;
  taken.add(name.toLowerCase());
  return name;
}

function pointerPart(key: string): string {
  return key.replace(/~/g, '~0').replace(/\//g, '~1');
}

function describe(schema: Record<string, unknown>): string | undefined {
  const parts: string[] = [];
  if (typeof schema['description'] === 'string' && schema['description'].trim() !== '') parts.push(schema['description'].trim());
  if (typeof schema['format'] === 'string' && schema['format'].trim() !== '') parts.push(`Format: ${schema['format'].trim()} (not checked).`);
  return parts.length > 0 ? parts.join('\n') : undefined;
}

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const count = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;

/** Reads a parsed JSON Schema. Never throws: what it cannot use becomes a note. */
export function compileSchema(schema: unknown, name: string, taken: Set<string> = new Set()): Compiled {
  const notes: SchemaNote[] = [];
  const note = (severity: SchemaNote['severity'], pointer: string, message: string) => notes.push({ severity, pointer: pointer === '' ? '#' : `#${pointer}`, message });
  // `taken` holds every name in use, in lower case, so that the types of several schemas can share a file.
  taken.add(name.toLowerCase());
  let nodes = 0;

  // Definitions get their names before anything is read, so that references can be resolved in any order.
  const defNames = new Map<string, string>();
  const defSchemas: Array<{ pointer: string; name: string; schema: unknown }> = [];
  if (isPlainObject(schema)) {
    for (const holder of ['definitions', '$defs']) {
      const defs = schema[holder];
      if (!isPlainObject(defs)) continue;
      for (const key of Object.keys(defs).sort()) {
        const pointer = `/${holder}/${pointerPart(key)}`;
        const defName = unique(`${name}${typeName(key, 'Definition')}`.slice(0, 120), taken);
        defNames.set(pointer, defName);
        defSchemas.push({ pointer, name: defName, schema: defs[key] });
      }
    }
  }

  const resolve = (ref: string, pointer: string): Node => {
    if (ref === '#') return { k: 'ref', to: '' };
    let decoded = ref;
    try {
      decoded = decodeURIComponent(ref);
    } catch {
      // Not URL-encoded: use it as it is.
    }
    const target = decoded.startsWith('#') ? defNames.get(decoded.slice(1)) : undefined;
    if (target !== undefined) return { k: 'ref', to: target };
    note('warning', pointer, `the reference '${ref}' is not to '#', '#/definitions/...' or '#/$defs/...' of this file, so the value is typed as unknown and not checked`);
    return { k: 'any' };
  };

  const compile = (s: unknown, pointer: string, depth: number): Node => {
    if (s === true) return { k: 'any' };
    if (s === false) return { k: 'never' };
    if (!isPlainObject(s)) {
      note('warning', pointer, 'this is not a schema (an object, true or false), so the value is typed as unknown and not checked');
      return { k: 'any' };
    }
    if (depth > MAX_DEPTH || ++nodes > MAX_NODES) {
      note('warning', pointer, 'the schema is nested too deeply or is too large; from here on the value is typed as unknown and not checked');
      return { k: 'any' };
    }
    const ignored = Object.keys(s).filter((key) => !ANNOTATIONS.has(key) && !HANDLED.has(key)).sort();
    for (const key of ignored) note('info', `${pointer}/${pointerPart(key)}`, `'${key}' is not supported, so it is not checked`);
    const parts: Node[] = [];

    if (typeof s['$ref'] === 'string') parts.push(resolve(s['$ref'], `${pointer}/$ref`));
    else if ('$ref' in s) note('warning', `${pointer}/$ref`, '$ref is not text, so it is ignored');

    let literal: unknown[] | undefined;
    if ('const' in s) literal = [s['const']];
    else if (Array.isArray(s['enum'])) literal = s['enum'].filter((v, i, all) => all.findIndex((x) => JSON.stringify(x) === JSON.stringify(v)) === i);
    else if ('enum' in s) note('warning', `${pointer}/enum`, 'enum is not a list, so it is ignored');

    let types: string[] | undefined;
    if (typeof s['type'] === 'string') types = [s['type']];
    else if (Array.isArray(s['type'])) types = [...new Set(s['type'].filter((t): t is string => typeof t === 'string'))];
    else if ('type' in s) note('warning', `${pointer}/type`, 'type is neither a name nor a list of names, so it is ignored');
    if (types === undefined && literal === undefined) {
      // Without a type, `properties` says nothing about values that are not objects. A type that allowed
      // those would be of no use, so the schema is read as describing an object, and that is reported.
      if (OBJECT_KEYWORDS.some((k) => k in s)) {
        types = ['object'];
        note('info', pointer, "no 'type' is given; it is read as an object, because it has properties");
      } else if (ARRAY_KEYWORDS.some((k) => k in s)) {
        types = ['array'];
        note('info', pointer, "no 'type' is given; it is read as a list, because it has items");
      }
    }
    if (types !== undefined && s['nullable'] === true && !types.includes('null')) types.push('null');

    const typed = (t: string): Node => {
      switch (t) {
        case 'string': {
          const node: Node = { k: 'type', t: 'string' };
          if (count(s['minLength'])) node.minLen = s['minLength'];
          if (count(s['maxLength'])) node.maxLen = s['maxLength'];
          return node;
        }
        case 'number':
        case 'integer': {
          const node: Node = { k: 'type', t };
          if (finite(s['minimum'])) node[s['exclusiveMinimum'] === true ? 'xmin' : 'min'] = s['minimum'];
          if (finite(s['maximum'])) node[s['exclusiveMaximum'] === true ? 'xmax' : 'max'] = s['maximum'];
          if (finite(s['exclusiveMinimum'])) node.xmin = s['exclusiveMinimum'];
          if (finite(s['exclusiveMaximum'])) node.xmax = s['exclusiveMaximum'];
          return node;
        }
        case 'boolean':
        case 'null':
          return { k: 'type', t };
        case 'object':
          return objectNode(s, pointer, depth, ignored);
        case 'array':
          return arrayNode(s, pointer, depth);
        default:
          note('warning', `${pointer}/type`, `'${t}' is not a type of JSON Schema, so the value is typed as unknown and not checked`);
          return { k: 'any' };
      }
    };

    if (literal !== undefined) {
      // A value that is listed and has the wrong type can never be valid, so it is left out.
      const fits = (v: unknown, t: string) =>
        t === 'null' ? v === null : t === 'array' ? Array.isArray(v) : t === 'object' ? isPlainObject(v) : t === 'integer' ? typeof v === 'number' && Number.isInteger(v) : typeof v === t;
      const values = types === undefined ? literal : literal.filter((v) => types!.some((t) => fits(v, t)));
      parts.push({ k: 'enum', values });
    } else if (types !== undefined) {
      const list = types.map(typed);
      parts.push(list.length === 1 ? list[0] : list.length === 0 ? { k: 'never' } : { k: 'anyOf', of: list });
    }
    // Limits that belong to a type the schema does not name are not applied, and that is reported.
    const present = new Set(types ?? []);
    const orphan = (keys: string[], needs: string[]) => {
      if (literal === undefined && needs.some((t) => present.has(t))) return;
      for (const key of keys) if (key in s) note('info', `${pointer}/${key}`, `'${key}' is not checked, because the schema does not say the value is ${needs.length > 1 ? 'a number' : needs[0] === 'string' ? 'text' : 'a list'}`);
    };
    orphan(['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum'], ['number', 'integer']);
    orphan(['minLength', 'maxLength'], ['string']);
    orphan(['minItems', 'maxItems'], ['array']);

    for (const key of ['anyOf', 'oneOf', 'allOf'] as const) {
      if (!(key in s)) continue;
      const list = s[key];
      if (!Array.isArray(list) || list.length === 0) {
        note('warning', `${pointer}/${key}`, `${key} is not a list of schemas, so it is ignored`);
        continue;
      }
      const of = list.map((x, i) => compile(x, `${pointer}/${key}/${i}`, depth + 1));
      if (key === 'allOf') parts.push(...of);
      else parts.push(of.length === 1 ? of[0] : { k: key, of });
    }

    const node: Node = parts.length === 0 ? { k: 'any' } : parts.length === 1 ? { ...parts[0] } : { k: 'allOf', of: parts };
    const doc = describe(s);
    if (doc !== undefined) node.doc = doc;
    return node;
  };

  const objectNode = (s: Record<string, unknown>, pointer: string, depth: number, ignored: string[]): Node => {
    const props: Array<{ name: string; node: Node; required: boolean }> = [];
    const required = new Set(Array.isArray(s['required']) ? s['required'].filter((x): x is string => typeof x === 'string') : []);
    if ('required' in s && !Array.isArray(s['required'])) note('warning', `${pointer}/required`, 'required is not a list of names, so it is ignored');
    const properties = isPlainObject(s['properties']) ? s['properties'] : {};
    if ('properties' in s && !isPlainObject(s['properties'])) note('warning', `${pointer}/properties`, 'properties is not an object, so it is ignored');
    for (const name of Object.keys(properties)) {
      props.push({ name, node: compile(properties[name], `${pointer}/properties/${pointerPart(name)}`, depth + 1), required: required.has(name) });
    }
    for (const name of required) if (!Object.prototype.hasOwnProperty.call(properties, name)) props.push({ name, node: { k: 'any' }, required: true });
    props.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const more = s['additionalProperties'];
    let extra: boolean | Node = true;
    if (more === false) extra = false;
    else if (isPlainObject(more)) extra = compile(more, `${pointer}/additionalProperties`, depth + 1);
    else if (more !== undefined && more !== true) note('warning', `${pointer}/additionalProperties`, 'additionalProperties is neither true, false nor a schema, so it is ignored');
    // Keywords that allow more properties are not read. Refusing what they allow would be wrong, so nothing extra is refused.
    const widening = ignored.filter((k) => k === 'patternProperties' || k === 'unevaluatedProperties');
    if (extra !== true && widening.length > 0) {
      note('info', `${pointer}/additionalProperties`, `additional properties are not checked, because '${widening[0]}' is not supported`);
      extra = true;
    }
    const node: Node = { k: 'object', props, extra };
    if (more === true || isPlainObject(more)) node.open = true;
    return node;
  };

  const arrayNode = (s: Record<string, unknown>, pointer: string, depth: number): Node => {
    const node: Node = { k: 'array' };
    const tuple = Array.isArray(s['prefixItems']) ? { key: 'prefixItems', list: s['prefixItems'] as unknown[] } : Array.isArray(s['items']) ? { key: 'items', list: s['items'] as unknown[] } : undefined;
    if (tuple) {
      node.prefix = tuple.list.map((x, i) => compile(x, `${pointer}/${tuple.key}/${i}`, depth + 1));
      const rest = tuple.key === 'prefixItems' ? s['items'] : s['additionalItems'];
      const restKey = tuple.key === 'prefixItems' ? 'items' : 'additionalItems';
      if (rest !== undefined && rest !== true) node.items = compile(rest, `${pointer}/${restKey}`, depth + 1);
    } else if (s['items'] !== undefined && s['items'] !== true) {
      node.items = compile(s['items'], `${pointer}/items`, depth + 1);
      if ('additionalItems' in s) note('info', `${pointer}/additionalItems`, "'additionalItems' has no meaning without a list of items, so it is ignored");
    }
    if (count(s['minItems'])) node.minItems = s['minItems'];
    if (count(s['maxItems'])) node.maxItems = s['maxItems'];
    return node;
  };

  const root = compile(schema, '', 0);
  const defs = defSchemas.map((d) => ({ name: d.name, node: compile(d.schema, d.pointer, 1) }));

  // A type that is nothing but a reference back to itself (A is B, B is A) cannot be written or checked.
  const byName = new Map<string, Node>([['', root], ...defs.map((d) => [d.name, d.node] as [string, Node])]);
  const direct = (n: Node): string[] => (n.k === 'ref' ? [n.to] : n.k === 'anyOf' || n.k === 'oneOf' || n.k === 'allOf' ? n.of.flatMap(direct) : []);
  const loops = (start: string): boolean => {
    const seen = new Set<string>();
    const stack = direct(byName.get(start)!);
    while (stack.length > 0) {
      const next = stack.pop()!;
      if (next === start) return true;
      if (seen.has(next) || !byName.has(next)) continue;
      seen.add(next);
      stack.push(...direct(byName.get(next)!));
    }
    return false;
  };
  const broken = [...byName.keys()].filter(loops);
  let safeRoot = root;
  for (const key of broken) {
    note('warning', key === '' ? '' : [...defNames].find(([, n]) => n === key)?.[0] ?? '', 'this refers to itself without anything in between, so it is typed as unknown and not checked');
    if (key === '') safeRoot = { k: 'any' };
    else defs.find((d) => d.name === key)!.node = { k: 'any' };
  }
  return { name, root: safeRoot, defs, notes };
}

// ---------------------------------------------------------------------------------------------
// The run-time description

/** The tree as the generated `runtime.ts` reads it: the same nodes, without the documentation. */
export function toDescriptor(compiled: Compiled): { root: unknown; defs: Record<string, unknown> } {
  const strip = (n: Node): unknown => {
    switch (n.k) {
      case 'any':
      case 'never':
        return { k: n.k };
      case 'type': {
        const { doc: _doc, ...rest } = n;
        return rest;
      }
      case 'enum':
        return { k: 'enum', values: n.values };
      case 'array':
        return {
          k: 'array',
          ...(n.items ? { items: strip(n.items) } : {}),
          ...(n.prefix ? { prefix: n.prefix.map(strip) } : {}),
          ...(n.minItems !== undefined ? { minItems: n.minItems } : {}),
          ...(n.maxItems !== undefined ? { maxItems: n.maxItems } : {}),
        };
      case 'object':
        return { k: 'object', props: n.props.map((p) => [p.name, strip(p.node), p.required ? 1 : 0]), extra: typeof n.extra === 'boolean' ? n.extra : strip(n.extra) };
      case 'ref':
        return { k: 'ref', to: n.to };
      default:
        return { k: n.k, of: n.of.map(strip) };
    }
  };
  // Definitions are listed as pairs and looked up by their own names, which aws-viz made: never by a name from the schema.
  const defs: Record<string, unknown> = {};
  for (const d of compiled.defs) defs[d.name] = strip(d.node);
  return { root: strip(compiled.root), defs };
}

// ---------------------------------------------------------------------------------------------
// TypeScript

/** A string literal that is safe in TypeScript and JavaScript source. */
export function quote(text: string): string {
  return JSON.stringify(text).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

/** A documentation comment. Whatever the text says, it cannot end the comment. */
export function docComment(text: string | undefined, indent: string): string {
  if (text === undefined) return '';
  const lines = text
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u2028\u2029]/g, ' ')
    .replace(/\*\//g, '*\\/')
    .split(/\r\n?|\n/)
    .map((l) => l.trimEnd())
    .slice(0, 40);
  if (lines.length === 1) return `${indent}/** ${lines[0]} */\n`;
  return `${indent}/**\n${lines.map((l) => `${indent} * ${l}`.trimEnd()).join('\n')}\n${indent} */\n`;
}

function literalType(v: unknown, depth = 0): string {
  if (v === null) return 'null';
  if (typeof v === 'string') return quote(v);
  if (typeof v === 'boolean') return String(v);
  if (typeof v === 'number') return Number.isFinite(v) ? (v < 0 || Object.is(v, -0) ? `-${Math.abs(v)}` : String(v)) : 'number';
  if (depth > 8) return 'unknown';
  if (Array.isArray(v)) return `[${v.map((x) => literalType(x, depth + 1)).join(', ')}]`;
  if (isPlainObject(v)) return `{ ${Object.keys(v).sort().map((k) => `${quote(k)}: ${literalType(v[k], depth + 1)}`).join('; ')}${Object.keys(v).length > 0 ? ' ' : ''}}`;
  return 'unknown';
}

function tsType(n: Node, rootName: string, indent: string): string {
  switch (n.k) {
    case 'any':
      return 'unknown';
    case 'never':
      return 'never';
    case 'type':
      return n.t === 'integer' ? 'number' : n.t;
    case 'enum':
      return n.values.length === 0 ? 'never' : n.values.map((v) => literalType(v)).join(' | ');
    case 'ref':
      return n.to === '' ? rootName : n.to;
    case 'array': {
      const rest = n.items ? tsType(n.items, rootName, indent) : 'unknown';
      if (n.prefix) return `[${n.prefix.map((p) => `(${tsType(p, rootName, indent)})?`).join(', ')}${n.prefix.length > 0 ? ', ' : ''}...Array<${rest}>]`;
      return `Array<${rest}>`;
    }
    case 'object': {
      if (n.props.length === 0) return typeof n.extra === 'object' ? `{ [key: string]: ${tsType(n.extra, rootName, indent)} }` : n.extra === false ? '{ [key: string]: never }' : '{ [key: string]: unknown }';
      const inner = `${indent}  `;
      const lines = n.props.map((p) => `${docComment(p.node.doc, inner)}${inner}${quote(p.name)}${p.required ? '' : '?'}: ${tsType(p.node, rootName, inner)};`);
      // Known properties and a typed rest cannot both be said in TypeScript; the rest is checked when the program runs.
      if (n.open) lines.push(`${typeof n.extra === 'object' ? `${inner}/** The type of other properties is checked when the program runs. */\n` : ''}${inner}[key: string]: unknown;`);
      return `{\n${lines.join('\n')}\n${indent}}`;
    }
    default: {
      const parts = n.of.map((p) => `(${tsType(p, rootName, indent)})`);
      return parts.length === 0 ? (n.k === 'allOf' ? 'unknown' : 'never') : parts.join(n.k === 'allOf' ? ' & ' : ' | ');
    }
  }
}

/** The exported types of one contract: the root, then its definitions. */
export function emitTypes(compiled: Compiled): string {
  const all = [{ name: compiled.name, node: compiled.root }, ...compiled.defs];
  return all.map((d) => `${docComment(d.node.doc, '')}export type ${d.name} = ${tsType(d.node, compiled.name, '')};\n`).join('\n');
}

// ---------------------------------------------------------------------------------------------
// Python

function pyLiteral(v: unknown): string | undefined {
  if (v === null) return 'None';
  if (typeof v === 'boolean') return v ? 'True' : 'False';
  if (typeof v === 'string') return pyString(v);
  if (typeof v === 'number' && Number.isInteger(v)) return String(v);
  return undefined;
}

/** A Python string literal. Only printable ASCII is written as it is. */
export function pyString(text: string): string {
  let out = '"';
  for (const ch of text) {
    const code = ch.codePointAt(0)!;
    if (ch === '"' || ch === '\\') out += `\\${ch}`;
    else if (code >= 0x20 && code < 0x7f) out += ch;
    else if (code <= 0xffff) out += `\\u${code.toString(16).padStart(4, '0')}`;
    else out += `\\U${code.toString(16).padStart(8, '0')}`;
  }
  return `${out}"`;
}

function pyComment(text: string | undefined): string {
  if (text === undefined) return '';
  return (
    text
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u0085\u2028\u2029]/g, ' ')
      .split(/\r\n?|\n/)
      .slice(0, 40)
      .map((l) => `# ${l}`.trimEnd())
      .join('\n') + '\n'
  );
}

/**
 * `TypedDict` declarations for one contract. Types only: Python handlers get no run-time check.
 * `allOf` is written as one dictionary when every part is an object, and as `Any` otherwise.
 */
export function emitPython(compiled: Compiled, taken: Set<string> = new Set()): string {
  const out: string[] = [];
  for (const n of [compiled.name, ...compiled.defs.map((d) => d.name)]) taken.add(n.toLowerCase());
  const byName = new Map<string, Node>([['', compiled.root], ...compiled.defs.map((d) => [d.name, d.node] as [string, Node])]);

  /** The object a node amounts to, looking through references and `allOf`, or undefined if it is not one. */
  const asObject = (n: Node, depth = 0): Extract<Node, { k: 'object' }> | undefined => {
    if (depth > 20) return undefined;
    if (n.k === 'object') return n;
    if (n.k === 'ref') return byName.has(n.to) ? asObject(byName.get(n.to)!, depth + 1) : undefined;
    if (n.k === 'allOf') {
      const parts = n.of.map((p) => asObject(p, depth + 1));
      if (parts.some((p) => p === undefined)) return undefined;
      const props = new Map<string, { name: string; node: Node; required: boolean }>();
      for (const part of parts) for (const p of part!.props) props.set(p.name, { ...p, required: p.required || (props.get(p.name)?.required ?? false) });
      return { k: 'object', props: [...props.values()].sort((a, b) => (a.name < b.name ? -1 : 1)), extra: true };
    }
    return undefined;
  };

  const declare = (name: string, n: Extract<Node, { k: 'object' }>, doc: string | undefined) => {
    const fields = n.props.map((p) => {
      const t = pyType(p.node, `${name}${typeName(p.name, 'Field')}`);
      return `${pyComment(p.node.doc).replace(/^/gm, '        ').replace(/ +$/gm, '')}        ${pyString(p.name)}: ${p.required ? t : `NotRequired[${t}]`},`;
    });
    out.push(`${pyComment(doc)}${name} = TypedDict(\n    ${pyString(name)},\n    {\n${fields.join('\n')}${fields.length > 0 ? '\n' : ''}    },\n)\n`);
  };

  const pyType = (n: Node, hint: string): string => {
    switch (n.k) {
      case 'any':
        return 'Any';
      case 'never':
        return 'NoReturn';
      case 'type':
        return n.t === 'string' ? 'str' : n.t === 'integer' ? 'int' : n.t === 'number' ? 'float' : n.t === 'boolean' ? 'bool' : 'None';
      case 'enum': {
        const values = n.values.map(pyLiteral);
        return values.length > 0 && values.every((v) => v !== undefined) ? `Literal[${values.join(', ')}]` : 'Any';
      }
      case 'ref':
        // A name in quotes can be used before it is declared.
        return pyString(n.to === '' ? compiled.name : n.to);
      case 'array':
        return n.prefix ? 'List[Any]' : `List[${n.items ? pyType(n.items, `${hint}Item`) : 'Any'}]`;
      case 'object': {
        if (n.props.length === 0) return `Dict[str, ${typeof n.extra === 'object' ? pyType(n.extra, `${hint}Value`) : 'Any'}]`;
        const name = unique(hint.slice(0, 120), taken);
        declare(name, n, n.doc);
        return pyString(name);
      }
      case 'allOf': {
        const merged = asObject(n);
        return merged ? pyType(merged, hint) : 'Any';
      }
      default:
        return n.of.length === 0 ? 'NoReturn' : `Union[${n.of.map((p, i) => pyType(p, `${hint}Option${i + 1}`)).join(', ')}]`;
    }
  };

  for (const d of [{ name: compiled.name, node: compiled.root }, ...compiled.defs]) {
    const object = asObject(d.node.k === 'ref' ? { k: 'any' } : d.node);
    if (object && object.props.length > 0) declare(d.name, object, d.node.doc);
    else out.push(`${pyComment(d.node.doc)}${d.name} = ${pyType(d.node, `${d.name}Value`)}\n`);
  }
  return out.join('\n');
}
