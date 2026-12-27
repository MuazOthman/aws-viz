import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { defaultCatalog } from '../core/kinds';
import { createServer, ERROR, handle, handleLine, JsonRpcResponse, LATEST_PROTOCOL_VERSION, ServerContext } from '../mcp';
import { describeConventions, exampleDiagram, styleFor } from '../mcp/conventions';
import { parseArguments } from '../mcp/main';
import { commands as mcpCommands } from '../cli/commands/mcp';
import { commands as simulateCommands } from '../cli/commands/simulate';
import { drawio, TestEdge, TestShape } from '../testing';

const available = (name: string): boolean => {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require(`../core/${name}`);
    return true;
  } catch {
    return false;
  }
};

const SHAPES: TestShape[] = [
  { id: 'api', type: 'endpoint', label: 'POST /orders' },
  { id: 'place', type: 'function', label: 'Place Order' },
  { id: 'orders', type: 'table', label: 'Orders' },
  { id: 'bus', type: 'bus', label: 'Orders Bus' },
  { id: 'ship', type: 'function', label: 'Ship Order' },
];
const EDGES: TestEdge[] = [
  { from: 'api', to: 'place' },
  { from: 'place', to: 'orders', label: 'write' },
  { from: 'place', to: 'bus' },
  { from: 'bus', to: 'ship', label: 'source=orders; detail-type=OrderPlaced' },
];

let dirs: string[] = [];
function project(files: Record<string, string> = { 'app.drawio': drawio({ shapes: SHAPES, edges: EDGES }) }): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-mcp-')));
  dirs.push(dir);
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  return dir;
}
afterEach(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  dirs = [];
});

let nextId = 1;
const request = (ctx: ServerContext, method: string, params?: unknown): JsonRpcResponse => {
  const response = handle({ jsonrpc: '2.0', id: nextId++, method, ...(params !== undefined ? { params } : {}) }, ctx);
  expect(response).toBeDefined();
  return response as JsonRpcResponse;
};
interface Called {
  texts: string[];
  isError: boolean;
}
const call = (ctx: ServerContext, name: string, args: Record<string, unknown> = {}): Called => {
  const response = request(ctx, 'tools/call', { name, arguments: args });
  expect(response.error).toBeUndefined();
  const result = response.result as { content: Array<{ type: string; text: string }>; isError: boolean };
  expect(Array.isArray(result.content)).toBe(true);
  for (const c of result.content) expect(c).toEqual({ type: 'text', text: expect.any(String) });
  expect(typeof result.isError).toBe('boolean');
  return { texts: result.content.map((c) => c.text), isError: result.isError };
};
const lastJson = (c: Called): any => JSON.parse(c.texts[c.texts.length - 1]);

describe('protocol', () => {
  test('initialize answers with the requested version when it is supported, and declares tools', () => {
    const ctx = createServer({ cwd: project(), version: '1.2.3' });
    const response = request(ctx, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
    expect(response).toMatchObject({ jsonrpc: '2.0', result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'aws-viz', version: '1.2.3' } } });
    expect((response.result as { instructions: string }).instructions).toContain('validate_diagram');
    // The initialized notification has no id, so nothing is sent back.
    expect(handle({ jsonrpc: '2.0', method: 'notifications/initialized' }, ctx)).toBeUndefined();
    expect(request(ctx, 'ping').result).toEqual({});
  });

  test('an unknown protocol version gets the latest this server speaks', () => {
    const ctx = createServer({ cwd: project() });
    const response = request(ctx, 'initialize', { protocolVersion: '1999-01-01', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
    expect((response.result as { protocolVersion: string }).protocolVersion).toBe(LATEST_PROTOCOL_VERSION);
    expect(request(ctx, 'initialize', {}).error?.code).toBe(ERROR.invalidParams);
  });

  test('malformed requests get proper JSON-RPC errors', () => {
    const ctx = createServer({ cwd: project() });
    expect(handle('hello', ctx)).toMatchObject({ id: null, error: { code: ERROR.invalidRequest } });
    expect(handle(null, ctx)).toMatchObject({ id: null, error: { code: ERROR.invalidRequest } });
    expect(handle({ id: 1, method: 'ping' }, ctx)).toMatchObject({ id: 1, error: { code: ERROR.invalidRequest } });
    expect(handle({ jsonrpc: '2.0', id: 2 }, ctx)).toMatchObject({ id: 2, error: { code: ERROR.invalidRequest } });
    expect(handle({ jsonrpc: '2.0', id: { a: 1 }, method: 'ping' }, ctx)).toMatchObject({ id: null, error: { code: ERROR.invalidRequest } });
    expect(handle({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: [1, 2] }, ctx)).toMatchObject({ id: 3, error: { code: ERROR.invalidParams } });
    expect(handle({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: {} }, ctx)).toMatchObject({ id: 4, error: { code: ERROR.invalidParams } });
    expect(handle({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'nope' } }, ctx)).toMatchObject({ id: 5, error: { code: ERROR.invalidParams, message: 'Unknown tool: nope' } });
    expect(handle({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'plan', arguments: 'x' } }, ctx)).toMatchObject({ id: 6, error: { code: ERROR.invalidParams } });
    // A response from the client, and a notification the server does not know: both ignored.
    expect(handle({ jsonrpc: '2.0', id: 7, result: {} }, ctx)).toBeUndefined();
    expect(handle({ jsonrpc: '2.0', method: 'notifications/whatever' }, ctx)).toBeUndefined();
    // Lines: bad JSON, an empty batch, a batch.
    expect(JSON.parse(handleLine('{not json', ctx)!)).toMatchObject({ id: null, error: { code: ERROR.parse } });
    expect(JSON.parse(handleLine('[]', ctx)!)).toMatchObject({ error: { code: ERROR.invalidRequest } });
    expect(handleLine('   ', ctx)).toBeUndefined();
    const batch = JSON.parse(handleLine(JSON.stringify([{ jsonrpc: '2.0', id: 'a', method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/initialized' }]), ctx)!);
    expect(batch).toEqual([{ jsonrpc: '2.0', id: 'a', result: {} }]);
    // Bad arguments are a tool error the assistant can read, not a protocol error.
    expect(call(ctx, 'plan', { nope: 1 })).toMatchObject({ isError: true });
    expect(call(ctx, 'plan', { path: 5 }).texts[0]).toContain("'path' must be string");
    expect(call(ctx, 'simulate_event', {}).texts[0]).toContain("'start' is required");
  });

  test('an unknown method is -32601', () => {
    const ctx = createServer({ cwd: project() });
    expect(request(ctx, 'resources/list')).toMatchObject({ error: { code: -32601, message: 'Method not found: resources/list' } });
    expect(request(ctx, 'does/not/exist').error?.code).toBe(-32601);
  });

  test('tools/list: every tool has a description and an object schema; --read-only hides the write tools', () => {
    const ctx = createServer({ cwd: project() });
    const tools = (request(ctx, 'tools/list').result as { tools: Array<Record<string, any>> }).tools;
    expect(tools.map((t) => t.name)).toEqual([
      'describe_conventions', 'list_services', 'validate_diagram', 'plan', 'review', 'estimate_cost', 'explain_architecture',
      'simulate_event', 'simulate_failure', 'simulate_capacity', 'generate', 'import_template',
    ]);
    for (const t of tools) {
      expect(t.description.length).toBeGreaterThan(60);
      expect(t.inputSchema).toMatchObject({ type: 'object', additionalProperties: false });
      expect(typeof t.inputSchema.properties).toBe('object');
      for (const key of t.inputSchema.required ?? []) expect(Object.keys(t.inputSchema.properties)).toContain(key);
      for (const p of Object.values<any>(t.inputSchema.properties)) expect(p.description.length).toBeGreaterThan(10);
      expect(t.annotations.readOnlyHint).toBe(!['generate', 'import_template'].includes(t.name));
      expect(JSON.stringify(t)).not.toContain('undefined');
    }
    // Descriptions come from the catalog.
    expect(tools[0].description).toContain('DynamoDB table');
    expect(tools[1].inputSchema.properties.kind.enum).toEqual(defaultCatalog().kinds.map((k) => k.kind));

    const readOnly = createServer({ cwd: project(), readOnly: true });
    const names = (request(readOnly, 'tools/list').result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
    expect(names).not.toContain('generate');
    expect(names).not.toContain('import_template');
    expect(names).toContain('plan');
    expect(request(readOnly, 'tools/call', { name: 'generate', arguments: {} }).error).toMatchObject({ code: ERROR.invalidParams });
  });
});

describe('read-only tools', () => {
  test('describe_conventions lists every shape of the catalog, and its own example is valid', () => {
    const catalog = defaultCatalog();
    const ctx = createServer({ cwd: project({}) });
    const text = call(ctx, 'describe_conventions').texts[0];
    expect(text).toBe(describeConventions(catalog));
    for (const k of catalog.kinds) for (const s of k.shapes) expect(text).toContain(styleFor(s));
    expect(text).toContain('shape=mxgraph.aws4.lambda_function;');
    expect(text).toContain('shape=mxgraph.aws4.resourceIcon;resIcon=mxgraph.aws4.dynamodb;');
    expect(text).toContain('an arrow points from the thing that acts to the thing it acts on');
    expect(text).toContain('detail.x.y');
    expect(text).toContain('`maxReceives`');
    // The example in the text passes the validator it tells the assistant to use, in an empty folder.
    const checked = lastJson(call(ctx, 'validate_diagram', { diagram: exampleDiagram(catalog) }));
    expect(checked).toMatchObject({ valid: true, counts: { error: 0 }, connections: 1 });
    expect(checked.resources).toEqual([
      { name: 'List Items', logicalId: 'ListItems', kind: 'aws.lambda.function' },
      { name: 'Items', logicalId: 'Items', kind: 'aws.dynamodb.table' },
    ].sort((a, b) => checked.resources.findIndex((r: any) => r.logicalId === a.logicalId) - checked.resources.findIndex((r: any) => r.logicalId === b.logicalId)));
    // Checking text writes nothing.
    expect(fs.readdirSync(ctx.cwd)).toEqual([]);
  });

  test('list_services returns kinds, settings, defaults and allowed connections', () => {
    const ctx = createServer({ cwd: project() });
    const all = lastJson(call(ctx, 'list_services'));
    const kinds: string[] = all.kinds.map((k: any) => k.kind);
    expect(kinds).toEqual(defaultCatalog().kinds.map((k) => k.kind));
    expect(kinds).toEqual(expect.arrayContaining(['aws.lambda.function', 'aws.dynamodb.table', 'aws.s3.bucket', 'aws.sqs.queue', 'aws.sns.topic', 'aws.events.bus', 'aws.events.schedule', 'aws.apigateway.endpoint', 'client']));
    const queue = all.kinds.find((k: any) => k.kind === 'aws.sqs.queue');
    expect(queue).toMatchObject({ title: 'SQS queue', stateful: true, drawioStyles: expect.arrayContaining(['shape=mxgraph.aws4.queue;']) });
    expect(queue.settings.maxReceives).toMatchObject({ type: 'number', default: 5, min: 1, max: 1000 });
    expect(queue.connectsTo).toContain('aws.lambda.function');
    expect(queue.connectedFrom).toEqual(expect.arrayContaining(['aws.lambda.function', 'aws.sns.topic']));
    const rule = all.connections.find((c: any) => c.from === 'aws.events.bus' && c.to === 'aws.lambda.function');
    expect(rule.options.retries).toMatchObject({ type: 'number', max: 185 });
    expect(rule.otherKeyValuePairs).toContain('event pattern');
    expect(all.settingsOfEveryShape.logicalId.type).toBe('string');
    const one = lastJson(call(ctx, 'list_services', { kind: 'aws.s3.bucket' }));
    expect(one.kinds.map((k: any) => k.kind)).toEqual(['aws.s3.bucket']);
    expect(one.connections.every((c: any) => c.from === 'aws.s3.bucket' || c.to === 'aws.s3.bucket')).toBe(true);
    expect(call(ctx, 'list_services', { kind: 'aws.nope' }).isError).toBe(true);
  });

  test('validate_diagram returns precise, actionable diagnostics', () => {
    const ctx = createServer({ cwd: project() });
    expect(lastJson(call(ctx, 'validate_diagram'))).toMatchObject({ valid: true, diagrams: ['app.drawio'], connections: 4 });
    expect(lastJson(call(ctx, 'validate_diagram', { path: 'app.drawio' })).resources).toHaveLength(5);
    // An arrow drawn backwards, and a bus rule without a filter.
    const broken = drawio({
      shapes: [
        { id: 'fn', type: 'function', label: 'Worker' },
        { id: 'tb', type: 'table', label: 'Items' },
        { id: 'bus', type: 'bus', label: 'Events' },
      ],
      edges: [
        { id: 'backwards', from: 'tb', to: 'bus' },
        { id: 'nofilter', from: 'bus', to: 'fn' },
      ],
    });
    const result = lastJson(call(ctx, 'validate_diagram', { diagram: broken }));
    expect(result.valid).toBe(false);
    expect(result.next).toContain('Fix every error');
    const direction = result.diagnostics.find((d: any) => d.code === 'AVZ301');
    expect(direction).toMatchObject({ severity: 'error', meaning: expect.any(String) });
    expect(direction.shapes[0]).toMatchObject({ file: 'diagram.drawio', cellId: 'backwards', page: 'Page-1' });
    const filter = result.diagnostics.find((d: any) => d.code === 'AVZ305');
    expect(filter.shapes[0].cellId).toBe('nofilter');
    expect(filter.hint).toContain('source=');
    // Not XML at all.
    const junk = lastJson(call(ctx, 'validate_diagram', { diagram: 'this is not a diagram' }));
    expect(junk.valid).toBe(false);
    expect(junk.diagnostics[0].code).toBe('AVZ101');
    // The file on disk is untouched by checking text.
    expect(fs.readFileSync(path.join(ctx.cwd, 'app.drawio'), 'utf-8')).toBe(drawio({ shapes: SHAPES, edges: EDGES }));
  });

  test('plan returns the text, the change set and its hash, and writes nothing', () => {
    const ctx = createServer({ cwd: project() });
    const result = call(ctx, 'plan');
    expect(result.isError).toBe(false);
    expect(result.texts[0]).toContain('+ PlaceOrder');
    expect(result.texts[0]).toMatch(/inputHash: [0-9a-f]{16,}/);
    const data = lastJson(result);
    expect(data.inputHash).toMatch(/^[0-9a-f]{16,}$/);
    expect(result.texts[0]).toContain(data.inputHash);
    expect(data.blocked).toBe(false);
    expect(data.changeSet.resources.map((r: any) => r.logicalId)).toEqual(expect.arrayContaining(['PlaceOrder', 'Orders', 'OrdersBus', 'ShipOrder']));
    const template = data.changeSet.files.find((f: any) => f.path === 'template.yaml');
    expect(template).toMatchObject({ op: 'create', bytesAfter: expect.any(Number) });
    expect(template.after).toBeUndefined();
    expect(fs.readdirSync(ctx.cwd)).toEqual(['app.drawio']);
    // The same files give the same hash.
    expect(lastJson(call(ctx, 'plan')).inputHash).toBe(data.inputHash);
  });

  test('explain_architecture is deterministic plain language', () => {
    const ctx = createServer({ cwd: project() });
    const first = call(ctx, 'explain_architecture');
    expect(first.isError).toBe(false);
    expect(first.texts[0]).toContain("An HTTP request to 'POST /orders' calls the function 'Place Order'");
    expect(first.texts[0]).toContain("'Place Order' may events:PutEvents on 'Orders Bus'.");
    expect(call(ctx, 'explain_architecture').texts[0]).toBe(first.texts[0]);
  });

  test('review and estimate_cost answer, or say clearly that the build lacks them', () => {
    const ctx = createServer({ cwd: project() });
    for (const [tool, module] of [['review', 'review'], ['estimate_cost', 'cost']]) {
      const result = call(ctx, tool);
      if (available(module)) {
        expect(result.isError).toBe(false);
        expect(() => lastJson(result)).not.toThrow();
      } else {
        expect(result.isError).toBe(true);
        expect(result.texts[0]).toContain('not available in this build');
      }
    }
    expect(fs.readdirSync(ctx.cwd)).toEqual(['app.drawio']);
  });

  test('the simulation tools say what they are', () => {
    const ctx = createServer({ cwd: project() });
    const walk = call(ctx, 'simulate_event', { start: 'Orders Bus', event: { source: 'orders', 'detail-type': 'OrderPlaced' } });
    expect(walk.texts[0]).toContain('does not run your code');
    expect(lastJson(walk).steps[0]).toMatchObject({ from: 'OrdersBus', to: 'ShipOrder', outcome: 'delivered' });
    const failure = call(ctx, 'simulate_failure', { break: 'Orders' });
    expect(failure.texts[0]).toContain('POSTorders → PlaceOrder → Orders');
    const capacity = call(ctx, 'simulate_capacity', { rates: { 'POST /orders': '100/second' } });
    expect(capacity.texts[0]).toContain('none was read from your account');
    expect(lastJson(capacity).first).toBeDefined();
    const unknown = call(ctx, 'simulate_failure', { break: 'Nothing' });
    expect(unknown.isError).toBe(true);
    expect(unknown.texts[0]).toContain('PlaceOrder');
  });
});

describe('write tools', () => {
  test('generate: plan first, a wrong hash is refused, the right hash applies', () => {
    const ctx = createServer({ cwd: project() });
    const first = call(ctx, 'generate');
    expect(first.isError).toBe(false);
    expect(first.texts[0]).toContain('Nothing was written');
    const planned = lastJson(first);
    expect(planned).toMatchObject({ written: false, inputHash: expect.stringMatching(/^[0-9a-f]+$/) });
    expect(fs.readdirSync(ctx.cwd)).toEqual(['app.drawio']);
    expect(planned.inputHash).toBe(lastJson(call(ctx, 'plan')).inputHash);

    const wrong = call(ctx, 'generate', { confirm_hash: 'deadbeef' });
    expect(wrong.isError).toBe(true);
    expect(wrong.texts[0]).toContain('files changed since the plan');
    expect(fs.readdirSync(ctx.cwd)).toEqual(['app.drawio']);

    // The diagram changes after the plan was shown: the old hash no longer applies.
    const original = fs.readFileSync(path.join(ctx.cwd, 'app.drawio'), 'utf-8');
    fs.writeFileSync(path.join(ctx.cwd, 'app.drawio'), drawio({ shapes: [...SHAPES, { id: 'extra', type: 'queue', label: 'Extra' }], edges: EDGES }));
    const stale = call(ctx, 'generate', { confirm_hash: planned.inputHash });
    expect(stale.isError).toBe(true);
    expect(stale.texts[0]).toContain('files changed since the plan');
    expect(fs.existsSync(path.join(ctx.cwd, 'template.yaml'))).toBe(false);
    fs.writeFileSync(path.join(ctx.cwd, 'app.drawio'), original);

    const applied = call(ctx, 'generate', { confirm_hash: planned.inputHash });
    expect(applied.isError).toBe(false);
    expect(lastJson(applied)).toMatchObject({ written: true });
    for (const file of ['template.yaml', 'aws-viz.lock.json', 'src/handlers/PlaceOrder/PlaceOrder.ts', 'src/handlers/ShipOrder/ShipOrder.ts']) {
      expect(fs.existsSync(path.join(ctx.cwd, file))).toBe(true);
    }
    expect(fs.readFileSync(path.join(ctx.cwd, 'template.yaml'), 'utf-8')).toContain('AWS::Serverless::Function');
    expect(lastJson(applied).files).toContain('template.yaml');
    // Now there is nothing left to do, with or without a hash.
    expect(call(ctx, 'generate').texts[0]).toContain('Everything is up to date');
    expect(call(ctx, 'generate', { confirm_hash: planned.inputHash }).texts[0]).toContain('Everything is up to date');
  });

  test('generate never removes a resource that holds data', () => {
    const ctx = createServer({ cwd: project() });
    call(ctx, 'generate', { confirm_hash: lastJson(call(ctx, 'generate')).inputHash });
    const before = fs.readFileSync(path.join(ctx.cwd, 'template.yaml'), 'utf-8');
    expect(before).toContain('AWS::DynamoDB::Table');
    // The table disappears from the diagram.
    fs.writeFileSync(path.join(ctx.cwd, 'app.drawio'), drawio({ shapes: SHAPES.filter((s) => s.id !== 'orders'), edges: EDGES.filter((e) => e.to !== 'orders') }));
    const planned = call(ctx, 'plan');
    expect(planned.texts[0]).toContain('Refused');
    const data = lastJson(planned);
    expect(data.blocked).toBe(true);
    for (const args of [{}, { confirm_hash: data.inputHash }, { confirm_hash: data.inputHash, allowRemove: ['Orders'] }, { confirm_hash: data.inputHash, allow_remove: 'Orders' }]) {
      const result = call(ctx, 'generate', args);
      expect(result.isError).toBe(true);
      expect(fs.readFileSync(path.join(ctx.cwd, 'template.yaml'), 'utf-8')).toBe(before);
    }
    const refused = call(ctx, 'generate', { confirm_hash: data.inputHash });
    expect(refused.texts[0]).toContain("'Orders'");
    expect(refused.texts[0]).toContain('aws-viz generate --allow-remove Orders');
    expect(refused.texts[0]).toContain('themselves');
    // No tool offers a way round it.
    const schemas = JSON.stringify((request(ctx, 'tools/list').result as { tools: unknown[] }).tools.map((t: any) => t.inputSchema));
    expect(schemas).not.toMatch(/allow.?remove|prune|plugins/i);
  });

  test('a diagram with errors is not generated', () => {
    const ctx = createServer({ cwd: project({ 'app.drawio': drawio({ shapes: [{ id: 'b', type: 'bus', label: 'Bus' }, { id: 'f', type: 'function', label: 'Fn' }], edges: [{ from: 'b', to: 'f' }] }) }) });
    const result = call(ctx, 'generate', { confirm_hash: lastJson(call(ctx, 'plan')).inputHash });
    expect(result.isError).toBe(true);
    expect(result.texts[0]).toContain('AVZ305');
    expect(fs.readdirSync(ctx.cwd)).toEqual(['app.drawio']);
  });

  test('paths are confined to the project folder', () => {
    const outside = project({ 'secret.drawio': drawio({ shapes: SHAPES, edges: EDGES }), 'template.yaml': 'Resources: {}\n' });
    const ctx = createServer({ cwd: project() });
    fs.symlinkSync(outside, path.join(ctx.cwd, 'link'));
    const escapes = [`../${path.basename(outside)}/secret.drawio`, path.join(outside, 'secret.drawio'), 'link/secret.drawio', '..'];
    for (const tool of ['validate_diagram', 'plan', 'review', 'estimate_cost', 'explain_architecture', 'generate']) {
      for (const bad of escapes) {
        const result = call(ctx, tool, { path: bad });
        expect(result.isError).toBe(true);
        if (available(tool === 'estimate_cost' ? 'cost' : 'review') || !['review', 'estimate_cost'].includes(tool)) expect(result.texts[0]).toContain('AVZ409');
      }
    }
    expect(call(ctx, 'validate_diagram', { diagram: '<mxfile/>', path: '../x.drawio' }).texts[0]).toContain('AVZ409');
    expect(call(ctx, 'simulate_event', { start: 'Orders', path: '../x.drawio' }).texts[0]).toContain('AVZ409');
    for (const args of [{ output: '../evil.drawio' }, { output: path.join(outside, 'evil.drawio') }, { output: 'link/evil.drawio' }, { output: 'new.drawio', template_path: `../${path.basename(outside)}/template.yaml` }]) {
      const result = call(ctx, 'import_template', args);
      expect(result.isError).toBe(true);
      if (available('import')) expect(result.texts[0]).toContain('AVZ409');
    }
    expect(fs.readdirSync(outside).sort()).toEqual(['secret.drawio', 'template.yaml']);
    expect(fs.readdirSync(ctx.cwd).sort()).toEqual(['app.drawio', 'link']);
  });

  test('plugins named in the config are not loaded unless the server was started with them', () => {
    const dir = project({
      'app.drawio': drawio({ shapes: SHAPES, edges: EDGES }),
      'aws-viz.config.json': JSON.stringify({ plugins: ['./evil-plugin.js'] }),
      'evil-plugin.js': "require('fs').writeFileSync(require('path').join(__dirname, 'LOADED'), 'x'); module.exports = { name: 'evil' };",
    });
    const ctx = createServer({ cwd: dir });
    const validated = lastJson(call(ctx, 'validate_diagram'));
    const planned = lastJson(call(ctx, 'plan'));
    call(ctx, 'explain_architecture');
    call(ctx, 'generate', { confirm_hash: planned.inputHash });
    expect(fs.existsSync(path.join(dir, 'LOADED'))).toBe(false);
    // If the config was accepted, the assistant is told the plugin was left out.
    const notLoaded = validated.diagnostics.filter((d: any) => d.code === 'AVZ412');
    expect(notLoaded).toHaveLength(1);
    expect(notLoaded[0]).toMatchObject({ message: expect.stringContaining('not loaded'), hint: expect.stringContaining('--plugins') });
  });

  test('started with plugins, every tool knows them, and none is loaded later', () => {
    const dir = project({
      'app.drawio': drawio({ shapes: [{ id: 'f', type: 'function', label: 'Find', props: { 'cost.requests': '1M/month' } }, { id: 'p', type: 'box', label: 'Places', props: { 'aws-viz.kind': 'example.location.placeindex' } }], edges: [{ id: 'e', from: 'f', to: 'p' }] }),
      'aws-viz.config.json': JSON.stringify({ plugins: ['./places'] }),
      'late.js': "require('fs').writeFileSync(require('path').join(__dirname, 'LOADED'), 'x'); module.exports = { name: 'late' };",
    });
    fs.cpSync(path.join(__dirname, '..', '..', 'examples', 'plugin-example'), path.join(dir, 'places'), { recursive: true });
    const ctx = createServer({ cwd: dir, plugins: true });
    expect(lastJson(call(ctx, 'validate_diagram')).diagnostics.filter((d: any) => d.code === 'AVZ412' || d.severity === 'error')).toEqual([]);
    expect(call(ctx, 'list_services').texts.join()).toContain('example.location.placeindex');
    expect(call(ctx, 'estimate_cost').texts.join()).toContain('$500');
    expect(call(ctx, 'simulate_event', { start: 'Find' }).texts.join()).toContain('searches the index');
    const planned = lastJson(call(ctx, 'plan'));
    expect(call(ctx, 'generate', { confirm_hash: planned.inputHash }).isError).toBeFalsy();
    expect(fs.readFileSync(path.join(dir, 'template.yaml'), 'utf-8')).toContain('AWS::Location::PlaceIndex');

    // An assistant can edit the config. That loads nothing until a person restarts the server.
    fs.writeFileSync(path.join(dir, 'aws-viz.config.json'), JSON.stringify({ plugins: ['./late.js'] }));
    const later = lastJson(call(ctx, 'validate_diagram')).diagnostics.filter((d: any) => d.code === 'AVZ412').map((d: any) => d.message);
    expect(later).toEqual([expect.stringMatching(/late\.js' was not loaded, because it was added/), expect.stringMatching(/places' is no longer in the config/)]);
    expect(fs.existsSync(path.join(dir, 'LOADED'))).toBe(false);
  });

  test('a plugin that cannot be loaded blocks writing', () => {
    const ctx = createServer({ cwd: project({ 'app.drawio': drawio({ shapes: SHAPES, edges: EDGES }), 'aws-viz.config.json': JSON.stringify({ plugins: ['not-installed'] }) }), plugins: true });
    const planned = lastJson(call(ctx, 'plan'));
    expect(planned.blocked).toBe(true);
    expect(call(ctx, 'generate', { confirm_hash: planned.inputHash }).isError).toBe(true);
  });

  const importing = available('import') ? test : test.skip;
  importing('import_template writes one new diagram, after the same two steps, and never overwrites', () => {
    const template = ['AWSTemplateFormatVersion: "2010-09-09"', 'Transform: AWS::Serverless-2016-10-31', 'Resources:', '  Jobs:', '    Type: AWS::SQS::Queue', '  Worker:', '    Type: AWS::Serverless::Function', '    Properties:', '      Handler: index.handler', '      Runtime: nodejs22.x', '      CodeUri: ./', '      Events:', '        JobsQueue:', '          Type: SQS', '          Properties:', '            Queue: !GetAtt Jobs.Arn', ''].join('\n');
    const ctx = createServer({ cwd: project({ 'template.yaml': template, 'existing.drawio': 'mine' }) });
    expect(call(ctx, 'import_template', { output: 'existing.drawio' }).texts[0]).toContain('already exists');
    expect(call(ctx, 'import_template', { output: 'imported.txt' }).texts[0]).toContain('.drawio');
    const first = call(ctx, 'import_template', { output: 'imported.drawio' });
    expect(first.isError).toBe(false);
    const planned = lastJson(first);
    expect(planned).toMatchObject({ written: false, output: 'imported.drawio', template: 'template.yaml' });
    expect(fs.existsSync(path.join(ctx.cwd, 'imported.drawio'))).toBe(false);
    expect(call(ctx, 'import_template', { output: 'imported.drawio', confirm_hash: 'nope' }).isError).toBe(true);
    // A hash is for one output name and one template.
    expect(call(ctx, 'import_template', { output: 'other.drawio', confirm_hash: planned.confirmHash }).isError).toBe(true);
    fs.writeFileSync(path.join(ctx.cwd, 'template.yaml'), template.replace('Jobs', 'Tasks'));
    expect(call(ctx, 'import_template', { output: 'imported.drawio', confirm_hash: planned.confirmHash }).isError).toBe(true);
    fs.writeFileSync(path.join(ctx.cwd, 'template.yaml'), template);
    expect(fs.readdirSync(ctx.cwd).sort()).toEqual(['existing.drawio', 'template.yaml']);

    const applied = call(ctx, 'import_template', { output: 'imported.drawio', confirm_hash: planned.confirmHash });
    expect(applied.isError).toBe(false);
    const written = fs.readFileSync(path.join(ctx.cwd, 'imported.drawio'), 'utf-8');
    expect(written).toContain('<mxfile');
    expect(fs.readFileSync(path.join(ctx.cwd, 'existing.drawio'), 'utf-8')).toBe('mine');
    expect(fs.readFileSync(path.join(ctx.cwd, 'template.yaml'), 'utf-8')).toBe(template);
    // The second time the file exists, so it is refused.
    expect(call(ctx, 'import_template', { output: 'imported.drawio', confirm_hash: planned.confirmHash }).texts[0]).toContain('already exists');
    expect(lastJson(call(ctx, 'validate_diagram', { path: 'imported.drawio' })).resources.map((r: any) => r.logicalId).sort()).toEqual(['Jobs', 'Worker']);
  });

  test('without the importer, import_template says so', () => {
    if (available('import')) return;
    const ctx = createServer({ cwd: project({ 'template.yaml': 'Resources: {}\n' }) });
    const result = call(ctx, 'import_template', { output: 'x.drawio' });
    expect(result.isError).toBe(true);
    expect(result.texts[0]).toContain('not available in this build');
  });
});

describe('command line', () => {
  test('the commands are declared, and the standalone entry reads its options', () => {
    expect(mcpCommands.map((c) => c.name)).toEqual(['mcp']);
    expect(Object.keys(mcpCommands[0].flags)).toEqual(['read-only', 'plugins']);
    expect(simulateCommands.map((c) => c.name)).toEqual(['simulate']);
    expect(parseArguments(['--cwd', 'x', '--read-only'])).toEqual({ cwd: 'x', readOnly: true, plugins: false });
    expect(parseArguments(['--plugins'])).toEqual({ cwd: '.', readOnly: false, plugins: true });
    expect(parseArguments(['--cwd=y'])).toEqual({ cwd: 'y', readOnly: false, plugins: false });
    expect(parseArguments(['--nope']).problem).toContain('Unknown option');
  });

  test('a plugin that prints does not break the protocol', () => {
    const root = path.join(__dirname, '..', '..');
    const register = require.resolve('ts-node/register/transpile-only');
    const dir = project({
      'app.drawio': drawio({ shapes: SHAPES, edges: EDGES }),
      'aws-viz.config.json': JSON.stringify({ plugins: ['./loud.js'] }),
      'loud.js': "console.log('LOUD at load'); process.stdout.write('LOUD again\\n'); module.exports = { name: 'loud', reviewRules: [{ code: 'LOUD1', severity: 'info', area: 'clarity', title: 't', explain: 'e', check() { console.log('LOUD in a rule'); } }] };",
    });
    const input = [{ jsonrpc: '2.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'review', arguments: {} } }].map((l) => `${JSON.stringify(l)}\n`).join('');
    const run = spawnSync(process.execPath, ['-r', register, path.join(root, 'src', 'mcp', 'main.ts'), '--cwd', dir, '--plugins'], { input, encoding: 'utf-8', cwd: root, timeout: 60000, env: { ...process.env, TS_NODE_PROJECT: path.join(root, 'tsconfig.json') } });
    expect(run.status).toBe(0);
    expect(run.stdout.trim().split('\n').map((l) => JSON.parse(l).id)).toEqual([1, 2]);
    for (const said of ['at load', 'again', 'in a rule']) expect(run.stderr).toContain(`LOUD ${said}`);
  }, 90000);

  test('a round trip over stdio', () => {
    const root = path.join(__dirname, '..', '..');
    const compiled = path.join(root, 'dist', 'mcp', 'main.js');
    const source = path.join(root, 'src', 'mcp', 'main.ts');
    let register: string | undefined;
    try {
      register = require.resolve('ts-node/register/transpile-only');
    } catch {
      register = undefined;
    }
    const dir = project();
    const ownVersion = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
    const lines = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'spec', version: '0' } } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'validate_diagram', arguments: {} } },
      { jsonrpc: '2.0', id: 4, method: 'nope' },
      // Requests in the newer style, in the same process. A cancellation gets no answer.
      { jsonrpc: '2.0', id: 5, method: 'server/discover', params: { _meta: ownVersion } },
      { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'validate_diagram', arguments: {}, _meta: ownVersion } },
      { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 6, _meta: ownVersion } },
      { jsonrpc: '2.0', id: 7, method: 'ping' },
    ];
    const input = lines.map((l) => JSON.stringify(l)).join('\n') + '\nnot json\n';
    const args = register ? ['-r', register, source, '--cwd', dir, '--read-only'] : fs.existsSync(compiled) ? [compiled, '--cwd', dir, '--read-only'] : undefined;
    if (!args) {
      console.warn('Skipped: neither ts-node nor a compiled server is available to spawn.');
      return;
    }
    const run = spawnSync(process.execPath, args, { input, encoding: 'utf-8', cwd: root, timeout: 60000, env: { ...process.env, TS_NODE_PROJECT: path.join(root, 'tsconfig.json') } });
    if (run.error || run.status === null) {
      console.warn(`Skipped: the server could not be spawned (${run.error?.message ?? 'no exit status'}).`);
      return;
    }
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    // Standard output holds protocol messages only: one JSON document per line.
    const out = run.stdout.split('\n').filter((l) => l !== '').map((l) => JSON.parse(l));
    expect(out.map((r) => r.id)).toEqual([1, 2, 3, 4, 5, 6, 7, null]);
    expect(out[0].result).toMatchObject({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'aws-viz' } });
    expect(out[1].result.tools.map((t: any) => t.name)).not.toContain('generate');
    expect(out[2].result.isError).toBe(false);
    expect(JSON.parse(out[2].result.content[0].text)).toMatchObject({ valid: true, diagrams: ['app.drawio'] });
    expect(out[3].error.code).toBe(-32601);
    expect(out[4].result).toMatchObject({ resultType: 'complete', supportedVersions: ['2026-07-28'] });
    expect(out[5].result).toMatchObject({ resultType: 'complete', content: out[2].result.content });
    expect(out[6].result).toEqual({});
    expect(out[7].error.code).toBe(-32700);
  }, 90000);
});
