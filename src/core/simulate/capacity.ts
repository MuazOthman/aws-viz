import { hookError } from '../kinds/hooks.js';
import type { Catalog } from '../kinds/registry.js';
import { BUCKET, BUS, ENDPOINT, FUNCTION, QUEUE, SCHEDULE, TABLE, TOPIC } from '../kinds/aws/helpers.js';
import { kindWord } from '../format.js';
import { withoutMissing } from '../managed.js';
import { AppModel, Resource } from '../model.js';
import { isPlainObject } from '../util.js';
import { createGraph, q, SimulationError } from './graph.js';
import { DISCLAIMER, LIMITS, LIMITS_NOTE, LimitKey, Origin } from './limits.js';

/** Duration used for a function that has no `cost.duration`, in milliseconds. An assumption, and reported as one. */
export const ASSUMED_DURATION_MS = 100;
/** A finding is "near" its limit from this share of it. */
export const NEAR = 0.8;

const SECONDS: Record<string, number> = { s: 1, sec: 1, second: 1, m: 60, min: 60, minute: 60, h: 3600, hr: 3600, hour: 3600, d: 86400, day: 86400, w: 604800, week: 604800, mo: 2592000, month: 2592000 };

/** `"500/second"`, `"2M/month"`, `"30 per minute"`, `"1.5k/s"` → events per second. A month is 30 days. */
export function parseRate(text: string): number | undefined {
  const m = /^\s*(\d[\d,_]*(?:\.\d+)?)\s*([kKmMbB]?)\s*(?:\/|per\s+)\s*(?:1\s*)?([a-zA-Z]+)\s*$/.exec(String(text));
  if (!m) return undefined;
  const n = Number(m[1].replace(/[,_]/g, ''));
  const scale = { '': 1, k: 1e3, m: 1e6, b: 1e9 }[m[2].toLowerCase()] ?? 1;
  const word = m[3].toLowerCase();
  // A plural is accepted for words, not for one-letter units: "ms" is not minutes.
  const unit = SECONDS[word] ?? (word.length > 2 && word.endsWith('s') ? SECONDS[word.slice(0, -1)] : undefined);
  if (!Number.isFinite(n) || unit === undefined) return undefined;
  return (n * scale) / unit;
}

/** `"200ms"`, `"1.5s"`, `"2m"`, or a bare number of milliseconds → milliseconds. */
export function parseDurationMs(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : undefined;
  if (typeof value !== 'string') return undefined;
  const m = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|sec|seconds?|m|min|minutes?)?\s*$/i.exec(value);
  if (!m) return undefined;
  const unit = (m[2] ?? 'ms').toLowerCase();
  return Number(m[1]) * (unit === 'ms' ? 1 : unit.startsWith('s') ? 1000 : 60000);
}

/** `rate(5 minutes)` → ticks per second. Cron expressions are not worked out. */
export function scheduleRate(expression: unknown): number | undefined {
  const m = /^rate\(\s*(\d+)\s+(minute|hour|day)s?\s*\)$/.exec(typeof expression === 'string' ? expression : '');
  if (!m || Number(m[1]) === 0) return undefined;
  return 1 / (Number(m[1]) * SECONDS[m[2]]);
}

export type CapacityStatus = 'ok' | 'near' | 'exceeded';

export interface CapacityFinding {
  /** Logical ID, or '(account)' for limits shared by the whole account. */
  resource: string;
  label: string;
  kind: string;
  /** What was compared, in words. */
  what: string;
  /** The value worked out from the rates given. */
  value: number;
  unit: string;
  /** The limit it is compared with. Null where AWS documents no practical limit. */
  limitValue: number | null;
  /** Where the limit comes from. */
  origin: Origin;
  /** Key into `LIMITS` when the limit is a documented default. */
  limit?: LimitKey;
  /** True when the documented limit differs between regions or accounts. */
  varies?: boolean;
  /** value / limitValue. 0 when there is no limit. */
  utilisation: number;
  status: CapacityStatus;
  /** How the value was worked out, and what to know about the limit. */
  detail: string;
}

export interface ResourceLoad {
  resource: string;
  label: string;
  kind: string;
  /** Events, messages, requests or changes per second arriving at the resource. */
  perSecond: number;
  /** Functions: invocations per second (events divided by the batch size of the trigger). */
  invocationsPerSecond?: number;
  /** Functions: invocations per second multiplied by the duration. */
  concurrency?: number;
  durationMs?: number;
  durationOrigin?: Origin;
  /** Tables: reads and writes per second. */
  readsPerSecond?: number;
  writesPerSecond?: number;
}

export interface CapacityReport {
  /** The rates the check started from, in events per second. */
  rates: Array<{ resource: string; perSecond: number; given: string; origin: Origin }>;
  loads: ResourceLoad[];
  /** Highest utilisation first. */
  findings: CapacityFinding[];
  /** The limit reached first when every rate grows by the same factor. */
  first?: CapacityFinding;
  /** How many times the given rates fit before `first` is reached. Below 1 means it is already exceeded. */
  headroom?: number;
  assumptions: string[];
  notes: string[];
  disclaimer: string;
}

export interface CapacityInput {
  /** Resource name or logical ID → rate, such as `"500/second"` or `"2M/month"`. */
  rates: Record<string, string>;
}

const round = (n: number): number => (n === 0 ? 0 : Number(n.toPrecision(6)));

/**
 * Carries request rates along the arrows and compares the result with AWS's documented limits.
 * The limits are in `LIMITS`; they are defaults that can be raised and were not read from an account.
 */
export function checkCapacity(drawn: AppModel, catalog: Catalog, input: CapacityInput): CapacityReport {
  const model = withoutMissing(drawn);
  const g = createGraph(model, catalog);
  const assumptions = new Set<string>();
  const notes = new Set<string>();
  const rates: CapacityReport['rates'] = [];
  const given = isPlainObject(input?.rates) ? input.rates : {};
  const starts = new Map<string, number>();
  for (const name of Object.keys(given).sort()) {
    const r = g.need(name, 'The resource given a rate');
    const perSecond = parseRate(String(given[name]));
    if (perSecond === undefined) throw new SimulationError(`The rate '${String(given[name])}' for '${name}' is not understood.`, "Write a number and a period, such as 500/second, 30/minute or 2M/month.");
    starts.set(r.id, (starts.get(r.id) ?? 0) + perSecond);
    rates.push({ resource: r.logicalId, perSecond: round(perSecond), given: String(given[name]), origin: 'assumption' });
  }
  // Schedules with a rate() expression fire on their own.
  for (const r of model.resources) {
    if (r.kind !== SCHEDULE || starts.has(r.id)) continue;
    const perSecond = scheduleRate(r.settings['expression']);
    if (perSecond === undefined) continue;
    starts.set(r.id, perSecond);
    rates.push({ resource: r.logicalId, perSecond: round(perSecond), given: String(r.settings['expression']), origin: 'from the diagram' });
  }
  if (starts.size === 0) throw new SimulationError('No rate was given.', 'Give at least one, for example --rate "POST /orders=500/second".');

  // ---- Propagation: every path from a start adds its rate to what it reaches -------------------
  const events = new Map<string, number>();
  const invocations = new Map<string, number>();
  const reads = new Map<string, number>();
  const writes = new Map<string, number>();
  const syncBehind = new Map<string, Set<string>>();
  const rulesOut = new Map<string, number>();
  const bump = (map: Map<string, number>, id: string, n: number) => map.set(id, (map.get(id) ?? 0) + n);
  let visits = 0;
  const flow = (r: Resource, rate: number, path: string[]): void => {
    if (++visits > 100000) {
      notes.add('The diagram has too many paths to follow them all; the figures are lower bounds.');
      return;
    }
    bump(events, r.id, rate);
    const subscribed = new Set<string>();
    for (const c of g.out(r)) {
      const to = g.resource(c.to);
      const hook = catalog.rule(r.kind, to.kind)?.simulate;
      if (hook?.load) {
        try {
          const { events: times = 1, batch = 1 } = hook.load(c, r, to);
          if (!Number.isFinite(times) || times < 0 || !Number.isFinite(batch) || batch <= 0) throw new Error(`it gave events=${times}, batch=${batch}`);
          if (times === 0) continue;
          if (to.kind === FUNCTION) bump(invocations, to.id, (rate * times) / batch);
          if (path.includes(to.id)) notes.add(`Cycle through ${q(to.label)}: the rate was carried round once and no further. In AWS a loop like this multiplies load until something stops it.`);
          else flow(to, rate * times, [...path, to.id]);
          continue;
        } catch (e) {
          notes.add(`The load carried from ${q(r.label)} to ${q(to.label)} is assumed to be one for one, because the plugin failed: ${hookError(e)}.`);
        }
      }
      // Several arrows from a topic to one target are one subscription, which delivers a message once.
      if (r.kind === TOPIC && (to.kind === FUNCTION || to.kind === QUEUE)) {
        if (subscribed.has(to.id)) continue;
        subscribed.add(to.id);
      }
      if (r.kind === FUNCTION) {
        if (to.kind === TABLE) {
          if (c.intent !== 'write') bump(reads, to.id, rate);
          if (c.intent !== 'read') bump(writes, to.id, rate);
          if (c.intent === 'read') continue;
        }
        if (to.kind === BUCKET && c.intent === 'read') continue;
        if (to.kind === ENDPOINT) continue;
      }
      if (to.kind === FUNCTION) {
        const batch = (r.kind === QUEUE || r.kind === TABLE) && typeof c.options['batch'] === 'number' && c.options['batch'] > 0 ? c.options['batch'] : 1;
        bump(invocations, to.id, rate / batch);
        if (batch > 1) assumptions.add('Queue and stream triggers are assumed to deliver full batches, so invocations = messages ÷ batch size. At low traffic batches are smaller and invocations more frequent, up to one per message.');
        if (r.kind === ENDPOINT) (syncBehind.get(to.id) ?? syncBehind.set(to.id, new Set()).get(to.id)!).add(r.id);
      }
      if (r.kind === BUS) bump(rulesOut, r.id, rate);
      if (path.includes(to.id)) {
        notes.add(`Cycle through ${q(to.label)}: the rate was carried round once and no further. In AWS a loop like this multiplies load until something stops it.`);
        continue;
      }
      flow(to, rate, [...path, to.id]);
    }
  };
  for (const [id, rate] of starts) {
    const r = g.resource(id);
    // A rate given for a function is its invocation rate.
    if (r.kind === FUNCTION) bump(invocations, id, rate);
    flow(r, rate, [id]);
  }
  assumptions.add('Every function is assumed to perform each of its outgoing arrows once for every event it handles, and every filter is assumed to let everything through. Real traffic is at most this.');

  // ---- Findings --------------------------------------------------------------------------------
  const findings: CapacityFinding[] = [];
  const loads: ResourceLoad[] = [];
  const finding = (r: Resource | undefined, what: string, value: number, unit: string, limitValue: number | null, origin: Origin, detail: string, limit?: LimitKey): void => {
    const utilisation = limitValue === null ? 0 : limitValue === 0 ? (value > 0 ? Number.MAX_SAFE_INTEGER : 0) : value / limitValue;
    const f: CapacityFinding = {
      resource: r?.logicalId ?? '(account)', label: r?.label ?? 'All resources of the account in the region', kind: r?.kind ?? 'account',
      what, value: round(value), unit, limitValue, origin, utilisation: round(utilisation),
      status: utilisation >= 1 ? 'exceeded' : utilisation >= NEAR ? 'near' : 'ok', detail,
    };
    if (limit) {
      f.limit = limit;
      f.varies = LIMITS[limit].varies;
    }
    findings.push(f);
  };
  const perS = (n: number) => `${round(n).toLocaleString('en-US', { maximumFractionDigits: 4 })}/s`;
  let totalConcurrency = 0;
  let totalApi = 0;
  const ordered = [...model.resources].filter((r) => events.has(r.id) || invocations.has(r.id)).sort((a, b) => (a.logicalId < b.logicalId ? -1 : a.logicalId > b.logicalId ? 1 : 0));
  for (const r of ordered) {
    const rate = events.get(r.id) ?? 0;
    const load: ResourceLoad = { resource: r.logicalId, label: r.label, kind: r.kind, perSecond: round(rate) };
    loads.push(load);
    switch (r.kind) {
      case FUNCTION: {
        const inv = invocations.get(r.id) ?? rate;
        const cost = isPlainObject(r.settings['cost']) ? r.settings['cost'] : {};
        const set = parseDurationMs(cost['duration']);
        const durationMs = set ?? ASSUMED_DURATION_MS;
        const origin: Origin = set !== undefined ? 'from the diagram' : 'assumption';
        if (set === undefined) assumptions.add(`Functions without cost.duration are assumed to run for ${ASSUMED_DURATION_MS} ms. Set the property cost.duration (for example cost.duration=250ms) on a function to use its real duration.`);
        const concurrency = inv * (durationMs / 1000);
        totalConcurrency += concurrency;
        Object.assign(load, { invocationsPerSecond: round(inv), concurrency: round(concurrency), durationMs, durationOrigin: origin });
        const sum = `${perS(inv)} invocations × ${durationMs / 1000} s (${origin}) = ${round(concurrency)} running at once`;
        const burst = `From a standing start one function can add ${LIMITS.lambdaScalingStep.value.toLocaleString('en-US')} concurrent executions every 10 seconds (documented default); a faster burst is throttled.`;
        const reserved = r.settings['concurrency'];
        if (typeof reserved === 'number') {
          finding(r, 'Lambda concurrency against the reserved concurrency of the function', concurrency, 'concurrent executions', reserved, 'from the diagram', `${sum}. The shape sets concurrency=${reserved}; beyond it invocations are throttled. ${burst}`);
        } else {
          finding(r, 'Lambda concurrency against the account limit', concurrency, 'concurrent executions', LIMITS.lambdaAccountConcurrency.value, 'documented default', `${sum}. The limit is shared by every function of the account in the region; new accounts may start lower. ${burst}`, 'lambdaAccountConcurrency');
        }
        for (const c of g.inc(r)) {
          const from = g.resource(c.from);
          if (from.kind === QUEUE && typeof c.options['concurrency'] === 'number') {
            const share = ((events.get(from.id) ?? 0) / (typeof c.options['batch'] === 'number' && c.options['batch'] > 0 ? c.options['batch'] : 1)) * (durationMs / 1000);
            finding(r, `Concurrency needed for ${q(from.label)} against the trigger's maximum`, share, 'concurrent executions', c.options['concurrency'], 'from the diagram', `The arrow sets concurrency=${c.options['concurrency']}. Beyond it messages wait in the queue; nothing is lost while they are within the retention of the queue.`);
          }
        }
        for (const apiId of [...(syncBehind.get(r.id) ?? [])].sort()) {
          const api = g.resource(apiId);
          const key: LimitKey = api.settings['apiType'] === 'websocket' ? 'webSocketIntegrationTimeout' : 'httpApiIntegrationTimeout';
          finding(r, `Duration against the integration timeout of ${q(api.label)}`, durationMs / 1000, 'seconds', LIMITS[key].value, 'documented default', `API Gateway waits at most ${LIMITS[key].value} s for the function, whatever the timeout of the function is; after that the caller gets an error while the function keeps running.`, key);
        }
        break;
      }
      case ENDPOINT:
        totalApi += rate;
        finding(r, 'Requests against the API Gateway account limit', rate, 'requests/second', LIMITS.apiGatewayAccountRps.value, 'documented default', `${perS(rate)} requests. The limit is shared by every API of the account in the region, with a burst of ${LIMITS.apiGatewayBurst.value.toLocaleString('en-US')}; beyond it callers get 429.`, 'apiGatewayAccountRps');
        break;
      case QUEUE:
        if (r.settings['fifo'] === true) {
          finding(r, 'Messages against the FIFO queue limit without batching', rate, 'API calls/second', LIMITS.sqsFifoPerAction.value, 'documented default', `${perS(rate)} messages, one SendMessage call each. Sending, receiving and deleting are counted separately. With batches of 10 the limit is ${LIMITS.sqsFifoBatched.value.toLocaleString('en-US')} messages/s, and high-throughput mode raises it further.`, 'sqsFifoPerAction');
        } else {
          finding(r, 'Messages into a standard queue', rate, 'messages/second', null, 'documented default', `${perS(rate)} messages. Standard queues have no practical throughput limit (documented as nearly unlimited). What matters is whether the consumers keep up.`);
        }
        break;
      case TABLE: {
        const w = writes.get(r.id) ?? (starts.has(r.id) ? rate : 0);
        const rd = reads.get(r.id) ?? 0;
        Object.assign(load, { readsPerSecond: round(rd), writesPerSecond: round(w) });
        assumptions.add('Table items are assumed to be at most 1 KB for writes and 4 KB for strongly consistent reads, so one request uses one capacity unit. Larger items use more.');
        if (r.settings['billing'] === 'provisioned') {
          const cap = (name: 'readCapacity' | 'writeCapacity'): { value: number; origin: Origin } =>
            typeof r.settings[name] === 'number' ? { value: r.settings[name] as number, origin: 'from the diagram' } : { value: LIMITS.awsVizProvisionedDefault.value, origin: 'aws-viz default' };
          const wc = cap('writeCapacity');
          const rc = cap('readCapacity');
          if (w > 0) finding(r, 'Writes against the provisioned write capacity', w, 'writes/second', wc.value, wc.origin, `${perS(w)} writes against ${wc.value} write capacity units (${wc.origin}). Beyond it writes are throttled once burst capacity is used up; aws-viz sets no auto scaling.`);
          if (rd > 0) finding(r, 'Reads against the provisioned read capacity', rd, 'reads/second', rc.value, rc.origin, `${perS(rd)} reads against ${rc.value} read capacity units (${rc.origin}). Eventually consistent reads use half.`);
        } else {
          const fresh = `A new on-demand table serves ${LIMITS.dynamoOnDemandNewTableWrites.value.toLocaleString('en-US')} writes/s and ${LIMITS.dynamoOnDemandNewTableReads.value.toLocaleString('en-US')} reads/s at once, and up to double its previous peak after that; a sharper rise can be throttled for a while.`;
          if (w > 0) finding(r, 'Writes against the on-demand table limit', w, 'writes/second', LIMITS.dynamoOnDemandTableWrites.value, 'documented default', `${perS(w)} writes. ${fresh}`, 'dynamoOnDemandTableWrites');
          if (rd > 0) finding(r, 'Reads against the on-demand table limit', rd, 'reads/second', LIMITS.dynamoOnDemandTableReads.value, 'documented default', `${perS(rd)} reads. ${fresh}`, 'dynamoOnDemandTableReads');
        }
        break;
      }
      case TOPIC: {
        const key: LimitKey = r.settings['fifo'] === true ? 'snsFifoPublishPerSecond' : 'snsPublishPerSecond';
        finding(r, 'Messages published against the SNS limit', rate, 'messages/second', LIMITS[key].value, 'documented default', `${perS(rate)} messages. ${r.settings['fifo'] === true ? 'FIFO topics have a per-topic limit.' : 'The limit differs a great deal between regions (300 to 30,000 per second); the lowest is used here, so check your region.'}`, key);
        break;
      }
      case BUS: {
        finding(r, 'Events against the EventBridge PutEvents limit', rate, 'requests/second', LIMITS.eventBridgePutEvents.value, 'documented default', `${perS(rate)} events, one PutEvents call each. The limit differs between regions (600 to 10,000 per second); the lowest is used here, so check your region.`, 'eventBridgePutEvents');
        const out = rulesOut.get(r.id) ?? 0;
        if (out > 0) finding(r, 'Targets invoked against the EventBridge invocations limit', out, 'invocations/second', LIMITS.eventBridgeInvocations.value, 'documented default', `${perS(out)} invocations if every rule matched every event. The limit differs between regions; the lowest is used here. Beyond it delivery is delayed, not dropped.`, 'eventBridgeInvocations');
        break;
      }
      case BUCKET:
        finding(r, 'Objects written against the S3 per-prefix rate', rate, 'requests/second', LIMITS.s3WritesPerPrefix.value, 'documented default', `${perS(rate)} writes if they all share one prefix. S3 scales beyond this over time and answers 503 Slow Down meanwhile.`, 's3WritesPerPrefix');
        break;
      default:
        break;
    }
  }
  // Limits that the definition of a kind adds.
  for (const r of ordered) {
    const hook = catalog.kind(r.kind)?.simulate;
    if (!hook?.capacity) continue;
    try {
      const checks = hook.capacity(r, { perSecond: events.get(r.id) ?? 0 });
      for (const k of checks) if (!Number.isFinite(k.value) || k.value < 0 || (k.limit !== null && !(Number.isFinite(k.limit) && k.limit >= 0))) throw new Error(`'${k.what}' has the value ${k.value} and the limit ${k.limit}`);
      for (const k of checks) {
        finding(r, k.what, k.value, k.unit, k.limit, k.fromDiagram ? 'from the diagram' : 'documented default', `${k.detail ? `${k.detail} ` : ''}Limit from a plugin, not checked by aws-viz: ${k.source}`);
        if (k.varies) findings[findings.length - 1].varies = true;
      }
    } catch (e) {
      notes.add(`The limits of ${q(r.label)} were not checked, because the plugin failed: ${hookError(e)}.`);
    }
  }
  if (totalConcurrency > 0 && ordered.filter((r) => r.kind === FUNCTION).length > 1) {
    finding(undefined, 'Lambda concurrency of all functions together against the account limit', totalConcurrency, 'concurrent executions', LIMITS.lambdaAccountConcurrency.value, 'documented default', 'The sum of the functions above. Other functions in the same account and region use the same limit.', 'lambdaAccountConcurrency');
  }
  if (totalApi > 0 && ordered.filter((r) => r.kind === ENDPOINT).length > 1) {
    finding(undefined, 'Requests to all endpoints together against the API Gateway account limit', totalApi, 'requests/second', LIMITS.apiGatewayAccountRps.value, 'documented default', 'The sum of the endpoints above.', 'apiGatewayAccountRps');
  }
  findings.sort((a, b) => b.utilisation - a.utilisation || (a.resource < b.resource ? -1 : a.resource > b.resource ? 1 : 0) || (a.what < b.what ? -1 : a.what > b.what ? 1 : 0));
  // Durations do not grow with the rate, so they can't be "reached first" by scaling traffic.
  const scalable = findings.filter((f) => f.limitValue !== null && f.unit !== 'seconds' && f.utilisation > 0);
  const report: CapacityReport = { rates, loads, findings, assumptions: [...assumptions], notes: [...notes, LIMITS_NOTE], disclaimer: DISCLAIMER };
  if (scalable.length > 0) {
    report.first = scalable[0];
    report.headroom = round(1 / scalable[0].utilisation);
  }
  return report;
}

/** The capacity report as plain text. */
export function formatCapacity(report: CapacityReport, catalog?: Catalog): string {
  const out: string[] = ['Capacity check', report.disclaimer, LIMITS_NOTE, ''];
  const n = (v: number) => v.toLocaleString('en-US', { maximumFractionDigits: 4 });
  out.push('Rates:');
  for (const r of report.rates) out.push(`  ${r.resource}: ${r.given} = ${n(r.perSecond)}/s (${r.origin === 'assumption' ? 'given' : r.origin})`);
  out.push('', 'Load carried along the arrows:');
  for (const l of report.loads) {
    let line = `  ${l.resource} (${kindWord(l.kind, catalog)}): ${n(l.perSecond)}/s`;
    if (l.concurrency !== undefined) line += `, ${n(l.invocationsPerSecond ?? 0)} invocations/s × ${n((l.durationMs ?? 0) / 1000)} s (${l.durationOrigin}) = ${n(l.concurrency)} concurrent`;
    if (l.writesPerSecond !== undefined) line += `, ${n(l.writesPerSecond)} writes/s, ${n(l.readsPerSecond ?? 0)} reads/s`;
    out.push(line);
  }
  out.push('');
  if (report.first) {
    const f = report.first;
    out.push(
      f.utilisation >= 1
        ? `Limit reached first: ${f.what} on ${f.resource}. It is already exceeded: ${n(f.value)} against ${n(f.limitValue ?? 0)} ${f.unit} (${f.origin}${f.varies ? ', varies by region or account' : ''}).`
        : `Limit reached first: ${f.what} on ${f.resource}, at about ${n(report.headroom ?? 0)} times the given rates (${n(f.value)} of ${n(f.limitValue ?? 0)} ${f.unit}; ${f.origin}${f.varies ? ', varies by region or account' : ''}).`,
    );
  } else out.push('No documented limit applies to the given rates.');
  out.push('', 'Checks, highest use first:');
  for (const f of report.findings) {
    const limit = f.limitValue === null ? 'no practical limit' : `${n(f.limitValue)} ${f.unit} (${f.origin}${f.varies ? ', varies' : ''})`;
    const share = f.limitValue === null ? '' : `  ${f.utilisation >= 1000 ? '>100,000' : n(Number((f.utilisation * 100).toPrecision(3)))}%`;
    out.push(`  [${f.status}] ${f.resource}: ${f.what}: ${n(f.value)} of ${limit}${share}`);
    out.push(`      ${f.detail}`);
  }
  if (report.assumptions.length > 0) {
    out.push('', 'Assumptions:');
    for (const a of report.assumptions) out.push(`  - ${a}`);
  }
  out.push('', 'Notes:');
  for (const x of report.notes) out.push(`  - ${x}`);
  return out.join('\n') + '\n';
}
