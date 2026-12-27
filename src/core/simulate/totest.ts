import { SAMPLE_EVENTS } from '../emit/handlers.js';
import { FUNCTION } from '../kinds/aws/helpers.js';
import { clone, isPlainObject } from '../util.js';
import type { Walk, WalkStep } from './walk.js';

export interface WalkToTestOptions {
  /** Folder of the handlers, relative to the project. Default `src/handlers` (config `handlers.directory`). */
  handlersDirectory?: string;
  /** Where the test file will be saved, relative to the project. Used to work out import paths. Default `tests/walk.test.ts`. */
  testFile?: string;
  /** Logical IDs of functions to leave out, for example functions written in Python. */
  skip?: string[];
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SAFE_PATH = /^[A-Za-z0-9_@][A-Za-z0-9_@.-]*$/;

/** A JavaScript string literal for any text. */
export function literal(text: unknown): string {
  return JSON.stringify(String(text)).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029').replace(/</g, '\\u003c');
}

/** Text that is safe on one `//` comment line: no line breaks of any kind, no control characters. */
export function commentText(text: unknown): string {
  return String(text).replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]+/g, ' ').replace(/\*\//g, '* /').trim();
}

/** JSON that is safe to place in source code as an expression. */
function json(value: unknown, indent: string): string {
  const text = JSON.stringify(value === undefined ? null : value, null, 2) ?? 'null';
  return text.replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029').replace(/</g, '\\u003c').split('\n').join(`\n${indent}`);
}

function relativeImport(fromFile: string, to: string): string {
  const clean = (p: string) => p.split(/[\\/]+/).filter((s) => s !== '' && s !== '.');
  const a = clean(fromFile).slice(0, -1);
  const b = clean(to);
  let i = 0;
  while (i < a.length && i < b.length - 1 && a[i] === b[i]) i++;
  const up = a.length - i;
  return (up === 0 ? './' : '../'.repeat(up)) + b.slice(i).join('/');
}

const text = (v: unknown): string => (typeof v === 'string' ? v : JSON.stringify(v === undefined ? {} : v));

/**
 * The event a function receives at one step: the sample envelope for the trigger, with the parts
 * known from the walk filled in.
 */
export function eventForStep(step: WalkStep): unknown {
  const key = step.trigger ?? 'invoke';
  const known = isPlainObject(step.event) ? step.event : {};
  if (step.sample) return clone(Object.keys(known).length > 0 ? known : step.sample);
  const sample = clone(SAMPLE_EVENTS[key] ?? {}) as Record<string, unknown>;
  const record = (): Record<string, unknown> => ((sample['Records'] as Array<Record<string, unknown>> | undefined) ?? [{}])[0];
  const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
  switch (key) {
    case 'http': {
      const route = /^\s*([A-Za-z]+)\s+(\/\S*)\s*$/.exec(step.fromLabel);
      const method = (str(known['method']) ?? (route && route[1].toUpperCase() !== 'ANY' ? route[1] : 'GET')).toUpperCase();
      const path = str(known['path']) ?? (route ? route[2] : '/');
      const ctx = sample['requestContext'] as Record<string, unknown>;
      const http = ctx['http'] as Record<string, unknown>;
      sample['routeKey'] = route ? `${route[1].toUpperCase()} ${route[2]}` : `${method} ${path}`;
      ctx['routeKey'] = sample['routeKey'];
      sample['rawPath'] = path.split('?')[0];
      http['method'] = method;
      http['path'] = path.split('?')[0];
      if (known['body'] !== undefined) sample['body'] = text(known['body']);
      if (isPlainObject(known['headers'])) sample['headers'] = known['headers'];
      if (isPlainObject(known['queryStringParameters'])) sample['queryStringParameters'] = known['queryStringParameters'];
      if (isPlainObject(known['pathParameters'])) sample['pathParameters'] = known['pathParameters'];
      return sample;
    }
    case 'websocket': {
      const ctx = sample['requestContext'] as Record<string, unknown>;
      const body = known['body'];
      const routeKey = str(known['routeKey']) ?? (isPlainObject(body) ? str(body['action']) : undefined) ?? str(known['action']);
      if (routeKey) {
        ctx['routeKey'] = routeKey;
        if (routeKey === '$connect' || routeKey === '$disconnect') ctx['eventType'] = routeKey === '$connect' ? 'CONNECT' : 'DISCONNECT';
      }
      if (body !== undefined) sample['body'] = text(body);
      return sample;
    }
    case 's3': {
      const s3 = record()['s3'] as Record<string, Record<string, unknown>>;
      if (str(known['key'])) s3['object']['key'] = known['key'];
      if (str(known['eventName'])) record()['eventName'] = String(known['eventName']).replace(/^s3:/, '');
      return sample;
    }
    case 's3-eventbridge': {
      const detail = sample['detail'] as Record<string, Record<string, unknown>>;
      if (str(known['key'])) detail['object']['key'] = known['key'];
      return sample;
    }
    case 'eventbridge':
      for (const k of ['source', 'detail-type', 'detail', 'account', 'region', 'resources', 'time', 'id']) if (known[k] !== undefined) sample[k] = known[k];
      return sample;
    case 'sqs': {
      const body = known['body'] ?? known['message'] ?? (Object.keys(known).length > 0 ? known : undefined);
      if (body !== undefined) record()['body'] = text(body);
      return sample;
    }
    case 'sns': {
      const sns = record()['Sns'] as Record<string, unknown>;
      const message = known['message'] ?? known['body'];
      if (message !== undefined) sns['Message'] = text(message);
      const attributes = isPlainObject(known['attributes']) ? known['attributes'] : undefined;
      if (attributes) {
        sns['MessageAttributes'] = Object.fromEntries(
          Object.keys(attributes).sort().map((name) => {
            const v = attributes[name];
            return [name, typeof v === 'number' ? { Type: 'Number', Value: String(v) } : Array.isArray(v) ? { Type: 'String.Array', Value: JSON.stringify(v) } : { Type: 'String', Value: String(v) }];
          }),
        );
      }
      return sample;
    }
    case 'dynamodb': {
      const r = record();
      const d = r['dynamodb'] as Record<string, unknown>;
      if (str(known['eventName'])) r['eventName'] = known['eventName'];
      if (isPlainObject(known['keys'])) d['Keys'] = known['keys'];
      if (isPlainObject(known['newImage'])) d['NewImage'] = known['newImage'];
      if (isPlainObject(known['oldImage'])) d['OldImage'] = known['oldImage'];
      return sample;
    }
    case 'schedule':
      return sample;
    default:
      return Object.keys(known).length > 0 ? clone(known) : sample;
  }
}

/**
 * Turns a walk-through into a vitest file: one test per function the walk invokes, called with a
 * realistic event, with `// TODO: assert` lines where only your code knows the answer.
 * Everything taken from the diagram is written as a string literal or a one-line comment, never as code.
 */
export function walkToTest(walk: Walk, options: WalkToTestOptions = {}): string {
  const handlers = (options.handlersDirectory ?? 'src/handlers').split(/[\\/]+/).filter(Boolean);
  const testFile = options.testFile ?? 'tests/walk.test.ts';
  const skip = new Set(options.skip ?? []);
  const steps = Array.isArray(walk.steps) ? walk.steps : [];
  const invoked = steps.filter((s) => s.toKind === FUNCTION && s.outcome === 'delivered');
  const usable = (id: string) => IDENTIFIER.test(id) && !skip.has(id);
  const pathOk = handlers.every((p) => SAFE_PATH.test(p) || p === '..');
  const functions = [...new Set(invoked.map((s) => s.to))].filter((id) => usable(id) && pathOk).sort();

  let out = '';
  out += `// Created by aws-viz from an event walk-through that starts at ${commentText(walk.startLabel)}.\n`;
  out += `// The walk models AWS's documented behaviour; it did not run your code. This file is yours:\n`;
  out += `// each test calls one handler with the event the walk says it would receive. Replace every\n`;
  out += `// "TODO: assert" with a real expectation, and mock the AWS clients in src/generated before relying on it.\n`;
  out += `import { describe, expect, test } from 'vitest';\n`;
  for (const id of functions) {
    out += `import { Handler as ${id}Handler } from ${literal(relativeImport(testFile, [...handlers, id, id].join('/')))};\n`;
  }
  out += `\ndescribe(${literal(`walk-through from ${walk.startLabel}`)}, () => {\n`;
  if (invoked.length === 0) {
    out += `  test.todo(${literal('the walk-through invokes no function')});\n`;
  }
  for (const s of invoked) {
    const title = `step ${s.index}: ${s.fromLabel} → ${s.toLabel}`;
    if (!functions.includes(s.to)) {
      out += `  // ${commentText(`Step ${s.index} invokes ${s.toLabel}, which is left out: ${skip.has(s.to) ? 'it was skipped' : 'its name or the handler folder is not usable in an import'}.`)}\n`;
      out += `  test.todo(${literal(title)});\n\n`;
      continue;
    }
    out += `  test(${literal(title)}, async () => {\n`;
    out += `    // ${commentText(s.reason)}\n`;
    if (s.assumed) out += `    // ${commentText('The walk assumed this step; the event below is a sample, not something the diagram determines.')}\n`;
    if (s.event === undefined) out += `    // TODO: replace this sample with the event ${commentText(s.fromLabel)} really sends; its content is decided by your code.\n`;
    out += `    const event = ${json(eventForStep(s), '    ')};\n`;
    out += `    const result = await ${s.to}Handler(event as never);\n`;
    out += s.trigger === 'http' || s.trigger === 'websocket'
      ? `    expect(result).toBeDefined();\n    // TODO: assert the status code and body of the response.\n`
      : `    // TODO: assert the result. ${commentText(s.delivery?.mode === 'poll' || s.delivery?.mode === 'stream' ? 'For a batch, returning normally means every record was handled.' : 'Returning normally means the event was handled.')}\n    void result;\n`;
    const next = steps.filter((n) => n.from === s.to && n.depth === s.depth + 1 && n.index > s.index && !steps.some((m) => m.index > s.index && m.index < n.index && m.depth <= s.depth));
    for (const n of next) {
      out += n.outcome === 'not-triggered'
        ? `    // TODO: assert that ${commentText(s.toLabel)} does NOT use ${commentText(n.toLabel)}: ${commentText(n.reason)}\n`
        : `    // TODO: assert that ${commentText(s.toLabel)} reaches ${commentText(n.toLabel)}: ${commentText(n.reason)}\n`;
    }
    out += `  });\n\n`;
  }
  const skipped = steps.filter((s) => s.toKind === FUNCTION && s.outcome !== 'delivered');
  for (const s of skipped) {
    out += `  // ${commentText(`${s.toLabel} is not invoked from ${s.fromLabel} (${s.outcome}): ${s.reason}`)}\n`;
  }
  out = out.replace(/\n\n$/, '\n');
  out += `});\n`;
  return out;
}
