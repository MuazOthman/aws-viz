import type { Catalog } from '../kinds/registry.js';
import { QUEUE } from '../kinds/aws/helpers.js';
import { AppModel, Connection, Resource } from '../model.js';
import { normaliseLabel } from '../names.js';
import { compareStrings } from '../util.js';
import { LIMITS, SourcedNumber } from './limits.js';

/** Raised for input a simulation can't use, such as a name that is not in the diagram. */
export class SimulationError extends Error {
  constructor(message: string, readonly hint?: string) {
    super(message);
    this.name = 'SimulationError';
  }
}

export interface Graph {
  model: AppModel;
  catalog: Catalog;
  resource(id: string): Resource;
  /** Arrows leaving a resource, in a stable order. */
  out(r: Resource): Connection[];
  /** Arrows arriving at a resource, in a stable order. */
  inc(r: Resource): Connection[];
  /** Finds a resource by logical ID, label or aws-viz ID. */
  find(name: string): Resource | undefined;
  /** Like `find`, but an unknown name is an error that lists the names that exist. */
  need(name: string, what: string): Resource;
}

export function createGraph(model: AppModel, catalog: Catalog): Graph {
  const byId = new Map(model.resources.map((r) => [r.id, r]));
  const order = (a: Connection, b: Connection, end: 'from' | 'to') =>
    compareStrings(byId.get(a[end])?.logicalId ?? '', byId.get(b[end])?.logicalId ?? '') || compareStrings(a.id, b.id);
  const out = new Map<string, Connection[]>();
  const inc = new Map<string, Connection[]>();
  for (const c of model.connections) {
    if (!byId.has(c.from) || !byId.has(c.to)) continue;
    (out.get(c.from) ?? out.set(c.from, []).get(c.from)!).push(c);
    (inc.get(c.to) ?? inc.set(c.to, []).get(c.to)!).push(c);
  }
  for (const list of out.values()) list.sort((a, b) => order(a, b, 'to'));
  for (const list of inc.values()) list.sort((a, b) => order(a, b, 'from'));
  const find = (name: string): Resource | undefined => {
    if (typeof name !== 'string' || name.trim() === '') return undefined;
    const n = normaliseLabel(name);
    const lower = name.trim().toLowerCase();
    return (
      model.resources.find((r) => r.logicalId === name) ??
      model.resources.find((r) => r.id === name) ??
      model.resources.find((r) => r.label === name) ??
      model.resources.find((r) => normaliseLabel(r.label) === n) ??
      model.resources.find((r) => r.logicalId.toLowerCase() === lower)
    );
  };
  return {
    model,
    catalog,
    resource(id) {
      const r = byId.get(id);
      if (!r) throw new SimulationError(`Unknown resource ${id}.`);
      return r;
    },
    out: (r) => out.get(r.id) ?? [],
    inc: (r) => inc.get(r.id) ?? [],
    find,
    need(name, what) {
      const r = find(name);
      if (r) return r;
      const names = model.resources.map((x) => x.logicalId).sort(compareStrings);
      throw new SimulationError(`${what} '${String(name)}' is not in the diagram.`, names.length > 0 ? `Resources in the diagram: ${names.join(', ')}.` : 'The diagram has no resources.');
    },
  };
}

/** The dead-letter queue of a queue, as aws-viz would create or use it. */
export function dlqOf(queue: Resource, g: Graph): { name: string; generated: boolean } | undefined {
  const dlq = queue.settings['dlq'];
  if (dlq === true) return { name: `${queue.logicalId}DLQ`, generated: true };
  if (typeof dlq === 'string' && dlq !== '') {
    const target = g.find(dlq);
    if (target && target.kind === QUEUE) return { name: target.logicalId, generated: false };
  }
  return undefined;
}

/** The queue a `dlq=Name` option on an arrow points at. */
export function namedDlq(value: unknown, g: Graph): string | undefined {
  if (typeof value !== 'string' || value === '') return undefined;
  const target = g.find(value);
  return target && target.kind === QUEUE ? target.logicalId : undefined;
}

export function maxReceivesOf(queue: Resource): SourcedNumber {
  const fromDiagram = queue.settingSources['maxReceives'] === 'shape' || queue.settingSources['maxReceives'] === 'container' || queue.settingSources['maxReceives'] === 'config';
  const value = typeof queue.settings['maxReceives'] === 'number' ? queue.settings['maxReceives'] : 5;
  return { what: 'receives before a message moves to the dead-letter queue', value, unit: 'receives', origin: fromDiagram ? 'from the diagram' : 'aws-viz default' };
}

export function retentionOf(queue: Resource): SourcedNumber {
  if (typeof queue.settings['retention'] === 'number') return { what: 'message retention of the queue', value: queue.settings['retention'], unit: 'seconds', origin: 'from the diagram' };
  return { what: 'message retention of the queue', value: LIMITS.sqsDefaultRetention.value, unit: 'seconds', origin: 'documented default', limit: 'sqsDefaultRetention' };
}

export function visibilityOf(queue: Resource): SourcedNumber {
  if (typeof queue.settings['visibility'] === 'number') {
    return { what: 'visibility timeout of the queue', value: queue.settings['visibility'], unit: 'seconds', origin: queue.settingSources['visibility'] === 'inferred' ? 'aws-viz default' : 'from the diagram' };
  }
  return { what: 'visibility timeout of the queue', value: LIMITS.sqsDefaultVisibility.value, unit: 'seconds', origin: 'documented default', limit: 'sqsDefaultVisibility' };
}

/** `90` → "90 seconds", `86400` → "24 hours", `1209600` → "14 days". */
export function span(seconds: number): string {
  const unit = (n: number, word: string) => `${Number.isInteger(n) ? n : n.toFixed(1)} ${word}${n === 1 ? '' : 's'}`;
  if (seconds >= 86400 && seconds % 86400 === 0) return unit(seconds / 86400, 'day');
  if (seconds >= 3600 && seconds % 3600 === 0) return unit(seconds / 3600, 'hour');
  if (seconds >= 60 && seconds % 60 === 0) return unit(seconds / 60, 'minute');
  return unit(seconds, 'second');
}

/** "5 receives (from the diagram)" */
export function sourced(n: SourcedNumber): string {
  const value = n.unit === 'seconds' ? span(n.value) : `${n.value.toLocaleString('en-US')} ${n.unit}`;
  return `${value} (${n.origin})`;
}

export function documented(limit: keyof typeof LIMITS, what?: string): SourcedNumber {
  const l = LIMITS[limit];
  return { what: what ?? l.what, value: l.value, unit: l.unit, origin: 'documented default', limit };
}

/** The label with control characters removed, quoted, for one-line text output. */
export function q(label: string): string {
  return `'${String(label).replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim()}'`;
}
