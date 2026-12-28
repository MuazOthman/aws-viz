import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PassThrough } from 'stream';
import { text } from 'stream/consumers';
import { createServer, createTools, ERROR, handle, handleLine, INSTRUCTIONS, JsonRpcResponse, LATEST_PROTOCOL_VERSION, META, PER_REQUEST_PROTOCOL_VERSIONS, PROTOCOL_VERSIONS, runStdio, ServerContext } from '../mcp/index.js';

const VERSION = '2026-07-28';
const OWN = { [META.protocolVersion]: VERSION, [META.clientCapabilities]: {}, 'io.modelcontextprotocol/clientInfo': { name: 'spec', version: '0' } };
const SERVER_INFO = { name: 'aws-viz', title: 'aws-viz', version: '1.2.3' };
const RESULT_META = { [META.serverInfo]: SERVER_INFO };

let dir: string;
let ctx: ServerContext;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-mcp-protocol-'));
  ctx = createServer({ cwd: dir, version: '1.2.3' });
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const send = (method: string, params?: Record<string, unknown>, id: string | number = 1): JsonRpcResponse => handle({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }, ctx) as JsonRpcResponse;
/** A request in the newer style: it carries its own version. */
const sendOwn = (method: string, params: Record<string, unknown> = {}, meta: Record<string, unknown> = OWN): JsonRpcResponse => send(method, { ...params, _meta: meta });

describe('requests that carry their own protocol version', () => {
  test('server/discover describes the server', () => {
    expect(sendOwn('server/discover')).toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: {
        resultType: 'complete',
        supportedVersions: [VERSION],
        capabilities: { tools: {} },
        instructions: INSTRUCTIONS,
        ttlMs: 300000,
        cacheScope: 'private',
        _meta: RESULT_META,
      },
    });
    ctx = createServer({ cwd: dir, readOnly: true });
    expect((sendOwn('server/discover').result as { instructions: string }).instructions).toContain('read-only');
  });

  test('tools/list gives the same tools as the older style, in the same order, and may be cached', () => {
    const { tools } = send('tools/list').result as { tools: unknown[] };
    const listed = sendOwn('tools/list').result;
    expect(listed).toEqual({ resultType: 'complete', tools, ttlMs: 300000, cacheScope: 'private', _meta: RESULT_META });
    expect(JSON.stringify(sendOwn('tools/list').result)).toBe(JSON.stringify(listed));
    expect(sendOwn('tools/list', { cursor: 'x' }).error?.code).toBe(ERROR.invalidParams);
  });

  test('tools/call returns what the older style returns, with its type and the server', () => {
    const call = { name: 'validate_diagram', arguments: { diagram: 'not a diagram' } };
    const older = send('tools/call', call).result as Record<string, unknown>;
    expect(sendOwn('tools/call', call).result).toEqual({ resultType: 'complete', ...older, _meta: RESULT_META });
    // Wrong arguments are an error of the tool, which the assistant can read and correct.
    expect(sendOwn('tools/call', { name: 'plan', arguments: { nope: 1 } }).result).toMatchObject({ resultType: 'complete', isError: true });
    expect(sendOwn('tools/call', { name: 'nope' }).error).toEqual({ code: -32602, message: 'Unknown tool: nope' });
    expect(sendOwn('tools/call').error?.code).toBe(-32602);
    expect(sendOwn('tools/call', { name: 'plan', arguments: 'x' }).error?.code).toBe(-32602);
  });

  test('an unsupported version gets the supported ones', () => {
    for (const requested of ['1900-01-01', '2099-01-01', LATEST_PROTOCOL_VERSION]) {
      // The version is checked first: another version may ask for other details.
      expect(sendOwn('tools/list', {}, { [META.protocolVersion]: requested })).toEqual({
        jsonrpc: '2.0',
        id: 1,
        error: { code: -32022, message: 'Unsupported protocol version', data: { supported: [VERSION], requested } },
      });
    }
  });

  test('missing or wrong request details are -32602', () => {
    for (const meta of [{ [META.protocolVersion]: VERSION }, { ...OWN, [META.clientCapabilities]: 'all' }, { ...OWN, [META.clientCapabilities]: null }]) {
      for (const method of ['server/discover', 'tools/list', 'tools/call', 'nope']) {
        expect(sendOwn(method, {}, meta).error).toMatchObject({ code: -32602, message: expect.stringContaining(META.clientCapabilities) });
      }
    }
    expect(sendOwn('tools/list', {}, { ...OWN, [META.protocolVersion]: 7 }).error).toMatchObject({ code: -32602, message: expect.stringContaining(META.protocolVersion) });
  });

  test('methods of the older style, and unknown ones, are not found', () => {
    for (const method of ['initialize', 'ping', 'logging/setLevel', 'resources/list', 'nope']) {
      expect(sendOwn(method, { protocolVersion: LATEST_PROTOCOL_VERSION }).error).toEqual({ code: -32601, message: `Method not found: ${method}` });
    }
  });

  test('subscriptions/listen is acknowledged, and nothing is promised', () => {
    expect(handle({ jsonrpc: '2.0', id: 'listen-1', method: 'subscriptions/listen', params: { notifications: { toolsListChanged: true }, _meta: OWN } }, ctx)).toEqual({
      jsonrpc: '2.0',
      method: 'notifications/subscriptions/acknowledged',
      params: { _meta: { [META.subscriptionId]: 'listen-1' }, notifications: {} },
    });
    expect(sendOwn('subscriptions/listen').error?.code).toBe(-32602);
  });

  test('notifications get no answer, whatever they carry', () => {
    for (const meta of [OWN, { [META.protocolVersion]: '1900-01-01' }, {}]) {
      expect(handle({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1, _meta: meta } }, ctx)).toBeUndefined();
    }
  });

  test('they are refused in a batch, which the version does not have', () => {
    const batch = [{ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: OWN } }, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { _meta: OWN } }, { jsonrpc: '2.0', id: 2, method: 'ping' }];
    expect(JSON.parse(handleLine(JSON.stringify(batch), ctx)!)).toEqual([{ jsonrpc: '2.0', id: 1, error: { code: -32600, message: expect.stringContaining('no batches') } }, { jsonrpc: '2.0', id: 2, result: {} }]);
  });
});

describe('both styles', () => {
  test('requests without their own version are answered as before', () => {
    expect(PROTOCOL_VERSIONS.some((v) => PER_REQUEST_PROTOCOL_VERSIONS.includes(v))).toBe(false);
    const line = (method: string, params?: unknown) => handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), ctx);
    for (const [asked, given] of [...PROTOCOL_VERSIONS.map((v) => [v, v]), [VERSION, LATEST_PROTOCOL_VERSION]]) {
      expect(line('initialize', { protocolVersion: asked, capabilities: {} })).toBe(
        `{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"${given}","capabilities":{"tools":{}},"serverInfo":${JSON.stringify(SERVER_INFO)},"instructions":${JSON.stringify(INSTRUCTIONS)}}}`,
      );
    }
    expect(line('ping')).toBe('{"jsonrpc":"2.0","id":1,"result":{}}');
    // Other metadata, such as a progress token, does not change the style.
    for (const params of [undefined, { _meta: { progressToken: 1 } }, { _meta: 'x' }, { cursor: 'x' }]) {
      expect(Object.keys(JSON.parse(line('tools/list', params)!).result)).toEqual(['tools']);
    }
    expect(line('server/discover')).toBe('{"jsonrpc":"2.0","id":1,"error":{"code":-32601,"message":"Method not found: server/discover"}}');
  });

  test('a mixed session over streams: neither style affects the other', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const served = runStdio(ctx, input, output);
    const messages = [
      { id: 1, method: 'tools/list', params: { _meta: OWN } },
      { id: 2, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } },
      { method: 'notifications/initialized' },
      { id: 3, method: 'server/discover', params: { _meta: OWN } },
      { id: 4, method: 'tools/list' },
      { id: 5, method: 'tools/list', params: { _meta: { [META.protocolVersion]: '1900-01-01' } } },
      { id: 6, method: 'ping' },
      { id: 7, method: 'ping', params: { _meta: OWN } },
    ];
    input.end(messages.map((m) => `${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`).join(''));
    await served;
    output.end();
    const lines = (await text(output)).trim().split('\n');
    const replies = lines.map((l) => JSON.parse(l) as JsonRpcResponse & { result: Record<string, unknown> });
    expect(replies.map((r) => r.id)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(replies.map((r) => r.result?.resultType ?? r.error?.code)).toEqual(['complete', undefined, 'complete', undefined, -32022, undefined, -32601]);
    expect(replies[3].result).toEqual({ tools: replies[0].result.tools });
    expect(ctx.protocolVersion).toBe('2025-06-18');
  });
});

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isUnique = (v: unknown): v is unknown[] => Array.isArray(v) && new Set(v.map((x) => JSON.stringify(x))).size === v.length;
const isSchema = (v: unknown): boolean => typeof v === 'boolean' || (isObject(v) && Object.entries(v).every(([k, value]) => KEYWORDS[k]?.(value) === true));
/** Every keyword the schemas may use, with what JSON Schema 2020-12 allows as its value. Add new ones here. */
const KEYWORDS: Record<string, (v: unknown) => boolean> = {
  type: (v) => ['string', 'number', 'integer', 'boolean', 'object', 'array', 'null'].includes(v as string),
  description: (v) => typeof v === 'string',
  properties: (v) => isObject(v) && Object.values(v).every(isSchema),
  required: (v) => isUnique(v) && v.every((x) => typeof x === 'string'),
  additionalProperties: isSchema,
  enum: (v) => isUnique(v) && v.length > 0,
};

test('the input schema of every tool is valid JSON Schema 2020-12', () => {
  for (const wrong of [{ type: 'text' }, { required: true }, { required: ['a', 'a'] }, { properties: { a: { enum: [] } } }, { items: [{}] }]) expect(isSchema(wrong)).toBe(false);
  for (const tool of createTools()) {
    expect([tool.name, isSchema(tool.inputSchema)]).toEqual([tool.name, true]);
    expect(tool.inputSchema['type']).toBe('object');
  }
});
