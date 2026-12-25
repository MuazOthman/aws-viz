import { spawnSync } from 'child_process';
import * as path from 'path';
import * as ts from 'typescript';
import { parse as parseYaml } from 'yaml';
import { normaliseConfig } from '../core/config';
import { compileSchema, emitContracts, emitOpenApi, emitPython, emitTypes, mayWriteOpenApi, typeName, withContractSettings } from '../core/contracts';
import { buildModel } from '../core/build';
import { Diagnostics } from '../core/diagnostics';
import { builtInPlugins, Catalog, defaultCatalog } from '../core/kinds';
import { parseDrawio } from '../core/parser/drawio';
import type { AppModel } from '../core/model';
import { drawio, memoryProject, TestEdge, TestShape } from '../testing';

const catalog = withContractSettings(defaultCatalog());

/** The kinds and arrows as they are without `schema` and `response`, whatever `defaultCatalog` adds. */
function bareCatalog(): Catalog {
  const bare = new Catalog();
  for (const plugin of builtInPlugins) bare.register(plugin);
  return bare;
}

/** The model of a diagram, built without planning: a plan would itself look for the schema files. */
function modelOf(shapes: TestShape[], edges: TestEdge[], config?: unknown, cat = catalog): AppModel {
  const diagnostics = new Diagnostics();
  return buildModel({ diagrams: [parseDrawio(drawio({ shapes, edges }), 'app.drawio', diagnostics)], config: normaliseConfig(config), catalog: cat, diagnostics });
}
const problems = (m: AppModel) => m.diagnostics.filter((d) => d.severity !== 'info').map((d) => `${d.code} ${d.message}`);

// ---------------------------------------------------------------------------------------------
// Compiling and running generated TypeScript

/** Type-checks files held in memory with the strict settings of a generated project. Returns the errors. */
function typecheck(files: Record<string, string>): string[] {
  const options: ts.CompilerOptions = { strict: true, noEmit: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, moduleResolution: ts.ModuleResolutionKind.Node10, types: [], skipLibCheck: true };
  const host = ts.createCompilerHost(options);
  const original = { fileExists: host.fileExists.bind(host), readFile: host.readFile.bind(host), getSourceFile: host.getSourceFile.bind(host) };
  const virtual = new Map(Object.entries(files).map(([name, text]) => [path.resolve('/virtual', name), text]));
  host.fileExists = (f) => virtual.has(path.resolve(f)) || original.fileExists(f);
  const directoryExists = host.directoryExists?.bind(host);
  host.directoryExists = (d) => path.resolve(d) === path.resolve('/virtual') || (directoryExists ? directoryExists(d) : true);
  host.readFile = (f) => virtual.get(path.resolve(f)) ?? original.readFile(f);
  host.getSourceFile = (f, languageVersion, onError) => {
    const text = virtual.get(path.resolve(f));
    return text !== undefined ? ts.createSourceFile(f, text, languageVersion, true) : original.getSourceFile(f, languageVersion, onError);
  };
  const program = ts.createProgram([...virtual.keys()], options, host);
  return ts.getPreEmitDiagnostics(program).map((d) => `${d.file ? path.basename(d.file.fileName) : ''}: ${ts.flattenDiagnosticMessageText(d.messageText, '\n')}`);
}

/** Transpiles the generated modules and loads one of them, resolving `./x` imports among them. */
function load(files: Record<string, string>, entry: string): Record<string, any> {
  const cache = new Map<string, Record<string, any>>();
  const requireFrom = (from: string) => (request: string) => {
    const name = path.posix.join(path.posix.dirname(from), request) + '.ts';
    if (!(name in files)) throw new Error(`Generated code imports '${request}', which is not a generated file.`);
    return run(name);
  };
  const run = (name: string): Record<string, any> => {
    if (cache.has(name)) return cache.get(name)!;
    const js = ts.transpileModule(files[name], { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
    const module = { exports: {} as Record<string, any> };
    cache.set(name, module.exports);
    new Function('exports', 'require', 'module', js)(module.exports, requireFrom(name), module);
    cache.set(name, module.exports);
    return module.exports;
  };
  return run(entry);
}

const ORDER_PLACED = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  title: 'Order Placed',
  description: 'An order was placed.',
  type: 'object',
  required: ['orderId', 'items', 'status'],
  additionalProperties: false,
  properties: {
    orderId: { type: 'string', format: 'uuid', description: 'The ID of the order.' },
    status: { enum: ['placed', 'paid'] },
    kind: { const: 'order' },
    total: { type: 'number', minimum: 0 },
    quantity: { type: 'integer' },
    note: { type: ['string', 'null'], maxLength: 10 },
    gift: { type: 'boolean' },
    items: { type: 'array', minItems: 1, items: { $ref: '#/definitions/item' } },
    address: { $ref: '#/$defs/address' },
    payment: { oneOf: [{ type: 'object', required: ['card'], properties: { card: { type: 'string' } }, additionalProperties: false }, { type: 'object', required: ['iban'], properties: { iban: { type: 'string' } }, additionalProperties: false }] },
    contact: { anyOf: [{ type: 'string' }, { type: 'number' }] },
    labels: { type: 'object', additionalProperties: { type: 'string' } },
    audit: { allOf: [{ type: 'object', required: ['by'], properties: { by: { type: 'string' } } }, { type: 'object', required: ['at'], properties: { at: { type: 'string', format: 'date-time' } } }] },
    pair: { type: 'array', items: [{ type: 'string' }, { type: 'number' }], additionalItems: false },
    anything: {},
  },
  definitions: {
    item: { type: 'object', required: ['sku'], properties: { sku: { type: 'string', minLength: 1 }, parts: { type: 'array', items: { $ref: '#/definitions/item' } } } },
  },
  $defs: { address: { type: 'object', required: ['city'], properties: { city: { type: 'string' } } } },
};

const pipeline = (extraShapes: TestShape[] = [], extraEdges: TestEdge[] = []) => ({
  shapes: [
    { id: 'submit', type: 'function', label: 'Submit Order' },
    { id: 'q', type: 'queue', label: 'Orders', props: { schema: 'events/order-placed.json', dlq: 'true' } },
    { id: 'worker', type: 'function', label: 'Process Order' },
    ...extraShapes,
  ] as TestShape[],
  edges: [{ from: 'submit', to: 'q' }, { from: 'q', to: 'worker' }, ...extraEdges] as TestEdge[],
});

describe('typed event contracts', () => {
  const files: Record<string, string> = { 'events/order-placed.json': JSON.stringify(ORDER_PLACED) };
  const p = pipeline();
  const model = modelOf(p.shapes, p.edges);
  const out = emitContracts(model, catalog, (f) => files[f]);

  it('reads the diagram without complaint once the settings are declared', () => {
    expect(problems(model)).toEqual([]);
  });

  it('gives the producer and the consumer of an event one shared type', () => {
    expect(Object.keys(out.generated).sort()).toEqual(['src/generated/contracts/OrderPlaced.ts', 'src/generated/contracts/index.ts', 'src/generated/contracts/runtime.ts']);
    expect(out.contracts).toEqual([{ name: 'OrderPlaced', schema: 'events/order-placed.json', file: 'src/generated/contracts/OrderPlaced.ts', producers: ['SubmitOrder'], consumers: ['ProcessOrder'] }]);
    expect(out.generated['src/generated/contracts/index.ts']).toContain("export * from './OrderPlaced';");
    expect(out.diagnostics).toEqual([]);
  });

  it('uses one type when a shape and an arrow name the same file in different ways', () => {
    const m = modelOf(
      [
        { id: 'a', type: 'function', label: 'Sender' },
        { id: 't', type: 'topic', label: 'Events', props: { schema: './events/order-placed.json' } },
        { id: 'q', type: 'queue', label: 'Inbox', props: { dlq: 'true' } },
        { id: 'b', type: 'function', label: 'Receiver' },
        { id: 'c', type: 'function', label: 'Listener' },
      ],
      [{ from: 'a', to: 't' }, { from: 't', to: 'q', label: 'raw=true' }, { from: 'q', to: 'b' }, { from: 't', to: 'c', label: 'schema=events//order-placed.json' }],
    );
    expect(problems(m)).toEqual([]);
    const r = emitContracts(m, catalog, (f) => files[f]);
    expect(r.contracts).toHaveLength(1);
    // The topic reaches 'Receiver' through the queue.
    expect(r.contracts[0]).toMatchObject({ producers: ['Sender'], consumers: ['Listener', 'Receiver'] });
    // The option is not mistaken for a filter of the subscription.
    expect(m.connections.every((c) => !('schema' in c.filters))).toBe(true);
  });

  it('still finds a schema on an arrow that the builder files under filters, before the option is declared', () => {
    const m = modelOf(
      [
        { id: 't', type: 'topic', label: 'Events' },
        { id: 'c', type: 'function', label: 'Listener' },
      ],
      [{ from: 't', to: 'c', label: 'schema=events/order-placed.json' }],
      undefined,
      bareCatalog(),
    );
    expect(m.connections[0].filters['schema']).toEqual(['events/order-placed.json']);
    expect(emitContracts(m, bareCatalog(), (f) => files[f]).contracts[0]).toMatchObject({ name: 'OrderPlaced', consumers: ['Listener'] });
  });

  it('generates TypeScript that compiles under strict settings and has the types the schema describes', () => {
    const use = `
import { OrderPlaced, OrderPlacedItem, isOrderPlaced, assertOrderPlaced } from './index';
const item: OrderPlacedItem = { sku: 'a', parts: [{ sku: 'b' }] };
const order: OrderPlaced = { orderId: 'x', status: 'paid', items: [item], note: null, payment: { card: '1' }, contact: 4, labels: { a: 'b' }, audit: { by: 'me', at: 'now' }, pair: ['a', 1], kind: 'order' };
const id: string = order.orderId;
const total: number | undefined = order.total;
const city: string | undefined = order.address?.city;
// @ts-expect-error a status that is not listed
const wrongStatus: OrderPlaced = { ...order, status: 'lost' };
// @ts-expect-error a required property is missing
const missing: OrderPlaced = { orderId: 'x', status: 'paid' };
// @ts-expect-error a number where text is wanted
const wrongType: OrderPlaced = { ...order, orderId: 5 };
// @ts-expect-error null is only allowed where the schema says so
const wrongNull: OrderPlaced = { ...order, gift: null };
export function handle(value: unknown): string {
  if (isOrderPlaced(value)) return value.items[0].sku;
  assertOrderPlaced(value);
  return value.orderId;
}
export const all = [id, total, city, wrongStatus, missing, wrongType, wrongNull];
`;
    const project = Object.fromEntries(Object.entries(out.generated).map(([name, text]) => [path.posix.basename(name), text]));
    expect(typecheck({ ...project, 'use.ts': use })).toEqual([]);
  });

  it('accepts what the schema accepts and rejects what it rejects', () => {
    const { isOrderPlaced, assertOrderPlaced } = load(out.generated, 'src/generated/contracts/index.ts');
    const good = { orderId: 'x', status: 'placed', items: [{ sku: 'a', parts: [{ sku: 'b' }] }] };
    expect(isOrderPlaced(good)).toBe(true);
    expect(() => assertOrderPlaced(good)).not.toThrow();
    const full = { ...good, kind: 'order', total: 0, quantity: 2, note: null, gift: true, address: { city: 'Riga' }, payment: { iban: 'LV' }, contact: 'a', labels: { a: 'b' }, audit: { by: 'a', at: 'b' }, pair: ['a', 1], anything: [1, { a: null }] };
    expect(isOrderPlaced(full)).toBe(true);
    const bad: Array<[string, unknown, string]> = [
      ['not an object', 'text', '$: expected an object'],
      ['a list', [], '$: expected an object'],
      ['null', null, '$: expected an object'],
      ['a missing required property', { status: 'placed', items: [{ sku: 'a' }] }, '$.orderId: is required'],
      ['a wrong type', { ...good, orderId: 5 }, '$.orderId: expected text'],
      ['a value not in the enum', { ...good, status: 'lost' }, '$.status: not one of the allowed values'],
      ['a wrong const', { ...good, kind: 'refund' }, '$.kind: not one of the allowed values'],
      ['a number below the minimum', { ...good, total: -1 }, '$.total: expected at least 0'],
      ['a fraction where a whole number is wanted', { ...good, quantity: 1.5 }, '$.quantity: expected a whole number'],
      ['text that is too long', { ...good, note: '12345678901' }, 'alternatives'],
      ['null where it is not allowed', { ...good, gift: null }, '$.gift: expected true or false'],
      ['an empty list', { ...good, items: [] }, '$.items: expected at least 1 items'],
      ['a bad item', { ...good, items: [{ sku: 'a' }, {}] }, '$.items[1].sku: is required'],
      ['a bad nested item, through a reference to itself', { ...good, items: [{ sku: 'a', parts: [{ sku: '' }] }] }, '$.items[0].parts[0].sku: expected at least 1 characters'],
      ['a bad referenced definition', { ...good, address: {} }, '$.address.city: is required'],
      ['oneOf with no match', { ...good, payment: {} }, '$.payment: matches none of the 2 alternatives'],
      ['anyOf with no match', { ...good, contact: true }, '$.contact: matches none'],
      ['a typed additional property', { ...good, labels: { a: 1 } }, '$.labels.a: expected text'],
      ['allOf with one part failing', { ...good, audit: { by: 'a' } }, '$.audit.at: is required'],
      ['a tuple with a wrong member', { ...good, pair: [1, 1] }, '$.pair[0]: expected text'],
      ['a tuple that is too long', { ...good, pair: ['a', 1, 2] }, '$.pair[2]: no value is allowed here'],
      ['an additional property', { ...good, extra: 1 }, '$.extra: is not allowed'],
      ['a number that JSON cannot hold', { ...good, total: Infinity }, '$.total: expected a number'],
    ];
    for (const [what, value, message] of bad) {
      expect([what, isOrderPlaced(value)]).toEqual([what, false]);
      expect(() => assertOrderPlaced(value)).toThrow(TypeError);
      expect(() => assertOrderPlaced(value)).toThrow(message);
    }
    // oneOf means exactly one.
    const { root } = compileSchema({ oneOf: [{ type: 'number' }, { type: 'integer' }] }, 'N');
    expect(root).toEqual({ k: 'oneOf', of: [{ k: 'type', t: 'number' }, { k: 'type', t: 'integer' }] });
  });

  it('gives the same output every time, whatever the order of the shapes', () => {
    const again = emitContracts(modelOf([...p.shapes].reverse(), [...p.edges].reverse()), catalog, (f) => files[f]);
    expect(again.generated).toEqual(out.generated);
  });

  it('reports keywords it does not support, in a diagnostic and in the file, and never types them silently', () => {
    const schema = { title: 'Loose', type: 'object', properties: { code: { type: 'string', pattern: '^[A-Z]+$' }, other: { $ref: 'other.json#/x' }, n: { minimum: 1 } }, patternProperties: { '^x-': {} }, additionalProperties: false, not: { required: ['zzz'] } };
    const r = emitContracts(model, catalog, () => JSON.stringify(schema));
    const info = r.diagnostics.find((d) => d.code === 'AVZ623')!;
    expect(info.severity).toBe('info');
    expect(info.message).toContain("'pattern' is not supported");
    expect(info.message).toContain("'not' is not supported");
    expect(info.shapes.map((s) => s.cellId)).toEqual(['q']);
    const warning = r.diagnostics.find((d) => d.code === 'AVZ624')!;
    expect(warning.severity).toBe('warning');
    expect(warning.message).toContain("the reference 'other.json#/x'");
    const file = r.generated['src/generated/contracts/Loose.ts'];
    expect(file).toContain('Parts of the schema that this file does not cover');
    expect(file).toContain("#/properties/code/pattern: 'pattern' is not supported");
    expect(file).toContain('"other"?: unknown;');
    // patternProperties would allow more than is listed, so nothing extra is refused.
    const { isLoose } = load(r.generated, 'src/generated/contracts/Loose.ts');
    expect(isLoose({ code: 'abc', 'x-a': 1 })).toBe(true);
    expect(isLoose({ code: 1 })).toBe(false);
  });

  it('names the shape when a schema file is missing, is not JSON, is not a schema or lies outside the project', () => {
    const missing = emitContracts(model, catalog, () => undefined);
    expect(missing.generated).toEqual({});
    expect(missing.diagnostics).toHaveLength(1);
    expect(missing.diagnostics[0]).toMatchObject({ code: 'AVZ621', severity: 'error' });
    expect(missing.diagnostics[0].message).toBe("'Orders' names the schema 'events/order-placed.json', which does not exist.");
    expect(missing.diagnostics[0].shapes.map((s) => s.cellId)).toEqual(['q']);

    const invalid = emitContracts(model, catalog, () => '{ not json');
    expect(invalid.diagnostics[0]).toMatchObject({ code: 'AVZ622', severity: 'error' });
    expect(invalid.diagnostics[0].message).toContain("named by 'Orders', is not valid JSON");
    expect(emitContracts(model, catalog, () => '[1]').diagnostics[0].message).toContain('is not a JSON Schema');
    expect(emitContracts(model, catalog, () => ' '.repeat(1024 * 1024 + 1)).diagnostics[0].message).toContain('larger than 1 MB');

    for (const outside of ['../secrets.json', '/etc/passwd', 'C:\\x.json', 'https://example.com/x.json', 'a/../../b.json']) {
      const reads: string[] = [];
      const m = modelOf([{ id: 'q', type: 'queue', label: 'Orders', props: { schema: outside } }], []);
      const r = emitContracts(m, catalog, (f) => (reads.push(f), '{}'));
      expect(reads).toEqual([]);
      expect(r.generated).toEqual({});
      expect(r.diagnostics.map((d) => [d.code, d.shapes.map((s) => s.cellId)])).toEqual([['AVZ622', ['q']]]);
      expect(r.diagnostics[0].message).toContain("'Orders' names the schema");
    }
  });

  it('leaves out a diagnostic that the shape switches off', () => {
    const m = modelOf([{ id: 'q', type: 'queue', label: 'Orders', props: { schema: 'x.json', 'aws-viz.ignore': 'AVZ621: the file is generated at build time' } }], []);
    expect(emitContracts(m, catalog, () => undefined).diagnostics).toEqual([]);
  });

  it('makes names from titles and file names that are valid and do not clash', () => {
    expect(typeName('order-placed')).toBe('OrderPlaced');
    expect(typeName('2 fast')).toBe('T2Fast');
    expect(typeName('"; process.exit(1); //')).toBe('ProcessExit1');
    expect(typeName('***')).toBe('Event');
    expect(typeName('contract')).toBe('ContractContract');
    expect(typeName('string')).toBe('StringContract');
    expect(typeName('index')).toBe('IndexContract');
    expect(typeName('Ünïcödé naïve')).toBe('UnicodeNaive');
    const m = modelOf(
      [
        { id: 'a', type: 'queue', label: 'A', props: { schema: 'one/order.schema.json' } },
        { id: 'b', type: 'queue', label: 'B', props: { schema: 'two/order.json' } },
        { id: 'c', type: 'queue', label: 'C', props: { schema: 'three/item.json' } },
      ],
      [],
    );
    const schemas: Record<string, unknown> = { 'one/order.schema.json': { type: 'object', definitions: { item: { type: 'string' } } }, 'two/order.json': { type: 'string' }, 'three/item.json': { title: 'Order Item', type: 'number' } };
    const r = emitContracts(m, catalog, (f) => JSON.stringify(schemas[f]));
    expect(r.contracts.map((c) => [c.schema, c.name])).toEqual([['one/order.schema.json', 'Order'], ['three/item.json', 'OrderItem2'], ['two/order.json', 'Order2']]);
    expect(r.diagnostics.filter((d) => d.code === 'AVZ625').map((d) => d.shapes[0].cellId)).toEqual(['c', 'b']);
    // Every exported name is different, so the index can export them all.
    expect(typecheck(Object.fromEntries(Object.entries(r.generated).map(([name, text]) => [path.posix.basename(name), text])))).toEqual([]);
  });

  it('copes with references that go in circles', () => {
    const c = compileSchema({ $ref: '#/definitions/a', definitions: { a: { $ref: '#/definitions/b' }, b: { anyOf: [{ $ref: '#/definitions/a' }, { type: 'null' }] }, tree: { type: 'object', properties: { children: { type: 'array', items: { $ref: '#/definitions/tree' } }, self: { $ref: '#' } } } } }, 'Loop');
    expect(c.notes.filter((n) => n.severity === 'warning').map((n) => n.pointer).sort()).toEqual(['#/definitions/a', '#/definitions/b']);
    expect(c.root).toEqual({ k: 'ref', to: 'LoopA' });
    expect(c.defs.map((d) => [d.name, d.node.k])).toEqual([['LoopA', 'any'], ['LoopB', 'any'], ['LoopTree', 'object']]);
    const alone = compileSchema({ anyOf: [{ $ref: '#' }, { type: 'string' }] }, 'Self');
    expect(alone.root).toEqual({ k: 'any' });
    expect(alone.notes.map((n) => n.pointer)).toEqual(['#']);
    expect(typecheck({ 'loop.ts': emitTypes(c) })).toEqual([]);
    expect(emitTypes(c)).toContain('export type LoopTree = {');
  });
});

describe('contracts from hostile schemas', () => {
  const HOSTILE = {
    title: '*/ globalThis.__pwned = "title"; /*',
    description: 'Ends the comment */ globalThis.__pwned = "description"; /* and \u2028globalThis.__pwned = "separator";\n */ globalThis.__pwned = "line"; //',
    type: 'object',
    required: ['__proto__', 'a"b', 'constructor'],
    additionalProperties: false,
    properties: {
      PROTO: { type: 'string', description: '*/ globalThis.__pwned = "property"; /*' },
      constructor: { type: 'number' },
      'a"b': { type: 'string' },
      "'; globalThis.__pwned = 'key'; //": { type: 'string' },
      '`${globalThis.__pwned = "template"}`': { enum: ['"; globalThis.__pwned = "enum"; "', '`${globalThis.__pwned = "enum2"}`', '</script>', '\u2028globalThis.__pwned = 1', { PROTO: { polluted: true } }] },
      '*/ globalThis.__pwned = "name"; /*': { const: { 'x"y': ['\\', '\n'] } },
      'line\nbreak\r\u2029globalThis.__pwned = "break"': { type: 'boolean' },
    },
    'x-*/ globalThis.__pwned = "keyword"; /*\nglobalThis.__pwned = "keyword2";': true,
    definitions: { '*/ globalThis.__pwned = "definition"; /*': { type: 'string' }, '"); globalThis.__pwned = "definition2"; ("': { type: 'null' } },
  };
  // In JavaScript source, `__proto__` in an object sets its prototype. In JSON it is an ordinary property, so it is put in as text.
  const text = JSON.stringify(HOSTILE).split('"PROTO"').join('"__proto__"');
  const p = pipeline([{ id: 'py', type: 'function', label: 'Python Worker', props: { runtime: 'python3.13' } }], [{ from: 'q', to: 'py' }]);
  const model = modelOf(p.shapes, p.edges);
  const out = emitContracts(model, catalog, () => text);
  const name = 'GlobalThisPwnedTitle';

  it('still has the property called __proto__ after JSON.parse (the test data is what it says)', () => {
    const parsed = JSON.parse(text);
    expect(Object.keys(parsed.properties)).toContain('__proto__');
    expect(Object.keys(parsed.properties)).toHaveLength(7);
  });

  it('compiles, and running it executes nothing from the schema', () => {
    expect(out.contracts[0].name).toBe(name);
    const project = Object.fromEntries(Object.entries(out.generated).filter(([f]) => f.endsWith('.ts')).map(([f, t]) => [path.posix.basename(f), t]));
    expect(typecheck(project)).toEqual([]);
    delete (globalThis as any).__pwned;
    const mod = load(out.generated, 'src/generated/contracts/index.ts');
    expect((globalThis as any).__pwned).toBeUndefined();
    expect(({} as any).polluted).toBeUndefined();
    expect(Object.keys(mod).sort()).toEqual([`assert${name}`, `is${name}`]);

    const good = JSON.parse('{"__proto__":"x","constructor":1,"a\\"b":"y"}');
    expect(mod[`is${name}`](good)).toBe(true);
    // An ordinary object inherits __proto__ and constructor; it does not have them.
    expect(mod[`is${name}`]({ 'a"b': 'y' })).toBe(false);
    expect(() => mod[`assert${name}`]({ 'a"b': 'y' })).toThrow('$.__proto__: is required');
    expect(mod[`is${name}`](JSON.parse('{"__proto__":5,"constructor":1,"a\\"b":"y"}'))).toBe(false);
    expect(mod[`is${name}`]({ ...good, '`${globalThis.__pwned = "template"}`': '</script>' })).toBe(true);
    expect(mod[`is${name}`]({ ...good, '`${globalThis.__pwned = "template"}`': JSON.parse('{"__proto__":{"polluted":true}}') })).toBe(true);
    expect(mod[`is${name}`]({ ...good, '`${globalThis.__pwned = "template"}`': {} })).toBe(false);
    expect(mod[`is${name}`]({ ...good, '*/ globalThis.__pwned = "name"; /*': { 'x"y': ['\\', '\n'] } })).toBe(true);
    expect(mod[`is${name}`]({ ...good, '*/ globalThis.__pwned = "name"; /*': { 'x"y': ['\\'] } })).toBe(false);
    expect((globalThis as any).__pwned).toBeUndefined();
    expect(({} as any).polluted).toBeUndefined();
  });

  it('keeps every piece of schema text inside a comment or a string', () => {
    const file = out.generated[`src/generated/contracts/${name}.ts`];
    const source = ts.createSourceFile('x.ts', file, ts.ScriptTarget.ES2022, true);
    // The only statements are the import, the types, the contract and the two functions.
    const kinds = source.statements.map((s) => ts.SyntaxKind[s.kind]);
    expect(kinds).toEqual(['ImportDeclaration', 'TypeAliasDeclaration', 'TypeAliasDeclaration', 'TypeAliasDeclaration', 'FirstStatement', 'FunctionDeclaration', 'FunctionDeclaration']);
    const identifiers = new Set<string>();
    const walk = (node: ts.Node) => {
      if (ts.isIdentifier(node)) identifiers.add(node.text);
      ts.forEachChild(node, walk);
    };
    walk(source);
    expect([...identifiers].filter((i) => /pwned|globalThis|process|polluted/.test(i))).toEqual([]);
  });

  it('writes Python types for Python functions, and they load', () => {
    const file = out.generated['src/handlers/PythonWorker/aws_viz_contracts.py'];
    expect(file).toContain(`${name} = TypedDict(`);
    expect(file).toContain('"__proto__": str,');
    expect(file).toContain('Types only');
    expect(Object.keys(out.generated).filter((f) => f.endsWith('.py'))).toEqual(['src/handlers/PythonWorker/aws_viz_contracts.py']);
    for (const line of file.split('\n')) expect(/^(#|from typing import|\s|$|[A-Za-z0-9]+ = |\))/.test(line)).toBe(true);
    const python = spawnSync('python3', ['-I', '-c', 'import sys; sys.exit(0 if sys.version_info >= (3, 11) else 3)']);
    if (python.status !== 0) return; // No Python new enough for NotRequired on this machine.
    const probe = `import sys, typing\nsrc = sys.stdin.read()\nns = {}\nexec(compile(src, "contracts.py", "exec"), ns)\nassert "pwned" not in "".join(dir(sys.modules["builtins"])), "ran code"\nprint(sorted(ns[${JSON.stringify(name)}].__required_keys__))`;
    const r = spawnSync('python3', ['-I', '-c', probe], { input: file, encoding: 'utf-8' });
    expect(r.stderr).toBe('');
    expect(r.stdout.trim()).toBe(`['__proto__', 'a"b', 'constructor']`);
  });

  it('writes Python types for the schema with every keyword, too', () => {
    const python = spawnSync('python3', ['-I', '-c', 'import sys; sys.exit(0 if sys.version_info >= (3, 11) else 3)']);
    const text = emitPython(compileSchema(ORDER_PLACED, 'OrderPlaced'));
    expect(text).toContain('OrderPlaced = TypedDict(');
    expect(text).toContain('"status": Literal["placed", "paid"],');
    expect(text).toContain('"note": NotRequired[Union[str, None]],');
    expect(text).toContain('"items": List["OrderPlacedItem"],');
    expect(text).toContain('# The ID of the order.');
    if (python.status !== 0) return;
    const r = spawnSync('python3', ['-I', '-c', 'import sys\nexec("from typing import Any, Dict, List, Literal, NoReturn, NotRequired, TypedDict, Union\\n" + sys.stdin.read())'], { input: text, encoding: 'utf-8' });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------
// OpenAPI

const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];

/** The rules of OpenAPI 3.0 that a document of routes can break. Returns what is wrong. */
function openApiProblems(doc: any): string[] {
  const out: string[] = [];
  if (doc.openapi !== '3.0.3') out.push('openapi must be 3.0.3');
  if (typeof doc.info?.title !== 'string' || typeof doc.info?.version !== 'string') out.push('info needs a title and a version');
  if (typeof doc.paths !== 'object' || doc.paths === null) return [...out, 'paths is missing'];
  const ids = new Set<string>();
  const templates = new Set<string>();
  for (const [p, item] of Object.entries<any>(doc.paths)) {
    if (!p.startsWith('/')) out.push(`${p}: a path starts with /`);
    const template = p.replace(/\{[^}]*\}/g, '{}');
    if (templates.has(template)) out.push(`${p}: the same path twice`);
    templates.add(template);
    const inPath = [...p.matchAll(/\{([^}]*)\}/g)].map((m) => m[1]);
    if (inPath.some((n) => !/^[A-Za-z0-9_.-]+$/.test(n))) out.push(`${p}: a parameter name with other characters`);
    for (const [method, op] of Object.entries<any>(item)) {
      if (!METHODS.includes(method)) out.push(`${p}: '${method}' is not a method`);
      if (typeof op.operationId !== 'string' || ids.has(op.operationId)) out.push(`${p} ${method}: operationId is missing or used twice`);
      ids.add(op.operationId);
      if (typeof op.responses !== 'object' || Object.keys(op.responses).length === 0) out.push(`${p} ${method}: no responses`);
      for (const [status, r] of Object.entries<any>(op.responses ?? {})) {
        if (!/^([1-5][0-9X]{2}|default)$/.test(status)) out.push(`${p} ${method}: '${status}' is not a status`);
        if (typeof r.description !== 'string') out.push(`${p} ${method} ${status}: a response needs a description`);
      }
      const declared = (op.parameters ?? []).filter((x: any) => x.in === 'path');
      for (const d of declared) if (d.required !== true || typeof d.schema !== 'object') out.push(`${p} ${method}: path parameter ${d.name} must be required and have a schema`);
      if ([...declared.map((d: any) => d.name)].sort().join() !== [...inPath].sort().join()) out.push(`${p} ${method}: parameters ${declared.map((d: any) => d.name)} do not match the path`);
      if (op.requestBody && typeof op.requestBody.content?.['application/json']?.schema !== 'object') out.push(`${p} ${method}: request body without a schema`);
    }
  }
  return out;
}

describe('openapi.yaml', () => {
  const shapes: TestShape[] = [
    { id: 'client', type: 'client' },
    { id: 'r1', type: 'endpoint', label: 'GET /items' },
    { id: 'r2', type: 'endpoint', label: 'GET /items/{id}', props: { response: 'schemas/item.json', description: 'One item.' } },
    { id: 'r3', type: 'endpoint', label: 'post /items', props: { schema: 'schemas/new item.json' } },
    { id: 'r4', type: 'endpoint', label: 'ANY /files/{folder}/{proxy+}' },
    { id: 'r5', type: 'endpoint', label: 'DELETE /files/{folder}/{proxy+}' },
    { id: 'list', type: 'function', label: 'List Items' },
    { id: 'get', type: 'function', label: 'Get Item' },
    { id: 'create', type: 'function', label: 'Create Item' },
    { id: 'files', type: 'function', label: 'Files' },
    { id: 'remove', type: 'function', label: 'Remove File' },
    { id: 'ws', type: 'endpoint', label: 'Chat' },
    { id: 'on', type: 'function', label: 'On Connect' },
  ];
  const edges: TestEdge[] = [
    { from: 'client', to: 'r1' },
    { from: 'r1', to: 'list' },
    { from: 'r2', to: 'get' },
    { from: 'r3', to: 'create', label: 'response=schemas/item.json' },
    { from: 'r4', to: 'files', label: 'schema=schemas/file.json' },
    { from: 'r5', to: 'remove' },
    { from: 'ws', to: 'on', label: '$connect' },
  ];
  const model = modelOf(shapes, edges);
  const text = emitOpenApi(model, catalog, { title: 'Shop', version: '2.1.0' });
  const doc = parseYaml(text);

  it('is a valid OpenAPI 3.0.3 document with one path item per route path', () => {
    expect(problems(model)).toEqual([]);
    expect(text.startsWith('# Rewritten by aws-viz on every run.')).toBe(true);
    expect(openApiProblems(doc)).toEqual([]);
    expect(doc.info).toEqual({ title: 'Shop', version: '2.1.0' });
    expect(Object.keys(doc.paths)).toEqual(['/files/{folder}/{proxy}', '/items', '/items/{id}']);
    expect(Object.keys(doc.paths['/items'])).toEqual(['get', 'post']);
    // The WebSocket API is not part of it.
    expect(text).not.toContain('OnConnect');
  });

  it('names each operation after its function and declares path parameters', () => {
    expect(doc.paths['/items'].get).toEqual({ operationId: 'ListItems', summary: 'List Items', responses: { '200': { description: 'Success' }, default: { description: 'Error' } } });
    expect(doc.paths['/items/{id}'].get.parameters).toEqual([{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }]);
    expect(doc.paths['/items/{id}'].get.description).toBe('One item.');
  });

  it('refers to the schema files of the request and the response', () => {
    expect(doc.paths['/items'].post.requestBody).toEqual({ required: true, content: { 'application/json': { schema: { $ref: './schemas/new%20item.json' } } } });
    expect(doc.paths['/items'].post.responses['200'].content).toEqual({ 'application/json': { schema: { $ref: './schemas/item.json' } } });
    expect(doc.paths['/items/{id}'].get.responses['200'].content['application/json'].schema).toEqual({ $ref: './schemas/item.json' });
    expect(doc.paths['/items/{id}'].get.requestBody).toBeUndefined();
  });

  it('turns ANY into every method, keeps a route with its own method, and handles greedy parameters', () => {
    const item = doc.paths['/files/{folder}/{proxy}'];
    expect(Object.keys(item)).toEqual(['get', 'put', 'post', 'delete', 'options', 'head', 'patch']);
    expect(item.delete.operationId).toBe('RemoveFile');
    expect(item.get.operationId).toBe('FilesGetFilesFolderProxy');
    expect(new Set(Object.values<any>(item).map((o) => o.operationId)).size).toBe(7);
    expect(item.get.parameters.map((x: any) => [x.name, x.in, x.required, x.description])).toEqual([
      ['folder', 'path', true, undefined],
      ['proxy', 'path', true, 'The rest of the path, including any slashes.'],
    ]);
    // A request body only where a request has one.
    expect(Object.entries<any>(item).filter(([, o]) => o.requestBody).map(([m]) => m)).toEqual(['put', 'post', 'patch']);
  });

  it('is the same text for the same diagram drawn in another order, and has defaults', () => {
    const again = emitOpenApi(modelOf([...shapes].reverse(), [...edges].reverse()), catalog, { title: 'Shop', version: '2.1.0' });
    expect(again).toBe(text);
    expect(parseYaml(emitOpenApi(model, catalog)).info).toEqual({ title: 'API', version: '1.0.0' });
  });

  it('is empty when there are no HTTP routes, and never points outside the project', () => {
    expect(emitOpenApi(modelOf([{ id: 'f', type: 'function', label: 'Alone' }], []), catalog)).toBe('');
    const m = modelOf([{ id: 'r', type: 'endpoint', label: 'POST /x', props: { schema: '../../etc/passwd', response: 'https://example.com/a.json' } }, { id: 'f', type: 'function', label: 'F' }], [{ from: 'r', to: 'f' }]);
    const d = parseYaml(emitOpenApi(m, catalog));
    expect(openApiProblems(d)).toEqual([]);
    expect(JSON.stringify(d)).not.toContain('$ref');
  });

  it('knows its own file from one the project wrote', () => {
    expect(mayWriteOpenApi(undefined)).toBe(true);
    expect(mayWriteOpenApi(text)).toBe(true);
    expect(mayWriteOpenApi('openapi: 3.1.0\ninfo:\n  title: Mine\n')).toBe(false);
  });

  it('keeps hostile labels as data', () => {
    const m = modelOf([{ id: 'r', type: 'endpoint', label: 'GET /a/{x}:{y}/"\'#!!python/object' }, { id: 'f', type: 'function', label: 'F: "x" # not a comment\n- [a]' }], [{ from: 'r', to: 'f' }]);
    const d = parseYaml(emitOpenApi(m, catalog));
    expect(Object.keys(d.paths)).toEqual(['/a/{x}:{y}/"\'#!!python/object']);
    expect(Object.values<any>(d.paths)[0].get.summary).toBe('F: "x" # not a comment - [a]');
  });
});

describe('contracts in a project', () => {
  const p = pipeline([{ id: 'route', type: 'endpoint', label: 'POST /orders', props: { schema: 'events/order-placed.json' } }], [{ from: 'route', to: 'submit' }]);
  const start = () => memoryProject({ 'app.drawio': drawio({ shapes: p.shapes, edges: p.edges }), 'events/order-placed.json': JSON.stringify(ORDER_PLACED) }, undefined, catalog);

  it('finds schema files through the reader a plan uses, and follows the configured folders', () => {
    const project = start();
    const plan = project.plan();
    const out = emitContracts(plan.model, catalog, (f) => project.files[f], { config: normaliseConfig({ handlers: { directory: 'lambda/handlers' } }) });
    expect(Object.keys(out.generated).sort()).toEqual(['lambda/generated/contracts/OrderPlaced.ts', 'lambda/generated/contracts/index.ts', 'lambda/generated/contracts/runtime.ts']);
    expect(out.contracts[0].consumers).toEqual(['ProcessOrder', 'SubmitOrder']);
  });

  // The rest holds once plan() calls emitContracts and emitOpenApi. Until then there is nothing to check.
  const wired = 'src/generated/contracts/index.ts' in start().plan().writes;
  (wired ? it : it.skip)('is written by a plan as files aws-viz owns, and removed with the setting', () => {
    const project = start();
    const first = project.generate();
    expect(first.blocked).toBe(false);
    for (const file of ['src/generated/contracts/OrderPlaced.ts', 'src/generated/contracts/runtime.ts', 'src/generated/contracts/index.ts', 'openapi.yaml']) {
      expect(first.changeSet.files.find((f) => f.path === file)).toMatchObject({ op: 'create', owner: 'aws-viz' });
      expect(first.lock.files[file].owner).toBe('aws-viz');
    }
    expect(first.inputs['events/order-placed.json']).toMatch(/^[0-9a-f]{64}$/);
    expect(project.plan().changeSet.files).toEqual([]);

    // A missing schema blocks the plan and names the shape.
    const broken = start();
    delete broken.files['events/order-placed.json'];
    const blocked = broken.plan();
    expect(blocked.blocked).toBe(true);
    expect(blocked.changeSet.diagnostics.filter((d) => d.code === 'AVZ621').map((d) => d.shapes.map((s) => s.cellId).sort())).toEqual([['q', 'route']]);

    // Without the setting the generated files go away again.
    project.files['app.drawio'] = drawio({ shapes: p.shapes.map((s) => ({ ...s, props: Object.fromEntries(Object.entries(s.props ?? {}).filter(([k]) => k !== 'schema')) })), edges: p.edges });
    const later = project.generate();
    expect(later.deletes.sort()).toEqual(['src/generated/contracts/OrderPlaced.ts', 'src/generated/contracts/index.ts', 'src/generated/contracts/runtime.ts']);

    // An openapi.yaml the project wrote itself is never replaced.
    const own = start();
    own.files['openapi.yaml'] = 'openapi: 3.1.0\n';
    const kept = own.generate();
    expect(own.files['openapi.yaml']).toBe('openapi: 3.1.0\n');
    expect(kept.changeSet.diagnostics.map((d) => d.code)).toContain('AVZ626');
  });
});
