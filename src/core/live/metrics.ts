/**
 * Live numbers for a diagram: which CloudWatch metrics to ask for, and what the answers say.
 *
 * Pure: this file builds the queries and reads the results. Calling AWS is done by `src/node/live.ts`,
 * with the user's own AWS CLI. Nothing here reads the clock: `now` is always given.
 */
import { busRuleId, WORKFLOW } from '../kinds/aws/common.js';
import { BUCKET, BUS, deadLetterQueues, ENDPOINT, eventKey, FUNCTION, QUEUE, TABLE, TOPIC } from '../kinds/aws/helpers.js';
import { hookError } from '../kinds/hooks.js';
import type { Catalog } from '../kinds/registry.js';
import type { KindLive } from '../kinds/hooks.js';
import { managedModel } from '../managed.js';
import type { AppModel, Connection, Resource } from '../model.js';
import { pathOf } from '../util.js';

export type MetricUnit = 'count' | 'ms' | 'seconds' | 'units';

export interface MetricQuery {
  /** The `Id` of the query in GetMetricData: a lowercase letter, then letters, digits and underscores. */
  id: string;
  /** `Resource.id` of the shape the number belongs to. */
  resourceId: string;
  logicalId: string;
  /** What the number is, for `summarise`: 'errors', 'p99', 'depth', ... */
  key: string;
  label: string;
  namespace: string;
  metricName: string;
  dimensions: Array<{ Name: string; Value: string }>;
  /** 'Sum', 'Maximum' or 'p99'. */
  stat: string;
  /** Seconds. One period covers the whole window, so each metric comes back as one or two numbers. */
  period: number;
  unit: MetricUnit;
  /** For a metric from the catalog that counts failures: the key of the total, or true. */
  failureOf?: string | true;
}

/** One entry of `MetricDataResults`, as GetMetricData returns it, with when it was fetched. */
export interface MetricResult {
  id: string;
  values: number[];
  timestamps?: string[];
  /** 'Complete', 'PartialData', 'InternalError' or 'Forbidden'. */
  status?: string;
  /** ISO time the number was read from CloudWatch. Older than `now` when it comes from the cache. */
  fetchedAt?: string;
}

export type Health = 'ok' | 'warning' | 'error' | 'unknown';

export interface LiveMetric {
  key: string;
  label: string;
  /** Undefined when CloudWatch returned no data for the window. */
  value?: number;
  unit: MetricUnit;
  stat: string;
  asOf: string;
  ageSeconds: number;
}

export interface LiveResource {
  resourceId: string;
  logicalId: string;
  label: string;
  kind: string;
  health: Health;
  /** For the diagram: "12 errors · p99 840 ms". */
  headline: string;
  /** Why the health is what it is, one sentence each. */
  reasons: string[];
  metrics: LiveMetric[];
  /** ISO time of the oldest number of this resource. */
  asOf: string;
  ageSeconds: number;
  /** Spend this month so far, when Cost Explorer has it by resource. */
  spend?: { amount: number; currency: string };
}

export interface LiveSpend {
  /** 'ok', or 'no-tagged-spend' when Cost Explorer has nothing by these tags. */
  status: 'ok' | 'no-tagged-spend';
  message: string;
  start: string;
  end: string;
  currency: string;
  total: number;
  /** Logical ID → amount, for every tagged resource of the stack. */
  byLogicalId: Record<string, number>;
  /** Logical IDs with spend that are not a shape of the diagram (helpers such as log groups). */
  notInDiagram: Record<string, number>;
  asOf: string;
  ageSeconds: number;
}

export interface LiveSnapshot {
  stack?: string;
  /** ISO time the snapshot was put together. */
  now: string;
  /** Length of the window the numbers cover. */
  minutes: number;
  resources: LiveResource[];
  spend?: LiveSpend;
  notes: string[];
}

/**
 * Every threshold used to decide the health of a shape. Change them here and nowhere else.
 *
 * - Any error, throttle or failed delivery in the window: warning.
 * - More than `errorRate` of calls failing: error. Applies to functions (Errors / Invocations), APIs
 *   (5xx / Count), topics (failed / published) and rules (FailedInvocations / Invocations).
 * - Anything in a dead-letter queue: error. A message there has already failed every retry.
 * - Oldest message older than the queue's visibility timeout × `queueAgeVisibilityMultiple`: warning.
 *   The consumer has had that many chances at it.
 * - No data for the window: unknown, never ok.
 */
export const LIVE_THRESHOLDS = {
  /** A share of failures above this is an error. */
  errorRate: 0.05,
  /** Oldest message age above visibility timeout × this is a warning. */
  queueAgeVisibilityMultiple: 4,
  /** The visibility timeout SQS uses when a queue sets none, in seconds. */
  defaultVisibilitySeconds: 30,
  /** Any count above this, of errors, throttles, failed deliveries or dead-lettered messages, is at least a warning. */
  anyAbove: 0,
} as const;

/** Why some kinds get no numbers. Shown instead of a number. */
export const NO_LIVE_METRICS: Record<string, string> = {
  [BUCKET]: 'No request numbers: S3 request metrics are opt-in and charged per bucket. Turn them on for the bucket to see them in CloudWatch.',
};

/** The logical ID of the HTTP API that all HTTP routes of a diagram share. */
export const HTTP_API_LOGICAL_ID = 'HttpApiResource';

export const DEFAULT_LIVE_MINUTES = 15;
export const MAX_LIVE_MINUTES = 1440;

/** CloudWatch accepts at most this many metrics in one GetMetricData request. */
export const GET_METRIC_DATA_LIMIT = 500;

const isWebSocket = (r: Resource): boolean => r.settings['apiType'] === 'websocket';

function lastSegment(text: string, separator: string): string {
  return text.slice(text.lastIndexOf(separator) + 1);
}

/** Targets besides functions for which aws-viz writes the rule itself, and so knows its name. */
const RULE_TARGETS: string[] = [QUEUE, TOPIC, WORKFLOW, BUS];

/** Every arrow out of a bus, with the logical ID of its EventBridge rule. Undefined for a target from a plugin, which names the rule itself. */
function rulesOf(model: AppModel, bus: Resource): Array<{ connection: Connection; target: Resource; ruleId?: string }> {
  const byId = new Map(model.resources.map((r) => [r.id, r]));
  // Rules are numbered among the arrows aws-viz writes. One that is only shown says itself where its rule is.
  const naming = { model: managedModel(model), resource: (id: string) => byId.get(id)! };
  return model.connections
    .filter((c) => c.from === bus.id && byId.has(c.to))
    .map((connection) => {
      const target = byId.get(connection.to)!;
      if (connection.existing !== undefined) {
        const path = pathOf(connection.existing);
        const ruleId = path.length === 2 ? path[1] : path[3] === 'Events' && path.length === 5 ? `${path[1]}${path[4]}` : undefined;
        return { connection, target, ...(ruleId !== undefined ? { ruleId } : {}) };
      }
      // SAM names the rule of a function after the function and the event: <Function><Bus>Rule, <Function><Bus>Rule2, ...
      if (target.kind === FUNCTION) return { connection, target, ruleId: `${target.logicalId}${eventKey(naming, connection, `${bus.logicalId}Rule`)}` };
      return { connection, target, ...(RULE_TARGETS.includes(target.kind) ? { ruleId: busRuleId(naming, connection) } : {}) };
    });
}

function normaliseMinutes(minutes: number): number {
  if (!Number.isFinite(minutes)) return DEFAULT_LIVE_MINUTES;
  return Math.min(MAX_LIVE_MINUTES, Math.max(1, Math.round(minutes)));
}

/**
 * The GetMetricData queries for every shape that is deployed (has a physical ID) and has metrics.
 * `physicalIds` maps logical IDs to physical IDs, as `aws cloudformation describe-stack-resources` gives them.
 */
export function metricQueries(model: AppModel, catalog: Catalog, physicalIds: Record<string, string>, options: { minutes: number; problems?: string[]; /** Count only: act as if every helper resource were deployed. */ pretend?: boolean }): MetricQuery[] {
  const period = normaliseMinutes(options.minutes) * 60;
  const out: MetricQuery[] = [];
  const own = (logicalId: string): string | undefined => (Object.prototype.hasOwnProperty.call(physicalIds, logicalId) && typeof physicalIds[logicalId] === 'string' && physicalIds[logicalId] !== '' ? physicalIds[logicalId] : undefined);
  model.resources.forEach((r, index) => {
    // Kinds from plugins that the catalog does not know are left alone.
    if (!catalog.kind(r.kind)) return;
    const add = (key: string, label: string, namespace: string, metricName: string, dimensions: Record<string, string>, stat: string, unit: MetricUnit) => {
      out.push({ id: `q${index}_${key}`, resourceId: r.id, logicalId: r.logicalId, key, label, namespace, metricName, dimensions: Object.entries(dimensions).map(([Name, Value]) => ({ Name, Value })), stat, period, unit });
    };
    const physical = own(r.logicalId);
    const hook = catalog.kind(r.kind)?.live;
    if (hook) {
      if (physical === undefined) return;
      try {
        const specs = hook.metrics(r, physical, (id) => own(id) ?? (options.pretend ? id : undefined));
        for (const m of specs) if (!/^[a-z0-9_]{1,60}$/.test(m.key) || specs.filter((x) => x.key === m.key).length > 1) throw new Error(`'${m.key}' is not a usable key: use lowercase letters, digits and underscores, once each`);
        for (const m of specs) {
          add(m.key, m.label, m.namespace, m.metricName, m.dimensions, m.stat, m.unit);
          if (m.failureOf !== undefined) out[out.length - 1].failureOf = m.failureOf;
        }
      } catch (e) {
        options.problems?.push(`No numbers for ${r.label}: the plugin that adds its kind failed (${hookError(e)}).`);
      }
      return;
    }
    switch (r.kind) {
      case FUNCTION: {
        if (physical === undefined) return;
        // The physical ID of a function is its name.
        const d = { FunctionName: physical };
        add('invocations', 'Invocations', 'AWS/Lambda', 'Invocations', d, 'Sum', 'count');
        add('errors', 'Errors', 'AWS/Lambda', 'Errors', d, 'Sum', 'count');
        add('throttles', 'Throttles', 'AWS/Lambda', 'Throttles', d, 'Sum', 'count');
        add('p99', 'Duration p99', 'AWS/Lambda', 'Duration', d, 'p99', 'ms');
        return;
      }
      case QUEUE: {
        if (physical === undefined) return;
        // The physical ID of a queue is its URL; the metric wants its name.
        const d = { QueueName: lastSegment(physical, '/') };
        add('depth', 'Messages waiting', 'AWS/SQS', 'ApproximateNumberOfMessagesVisible', d, 'Maximum', 'count');
        add('age', 'Age of oldest message', 'AWS/SQS', 'ApproximateAgeOfOldestMessage', d, 'Maximum', 'seconds');
        const dlq = own(`${r.logicalId}DLQ`);
        if (r.settings['dlq'] === true && dlq !== undefined) add('dlqdepth', 'Messages in the dead-letter queue', 'AWS/SQS', 'ApproximateNumberOfMessagesVisible', { QueueName: lastSegment(dlq, '/') }, 'Maximum', 'count');
        return;
      }
      case TABLE: {
        if (physical === undefined) return;
        const d = { TableName: physical };
        add('read', 'Read capacity used', 'AWS/DynamoDB', 'ConsumedReadCapacityUnits', d, 'Sum', 'units');
        add('write', 'Write capacity used', 'AWS/DynamoDB', 'ConsumedWriteCapacityUnits', d, 'Sum', 'units');
        // ThrottledRequests and SystemErrors are recorded per operation and UserErrors per account, so a
        // query by table name finds nothing. The throttle events are recorded per table.
        add('readthrottles', 'Read throttle events', 'AWS/DynamoDB', 'ReadThrottleEvents', d, 'Sum', 'count');
        add('writethrottles', 'Write throttle events', 'AWS/DynamoDB', 'WriteThrottleEvents', d, 'Sum', 'count');
        return;
      }
      case ENDPOINT: {
        if (isWebSocket(r)) {
          if (physical === undefined) return;
          const d = { ApiId: physical };
          add('count', 'Messages', 'AWS/ApiGateway', 'MessageCount', d, 'Sum', 'count');
          add('clienterrors', 'Client errors', 'AWS/ApiGateway', 'ClientError', d, 'Sum', 'count');
          add('servererrors', 'Execution errors', 'AWS/ApiGateway', 'ExecutionError', d, 'Sum', 'count');
          add('p99', 'Integration latency p99', 'AWS/ApiGateway', 'IntegrationLatency', d, 'p99', 'ms');
          return;
        }
        // Every HTTP route is part of one API. Per-route numbers need detailed metrics, so these are for the whole API.
        const api = own(HTTP_API_LOGICAL_ID);
        if (api === undefined) return;
        const d = { ApiId: api };
        add('count', 'Requests (whole API)', 'AWS/ApiGateway', 'Count', d, 'Sum', 'count');
        add('clienterrors', '4xx (whole API)', 'AWS/ApiGateway', '4xx', d, 'Sum', 'count');
        add('servererrors', '5xx (whole API)', 'AWS/ApiGateway', '5xx', d, 'Sum', 'count');
        add('p99', 'Latency p99 (whole API)', 'AWS/ApiGateway', 'Latency', d, 'p99', 'ms');
        return;
      }
      case TOPIC: {
        if (physical === undefined) return;
        // The physical ID of a topic is its ARN; the metric wants its name.
        const d = { TopicName: lastSegment(physical, ':') };
        add('published', 'Messages published', 'AWS/SNS', 'NumberOfMessagesPublished', d, 'Sum', 'count');
        add('failed', 'Deliveries failed', 'AWS/SNS', 'NumberOfNotificationsFailed', d, 'Sum', 'count');
        return;
      }
      case BUS: {
        const rules = rulesOf(model, r);
        const missing = [...new Set(rules.filter((x) => x.ruleId === undefined || own(x.ruleId) === undefined).map((x) => x.target.label))].sort();
        if (missing.length > 0) options.problems?.push(`The numbers of ${r.label} leave out its deliveries to ${missing.join(', ')}: the rule for them was not found in the stack.`);
        const deployed = [...new Set(rules.map((x) => x.ruleId).filter((id): id is string => id !== undefined && own(id) !== undefined))].sort();
        deployed.forEach((ruleId, n) => {
          // The physical ID of a rule on a custom bus is "<bus name>|<rule name>".
          const text = physicalIds[ruleId];
          const bar = text.indexOf('|');
          const d: Record<string, string> = bar >= 0 ? { EventBusName: text.slice(0, bar), RuleName: text.slice(bar + 1) } : { RuleName: text };
          add(`invocations_${n}`, `Invocations by ${ruleId}`, 'AWS/Events', 'Invocations', d, 'Sum', 'count');
          add(`failed_${n}`, `Failed invocations by ${ruleId}`, 'AWS/Events', 'FailedInvocations', d, 'Sum', 'count');
        });
        return;
      }
      default:
        return;
    }
  });
  return out;
}

/**
 * The most metrics a run can ask for, worked out from the diagram alone, before anything is known about
 * the stack. Used to say what a run costs before the first call to AWS.
 */
export function estimateMetricCount(model: AppModel, catalog: Catalog): number {
  const pretend: Record<string, string> = { [HTTP_API_LOGICAL_ID]: 'api' };
  for (const r of model.resources) {
    pretend[r.logicalId] = r.logicalId;
    if (r.kind === QUEUE && r.settings['dlq'] === true) pretend[`${r.logicalId}DLQ`] = 'dlq';
    if (r.kind === BUS) for (const { ruleId } of rulesOf(model, r)) if (ruleId !== undefined) pretend[ruleId] = 'rule';
  }
  return metricQueries(model, catalog, pretend, { minutes: DEFAULT_LIVE_MINUTES, pretend: true }).length;
}

/** The `--metric-data-queries` value for a batch of queries. */
export function metricDataQueries(queries: MetricQuery[]): unknown[] {
  return queries.map((q) => ({ Id: q.id, MetricStat: { Metric: { Namespace: q.namespace, MetricName: q.metricName, Dimensions: q.dimensions }, Period: q.period, Stat: q.stat }, ReturnData: true }));
}

/** Splits queries into requests that respect the limit of GetMetricData. */
export function batchQueries<T>(queries: T[], size: number = GET_METRIC_DATA_LIMIT): T[][] {
  const n = Math.max(1, Math.min(GET_METRIC_DATA_LIMIT, Math.floor(size)));
  const out: T[][] = [];
  for (let i = 0; i < queries.length; i += n) out.push(queries.slice(i, i + n));
  return out;
}

// ---------------------------------------------------------------------------------------------
// Reading the results

/** 1234 → "1.2k". */
export function shortCount(n: number): string {
  const abs = Math.abs(n);
  const trim = (x: number) => String(Math.round(x * 10) / 10);
  if (abs >= 1e9) return `${trim(n / 1e9)}B`;
  if (abs >= 1e6) return `${trim(n / 1e6)}M`;
  if (abs >= 1e4) return `${Math.round(n / 1e3)}k`;
  if (abs >= 1e3) return `${trim(n / 1e3)}k`;
  return trim(n);
}

/** 840 → "840 ms"; 2500 → "2.5 s". */
export function shortMs(ms: number): string {
  return ms >= 1000 ? `${Math.round(ms / 100) / 10} s` : `${Math.round(ms)} ms`;
}

/** 95 → "95 s"; 600 → "10 min"; 7200 → "2 h". */
export function shortSeconds(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 120) return `${s} s`;
  if (s < 7200) return `${Math.round(s / 60)} min`;
  if (s < 172800) return `${Math.round(s / 360) / 10} h`;
  return `${Math.round(s / 8640) / 10} d`;
}

export function formatMetric(m: Pick<LiveMetric, 'value' | 'unit'>): string {
  if (m.value === undefined) return 'no data';
  if (m.unit === 'ms') return shortMs(m.value);
  if (m.unit === 'seconds') return shortSeconds(m.value);
  return shortCount(m.value);
}

const plural = (n: number, one: string, many = `${one}s`) => `${shortCount(n)} ${n === 1 ? one : many}`;

function ageOf(now: string, then: string): number {
  const a = Date.parse(now);
  const b = Date.parse(then);
  return Number.isFinite(a) && Number.isFinite(b) ? Math.max(0, Math.round((a - b) / 1000)) : 0;
}

interface Verdict {
  health: Health;
  headline: string;
  reasons: string[];
}

function worse(a: Health, b: Health): Health {
  const order: Health[] = ['unknown', 'ok', 'warning', 'error'];
  return order.indexOf(b) > order.indexOf(a) ? b : a;
}

/** Failures against a total: any is a warning, more than the allowed share is an error. */
function failures(v: Verdict, failed: number | undefined, total: number | undefined, what: string, of: string): void {
  if (failed === undefined || failed <= LIVE_THRESHOLDS.anyAbove) return;
  const rate = total !== undefined && total > 0 ? failed / total : undefined;
  if (rate !== undefined && rate > LIVE_THRESHOLDS.errorRate) {
    v.health = worse(v.health, 'error');
    v.reasons.push(`${plural(failed, what)} out of ${plural(total!, of)}: ${Math.round(rate * 1000) / 10}%, above ${LIVE_THRESHOLDS.errorRate * 100}%.`);
  } else {
    v.health = worse(v.health, 'warning');
    v.reasons.push(`${plural(failed, what)} in the window.`);
  }
}

function judge(r: Resource, values: Map<string, number>, isDlq: boolean): Verdict {
  const get = (key: string) => values.get(key);
  const v: Verdict = { health: values.size > 0 ? 'ok' : 'unknown', headline: 'no data', reasons: [] };
  if (values.size === 0) {
    v.reasons.push('CloudWatch has no data for the window. That is not the same as healthy: the resource may be idle, not deployed, or under another name.');
    return v;
  }
  const parts: string[] = [];
  switch (r.kind) {
    case FUNCTION: {
      const errors = get('errors');
      const throttles = get('throttles');
      failures(v, errors, get('invocations'), 'error', 'call');
      if (throttles !== undefined && throttles > LIVE_THRESHOLDS.anyAbove) {
        v.health = worse(v.health, 'warning');
        v.reasons.push(`${plural(throttles, 'throttle')} in the window.`);
      }
      if (errors !== undefined && errors > 0) parts.push(plural(errors, 'error'));
      else if (get('invocations') !== undefined) parts.push(plural(get('invocations')!, 'call'));
      if (throttles !== undefined && throttles > 0) parts.push(plural(throttles, 'throttle'));
      if (get('p99') !== undefined) parts.push(`p99 ${shortMs(get('p99')!)}`);
      break;
    }
    case QUEUE: {
      const visibility = typeof r.settings['visibility'] === 'number' && r.settings['visibility'] > 0 ? r.settings['visibility'] : LIVE_THRESHOLDS.defaultVisibilitySeconds;
      const limit = visibility * LIVE_THRESHOLDS.queueAgeVisibilityMultiple;
      const age = get('age');
      const dead = get('dlqdepth');
      if (age !== undefined && age > limit) {
        v.health = worse(v.health, 'warning');
        v.reasons.push(`The oldest message has waited ${shortSeconds(age)}, more than ${LIVE_THRESHOLDS.queueAgeVisibilityMultiple} × the visibility timeout of ${shortSeconds(visibility)}.`);
      }
      if (dead !== undefined && dead > LIVE_THRESHOLDS.anyAbove) {
        v.health = worse(v.health, 'error');
        v.reasons.push(`${plural(dead, 'message')} in the dead-letter queue.`);
      }
      // A queue that another queue or an arrow uses as its dead-letter queue: anything in it has failed.
      if (isDlq && (get('depth') ?? 0) > LIVE_THRESHOLDS.anyAbove) {
        v.health = worse(v.health, 'error');
        v.reasons.push(`${plural(get('depth')!, 'message')} in this dead-letter queue.`);
      }
      if (get('depth') !== undefined) parts.push(`${shortCount(get('depth')!)} waiting`);
      if (age !== undefined && age > 0) parts.push(`oldest ${shortSeconds(age)}`);
      if (dead !== undefined && dead > 0) parts.push(`${shortCount(dead)} in DLQ`);
      break;
    }
    case TABLE: {
      const throttles = (get('readthrottles') ?? 0) + (get('writethrottles') ?? 0);
      if (throttles > LIVE_THRESHOLDS.anyAbove) {
        v.health = worse(v.health, 'warning');
        v.reasons.push(`${plural(throttles, 'throttled request')} in the window.`);
        parts.push(plural(throttles, 'throttle'));
      }
      if (get('read') !== undefined) parts.push(`${shortCount(get('read')!)} RCU`);
      if (get('write') !== undefined) parts.push(`${shortCount(get('write')!)} WCU`);
      break;
    }
    case ENDPOINT: {
      const server = get('servererrors');
      failures(v, server, get('count'), 'server error', 'request');
      if (server !== undefined && server > 0) parts.push(`${shortCount(server)} 5xx`);
      else if (get('count') !== undefined) parts.push(`${shortCount(get('count')!)} req`);
      if (get('p99') !== undefined) parts.push(`p99 ${shortMs(get('p99')!)}`);
      break;
    }
    case TOPIC: {
      const failed = get('failed');
      failures(v, failed, get('published'), 'failed delivery', 'published message');
      if (failed !== undefined && failed > 0) parts.push(`${shortCount(failed)} failed`);
      if (get('published') !== undefined) parts.push(`${shortCount(get('published')!)} published`);
      break;
    }
    case BUS: {
      let invocations: number | undefined;
      let failed: number | undefined;
      for (const [key, value] of values) {
        if (key.startsWith('invocations_')) invocations = (invocations ?? 0) + value;
        if (key.startsWith('failed_')) failed = (failed ?? 0) + value;
      }
      failures(v, failed, invocations, 'failed invocation', 'invocation');
      if (failed !== undefined && failed > 0) parts.push(`${shortCount(failed)} failed`);
      if (invocations !== undefined) parts.push(`${shortCount(invocations)} delivered`);
      break;
    }
    default:
      break;
  }
  if (parts.length > 0) v.headline = parts.join(' · ');
  return v;
}

/** The verdict for a kind whose metrics come from the catalog. */
function judgeFromCatalog(r: Resource, values: Map<string, number>, metrics: LiveMetric[], queries: MetricQuery[], live: KindLive): Verdict {
  if (values.size === 0) return judge(r, values, false);
  const shown = metrics.filter((m) => m.value !== undefined);
  const headline = shown.slice(0, 2).map((m) => `${m.label}: ${formatMetric(m)}`).join(' · ');
  if (live.judge) {
    try {
      const j = live.judge(Object.fromEntries(values), r);
      if (!['ok', 'warning', 'error', 'unknown'].includes(j.health)) throw new Error(`'${String(j.health)}' is not a health`);
      return { health: j.health, headline: j.headline ?? headline, reasons: [...(j.reasons ?? [])] };
    } catch (e) {
      return { health: 'unknown', headline, reasons: [`The plugin that adds this kind could not judge the numbers: ${hookError(e)}.`] };
    }
  }
  const counted = queries.filter((x) => x.failureOf !== undefined && values.has(x.key));
  if (counted.length === 0) return { health: 'unknown', headline, reasons: ['No metric with data says whether this is healthy; the numbers are shown as they are.'] };
  const v: Verdict = { health: 'ok', headline, reasons: [] };
  for (const f of counted) {
    const total = typeof f.failureOf === 'string' ? f.failureOf : undefined;
    const failed = values.get(f.key)!;
    if (failed <= LIVE_THRESHOLDS.anyAbove) continue;
    const of = total !== undefined ? values.get(total) : undefined;
    const share = of !== undefined && of > 0 ? failed / of : undefined;
    const bad = share !== undefined && share > LIVE_THRESHOLDS.errorRate;
    v.health = worse(v.health, bad ? 'error' : 'warning');
    v.reasons.push(bad ? `${f.label}: ${shortCount(failed)} of ${shortCount(of!)}, ${Math.round(share! * 1000) / 10}%, above ${LIVE_THRESHOLDS.errorRate * 100}%.` : `${f.label}: ${shortCount(failed)} in the window.`);
  }
  return v;
}

/** How several numbers of one metric in the window become one: totals add up, the rest take the worst. */
function combine(stat: string, values: number[]): number | undefined {
  const usable = values.filter((x) => typeof x === 'number' && Number.isFinite(x));
  if (usable.length === 0) return undefined;
  return stat === 'Sum' ? usable.reduce((a, b) => a + b, 0) : Math.max(...usable);
}

const STAT_OF_KEY: Array<[RegExp, { label: string; stat: string; unit: MetricUnit }]> = [
  [/^p99$/, { label: 'p99', stat: 'p99', unit: 'ms' }],
  [/^age$/, { label: 'Age of oldest message', stat: 'Maximum', unit: 'seconds' }],
  [/^(depth|dlqdepth)$/, { label: 'Messages waiting', stat: 'Maximum', unit: 'count' }],
  [/^(read|write)$/, { label: 'Capacity used', stat: 'Sum', unit: 'units' }],
];

export interface SummariseOptions {
  /** ISO time. Never read from the clock here. */
  now: string;
  minutes?: number;
  stack?: string;
  /** The queries the results answer. With them, labels in the snapshot are the ones of the queries. */
  queries?: MetricQuery[];
  /** Needed for the health of kinds whose metrics come from a plugin. */
  catalog?: Catalog;
  spend?: Omit<LiveSpend, 'notInDiagram' | 'ageSeconds'>;
  notes?: string[];
}

/**
 * Turns results into a snapshot: for every resource of the model its numbers, a headline, and a health
 * decided by `LIVE_THRESHOLDS`. A resource without data is 'unknown', never 'ok'.
 */
export function summarise(model: AppModel, results: MetricResult[], options: SummariseOptions): LiveSnapshot {
  const now = options.now;
  const labels = new Map((options.queries ?? []).map((q) => [q.id, q]));
  const perResource = new Map<number, Array<{ key: string; result: MetricResult }>>();
  for (const result of results) {
    const m = /^q(\d+)_([a-z0-9_]+)$/.exec(String(result.id));
    if (!m) continue;
    const index = Number(m[1]);
    if (index >= model.resources.length) continue;
    (perResource.get(index) ?? perResource.set(index, []).get(index)!).push({ key: m[2], result });
  }
  const spendBy = options.spend?.status === 'ok' ? options.spend.byLogicalId : undefined;
  const used = new Set<string>();
  const deadLetters = deadLetterQueues(model);
  const resources: LiveResource[] = model.resources.map((r, index) => {
    const metrics: LiveMetric[] = [];
    const values = new Map<string, number>();
    for (const { key, result } of (perResource.get(index) ?? []).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))) {
      const q = labels.get(result.id);
      const known = STAT_OF_KEY.find(([pattern]) => pattern.test(key))?.[1];
      const stat = q?.stat ?? known?.stat ?? 'Sum';
      const failed = result.status === 'InternalError' || result.status === 'Forbidden';
      const value = failed ? undefined : combine(stat, Array.isArray(result.values) ? result.values : []);
      const asOf = result.fetchedAt ?? now;
      if (value !== undefined) values.set(key, value);
      metrics.push({ key, label: q?.label ?? known?.label ?? key, ...(value !== undefined ? { value } : {}), unit: q?.unit ?? known?.unit ?? 'count', stat, asOf, ageSeconds: ageOf(now, asOf) });
    }
    const live = options.catalog?.kind(r.kind)?.live;
    const quiet = live ? undefined : NO_LIVE_METRICS[r.kind];
    const verdict: Verdict = quiet !== undefined && metrics.length === 0 ? { health: 'unknown', headline: 'no metrics', reasons: [quiet] } : live && metrics.length > 0 ? judgeFromCatalog(r, values, metrics, (options.queries ?? []).filter((x) => x.resourceId === r.id), live) : judge(r, values, deadLetters.has(r.id));
    if (metrics.length === 0 && quiet === undefined) verdict.reasons = ['No numbers were requested for this shape: it is not in the stack under its logical ID, or aws-viz has no metrics for its kind.'];
    const asOf = metrics.reduce((oldest, m) => (m.asOf < oldest ? m.asOf : oldest), now);
    const out: LiveResource = { resourceId: r.id, logicalId: r.logicalId, label: r.label, kind: r.kind, health: verdict.health, headline: verdict.headline, reasons: verdict.reasons, metrics, asOf, ageSeconds: ageOf(now, asOf) };
    if (spendBy) {
      // The dead-letter queue made by dlq=true is part of its queue.
      let amount: number | undefined;
      for (const id of [r.logicalId, ...(r.kind === QUEUE && r.settings['dlq'] === true ? [`${r.logicalId}DLQ`] : [])]) {
        if (!Object.prototype.hasOwnProperty.call(spendBy, id)) continue;
        amount = (amount ?? 0) + spendBy[id];
        used.add(id);
      }
      if (amount !== undefined) out.spend = { amount, currency: options.spend!.currency };
    }
    return out;
  });
  const snapshot: LiveSnapshot = { ...(options.stack !== undefined ? { stack: options.stack } : {}), now, minutes: normaliseMinutes(options.minutes ?? DEFAULT_LIVE_MINUTES), resources, notes: [...(options.notes ?? [])] };
  if (options.spend) {
    const notInDiagram: Record<string, number> = {};
    for (const id of Object.keys(options.spend.byLogicalId).sort()) if (!used.has(id)) notInDiagram[id] = options.spend.byLogicalId[id];
    snapshot.spend = { ...options.spend, notInDiagram: options.spend.status === 'ok' ? notInDiagram : {}, ageSeconds: ageOf(now, options.spend.asOf) };
  }
  return snapshot;
}

/** Money for a pill: "$0.42", "$12", "<$0.01". */
export function shortSpend(amount: number, currency: string): string {
  const sign = currency === 'USD' ? '$' : '';
  const unit = currency === 'USD' ? '' : ` ${currency}`;
  if (amount > 0 && amount < 0.01) return `<${sign}0.01${unit}`;
  return `${sign}${amount >= 100 ? Math.round(amount) : (Math.round(amount * 100) / 100).toFixed(2)}${unit}`;
}

/**
 * Short labels for the diagram, by resource ID, for the `overlays` option of `renderSvg`.
 * A leading "!" marks a warning and "!!" an error. Shapes without numbers get no label.
 */
export function liveOverlays(snapshot: LiveSnapshot): Record<string, string> {
  const out: Record<string, string> = {};
  for (const r of snapshot.resources) {
    if (r.metrics.length === 0 && !r.spend) continue;
    const mark = r.health === 'error' ? '!! ' : r.health === 'warning' ? '! ' : '';
    const text = r.metrics.length === 0 ? '' : `${mark}${r.headline}`;
    const spend = r.spend ? `${shortSpend(r.spend.amount, r.spend.currency)} this month` : '';
    out[r.resourceId] = text !== '' ? text : spend;
  }
  return out;
}
