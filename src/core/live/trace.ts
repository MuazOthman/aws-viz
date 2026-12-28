/**
 * Follows one request through the diagram, from an X-Ray trace.
 * Pure: takes the output of `aws xray batch-get-traces` as data.
 */
import { BUCKET, BUS, ENDPOINT, FUNCTION, QUEUE, TABLE, TOPIC } from '../kinds/aws/helpers.js';
import type { AppModel, Resource } from '../model.js';
import { isPlainObject } from '../util.js';
import { HTTP_API_LOGICAL_ID, shortMs } from './metrics.js';

export interface TraceStep {
  /** 1 for the first stop of the request, and so on. */
  order: number;
  /** `Resource.id` of the shape, when the segment matches one. */
  resourceId?: string;
  logicalId?: string;
  /** The name X-Ray gives the segment. */
  name: string;
  /** For calls to AWS services: the operation, such as `PutItem`. */
  operation?: string;
  /** Milliseconds after the start of the trace. */
  startMs: number;
  durationMs: number;
  /** 'fault' is a failure of the service (5xx), 'error' of the caller (4xx). */
  problem?: 'fault' | 'error' | 'throttle';
}

export interface TracePath {
  traceId: string;
  /** False when X-Ray returned nothing for the ID. */
  found: boolean;
  durationMs: number;
  /** Stops that match a shape, in the order they started. */
  steps: TraceStep[];
  /** Segments that match no shape. */
  notInDiagram: TraceStep[];
  /** What to tell the user when there is nothing to show. */
  message?: string;
}

/** The form of an X-Ray trace ID: 1-<8 hex digits of time>-<24 hex digits>. */
export const TRACE_ID = /^1-[0-9a-f]{8}-[0-9a-f]{24}$/;

export const NO_TRACE_MESSAGE =
  'X-Ray has no segments for this trace. Tracing must be on for the resources the request passes through (for a function: tracing=Active), ' +
  'the trace ID must be from this account and region, and X-Ray keeps traces for 30 days.';

interface Flat {
  name: string;
  start: number;
  end: number;
  problem?: TraceStep['problem'];
  operation?: string;
  resource?: Resource;
  /** False for parts of a segment that are not a call to another service. */
  remote: boolean;
  top: boolean;
}

/** What a physical ID looks like in a segment, per kind. */
function lookup(model: AppModel, physicalIds: Record<string, string>): (candidates: string[]) => Resource | undefined {
  const exact = new Map<string, Resource>();
  const add = (value: string | undefined, r: Resource) => {
    if (value !== undefined && value !== '' && !exact.has(value)) exact.set(value, r);
  };
  const tail = (text: string, separator: string) => text.slice(text.lastIndexOf(separator) + 1);
  for (const r of model.resources) {
    const isHttp = r.kind === ENDPOINT && r.settings['apiType'] !== 'websocket';
    const id = Object.prototype.hasOwnProperty.call(physicalIds, isHttp ? HTTP_API_LOGICAL_ID : r.logicalId) ? physicalIds[isHttp ? HTTP_API_LOGICAL_ID : r.logicalId] : undefined;
    if (typeof id !== 'string' || id === '') continue;
    switch (r.kind) {
      case FUNCTION:
      case TABLE:
      case BUCKET:
        add(id, r);
        break;
      case QUEUE:
        add(id, r);
        add(tail(id, '/'), r);
        break;
      case TOPIC:
        add(id, r);
        add(tail(id, ':'), r);
        break;
      case BUS:
        add(id, r);
        break;
      case ENDPOINT:
        // Every HTTP route is the same API in a trace. The first route stands for it.
        add(`api:${id}`, r);
        break;
      default:
        add(id, r);
    }
  }
  return (candidates) => {
    for (const c of candidates) {
      const hit = exact.get(c) ?? (c.startsWith('arn:') ? exact.get(tail(tail(c, ':'), '/')) : undefined);
      if (hit) return hit;
    }
    return undefined;
  };
}

const text = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

function candidatesOf(doc: Record<string, unknown>): string[] {
  const aws = isPlainObject(doc['aws']) ? doc['aws'] : {};
  const out: Array<string | undefined> = [];
  const gateway = isPlainObject(aws['api_gateway']) ? aws['api_gateway'] : {};
  if (text(gateway['api_id'])) out.push(`api:${String(gateway['api_id'])}`);
  out.push(text(aws['function_arn']), text(aws['function_name']), text(aws['table_name']), text(aws['queue_url']), text(aws['topic_arn']), text(aws['bucket_name']), text(aws['event_bus_name']), text(doc['resource_arn']));
  for (const name of Array.isArray(aws['resource_names']) ? aws['resource_names'] : []) out.push(text(name));
  for (const name of Array.isArray(aws['table_names']) ? aws['table_names'] : []) out.push(text(name));
  // A function's own segments are named after it.
  if (text(doc['origin'])?.startsWith('AWS::Lambda') || doc['namespace'] === undefined) out.push(text(doc['name']));
  return out.filter((x): x is string => x !== undefined);
}

function flatten(doc: Record<string, unknown>, find: (c: string[]) => Resource | undefined, out: Flat[], top: boolean, depth = 0): void {
  if (depth > 40) return;
  const start = typeof doc['start_time'] === 'number' ? doc['start_time'] : NaN;
  if (Number.isFinite(start)) {
    const end = typeof doc['end_time'] === 'number' ? doc['end_time'] : start;
    const aws = isPlainObject(doc['aws']) ? doc['aws'] : {};
    const resource = find(candidatesOf(doc));
    const remote = doc['namespace'] === 'aws' || doc['namespace'] === 'remote';
    const flat: Flat = { name: text(doc['name']) ?? '(unnamed)', start, end, remote, top };
    if (resource) flat.resource = resource;
    if (text(aws['operation'])) flat.operation = String(aws['operation']);
    if (doc['fault'] === true) flat.problem = 'fault';
    else if (doc['throttle'] === true) flat.problem = 'throttle';
    else if (doc['error'] === true) flat.problem = 'error';
    // Parts of a function's own run (Initialization, Invocation, Overhead) are not stops of the request.
    if (top || remote || resource) out.push(flat);
  }
  for (const sub of Array.isArray(doc['subsegments']) ? doc['subsegments'] : []) if (isPlainObject(sub)) flatten(sub, find, out, false, depth + 1);
}

/**
 * The path of one request: every segment of the trace that matches a shape, in the order they started.
 * `traces` is the output of `aws xray batch-get-traces`.
 */
export function tracePath(model: AppModel, physicalIds: Record<string, string>, traces: unknown, traceId: string): TracePath {
  const empty: TracePath = { traceId, found: false, durationMs: 0, steps: [], notInDiagram: [], message: NO_TRACE_MESSAGE };
  const list = isPlainObject(traces) && Array.isArray(traces['Traces']) ? traces['Traces'].filter(isPlainObject) : [];
  const trace = list.find((t) => t['Id'] === traceId) ?? list[0];
  if (!trace) return empty;
  const find = lookup(model, physicalIds);
  const flat: Flat[] = [];
  for (const segment of Array.isArray(trace['Segments']) ? trace['Segments'] : []) {
    if (!isPlainObject(segment)) continue;
    let doc: unknown = segment['Document'];
    if (typeof doc === 'string') {
      try {
        doc = JSON.parse(doc) as unknown;
      } catch {
        continue;
      }
    }
    if (isPlainObject(doc)) flatten(doc, find, flat, true);
  }
  if (flat.length === 0) return empty;
  flat.sort((a, b) => a.start - b.start || a.end - b.end || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const origin = flat[0].start;
  const ms = (seconds: number) => Math.max(0, Math.round(seconds * 1000));
  const steps: TraceStep[] = [];
  const notInDiagram: TraceStep[] = [];
  let lastResource: string | undefined;
  let last: TraceStep | undefined;
  for (const f of flat) {
    const step: TraceStep = { order: 0, name: f.name, startMs: ms(f.start - origin), durationMs: ms(f.end - f.start) };
    if (f.operation !== undefined) step.operation = f.operation;
    if (f.problem !== undefined) step.problem = f.problem;
    if (!f.resource) {
      // A call that matches nothing is listed; the same name twice in a row is one entry.
      const previous = notInDiagram[notInDiagram.length - 1];
      if (!(previous && previous.name === step.name && previous.operation === step.operation)) notInDiagram.push(step);
      continue;
    }
    // Lambda reports a function twice (the service and the function itself): one stop.
    if (last && lastResource === f.resource.id) {
      const end = Math.max(last.startMs + last.durationMs, step.startMs + step.durationMs);
      last.durationMs = end - last.startMs;
      if (step.problem !== undefined && last.problem === undefined) last.problem = step.problem;
      continue;
    }
    step.resourceId = f.resource.id;
    step.logicalId = f.resource.logicalId;
    step.order = steps.length + 1;
    steps.push(step);
    last = step;
    lastResource = f.resource.id;
  }
  notInDiagram.forEach((s, i) => (s.order = i + 1));
  const end = Math.max(...flat.map((f) => f.end));
  const duration = typeof trace['Duration'] === 'number' ? ms(trace['Duration']) : ms(end - origin);
  return { traceId, found: true, durationMs: duration, steps, notInDiagram };
}

/** Numbered badges for the diagram, by resource ID: "#2 · 120 ms", or "#2,5" when a request comes by twice. */
export function traceOverlays(path: TracePath): Record<string, string> {
  const byResource = new Map<string, TraceStep[]>();
  for (const s of path.steps) if (s.resourceId !== undefined) (byResource.get(s.resourceId) ?? byResource.set(s.resourceId, []).get(s.resourceId)!).push(s);
  const out: Record<string, string> = {};
  for (const [id, steps] of byResource) {
    const mark = steps.some((s) => s.problem !== undefined) ? '! ' : '';
    out[id] = steps.length === 1 ? `${mark}#${steps[0].order} · ${shortMs(steps[0].durationMs)}` : `${mark}#${steps.map((s) => s.order).join(',')}`;
  }
  return out;
}

const describeStep = (s: TraceStep, name: string): string => `${name}${s.operation ? ` (${s.operation})` : ''}  +${shortMs(s.startMs)}, took ${shortMs(s.durationMs)}${s.problem ? `  [${s.problem}]` : ''}`;

/** The path as text, one line per stop. */
export function formatTrace(path: TracePath): string {
  if (!path.found) return `Trace ${path.traceId}: ${path.message ?? NO_TRACE_MESSAGE}\n`;
  const lines = [`Trace ${path.traceId}, ${shortMs(path.durationMs)} in all:`];
  if (path.steps.length === 0) lines.push('  No segment of this trace matches a shape of the diagram.');
  for (const s of path.steps) lines.push(`  ${s.order}. ${describeStep(s, s.logicalId ?? s.name)}`);
  if (path.notInDiagram.length > 0) {
    lines.push('Not in the diagram:');
    for (const s of path.notInDiagram) lines.push(`  - ${describeStep(s, s.name)}`);
  }
  return lines.join('\n') + '\n';
}
