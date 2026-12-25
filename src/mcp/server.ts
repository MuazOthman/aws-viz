import * as fs from 'fs';
import * as path from 'path';
import * as readline from 'readline';
import { Writable } from 'stream';
import type { Catalog } from '../core/kinds';
import { isPlainObject } from '../core/util';
import { loadCatalog } from '../node/project';
import { createTools, runTool, Tool, ToolContext } from './tools';

/**
 * A Model Context Protocol server for aws-viz: JSON-RPC 2.0 over stdio, one message per line.
 * `handle` is pure (a message in, a response or nothing out); `runStdio` is the thin loop around it.
 *
 * Plugins are loaded once, when the server starts, and only if it was started with `plugins`. No tool can
 * turn them on or load another one.
 *
 * What the server will not do, whatever it is asked: load a plugin later, touch a path outside the project
 * folder, apply a plan that was not returned first, or remove a resource that holds data.
 */

export const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
export const LATEST_PROTOCOL_VERSION = PROTOCOL_VERSIONS[0];

export const ERROR = { parse: -32700, invalidRequest: -32600, methodNotFound: -32601, invalidParams: -32602, internal: -32603 } as const;

export type JsonRpcId = string | number;

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: JsonRpcId | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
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
  /** Set by `initialize`. */
  protocolVersion?: string;
}

export function packageVersion(): string {
  try {
    return (JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf-8')) as { version: string }).version;
  } catch {
    return 'unknown';
  }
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
    version: options.version ?? packageVersion(),
    tools: createTools(catalog).filter((t) => !readOnly || !t.write),
  };
}

const ok = (id: JsonRpcId, result: unknown): JsonRpcResponse => ({ jsonrpc: '2.0', id, result });
const fail = (id: JsonRpcId | null, code: number, message: string, data?: unknown): JsonRpcResponse => ({ jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) } });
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

/**
 * Handles one JSON-RPC message. Returns the response, or undefined for notifications and for
 * responses sent by the client. Never throws.
 */
export function handle(message: unknown, ctx: ServerContext): JsonRpcResponse | undefined {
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
  try {
    switch (method) {
      case 'initialize': {
        const wanted = p['protocolVersion'];
        if (typeof wanted !== 'string') return fail(id, ERROR.invalidParams, 'initialize needs "protocolVersion".');
        // The client's version if this server speaks it; otherwise the latest this server speaks.
        ctx.protocolVersion = PROTOCOL_VERSIONS.includes(wanted) ? wanted : LATEST_PROTOCOL_VERSION;
        return ok(id, {
          protocolVersion: ctx.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'aws-viz', title: 'aws-viz', version: ctx.version },
          instructions: ctx.readOnly ? `${INSTRUCTIONS} This server is read-only: it can check, plan and explain, but not write.` : INSTRUCTIONS,
        });
      }
      case 'ping':
        return ok(id, {});
      case 'tools/list':
        return ok(id, { tools: ctx.tools.map(toolListing) });
      case 'tools/call': {
        const name = p['name'];
        if (typeof name !== 'string') return fail(id, ERROR.invalidParams, 'tools/call needs the "name" of a tool.');
        const tool = ctx.tools.find((t) => t.name === name);
        if (!tool) return fail(id, ERROR.invalidParams, `Unknown tool: ${name}${ctx.readOnly ? ' (this server is read-only)' : ''}`);
        const args = p['arguments'];
        if (args !== undefined && args !== null && !isPlainObject(args)) return fail(id, ERROR.invalidParams, '"arguments" must be an object.');
        const result = runTool(tool, isPlainObject(args) ? args : {}, ctx);
        return ok(id, { content: result.text.map((text) => ({ type: 'text', text })), isError: result.isError === true });
      }
      default:
        return fail(id, ERROR.methodNotFound, `Method not found: ${method}`);
    }
  } catch (e) {
    return fail(id, ERROR.internal, `Internal error: ${e instanceof Error ? e.message : String(e)}`);
  }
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
    const responses = message.map((m) => handle(m, ctx)).filter((r): r is JsonRpcResponse => r !== undefined);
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
    const rl = readline.createInterface({ input, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const reply = handleLine(line, ctx);
      if (reply !== undefined) output.write(`${reply}\n`);
    });
    rl.on('close', () => resolve());
  });
}
