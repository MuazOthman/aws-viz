import * as fs from 'fs';
import * as path from 'path';
import { Writable } from 'stream';
import { StringDecoder } from 'string_decoder';
import type { Catalog } from '../core/kinds/index.js';
import { isPlainObject } from '../core/util.js';
import { loadCatalog } from '../node/project.js';
import { createTools, runTool, Tool, ToolContext } from './tools.js';

/**
 * A Model Context Protocol server for aws-viz: JSON-RPC 2.0 over stdio, one message per line.
 * `handle` takes a message in and gives a reply or nothing out; `runStdio` is the thin loop around it.
 *
 * It speaks two styles of the protocol, in one process if need be. A request that carries its own
 * protocol version is answered from that request alone. Any other request belongs to the older style,
 * which starts with `initialize`.
 *
 * Plugins are loaded once, when the server starts, and only if it was started with `plugins`. No tool can
 * turn them on or load another one.
 *
 * What the server will not do, whatever it is asked: load a plugin later, touch a path outside the project
 * folder, apply a plan that was not returned first, or remove a resource that holds data.
 */

/** The versions that start with `initialize`, latest first. */
export const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
export const LATEST_PROTOCOL_VERSION = PROTOCOL_VERSIONS[0];
/** The versions in which every request carries its own version. */
export const PER_REQUEST_PROTOCOL_VERSIONS = ['2026-07-28'];

/** The keys of `_meta` that the per-request versions define. */
export const META = {
  protocolVersion: 'io.modelcontextprotocol/protocolVersion',
  clientCapabilities: 'io.modelcontextprotocol/clientCapabilities',
  serverInfo: 'io.modelcontextprotocol/serverInfo',
  subscriptionId: 'io.modelcontextprotocol/subscriptionId',
} as const;

/**
 * How long a client may keep the list of tools and the answer to `server/discover`. They change only
 * when the server restarts, and depend on its options and plugins, so they are not to be shared.
 */
const CACHE = { ttlMs: 300_000, cacheScope: 'private' } as const;

export const ERROR = { parse: -32700, invalidRequest: -32600, methodNotFound: -32601, invalidParams: -32602, internal: -32603, unsupportedVersion: -32022 } as const;

export type JsonRpcId = string | number;

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: JsonRpcId | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: Record<string, unknown>;
}

export interface ServerOptions {
  /** The project folder. */
  cwd: string;
  /** Hide and refuse the tools that write files. */
  readOnly?: boolean;
  /** Load the plugins named in the config, now. They run code. */
  plugins?: boolean;
  /** Use this catalog and load nothing. */
  catalog?: Catalog;
  version?: string;
}

export interface ServerContext extends ToolContext {
  version: string;
  tools: Tool[];
  /** Set by `initialize`. Requests that carry their own version neither read nor change it. */
  protocolVersion?: string;
}

export const INSTRUCTIONS =
  'aws-viz turns a draw.io diagram into an AWS SAM application. Work in this order: read describe_conventions; draw or edit the .drawio file; call validate_diagram and fix every error it reports, until none is left; call plan and show the plan to the user; only after the user approves, call generate with the plan\'s inputHash as confirm_hash. ' +
  'Never approve a plan on the user\'s behalf. Removing a resource that holds data is refused here: the user must run the aws-viz command line themselves. ' +
  'Simulation, cost and review results are models and estimates built from the diagram: they do not run the user\'s code or read their AWS account.';

export function createServer(options: ServerOptions): ServerContext {
  const cwd = fs.realpathSync(path.resolve(options.cwd));
  const loaded = options.catalog ? undefined : loadCatalog(cwd, options.plugins === true);
  const catalog = options.catalog ?? loaded!.catalog;
  const readOnly = options.readOnly === true;
  return {
    cwd,
    readOnly,
    catalog,
    ...(loaded ? { plugins: loaded } : {}),
    version: options.version ?? 'unknown',
    tools: createTools(catalog).filter((t) => !readOnly || !t.write),
  };
}

const ok = (id: JsonRpcId, result: unknown): JsonRpcResponse => ({ jsonrpc: '2.0', id, result });
const fail = (id: JsonRpcId | null, code: number, message: string, data?: unknown): JsonRpcResponse => ({ jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) } });
type Body = Record<string, unknown>;
const isId = (v: unknown): v is JsonRpcId => typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v));

function toolListing(t: Tool): Record<string, unknown> {
  return {
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: t.inputSchema,
    annotations: { title: t.title, readOnlyHint: !t.write, destructiveHint: false, idempotentHint: !t.write, openWorldHint: false },
  };
}

const serverInfo = (ctx: ServerContext): Body => ({ name: 'aws-viz', title: 'aws-viz', version: ctx.version });
const instructions = (ctx: ServerContext): string => (ctx.readOnly ? `${INSTRUCTIONS} This server is read-only: it can check, plan and explain, but not write.` : INSTRUCTIONS);

/** Runs a tool. `reply` turns what it returned into a response in the caller's style. */
function callTool(id: JsonRpcId, p: Body, ctx: ServerContext, reply: (body: Body) => JsonRpcResponse): JsonRpcResponse {
  const name = p['name'];
  if (typeof name !== 'string') return fail(id, ERROR.invalidParams, 'tools/call needs the "name" of a tool.');
  const tool = ctx.tools.find((t) => t.name === name);
  if (!tool) return fail(id, ERROR.invalidParams, `Unknown tool: ${name}${ctx.readOnly ? ' (this server is read-only)' : ''}`);
  const args = p['arguments'];
  if (args !== undefined && args !== null && !isPlainObject(args)) return fail(id, ERROR.invalidParams, '"arguments" must be an object.');
  const result = runTool(tool, isPlainObject(args) ? args : {}, ctx);
  return reply({ content: result.text.map((text) => ({ type: 'text', text })), isError: result.isError === true });
}

/** The older style: a session that starts with `initialize`. */
function handleSession(id: JsonRpcId, method: string, p: Body, ctx: ServerContext): JsonRpcResponse {
  switch (method) {
    case 'initialize': {
      const wanted = p['protocolVersion'];
      if (typeof wanted !== 'string') return fail(id, ERROR.invalidParams, 'initialize needs "protocolVersion".');
      // The client's version if this server speaks it; otherwise the latest this server speaks.
      ctx.protocolVersion = PROTOCOL_VERSIONS.includes(wanted) ? wanted : LATEST_PROTOCOL_VERSION;
      return ok(id, { protocolVersion: ctx.protocolVersion, capabilities: { tools: {} }, serverInfo: serverInfo(ctx), instructions: instructions(ctx) });
    }
    case 'ping':
      return ok(id, {});
    case 'tools/list':
      return ok(id, { tools: ctx.tools.map(toolListing) });
    case 'tools/call':
      return callTool(id, p, ctx, (body) => ok(id, body));
    default:
      return fail(id, ERROR.methodNotFound, `Method not found: ${method}`);
  }
}

/** The `_meta` of a request that carries its own protocol version. */
function ownMeta(params: unknown): Body | undefined {
  const meta = isPlainObject(params) ? params['_meta'] : undefined;
  return isPlainObject(meta) && META.protocolVersion in meta ? meta : undefined;
}

/** The newer style: the request says all there is to know about the client, and nothing is remembered. */
function handleOnItsOwn(id: JsonRpcId, method: string, p: Body, meta: Body, ctx: ServerContext): JsonRpcResponse | JsonRpcNotification {
  const requested = meta[META.protocolVersion];
  if (typeof requested !== 'string') return fail(id, ERROR.invalidParams, `"${META.protocolVersion}" in "_meta" must be a string.`);
  if (!PER_REQUEST_PROTOCOL_VERSIONS.includes(requested)) {
    return fail(id, ERROR.unsupportedVersion, 'Unsupported protocol version', { supported: PER_REQUEST_PROTOCOL_VERSIONS, requested });
  }
  if (!isPlainObject(meta[META.clientCapabilities])) return fail(id, ERROR.invalidParams, `A request needs "${META.clientCapabilities}" in "_meta", an object.`);
  const complete = (body: Body): JsonRpcResponse => ok(id, { resultType: 'complete', ...body, _meta: { [META.serverInfo]: serverInfo(ctx) } });
  switch (method) {
    case 'server/discover':
      return complete({ supportedVersions: PER_REQUEST_PROTOCOL_VERSIONS, capabilities: { tools: {} }, instructions: instructions(ctx), ...CACHE });
    case 'tools/list':
      // Everything fits on one page, so no cursor was ever given out.
      if (p['cursor'] !== undefined) return fail(id, ERROR.invalidParams, 'Unknown "cursor": the list of tools has one page.');
      return complete({ tools: ctx.tools.map(toolListing), ...CACHE });
    case 'tools/call':
      return callTool(id, p, ctx, complete);
    case 'subscriptions/listen':
      // Nothing here changes while the server runs, so it agrees to send no notifications and has nothing to keep.
      if (!isPlainObject(p['notifications'])) return fail(id, ERROR.invalidParams, 'subscriptions/listen needs "notifications", an object.');
      return { jsonrpc: '2.0', method: 'notifications/subscriptions/acknowledged', params: { _meta: { [META.subscriptionId]: id }, notifications: {} } };
    default:
      return fail(id, ERROR.methodNotFound, `Method not found: ${method}`);
  }
}

/**
 * Handles one JSON-RPC message. Returns the reply, or undefined for notifications and for responses
 * sent by the client. The reply is a response, except to `subscriptions/listen`. Never throws.
 */
export function handle(message: unknown, ctx: ServerContext): JsonRpcResponse | JsonRpcNotification | undefined {
  if (!isPlainObject(message)) return fail(null, ERROR.invalidRequest, 'A message must be a JSON object.');
  const hasId = 'id' in message;
  const id = isId(message['id']) ? message['id'] : null;
  if (message['jsonrpc'] !== '2.0') return fail(id, ERROR.invalidRequest, 'Only JSON-RPC 2.0 is supported: "jsonrpc" must be "2.0".');
  const method = message['method'];
  if (typeof method !== 'string') {
    // A response to something the server asked. The server asks nothing, so it is ignored.
    if (hasId && ('result' in message || 'error' in message)) return undefined;
    return fail(id, ERROR.invalidRequest, 'A request needs a "method".');
  }
  // No id: a notification, which never gets a response.
  if (!hasId) return undefined;
  if (id === null) return fail(null, ERROR.invalidRequest, 'The "id" of a request must be a string or a number.');
  const params = message['params'];
  if (params !== undefined && !isPlainObject(params)) return fail(id, ERROR.invalidParams, '"params" must be an object.');
  const p = params ?? {};
  const meta = ownMeta(p);
  try {
    return meta ? handleOnItsOwn(id, method, p, meta, ctx) : handleSession(id, method, p, ctx);
  } catch (e) {
    return fail(id, ERROR.internal, `Internal error: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** Handles one message of a batch. Only the older style has batches. */
function handleInBatch(message: unknown, ctx: ServerContext): ReturnType<typeof handle> {
  const inNewStyle = isPlainObject(message) && isId(message['id']) && ownMeta(message['params']) !== undefined;
  return inNewStyle ? fail(message['id'] as JsonRpcId, ERROR.invalidRequest, 'This protocol version has no batches: send one message per line.') : handle(message, ctx);
}

/** Handles one line of input: a message, or a batch of messages. Returns the line to write back, if any. */
export function handleLine(line: string, ctx: ServerContext): string | undefined {
  if (line.trim() === '') return undefined;
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    return JSON.stringify(fail(null, ERROR.parse, 'Parse error: the line is not valid JSON.'));
  }
  if (Array.isArray(message)) {
    if (message.length === 0) return JSON.stringify(fail(null, ERROR.invalidRequest, 'A batch must not be empty.'));
    const responses = message.map((m) => handleInBatch(m, ctx)).filter((r) => r !== undefined);
    return responses.length > 0 ? JSON.stringify(responses) : undefined;
  }
  const response = handle(message, ctx);
  return response ? JSON.stringify(response) : undefined;
}

/**
 * Starts a server on standard input and output and serves until the input ends. A plugin that prints
 * would break the protocol, so from here on everything else that is written to standard output goes to
 * standard error.
 */
export async function serveStdio(options: ServerOptions): Promise<void> {
  const write = process.stdout.write;
  const output = new Writable({
    write: (chunk, encoding, done) => void write.call(process.stdout, chunk, encoding, done),
  });
  process.stdout.write = ((...args: Parameters<typeof write>) => process.stderr.write(...args)) as typeof write;
  try {
    const ctx = createServer(options);
    for (const d of ctx.plugins?.trusted ? ctx.plugins.diagnostics : []) process.stderr.write(`aws-viz: ${d.message}\n`);
    await runStdio(ctx, process.stdin, output);
  } finally {
    process.stdout.write = write;
  }
}

/**
 * Serves until the input ends. Only protocol messages are written to `output`: one JSON document per
 * line, with no embedded line breaks.
 */
export function runStdio(ctx: ServerContext, input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout): Promise<void> {
  return new Promise((resolve) => {
    const decoder = new StringDecoder('utf-8');
    let rest = '';
    const answer = (line: string) => {
      const reply = handleLine(line, ctx);
      if (reply !== undefined) output.write(`${reply}\n`);
    };
    // Only a line feed ends a message. `readline` also splits at characters that JSON allows inside a text, such as U+2028.
    const read = (text: string) => {
      const lines = (rest + text).split('\n');
      rest = lines.pop()!;
      lines.forEach(answer);
    };
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      read(decoder.end());
      if (rest !== '') answer(rest);
      resolve();
    };
    input.on('data', (chunk: Buffer | string) => read(typeof chunk === 'string' ? chunk : decoder.write(chunk)));
    input.on('end', end);
    input.on('close', end);
    input.on('error', end);
  });
}
