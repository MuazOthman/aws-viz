import { hookError } from '../kinds/hooks.js';
import { normaliseConfig } from '../config.js';
import { createContext } from '../context.js';
import { Diagnostics } from '../diagnostics.js';
import type { Catalog, ModelContext } from '../kinds/registry.js';
import { BUCKET, BUS, CLIENT, ENDPOINT, FUNCTION, QUEUE, SCHEDULE, TABLE, TOPIC } from '../kinds/aws/helpers.js';
import { s3DetailTypes } from '../kinds/aws/common.js';
import { routeOf } from '../labels.js';
import { AppModel, Connection, Resource } from '../model.js';
import { kindWord } from '../format.js';
import { clone, isPlainObject } from '../util.js';
import { createGraph, dlqOf, documented, Graph, maxReceivesOf, namedDlq, q, retentionOf, sourced } from './graph.js';
import { DISCLAIMER } from './limits.js';
import { eventOf, onBus, s3Notification, snsEnvelope } from './payloads.js';
import { matchEventPattern, matchHttpRoute, matchS3Event, matchS3Key, matchSnsFilter, messageAttributes } from './match.js';

export type Outcome = 'delivered' | 'filtered-out' | 'not-triggered';

export interface Delivery {
  /** sync: the sender waits. async: handed over and retried by AWS. poll: Lambda fetches batches. stream: ordered records per shard. */
  mode: 'sync' | 'async' | 'poll' | 'stream';
  batch?: number;
  /** What is retried, and whether the number is a documented default or from the diagram. */
  retries?: string;
  onFailure?: string;
}

export interface WalkStep {
  /** 1, 2, 3 ... in the order the steps are reported. */
  index: number;
  /** 0 for arrows leaving the start, 1 for the next hop, and so on. */
  depth: number;
  /** Logical IDs. */
  from: string;
  to: string;
  fromLabel: string;
  toLabel: string;
  fromKind: string;
  toKind: string;
  /** The connection's ID. */
  via: string;
  outcome: Outcome;
  reason: string;
  delivery: Delivery;
  /** True when the outcome could not be worked out and was assumed (for example a filter on an event your code builds). */
  assumed?: boolean;
  /** True when the walk stopped here because the target was already on this path. */
  cycle?: boolean;
  /** The event as far as it is known at this step. Absent when a function's code decides it. */
  event?: Record<string, unknown>;
  /** For a step that invokes a function: the kind of event the function receives (a key of SAMPLE_EVENTS). */
  trigger?: string;
  /**
   * The event a function receives according to the rule that adds the arrow, or because of what the message came
   * through (a topic wraps it, for example), when it is not one of SAMPLE_EVENTS.
   */
  sample?: Record<string, unknown>;
}

export interface Walk {
  /** Logical ID of the starting resource. */
  start: string;
  startLabel: string;
  startKind: string;
  /** The event the walk started with, or undefined when none was given. */
  event?: Record<string, unknown>;
  steps: WalkStep[];
  assumptions: string[];
  notes: string[];
  disclaimer: string;
}

export interface WalkInput {
  /** Resource name or logical ID. */
  start: string;
  /**
   * What happens at the start. The fields used depend on the kind:
   * endpoint `{ method, path, body }` or, for WebSocket, `{ routeKey }` / `{ body: { action } }`;
   * bucket `{ key, eventName }`; topic `{ message, attributes }`; bus `{ source, 'detail-type', detail }`;
   * queue `{ body }`; table `{ eventName, keys, newImage }`.
   */
  event?: Record<string, unknown>;
  /** What a function does, by logical ID or name. Without an entry, a function performs each outgoing arrow once. */
  assume?: Record<string, { emits?: Array<{ to: string; event?: unknown }>; fails?: boolean }>;
  /** Longest path followed. Default 25. */
  maxHops?: number;
}

export const DEFAULT_MAX_HOPS = 25;
export const MAX_STEPS = 500;

/** What travels along an arrow: `known` is false when a function's code decides the content. */
interface Payload {
  known: boolean;
  data: Record<string, unknown>;
  /** When the content is not known, what AWS puts around it: `data` as it would be, with sample values. */
  shape?: Record<string, unknown>;
  /** Set when a function writes to a bucket under a prefix: all that is known about the key. */
  keyPrefix?: string;
}

interface Decision {
  outcome: Outcome;
  reason: string;
  assumed?: boolean;
  /** The payload the target continues with. Absent when nothing follows from this arrow. */
  next?: Payload;
  /** What the target receives, when a rule from the catalog says so. */
  received?: Record<string, unknown>;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
const wordsOf = (c: Connection): string[] => (Array.isArray(c.options['words']) ? (c.options['words'] as unknown[]).map(String) : []);

/** Which sample event a function receives from an arrow. Mirrors the handler generator. */
export function triggerKey(c: Connection, from: Resource): string {
  switch (from.kind) {
    case ENDPOINT:
      return from.settings['apiType'] === 'websocket' ? 'websocket' : 'http';
    case BUCKET:
      return c.options['via'] === 'eventbridge' ? 's3-eventbridge' : 's3';
    case BUS:
      return 'eventbridge';
    case QUEUE:
      return 'sqs';
    case SCHEDULE:
      return 'schedule';
    case TABLE:
      return 'dynamodb';
    case TOPIC:
      return 'sns';
    default:
      return 'invoke';
  }
}

/** How AWS delivers along one arrow, and what it does when the target fails. */
export function deliveryOf(c: Connection, g: Graph): Delivery {
  const from = g.resource(c.from);
  const to = g.resource(c.to);
  const hook = g.catalog.rule(from.kind, to.kind)?.simulate;
  if (hook?.delivery) {
    try {
      const d = hook.delivery(c, from, to);
      if (!isPlainObject(d) || !['sync', 'async', 'poll', 'stream'].includes(d.mode)) throw new Error('it gave no delivery with a mode');
      return d;
    } catch (e) {
      return { mode: 'async', retries: `not known: the plugin failed (${hookError(e)})` };
    }
  }
  const asyncRetries = `${sourced(documented('lambdaAsyncRetries', 'retries'))} when the function fails`;
  const asyncDrop = 'the event is discarded: the diagram has no failure destination for the function';
  if (from.kind === FUNCTION) {
    if (to.kind === FUNCTION) {
      return c.options['async'] === true
        ? { mode: 'async', retries: asyncRetries, onFailure: asyncDrop }
        : { mode: 'sync', retries: 'none: the calling function receives the error', onFailure: 'the calling function decides' };
    }
    return { mode: 'sync', retries: `the AWS SDK makes up to ${sourced(documented('sdkAttempts', 'attempts'))} for throttling and transient errors`, onFailure: 'the call throws inside the function' };
  }
  if (to.kind !== FUNCTION) {
    if (from.kind === TOPIC) return { mode: 'async', retries: `SNS retries delivery for up to ${sourced(documented('snsManagedRetryDays'))} when the target can't be reached`, onFailure: 'the message is dropped after that: the subscription has no dead-letter queue' };
    if (from.kind === BUS) {
      const dlq = namedDlq(c.options['dlq'], g);
      const retries = typeof c.options['retries'] === 'number' ? `${c.options['retries']} retries (from the diagram)` : sourced(documented('eventBridgeRetries', 'retries'));
      return { mode: 'async', retries: `EventBridge retries delivery (${retries}, within ${sourced(documented('eventBridgeMaxAge'))}) when the target can't be reached`, onFailure: dlq ? `the event goes to '${dlq}'` : 'the event is dropped: the rule has no dead-letter queue' };
    }
    if (from.kind === BUCKET || from.kind === SCHEDULE) return { mode: 'async' };
    return { mode: 'sync' };
  }
  switch (from.kind) {
    case ENDPOINT:
      return { mode: 'sync', retries: 'none: API Gateway does not retry', onFailure: 'the caller gets an error response' };
    case QUEUE: {
      const dlq = dlqOf(from, g);
      return {
        mode: 'poll',
        batch: typeof c.options['batch'] === 'number' ? c.options['batch'] : 10,
        retries: dlq ? `redelivered until ${sourced(maxReceivesOf(from))}` : `redelivered until the message is ${sourced(retentionOf(from))} old`,
        onFailure: dlq ? `the message moves to the dead-letter queue '${dlq.name}'` : 'the message is deleted when its retention ends: the queue has no dead-letter queue',
      };
    }
    case TABLE: {
      const dlq = namedDlq(c.options['dlq'], g);
      return {
        mode: 'stream',
        batch: typeof c.options['batch'] === 'number' ? c.options['batch'] : 10,
        retries: typeof c.options['retries'] === 'number' ? `${c.options['retries']} retries (from the diagram), blocking the shard meanwhile` : `until the record leaves the stream after ${sourced(documented('dynamoStreamRetention'))}, blocking the shard meanwhile`,
        onFailure: dlq ? `details of the failed batch go to '${dlq}'` : 'the batch is skipped',
      };
    }
    case BUS: {
      const dlq = namedDlq(c.options['dlq'], g);
      const delivery = typeof c.options['retries'] === 'number' ? `${c.options['retries']} retries (from the diagram)` : sourced(documented('eventBridgeRetries', 'retries'));
      return {
        mode: 'async',
        retries: `${asyncRetries}; EventBridge itself retries delivery (${delivery}) only when the function can't be invoked`,
        onFailure: `${asyncDrop}${dlq ? `; '${dlq}' receives only events EventBridge could not deliver` : ''}`,
      };
    }
    case CLIENT:
      return { mode: 'sync' };
    default:
      // S3 notifications, SNS and schedules all invoke the function asynchronously.
      return { mode: 'async', retries: asyncRetries, onFailure: asyncDrop };
  }
}

function decide(c: Connection, from: Resource, to: Resource, payload: Payload, g: Graph): Decision {
  if (c.existing === undefined) return decideDrawn(c, from, to, payload, g);
  if (c.missing) return { outcome: 'not-triggered', reason: `The arrow stands for ${c.existing}, which is not in the template, so nothing creates it.` };
  const more = `The arrow stands for ${c.existing} in the template, which can say more than the arrow does, such as a filter or that it is turned off. That is not simulated.`;
  if (from.kind === BUS && Object.keys(c.filters).length === 0) {
    return { outcome: 'delivered', assumed: true, reason: `The diagram does not say which events ${q(from.label)} passes on, so this one is assumed to match. ${more}`, next: { known: payload.known, data: payload.data, ...(payload.shape ? { shape: payload.shape } : {}) } };
  }
  const d = decideDrawn(c, from, to, payload, g);
  return d.outcome === 'delivered' ? { ...d, assumed: true, reason: `${d.reason} ${more}` } : d;
}

function decideDrawn(c: Connection, from: Resource, to: Resource, payload: Payload, g: Graph): Decision {
  const same: Payload = { known: payload.known, data: payload.data, ...(payload.shape ? { shape: payload.shape } : {}) };
  /** The payload in the form in which AWS hands it on. */
  const wrapped = (wrap: (data: Record<string, unknown>) => Record<string, unknown>): Payload =>
    payload.known ? { known: true, data: wrap(payload.data) } : { known: false, data: {}, shape: wrap(payload.shape ?? {}) };
  const hook = g.catalog.rule(from.kind, to.kind)?.simulate;
  if (hook?.follow) {
    try {
      const d = hook.follow(c, payload.known ? clone(payload.data) : undefined, from, to);
      const outcome = d.outcome ?? 'delivered';
      if (!['delivered', 'filtered-out', 'not-triggered'].includes(outcome) || typeof d.reason !== 'string') throw new Error('it gave no outcome with a reason');
      const next: Payload = d.event ? { known: true, data: clone(d.event) } : same;
      return { outcome, reason: d.reason, ...(d.assumed ? { assumed: true } : {}), ...(outcome === 'delivered' && d.event ? { received: d.event } : {}), ...(outcome === 'delivered' && !d.ends ? { next } : {}) };
    } catch (e) {
      return { outcome: 'delivered', assumed: true, reason: `The plugin that adds this arrow failed (${hookError(e)}), so it is assumed to go through.`, next: same };
    }
  }
  const unknownNote = 'Its content is decided by your code, so this was assumed';
  switch (from.kind) {
    case FUNCTION: {
      switch (to.kind) {
        case TABLE:
          if (c.intent === 'read') return { outcome: 'delivered', reason: `${q(from.label)} reads from the table ${q(to.label)}. Reading changes nothing, so nothing follows.` };
          return { outcome: 'delivered', reason: `${q(from.label)} writes an item to the table ${q(to.label)}${c.intent === 'readwrite' ? ' (the arrow allows reading and writing; one write is assumed)' : ''}.`, next: same };
        case BUCKET: {
          if (c.intent === 'read') return { outcome: 'delivered', reason: `${q(from.label)} reads from the bucket ${q(to.label)}. Reading changes nothing, so nothing follows.` };
          const prefix = str(c.options['prefix']);
          return { outcome: 'delivered', reason: `${q(from.label)} writes an object to the bucket ${q(to.label)}${prefix ? ` under ${JSON.stringify(prefix)}` : ''}.`, next: { ...same, ...(prefix && str(payload.data['key']) === undefined ? { keyPrefix: prefix } : {}) } };
        }
        case QUEUE:
          return { outcome: 'delivered', reason: `${q(from.label)} sends a message to the queue ${q(to.label)}.`, next: same };
        case TOPIC:
          return { outcome: 'delivered', reason: `${q(from.label)} publishes a message to the topic ${q(to.label)}.`, next: same };
        case BUS:
          return { outcome: 'delivered', reason: `${q(from.label)} puts an event on the bus ${q(to.label)}.`, next: same };
        case FUNCTION:
          return { outcome: 'delivered', reason: `${q(from.label)} invokes ${q(to.label)} ${c.options['async'] === true ? 'without waiting for the result' : 'and waits for the result'}.`, next: same };
        case ENDPOINT:
          return { outcome: 'delivered', reason: `${q(from.label)} sends a message to clients connected to ${q(to.label)}. It leaves the system there.` };
        default:
          return { outcome: 'delivered', assumed: true, reason: `${q(from.label)} uses ${q(to.label)}. aws-viz has no simulation rule for this arrow, so it is assumed to go through.`, next: same };
      }
    }
    case ENDPOINT: {
      if (to.kind !== FUNCTION) break;
      if (from.settings['apiType'] === 'websocket') {
        const key = wordsOf(c)[0] ?? '$default';
        const body = payload.data['body'];
        const action = isPlainObject(body) ? str(body['action']) : str(payload.data['action']);
        const wanted = str(payload.data['routeKey']) ?? action;
        if (wanted === undefined) {
          return { outcome: 'delivered', assumed: true, reason: `No route key was given, so a message for the route ${key} is assumed. Pass { "routeKey": "${key}" } to pick one route.`, next: same };
        }
        const keys = g.out(from).filter((x) => g.resource(x.to).kind === FUNCTION).map((x) => wordsOf(x)[0] ?? '$default');
        const selected = keys.includes(wanted) ? wanted : '$default';
        if (key === selected) return { outcome: 'delivered', reason: selected === wanted ? `The route key ${wanted} selects this route.` : `No route is named ${wanted}, so $default handles it.`, next: same };
        return { outcome: 'not-triggered', reason: `This arrow is the route ${key}; the message selects ${selected}.` };
      }
      const route = routeOf(from);
      if (!route) return { outcome: 'not-triggered', reason: `${q(from.label)} is not a route such as 'GET /items', so API Gateway has nothing to call.` };
      const m = matchHttpRoute(route, payload.known ? str(payload.data['method']) : undefined, payload.known ? str(payload.data['path']) : undefined);
      if (!m.matches) return { outcome: 'not-triggered', reason: `${m.reason} API Gateway answers 404 for a request that matches no route.` };
      return { outcome: 'delivered', reason: `${m.reason} API Gateway calls ${q(to.label)} and waits for its answer.`, next: same };
    }
    case BUCKET: {
      const wanted = wordsOf(c).length > 0 ? wordsOf(c) : ['s3:ObjectCreated:*'];
      const eventName = (payload.known ? str(payload.data['eventName']) : undefined) ?? 's3:ObjectCreated:Put';
      const e = matchS3Event(wanted, eventName);
      if (!e.matches) return { outcome: 'filtered-out', reason: e.reason };
      const prefix = str(c.options['prefix']);
      const suffix = str(c.options['suffix']);
      const key = str(payload.data['key']);
      // On a bus the object arrives as an EventBridge event from aws.s3, which the rules of the bus then match.
      const onward: Payload =
        to.kind === BUS && payload.known
          ? { known: true, data: { source: 'aws.s3', 'detail-type': s3DetailTypes(eventName)[0] ?? 'Object Created', detail: { bucket: { name: from.logicalId }, object: { key: key ?? '' } } } }
          : to.kind === QUEUE ? wrapped((data) => ({ body: s3Notification(from.logicalId, data) }))
          : to.kind === TOPIC ? wrapped((data) => ({ subject: 'Amazon S3 Notification', message: s3Notification(from.logicalId, data) }))
          : same;
      if (key !== undefined) {
        const m = matchS3Key(key, prefix, suffix);
        return m.matches ? { outcome: 'delivered', reason: m.reason, next: onward } : { outcome: 'filtered-out', reason: m.reason };
      }
      if (!prefix && !suffix) return { outcome: 'delivered', reason: `${e.reason} The trigger has no prefix or suffix, so every key matches.`, next: onward };
      if (prefix && payload.keyPrefix !== undefined && !payload.keyPrefix.startsWith(prefix) && !prefix.startsWith(payload.keyPrefix)) {
        return { outcome: 'filtered-out', reason: `The object is written under ${JSON.stringify(payload.keyPrefix)}; the trigger only watches ${JSON.stringify(prefix)}.` };
      }
      return { outcome: 'delivered', assumed: true, reason: `The object key is not known, so it is assumed to match${prefix ? ` prefix ${JSON.stringify(prefix)}` : ''}${prefix && suffix ? ' and' : ''}${suffix ? ` suffix ${JSON.stringify(suffix)}` : ''}. Pass { "key": "..." } to test a key.`, next: onward };
    }
    case TOPIC: {
      // Several arrows to one queue are one subscription, so raw=true on any of them holds for all.
      const raw = g.out(from).some((x) => x.to === to.id && x.options['raw'] === true);
      const next = to.kind === QUEUE && !raw ? wrapped((data) => ({ body: snsEnvelope(from.logicalId, data) })) : same;
      if (Object.keys(c.filters).length === 0) return { outcome: 'delivered', reason: 'The subscription has no filter, so it receives every message.', next };
      if (!payload.known) return { outcome: 'delivered', assumed: true, reason: `The message comes from a function. ${unknownNote} to pass the filter policy.`, next };
      const m = matchSnsFilter(c.filters, messageAttributes(payload.data));
      return m.matches ? { outcome: 'delivered', reason: m.reason, next } : { outcome: 'filtered-out', reason: m.reason };
    }
    case BUS: {
      const next = to.kind === QUEUE ? wrapped((data) => ({ body: onBus(data) })) : to.kind === TOPIC ? wrapped((data) => ({ message: onBus(data) })) : same;
      if (Object.keys(c.filters).length === 0) return { outcome: 'not-triggered', reason: 'The arrow has no filter, so no working rule exists for it (aws-viz reports AVZ305).' };
      if (!payload.known) return { outcome: 'delivered', assumed: true, reason: `The event comes from a function. ${unknownNote} to match the rule.`, next };
      const m = matchEventPattern(c.filters, payload.data);
      return m.matches ? { outcome: 'delivered', reason: m.reason, next } : { outcome: 'filtered-out', reason: m.reason };
    }
    case QUEUE:
      if (to.kind !== FUNCTION) break;
      return { outcome: 'delivered', reason: `Lambda polls ${q(from.label)} and calls ${q(to.label)} with a batch of messages.`, next: same };
    case TABLE:
      if (to.kind !== FUNCTION) break;
      return { outcome: 'delivered', reason: `The change appears in the stream of ${q(from.label)}, and Lambda calls ${q(to.label)} with a batch of records.`, next: same };
    case SCHEDULE:
      return { outcome: 'delivered', reason: `Each time ${q(from.label)} fires${str(from.settings['expression']) ? ` (${String(from.settings['expression'])})` : ''}, ${to.kind === FUNCTION ? `${q(to.label)} is invoked` : `it sends to ${q(to.label)}`}.`, next: same };
    case CLIENT:
      if (to.kind === ENDPOINT) return { outcome: 'delivered', reason: `${q(from.label)} calls ${q(to.label)}.`, next: same };
      if (to.kind === BUCKET) return { outcome: 'delivered', reason: `${q(from.label)} uploads an object to ${q(to.label)}.`, next: same };
      break;
  }
  return { outcome: 'delivered', assumed: true, reason: `aws-viz has no simulation rule for an arrow from a ${kindWord(from.kind, g.catalog)} to a ${kindWord(to.kind, g.catalog)}, so it is assumed to go through.`, next: same };
}

/**
 * Follows one event through the diagram: which triggers fire, which filters match, and where it goes
 * next. A model of AWS's documented behaviour; your code is not run.
 */
export function walkEvent(model: AppModel, catalog: Catalog, input: WalkInput): Walk {
  const g = createGraph(model, catalog);
  const start = g.need(input.start, 'The start');
  const maxHops = typeof input.maxHops === 'number' && input.maxHops > 0 ? Math.floor(input.maxHops) : DEFAULT_MAX_HOPS;
  const steps: WalkStep[] = [];
  const assumptions = new Set<string>();
  const notes = new Set<string>();

  // Assumptions by resource ID, so a label or a logical ID both work.
  const assume = new Map<string, NonNullable<WalkInput['assume']>[string]>();
  for (const name of Object.keys(input.assume ?? {}).sort()) {
    const r = g.find(name);
    if (!r) notes.add(`assume names '${name}', which is not in the diagram; it was ignored.`);
    else if (r.kind !== FUNCTION) notes.add(`assume names '${name}', which is not a function; it was ignored.`);
    else assume.set(r.id, input.assume![name]);
  }

  let context: ModelContext | undefined;
  const record = (c: Connection, from: Resource, to: Resource, depth: number, d: Decision, payload: Payload): WalkStep => {
    const step: WalkStep = {
      index: steps.length + 1, depth,
      from: from.logicalId, to: to.logicalId, fromLabel: from.label, toLabel: to.label, fromKind: from.kind, toKind: to.kind,
      via: c.id, outcome: d.outcome, reason: d.reason, delivery: deliveryOf(c, g),
    };
    if (d.assumed) step.assumed = true;
    if (d.received) step.event = clone(d.received);
    else if (d.outcome === 'delivered' && payload.known) step.event = clone(payload.data);
    if (to.kind === FUNCTION) {
      step.trigger = triggerKey(c, from);
      if (d.outcome === 'delivered' && !payload.known && payload.shape && !d.received) step.sample = eventOf(step.trigger, payload.shape, from.label) as Record<string, unknown>;
      const trigger = catalog.rule(from.kind, to.kind)?.trigger;
      if (trigger) {
        try {
          const sample = trigger(c, (context ??= createContext(model, normaliseConfig(undefined), catalog, new Diagnostics())))?.sample;
          if (typeof sample === 'string') step.trigger = sample;
          else if (sample) step.sample = clone(sample);
        } catch (e) {
          notes.add(`The event that ${q(to.label)} receives from ${q(from.label)} is not known, because the plugin failed: ${hookError(e)}.`);
        }
      }
    }
    steps.push(step);
    return step;
  };

  const follow = (c: Connection, from: Resource, payload: Payload, path: string[], depth: number, delivered: Set<string>): void => {
    if (steps.length >= MAX_STEPS) {
      notes.add(`Stopped after ${MAX_STEPS} steps. The diagram fans out too far to list every path.`);
      return;
    }
    const to = g.resource(c.to);
    const d = decide(c, from, to, payload, g);
    const step = record(c, from, to, depth, d, payload);
    if (d.assumed) assumptions.add('Steps marked "assumed" could not be worked out from the diagram and the event given; the likeliest outcome was taken.');
    if (d.outcome !== 'delivered' || !d.next) return;
    // SNS allows one subscription per topic and target: several arrows are one subscription with a combined filter.
    if (from.kind === TOPIC) {
      if (delivered.has(to.id)) {
        step.reason += ' Arrows from one topic to one target are a single subscription, so the message is delivered once.';
        return;
      }
      delivered.add(to.id);
    }
    if (path.includes(to.id)) {
      step.cycle = true;
      step.reason += ` Stopped here: ${q(to.label)} is already on this path, so the event would go round again.`;
      notes.add(`Cycle: ${[...path.slice(path.indexOf(to.id)), to.id].map((id) => g.resource(id).logicalId).join(' → ')}. In AWS this repeats until something breaks the loop.`);
      return;
    }
    if (depth + 1 >= maxHops) {
      notes.add(`Stopped after ${maxHops} hops at ${q(to.label)}. Pass a higher hop limit to go further.`);
      return;
    }
    visit(to, d.next, [...path, to.id], depth + 1);
  };

  const visit = (r: Resource, payload: Payload, path: string[], depth: number): void => {
    const outs = g.out(r);
    const delivered = new Set<string>();
    if (r.kind !== FUNCTION) {
      for (const c of outs) follow(c, r, payload, path, depth, delivered);
      return;
    }
    const a = assume.get(r.id);
    if (a?.fails === true) {
      for (const c of outs) {
        record(c, r, g.resource(c.to), depth, { outcome: 'not-triggered', reason: `${q(r.label)} is assumed to fail, so it does nothing further. A failure walk shows what is retried and what is lost.` }, { known: false, data: {} });
      }
      assumptions.add(`${q(r.label)} fails (given in assume).`);
      return;
    }
    if (Array.isArray(a?.emits)) {
      assumptions.add(`${q(r.label)} does exactly what assume lists for it.`);
      const used = new Set<number>();
      const targets = a!.emits!.map((e) => g.find(String(e?.to))?.id);
      for (const c of outs) {
        // Several arrows to one target: the first carries the events.
        const first = outs.find((x) => x.to === c.to) === c;
        const mine = first ? targets.map((id, i) => (id === c.to ? i : -1)).filter((i) => i >= 0) : [];
        if (mine.length === 0) {
          record(c, r, g.resource(c.to), depth, { outcome: 'not-triggered', reason: first ? `assume does not list ${q(g.resource(c.to).label)} among the things ${q(r.label)} does.` : `Covered by the other arrow from ${q(r.label)} to ${q(g.resource(c.to).label)}.` }, { known: false, data: {} });
          continue;
        }
        for (const i of mine) {
          used.add(i);
          const event = a!.emits![i].event;
          const next: Payload = event === undefined ? { known: false, data: {} } : { known: true, data: isPlainObject(event) ? clone(event) : { body: event } };
          follow(c, r, next, path, depth, delivered);
        }
      }
      a!.emits!.forEach((e, i) => {
        if (!used.has(i)) notes.add(`assume says ${q(r.label)} emits to '${String(e?.to)}', but the diagram has no such arrow; it was ignored.`);
      });
      return;
    }
    if (outs.length > 0) assumptions.add('A function is a black box: each is assumed to perform every one of its outgoing arrows once per event, and to succeed. Use assume to say otherwise.');
    for (const c of outs) follow(c, r, { known: false, data: {} }, path, depth, delivered);
  };

  const event = isPlainObject(input.event) ? clone(input.event) : undefined;
  if (g.out(start).length === 0) notes.add(`${q(start.label)} has no outgoing arrows, so nothing follows from it.`);
  visit(start, { known: event !== undefined, data: event ?? {} }, [start.id], 0);
  const walk: Walk = { start: start.logicalId, startLabel: start.label, startKind: start.kind, steps, assumptions: [...assumptions], notes: [...notes], disclaimer: DISCLAIMER };
  if (event !== undefined) walk.event = event;
  return walk;
}

function deliveryText(d: Delivery): string {
  const parts: string[] = [d.mode];
  if (d.batch !== undefined) parts.push(`batches of up to ${d.batch}`);
  if (d.retries) parts.push(`retries: ${d.retries}`);
  if (d.onFailure) parts.push(`on failure: ${d.onFailure}`);
  return parts.join('; ');
}

/** The walk as plain text, one step per paragraph, indented by distance from the start. */
export function formatWalk(walk: Walk, catalog?: Catalog): string {
  const lines: string[] = [];
  lines.push(`Event walk-through from ${q(walk.startLabel)} (${kindWord(walk.startKind, catalog)})`);
  lines.push(walk.disclaimer);
  lines.push('');
  lines.push(walk.event !== undefined ? `Event: ${JSON.stringify(walk.event)}` : 'Event: none given');
  lines.push('');
  if (walk.steps.length === 0) lines.push('  Nothing happens.');
  for (const s of walk.steps) {
    const pad = '  '.repeat(s.depth + 1);
    const tag = `${s.outcome}${s.assumed ? ', assumed' : ''}${s.cycle ? ', cycle' : ''}`;
    lines.push(`${pad}${s.index}. ${q(s.fromLabel)} → ${q(s.toLabel)}  [${tag}]`);
    lines.push(`${pad}   ${s.reason.replace(/[\r\n]+/g, ' ')}`);
    if (s.outcome === 'delivered') lines.push(`${pad}   Delivery: ${deliveryText(s.delivery)}`);
  }
  const counts = { delivered: 0, 'filtered-out': 0, 'not-triggered': 0 };
  for (const s of walk.steps) counts[s.outcome]++;
  lines.push('');
  lines.push(`${walk.steps.length} step${walk.steps.length === 1 ? '' : 's'}: ${counts.delivered} delivered, ${counts['filtered-out']} filtered out, ${counts['not-triggered']} not triggered.`);
  if (walk.assumptions.length > 0) {
    lines.push('', 'Assumptions:');
    for (const a of walk.assumptions) lines.push(`  - ${a}`);
  }
  if (walk.notes.length > 0) {
    lines.push('', 'Notes:');
    for (const n of walk.notes) lines.push(`  - ${n}`);
  }
  return lines.join('\n') + '\n';
}
