/**
 * Typed event contracts. A shape or an arrow names a JSON Schema file with `schema=events/order-placed.json`;
 * every function that sends or receives that event gets the same generated type and check.
 */
import type { Config } from '../config';
import { normaliseConfig } from '../config';
import { generatedDir } from '../emit/handlers';
import type { Catalog } from '../kinds/registry';
import { BUS, ENDPOINT, FUNCTION, languageOf, QUEUE, TOPIC } from '../kinds/aws/helpers';
import type { AppModel, Connection, Diagnostic, Resource, ShapeRef } from '../model';
import { compareStrings } from '../util';
import { CONTRACT_RUNTIME } from './runtime';
import { compileSchema, Compiled, emitPython, emitTypes, quote, toDescriptor, typeName } from './schema';

/** Shapes whose `schema` is the event every arrow in and out of them carries. */
export const CHANNEL_KINDS = [QUEUE, TOPIC, BUS];

/** Diagnostic codes of this module. Add them to `CODES` in src/core/diagnostics.ts. */
export const CONTRACT_CODES = {
  AVZ621: { severity: 'error', meaning: 'Schema file does not exist' },
  AVZ622: { severity: 'error', meaning: 'Schema file cannot be used' },
  AVZ623: { severity: 'info', meaning: 'Parts of a schema are not checked' },
  AVZ624: { severity: 'warning', meaning: 'Part of a schema is typed as unknown' },
  AVZ625: { severity: 'info', meaning: 'Two schemas have the same name, so one was renamed' },
  AVZ626: { severity: 'warning', meaning: 'openapi.yaml exists and was not written by aws-viz, so it is left alone' },
} as const;

const MAX_SCHEMA_SIZE = 1024 * 1024;

export interface ContractInfo {
  /** The name of the type: `OrderPlaced`. */
  name: string;
  /** The schema file, relative to the project folder. */
  schema: string;
  /** The generated TypeScript file. */
  file: string;
  /** Logical IDs of the functions that send this event. */
  producers: string[];
  /** Logical IDs of the functions that receive it. */
  consumers: string[];
}

export interface ContractsOutput {
  /** Files aws-viz owns: rewritten on every run. */
  generated: Record<string, string>;
  diagnostics: Diagnostic[];
  contracts: ContractInfo[];
}

export interface ContractsOptions {
  /** Says where generated files go and which functions are Python. Default: the default configuration. */
  config?: Config;
}

/** The schema an arrow names. Before `schema` is declared as an option, the builder files it under filters. */
export function schemaOfConnection(c: Connection, key: 'schema' | 'response' = 'schema'): string | undefined {
  const value = c.options[key] ?? c.filters[key]?.[0];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

export function schemaOfResource(r: Resource, key: 'schema' | 'response' = 'schema'): string | undefined {
  const value = r.settings[key];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

/** `./events/a.json` and `events//a.json` are the same file. Returns undefined for a path that leaves the project. */
export function normaliseSchemaPath(path: string): string | undefined {
  if (path.includes('\\') || path.includes('\u0000') || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(path) || path.startsWith('/')) return undefined;
  const parts = path.split('/').filter((p) => p !== '' && p !== '.');
  if (parts.length === 0 || parts.includes('..')) return undefined;
  return parts.join('/');
}

interface Use {
  path: string;
  role: 'produces' | 'consumes';
  fn: Resource;
}

interface Named {
  /** As written in the diagram. */
  raw: string;
  /** What named it, for messages and for the shapes of a diagnostic. */
  what: string;
  shapes: ShapeRef[];
  ignored: Record<string, string>;
}

/**
 * Finds every schema the diagram names and the functions on each side of it.
 *
 * - On a queue, topic or bus: functions with an arrow to it send the event; functions it reaches receive it,
 *   also through a queue or another shape in between (topic → queue → function).
 * - On an arrow: the function it starts from sends, the function it ends at receives. On an arrow between
 *   two shapes that are not functions (topic → queue), the functions the target reaches receive it.
 * - On an HTTP endpoint or its arrow: `schema` is the request body and `response` the answer of the route's function.
 */
function collect(model: AppModel): { uses: Use[]; named: Map<string, Named[]>; bad: Named[] } {
  const byId = new Map(model.resources.map((r) => [r.id, r]));
  const out = new Map<string, Connection[]>();
  for (const c of model.connections) (out.get(c.from) ?? out.set(c.from, []).get(c.from)!).push(c);
  const uses: Use[] = [];
  const named = new Map<string, Named[]>();
  const bad: Named[] = [];

  const name = (raw: string, what: string, shapes: ShapeRef[], ignored: Record<string, string>): string | undefined => {
    const path = normaliseSchemaPath(raw);
    const entry = { raw, what, shapes, ignored };
    if (path === undefined) {
      bad.push(entry);
      return undefined;
    }
    (named.get(path) ?? named.set(path, []).get(path)!).push(entry);
    return path;
  };
  /** The functions a shape delivers to, directly or through shapes that pass events on. */
  const downstream = (start: Resource): Resource[] => {
    const found = new Map<string, Resource>();
    const seen = new Set<string>([start.id]);
    const queue = [start];
    while (queue.length > 0) {
      const at = queue.shift()!;
      for (const c of out.get(at.id) ?? []) {
        const to = byId.get(c.to);
        if (!to || seen.has(to.id)) continue;
        seen.add(to.id);
        if (to.kind === FUNCTION) found.set(to.id, to);
        else if (to.kind !== ENDPOINT) queue.push(to);
      }
    }
    return [...found.values()];
  };
  const arrowName = (c: Connection) => `the arrow '${byId.get(c.from)?.label ?? c.from}' → '${byId.get(c.to)?.label ?? c.to}'`;
  const ignoredOf = (c: Connection) => ({ ...(byId.get(c.from)?.ignored ?? {}), ...(byId.get(c.to)?.ignored ?? {}) });

  for (const r of model.resources) {
    if (CHANNEL_KINDS.includes(r.kind)) {
      const raw = schemaOfResource(r);
      const path = raw === undefined ? undefined : name(raw, `'${r.label}'`, r.shapes, r.ignored);
      if (path === undefined) continue;
      for (const c of model.connections) {
        const from = byId.get(c.from);
        if (c.to === r.id && from?.kind === FUNCTION) uses.push({ path, role: 'produces', fn: from });
      }
      for (const fn of downstream(r)) uses.push({ path, role: 'consumes', fn });
    }
    if (r.kind === ENDPOINT) {
      for (const key of ['schema', 'response'] as const) {
        const raw = schemaOfResource(r, key);
        const path = raw === undefined ? undefined : name(raw, `'${r.label}'`, r.shapes, r.ignored);
        if (path === undefined) continue;
        for (const c of out.get(r.id) ?? []) {
          const to = byId.get(c.to);
          if (to?.kind === FUNCTION) uses.push({ path, role: key === 'schema' ? 'consumes' : 'produces', fn: to });
        }
      }
    }
  }
  for (const c of model.connections) {
    const from = byId.get(c.from);
    const to = byId.get(c.to);
    if (!from || !to) continue;
    const raw = schemaOfConnection(c);
    if (raw !== undefined) {
      const path = name(raw, arrowName(c), c.shapes, ignoredOf(c));
      if (path !== undefined) {
        if (from.kind === FUNCTION) uses.push({ path, role: 'produces', fn: from });
        if (to.kind === FUNCTION) uses.push({ path, role: 'consumes', fn: to });
        else if (from.kind !== FUNCTION) for (const fn of downstream(to)) uses.push({ path, role: 'consumes', fn });
      }
    }
    const response = from.kind === ENDPOINT ? schemaOfConnection(c, 'response') : undefined;
    if (response !== undefined) {
      const path = name(response, arrowName(c), c.shapes, ignoredOf(c));
      if (path !== undefined && to.kind === FUNCTION) uses.push({ path, role: 'produces', fn: to });
    }
  }
  return { uses, named, bad };
}

const HEADER = '// Rewritten by aws-viz on every run. Do not edit: change the schema file instead.\n';
const PY_HEADER = '# Rewritten by aws-viz on every run. Do not edit: change the schema files instead.\n';

function baseName(path: string): string {
  const file = path.slice(path.lastIndexOf('/') + 1);
  return file.replace(/(\.schema)?\.[A-Za-z0-9]+$/i, '');
}

function contractFile(compiled: Compiled, schemaPath: string, producers: string[], consumers: string[], unchecked: string[]): string {
  const n = compiled.name;
  const lines = [HEADER + `// From ${quote(schemaPath)}.`];
  if (producers.length > 0) lines.push(`// Sent by: ${producers.join(', ')}.`);
  if (consumers.length > 0) lines.push(`// Received by: ${consumers.join(', ')}.`);
  if (unchecked.length > 0) {
    lines.push('//', '// Parts of the schema that this file does not cover:');
    // The text of a note quotes the schema, so it is written as one JSON string per line.
    for (const u of unchecked) lines.push(`//   ${quote(u)}`);
  }
  return (
    lines.join('\n') +
    `\nimport { check, Contract } from './runtime';\n\n` +
    emitTypes(compiled) +
    `\nconst contract: Contract = JSON.parse(${quote(JSON.stringify(toDescriptor(compiled)))});\n` +
    `\n/** True when the value is a valid ${n}. */\nexport function is${n}(value: unknown): value is ${n} {\n  return check(contract, value) === undefined;\n}\n` +
    `\n/** Throws a TypeError that says what is wrong when the value is not a valid ${n}. */\nexport function assert${n}(value: unknown): asserts value is ${n} {\n  const problem = check(contract, value);\n  if (problem !== undefined) throw new TypeError('Not a valid ${n}: ' + problem);\n}\n`
  );
}

/**
 * Generates a TypeScript type and a check for every schema the diagram names, and `TypedDict` types for
 * Python functions. Pure: schema files are read through `read`.
 */
export function emitContracts(model: AppModel, catalog: Catalog, read: (path: string) => string | undefined, options: ContractsOptions = {}): ContractsOutput {
  const config = options.config ?? normaliseConfig(undefined);
  const diagnostics: Diagnostic[] = [];
  const generated: Record<string, string> = {};
  const contracts: ContractInfo[] = [];
  const add = (code: keyof typeof CONTRACT_CODES, message: string, on: Named[], hint?: string) => {
    const where = on.filter((n) => !(code in n.ignored));
    if (on.length > 0 && where.length === 0) return;
    diagnostics.push({ code, severity: CONTRACT_CODES[code].severity, message, ...(hint ? { hint } : {}), shapes: where.flatMap((n) => n.shapes) });
  };
  const { uses, named, bad } = collect(model);
  // The catalog is not needed yet: which kinds carry events is fixed in CHANNEL_KINDS.
  void catalog;

  for (const b of bad) {
    add('AVZ622', `${b.what} names the schema '${b.raw}', which is not a path inside the project.`, [b], 'Write the path of a JSON Schema file relative to the project folder, such as schema=events/order-placed.json.');
  }

  const dir = `${generatedDir(config)}/contracts`;
  const taken = new Set<string>(['index', 'runtime']);
  const compiledByPath = new Map<string, Compiled>();
  for (const path of [...named.keys()].sort(compareStrings)) {
    const on = named.get(path)!;
    const who = on[0].what;
    const text = read(path);
    if (text === undefined) {
      add('AVZ621', `${who} names the schema '${path}', which does not exist.`, on, 'Create the file, or correct the path. It is relative to the project folder.');
      continue;
    }
    if (text.length > MAX_SCHEMA_SIZE) {
      add('AVZ622', `The schema '${path}', named by ${who}, is larger than 1 MB, so it is not read.`, on);
      continue;
    }
    let schema: unknown;
    try {
      schema = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
    } catch (e) {
      add('AVZ622', `The schema '${path}', named by ${who}, is not valid JSON: ${(e as Error).message}`, on);
      continue;
    }
    if (typeof schema !== 'object' || schema === null || Array.isArray(schema)) {
      add('AVZ622', `The schema '${path}', named by ${who}, is not a JSON Schema: it must be an object.`, on);
      continue;
    }
    const title = (schema as Record<string, unknown>)['title'];
    const wanted = typeName(typeof title === 'string' && title.trim() !== '' ? title : baseName(path));
    let name = wanted;
    for (let i = 2; taken.has(name.toLowerCase()); i++) name = `${wanted}${i}`;
    if (name !== wanted) add('AVZ625', `The schema '${path}' would be called ${wanted}, a name that is already used, so its type is ${name}.`, on, "Give the schema its own 'title'.");
    const compiled = compileSchema(schema, name, taken);
    compiledByPath.set(path, compiled);

    const warnings = compiled.notes.filter((n) => n.severity === 'warning');
    const infos = compiled.notes.filter((n) => n.severity === 'info');
    const list = (notes: typeof warnings) => notes.slice(0, 5).map((n) => `${n.pointer}: ${n.message}`).join('; ') + (notes.length > 5 ? `; and ${notes.length - 5} more` : '');
    if (warnings.length > 0) add('AVZ624', `In the schema '${path}', named by ${who}: ${list(warnings)}.`, on);
    if (infos.length > 0) add('AVZ623', `In the schema '${path}', named by ${who}: ${list(infos)}.`, on, `The generated file ${dir}/${name}.ts lists everything that is not checked.`);

    const functions = (role: Use['role']) => [...new Set(uses.filter((u) => u.path === path && u.role === role).map((u) => u.fn.logicalId))].sort(compareStrings);
    const producers = functions('produces');
    const consumers = functions('consumes');
    const file = `${dir}/${name}.ts`;
    generated[file] = contractFile(compiled, path, producers, consumers, compiled.notes.map((n) => `${n.pointer}: ${n.message}`));
    contracts.push({ name, schema: path, file, producers, consumers });
  }

  if (contracts.length > 0) {
    generated[`${dir}/runtime.ts`] = CONTRACT_RUNTIME;
    generated[`${dir}/index.ts`] = HEADER + contracts.map((c) => `export * from './${c.name}';\n`).join('');
  }

  // Python functions are packaged one folder each, so each gets the types it uses in its own folder.
  const pythonUsers = new Map<string, { fn: Resource; paths: Set<string> }>();
  for (const u of uses) {
    if (!compiledByPath.has(u.path) || languageOf(u.fn, config) !== 'python') continue;
    (pythonUsers.get(u.fn.id) ?? pythonUsers.set(u.fn.id, { fn: u.fn, paths: new Set() }).get(u.fn.id)!).paths.add(u.path);
  }
  for (const { fn, paths } of [...pythonUsers.values()].sort((a, b) => compareStrings(a.fn.logicalId, b.fn.logicalId))) {
    // Names of nested dictionaries must not clash with any contract, in this file or another.
    const names = new Set(taken);
    const parts = [...paths].sort(compareStrings).map((path) => `# From ${quote(path)}.\n${emitPython(compiledByPath.get(path)!, names)}`);
    generated[`${config.handlers.directory}/${fn.logicalId}/aws_viz_contracts.py`] =
      PY_HEADER + '# Types only: nothing here checks a value when the function runs.\nfrom typing import Any, Dict, List, Literal, NoReturn, NotRequired, TypedDict, Union  # noqa: F401\n\n' + parts.join('\n');
  }
  return { generated, diagnostics, contracts };
}
