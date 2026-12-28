/**
 * Monthly cost of the application in a diagram.
 *
 * Usage comes from `cost.<name>=<value>` properties on shapes (see `COST_USAGE`) and flows along
 * arrows: an endpoint's requests invoke its function, a function's invocations become messages on
 * the queue it sends to, and so on. Where nothing is known the estimate gives a range at low, medium
 * and high usage instead of one number that would look more certain than it is.
 *
 * Pure and deterministic: the same model, region and price data always give the same estimate.
 */
import { BUCKET, BUS, CLIENT, DEFAULT_MEMORY, ENDPOINT, FUNCTION, QUEUE, SCHEDULE, TABLE, TOPIC } from '../kinds/aws/helpers.js';
import { isExternal, VPC } from '../kinds/aws/network.js';
import { usesScheduler } from '../kinds/aws/serverless.js';
import { hookError } from '../kinds/hooks.js';
import type { CostHookContext, KindCost } from '../kinds/hooks.js';
import type { Catalog } from '../kinds/registry.js';
import { withoutMissing } from '../managed.js';
import type { AppModel, Connection, Diagnostic, Resource } from '../model.js';
import { compareStrings, nearest } from '../util.js';
import { loadPrices, missingPrices, PriceData, RegionPrices, UNVERIFIED_PRICES_WARNING } from './prices.js';
import { HOURS_PER_MONTH, parseUsage, usageOf, usageSpec } from './usage.js';

export const DEFAULT_COST_REGION = 'us-east-1';

/** Diagnostic codes of the estimate. */
export const COST_CODES = {
  AVZ701: { severity: 'warning', meaning: 'Usage value for the cost estimate could not be read' },
  AVZ702: { severity: 'warning', meaning: 'Usage name is not known for this kind' },
  AVZ703: { severity: 'warning', meaning: 'A plugin could not work out a cost' },
} as const;

export interface CostRow {
  resourceId: string;
  logicalId: string;
  label: string;
  kind: string;
  /** False when aws-viz has no price model for the kind. The numbers are then 0 and mean nothing. */
  estimated: boolean;
  /** US dollars a month. Equal for rows with `basis: 'usage'`. */
  low: number;
  medium: number;
  high: number;
  /** 'usage': worked out from usage given in the diagram. 'range': nothing was given, so low, medium and high usage are shown. 'none': not estimated. */
  basis: 'usage' | 'range' | 'none';
  /** How the number was worked out, in the order it was built up. */
  assumptions: string[];
  /** Charges this resource has that are not in the number. */
  excluded?: string[];
}

export interface CostEstimate {
  region: string;
  /** Publication date of the price data, YYYY-MM-DD. */
  priceDate: string;
  currency: 'USD';
  priceSource: PriceData['source'];
  pricesVerified: boolean;
  /** Things the reader must know before trusting the numbers, such as unverified prices. */
  warnings: string[];
  rows: CostRow[];
  /** Sums of the estimated rows. */
  totals: { low: number; medium: number; high: number };
  /** Labels of resources with no price model. They are not in the totals. */
  notEstimated: string[];
  assumptions: string[];
  excluded: string[];
  /** Usage that could not be read. */
  diagnostics: Diagnostic[];
}

export interface CostOptions {
  /** AWS region whose prices to use. Defaults to us-east-1. */
  region?: string;
  catalog: Catalog;
  /** Defaults to the price data that ships with aws-viz. */
  prices?: PriceData;
}

/** Never part of an estimate. Listed with every one. */
export const COST_EXCLUDED: string[] = [
  'Data transfer, in and out of AWS and between regions',
  'The AWS Free Tier',
  'Volume discounts: every unit is priced at the first paid tier',
  'Savings Plans, reserved capacity, private pricing, credits and other discounts',
  'Taxes',
  'CloudWatch logs, metrics, alarms, Lambda Insights and X-Ray traces',
  'KMS keys and requests, Secrets Manager and Parameter Store',
  'Retries, failed invocations and messages moved to dead-letter queues',
  'Lambda provisioned concurrency and extra ephemeral storage',
  'Backups, point-in-time recovery, replication and storage classes other than S3 Standard',
  'NAT gateways, interface endpoints and public IPv4 addresses of a VPC, which AWS charges for by the hour, used or not',
];

type Triple = [number, number, number];

interface Volume {
  v: Triple;
  basis: 'usage' | 'range';
  /** How it was arrived at. */
  note: string;
}

interface Feed {
  connection: Connection;
  from: Resource;
  fromMetric: string;
  divide: number;
  /** "one per message published to 'Orders'" */
  how: string;
}

const round = (n: number): number => Math.round(n * 1e6) / 1e6;

/** 2000000 → "2M", 8760 → "8.76K", 30.4167 → "30.4". */
export function formatCount(n: number): string {
  const trim = (x: number, digits: number) => String(Number(x.toFixed(digits)));
  if (n >= 1e9) return `${trim(n / 1e9, 2)}B`;
  if (n >= 1e6) return `${trim(n / 1e6, 2)}M`;
  if (n >= 1e3) return `${trim(n / 1e3, 2)}K`;
  return trim(n, n < 10 ? 2 : 1);
}

function amount(v: Triple): string {
  return v[0] === v[1] && v[1] === v[2] ? formatCount(v[1]) : `${formatCount(v[0])} / ${formatCount(v[1])} / ${formatCount(v[2])}`;
}

function formatSize(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${Number((bytes / 1024 ** 3).toFixed(2))} GB`;
  if (bytes >= 1024 ** 2) return `${Number((bytes / 1024 ** 2).toFixed(2))} MB`;
  if (bytes >= 1024) return `${Number((bytes / 1024).toFixed(2))} KB`;
  return `${bytes} bytes`;
}

/** Times a month a `rate(...)` expression fires, or undefined for cron and at expressions. */
function rateInvocations(expression: string): number | undefined {
  const m = /^rate\(\s*(\d+(?:\.\d+)?)\s*(minute|hour|day)s?\s*\)$/i.exec(expression.trim());
  if (!m || Number(m[1]) <= 0) return undefined;
  const perMonth = { minute: HOURS_PER_MONTH * 60, hour: HOURS_PER_MONTH, day: HOURS_PER_MONTH / 24 }[m[2].toLowerCase() as 'minute' | 'hour' | 'day'];
  return perMonth / Number(m[1]);
}

/** How many steps are spent on following every way through a group of loops. Real diagrams need a few dozen. */
const MAX_LOOP_STEPS = 20000;

/**
 * Resources that are on loops with each other: resource ID → the group it is in. `tangled` are the groups with so
 * many loops that following every way through them would take too long: arrows inside them are not counted.
 * Which groups those are depends on the arrows alone, never on names or on the order of the shapes.
 */
function findLoops(resources: Resource[], connections: Connection[]): { loopOf: Map<string, string>; tangled: Set<string> } {
  const next = new Map<string, string[]>();
  const previous = new Map<string, string[]>();
  for (const c of connections) {
    (next.get(c.from) ?? next.set(c.from, []).get(c.from)!).push(c.to);
    (previous.get(c.to) ?? previous.set(c.to, []).get(c.to)!).push(c.from);
  }
  const reach = (from: string, arrows: Map<string, string[]>): Set<string> => {
    const seen = new Set([from]);
    for (const id of seen) for (const to of arrows.get(id) ?? []) seen.add(to);
    return seen;
  };
  const loopOf = new Map<string, string>();
  const tangled = new Set<string>();
  for (const r of resources) {
    if (loopOf.has(r.id)) continue;
    const back = reach(r.id, previous);
    const group = [...reach(r.id, next)].filter((id) => back.has(id));
    if (group.length < 2) continue;
    for (const id of group) loopOf.set(id, r.id);
    const members = new Set(group);
    let steps = 0;
    const walk = (id: string, path: Set<string>): void => {
      if (++steps > MAX_LOOP_STEPS) return;
      path.add(id);
      for (const from of previous.get(id) ?? []) if (members.has(from) && !path.has(from)) walk(from, path);
      path.delete(id);
    };
    for (const id of group) walk(id, new Set());
    if (steps > MAX_LOOP_STEPS) tangled.add(r.id);
  }
  return { loopOf, tangled };
}

/**
 * Estimates what the application in `model` costs a month.
 * Throws if the price data has no prices for the region: an estimate with another region's prices would mislead.
 */
export function estimateCost(drawn: AppModel, options: CostOptions): CostEstimate {
  const model = withoutMissing(drawn);
  const data = options.prices ?? loadPrices();
  const region = options.region ?? DEFAULT_COST_REGION;
  if (!data.regions[region]) {
    throw new Error(`There are no prices for the region '${region}'. Regions with prices: ${Object.keys(data.regions).sort().join(', ')}.`);
  }
  const missing = missingPrices(data, region);
  if (missing.length > 0) throw new Error(`The price data for '${region}' is incomplete: ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} missing.`);
  const p: RegionPrices = data.regions[region];
  const catalog = options.catalog;

  const resources = [...model.resources].sort((a, b) => compareStrings(a.logicalId, b.logicalId) || compareStrings(a.id, b.id));
  const byId = new Map(model.resources.map((r) => [r.id, r]));
  const connections = [...model.connections].filter((c) => byId.has(c.from) && byId.has(c.to)).sort((a, b) => compareStrings(a.id, b.id));
  const incoming = (r: Resource) => connections.filter((c) => c.to === r.id);
  const outgoing = (r: Resource) => connections.filter((c) => c.from === r.id);
  const name = (r: Resource) => `'${r.label}'`;
  const diagnostics: Diagnostic[] = [];

  // ---- What the diagram says about usage -------------------------------------------------------
  const usage = new Map<string, Record<string, number>>();
  for (const r of resources) {
    const given = r.settings['cost'];
    const values: Record<string, number> = {};
    usage.set(r.id, values);
    if (typeof given !== 'object' || given === null) continue;
    const specs = usageOf(r.kind, catalog);
    for (const key of Object.keys(given as Record<string, unknown>).sort()) {
      const raw = (given as Record<string, unknown>)[key];
      if (!specs) {
        diagnostics.push({ code: 'AVZ702', severity: 'warning', message: `cost.${key} on ${name(r)} is not used: aws-viz has no price model for this kind of resource.`, shapes: r.shapes });
        continue;
      }
      const spec = usageSpec(r.kind, key, catalog);
      if (!spec) {
        const names = specs.map((s) => s.name);
        const guess = nearest(key, [...names, ...specs.flatMap((s) => s.aliases ?? [])]);
        diagnostics.push({
          code: 'AVZ702',
          severity: 'warning',
          message: `cost.${key} on ${name(r)} is not a usage name for this kind, so it was not used.`,
          hint: guess ? `Did you mean cost.${guess}?` : `Usage names here: ${names.map((n) => `cost.${n}`).join(', ')}.`,
          shapes: r.shapes,
        });
        continue;
      }
      const parsed = parseUsage(spec.type, raw, [spec.name, ...(spec.aliases ?? [])]);
      if ('error' in parsed) {
        diagnostics.push({ code: 'AVZ701', severity: 'warning', message: `cost.${key}=${String(raw)} on ${name(r)} ${parsed.error}, so it was not used.`, hint: `For example: ${spec.example}.`, shapes: r.shapes });
        continue;
      }
      values[spec.name] = parsed.value;
    }
  }
  const own = (r: Resource, metric: string): number | undefined => usage.get(r.id)?.[metric];
  const spec = (r: Resource, metric: string) => usageSpec(r.kind, metric, catalog);

  /** Says once that something a plugin was asked for could not be used. */
  const problem = (what: string, on: Resource) => {
    if (!diagnostics.some((d) => d.code === 'AVZ703' && d.message === what)) diagnostics.push({ code: 'AVZ703', severity: 'warning', message: what, hint: 'This comes from a plugin. Report it to its author.', shapes: on.shapes });
  };

  // ---- How usage flows along arrows ------------------------------------------------------------
  const batchOf = (c: Connection) => (typeof c.options['batch'] === 'number' && c.options['batch'] > 0 ? c.options['batch'] : 10);
  const routesOf = (api: Resource) => outgoing(api).filter((c) => byId.get(c.to)!.kind === FUNCTION).length;

  /** What an arrow into `to` adds to its `metric`, if anything. */
  function feed(c: Connection, to: Resource, metric: string): Feed | undefined {
    const from = byId.get(c.from)!;
    const one = (fromMetric: string, how: string, divide = 1): Feed => ({ connection: c, from, fromMetric, divide, how });
    const hook = catalog.rule(from.kind, to.kind)?.cost;
    if (hook) {
      try {
        const all = hook.feeds(c, from, to);
        const unknown = all.find((x) => !spec(to, x.metric));
        if (unknown) problem(`The usage carried by the arrow from ${name(from)} to ${name(to)} is not counted in part: '${unknown.metric}' is not a usage name of ${name(to)}.`, to);
        // A plugin may use an alias of a usage name, as people can.
        const f = all.find((x) => spec(to, x.metric)?.name === metric);
        if (!f) return undefined;
        const times = f.times ?? 1;
        const source = spec(from, f.from);
        if (!source) throw new Error(`'${f.from}' is not a usage name of ${name(from)}`);
        if (!Number.isFinite(times) || times <= 0) throw new Error(`times is ${times}, not a number above 0`);
        return one(source.name, f.how ?? (times === 1 ? `one for each of the ${f.from} of ${name(from)}` : `${formatCount(times)} for each of the ${f.from} of ${name(from)}`), 1 / times);
      } catch (e) {
        problem(`The usage carried by the arrow from ${name(from)} to ${name(to)} could not be worked out, so it is not counted: ${hookError(e)}.`, to);
        return undefined;
      }
    }
    const filtered = Object.keys(c.filters).length > 0 ? ', ignoring its filter' : '';
    if (to.kind === FUNCTION && metric === 'requests') {
      if (from.kind === ENDPOINT) {
        const routes = routesOf(from);
        return routes > 1 ? one('requests', `an equal share of the traffic of ${name(from)}, split over its ${routes} routes`, routes) : one('requests', `one per request to ${name(from)}`);
      }
      if (from.kind === QUEUE) return one('messages', `the messages of ${name(from)} in full batches of ${batchOf(c)}`, batchOf(c));
      if (from.kind === TOPIC) return one('messages', `one per message published to ${name(from)}${filtered}`);
      if (from.kind === BUS) return one('messages', `one per event on ${name(from)}${filtered}`);
      if (from.kind === SCHEDULE) return one('requests', `one each time ${name(from)} fires`);
      if (from.kind === FUNCTION) return one('requests', `one per invocation of ${name(from)}`);
      if (from.kind === BUCKET) return one('writes', `one per object written to ${name(from)}`);
      if (from.kind === TABLE) return one('writes', `the writes to ${name(from)} in full batches of ${batchOf(c)}`, batchOf(c));
      return undefined;
    }
    if ((to.kind === QUEUE || to.kind === TOPIC || to.kind === BUS) && metric === 'messages') {
      if (from.kind === FUNCTION) return one('requests', `one per invocation of ${name(from)}`);
      if (from.kind === TOPIC) return one('messages', `one per message published to ${name(from)}${filtered}`);
      if (from.kind === BUS) return one('messages', `one per event on ${name(from)}${filtered}`);
      if (from.kind === SCHEDULE) return one('requests', `one each time ${name(from)} fires`);
      if (from.kind === BUCKET) return one('writes', `one per object written to ${name(from)}`);
      return undefined;
    }
    if ((to.kind === TABLE || to.kind === BUCKET) && from.kind === FUNCTION) {
      if (metric === 'reads' && (c.intent === 'read' || c.intent === 'readwrite')) return one('requests', `one read per invocation of ${name(from)}`);
      if (metric === 'writes' && (c.intent === 'write' || c.intent === 'readwrite')) return one('requests', `one write per invocation of ${name(from)}`);
      return undefined;
    }
    if (to.kind === ENDPOINT && metric === 'requests' && from.kind === FUNCTION && to.settings['apiType'] === 'websocket') {
      return one('requests', `one message per invocation of ${name(from)}`);
    }
    return undefined;
  }
  /** Several arrows from a topic to one function or queue are one subscription, which delivers a message once. */
  const oncePerTopic = (arrows: Connection[], to: Resource): Connection[] =>
    to.kind !== FUNCTION && to.kind !== QUEUE ? arrows : arrows.filter((c) => byId.get(c.from)!.kind !== TOPIC || arrows.find((x) => x.from === c.from) === c);
  const feeds = (r: Resource, metric: string): Feed[] => oncePerTopic(incoming(r), r).map((c) => feed(c, r, metric)).filter((f): f is Feed => f !== undefined);
  /** True when arrows out of `r` start something for each of its `metric`, as uploads to a bucket start a function. */
  const starts = (r: Resource, metric: string): boolean =>
    outgoing(r).some((c) => (usageOf(byId.get(c.to)!.kind, catalog) ?? []).some((s) => feed(c, byId.get(c.to)!, s.name)?.fromMetric === metric));
  /** True when the diagram says anything about how much a table or bucket is used. */
  const somethingKnown = (r: Resource): boolean => ['reads', 'writes'].some((m) => own(r, m) !== undefined || feeds(r, m).length > 0);
  /** Browsers and other callers that upload straight to a bucket. How often is never known from the arrow. */
  const uploaders = (r: Resource): Resource[] => (r.kind === BUCKET ? incoming(r).map((c) => byId.get(c.from)!).filter((from) => from.kind === CLIENT) : []);

  // A loop is cut where it would come back to something that is being worked out. Where that is depends on
  // where the work started, so a result is kept only if nothing else cut it, and used again only where the work
  // did not come through the same loop. Then every row is what it would be if it were worked out alone,
  // whatever the shapes are called.
  const { loopOf, tangled } = findLoops(resources, connections);
  const memo = new Map<string, Volume>();
  /** What is being worked out: key → the resource. */
  const inProgress = new Map<string, Resource>();

  /**
   * Events a month for one metric of one resource. Undefined only inside a loop of arrows, when nothing but
   * the loop feeds it. `cuts` collects what the result was cut off at.
   */
  function volume(r: Resource, metric: string, cuts = new Set<string>()): Volume | undefined {
    const key = `${r.id}\u0000${metric}`;
    if (inProgress.has(key)) {
      cuts.add(key);
      return undefined;
    }
    const loop = loopOf.get(r.id);
    const done = memo.get(key);
    if (done && (loop === undefined || ![...inProgress.values()].some((x) => loopOf.get(x.id) === loop))) return done;
    inProgress.set(key, r);
    const mine = new Set<string>();
    const result = work(r, metric, key, mine);
    inProgress.delete(key);
    mine.delete(key);
    if (mine.size === 0 && result) memo.set(key, result);
    for (const cut of mine) cuts.add(cut);
    return result;
  }

  function work(r: Resource, metric: string, key: string, cuts: Set<string>): Volume | undefined {
    const given = own(r, metric);
    if (given !== undefined) return { v: [given, given, given], basis: 'usage', note: `${formatCount(given)} ${metric} a month (cost.${metric})` };

    if (r.kind === SCHEDULE) {
      const expression = typeof r.settings['expression'] === 'string' ? r.settings['expression'] : 'rate(1 day)';
      const unset = typeof r.settings['expression'] === 'string' ? '' : ' (the default when no expression is set)';
      const times = rateInvocations(expression);
      if (times !== undefined) return { v: [times, times, times], basis: 'usage', note: `${expression}${unset} fires ${formatCount(times)} times a month` };
      if (/^at\(/i.test(expression)) return { v: [1, 1, 1], basis: 'usage', note: `${expression} fires once` };
    }
    if (r.kind === ENDPOINT && r.settings['apiType'] !== 'websocket') {
      // The other direction, for the common case of usage written on the function behind a route.
      const targets = outgoing(r).map((c) => byId.get(c.to)!).filter((t) => t.kind === FUNCTION);
      if (targets.length === 1 && own(targets[0], 'requests') !== undefined && feeds(targets[0], 'requests').length === 1) {
        const n = own(targets[0], 'requests')!;
        return { v: [n, n, n], basis: 'usage', note: `${formatCount(n)} requests a month: the invocations of ${name(targets[0])}, which only this route invokes` };
      }
    }

    const parts: Array<{ feed: Pick<Feed, 'how' | 'divide'>; vol: Volume }> = [];
    const loops: Feed[] = [];
    for (const f of feeds(r, metric)) {
      const loop = loopOf.get(r.id);
      const vol = loop !== undefined && loop === loopOf.get(f.from.id) && tangled.has(loop) ? undefined : volume(f.from, f.fromMetric, cuts);
      if (vol) parts.push({ feed: f, vol });
      else loops.push(f);
    }
    const levels = spec(r, metric)?.levels ?? [0, 0, 0];
    const clients = metric === 'writes' ? uploaders(r) : [];
    // Only a loop feeds it, and the loop is being worked out from elsewhere. Callers reach an endpoint and a
    // bucket they upload to from outside, so those are where such a loop starts.
    if (parts.length === 0 && clients.length === 0 && r.kind !== ENDPOINT && [...cuts].some((cut) => cut !== key)) return undefined;
    if (parts.length > 0 && clients.length > 0) parts.push({ feed: { how: `uploads from ${clients.map(name).join(', ')}`, divide: 1 }, vol: { v: [...levels], basis: 'range', note: '' } });
    const loop = loops.length > 0 ? ` (the arrow back from ${loops.map((f) => name(f.from)).join(', ')} closes a loop and is not counted)` : '';
    if (parts.length > 0) {
      const v: Triple = [0, 0, 0];
      for (const part of parts) for (let i = 0; i < 3; i++) v[i] += part.vol.v[i] / part.feed.divide;
      const basis = parts.some((x) => x.vol.basis === 'range') ? 'range' : 'usage';
      const how = parts.map((x) => x.feed.how).join('; plus ');
      return { v, basis, note: `${amount(v)} ${metric} a month: ${how}${loop}${basis === 'range' ? ', whose usage is not given' : ''}` };
    }

    // No arrow writes to it. If a client uploads to it, or its writes start something, there are writes all the
    // same: their number is not known, and a zero would spread to everything they start.
    if ((r.kind === TABLE || r.kind === BUCKET) && clients.length === 0 && !starts(r, metric) && somethingKnown(r)) {
      return { v: [0, 0, 0], basis: 'usage', note: `no ${metric}: nothing in the diagram ${metric === 'reads' ? 'reads from' : 'writes to'} it and cost.${metric} is not set` };
    }
    const why = r.kind === SCHEDULE ? 'cron expressions are not worked out (set cost.requests)' : clients.length > 0 ? `how much ${clients.map(name).join(', ')} uploads is not given (set cost.${metric})` : `no usage is given (set cost.${metric})`;
    return { v: [...levels], basis: 'range', note: `${amount(levels)} ${metric} a month: ${why}, so low, medium and high usage are shown${loop}` };
  }

  /** Always defined at the top level: nothing is in progress when a row asks. */
  const vol = (r: Resource, metric: string): Volume => volume(r, metric)!;

  // ---- Price models ----------------------------------------------------------------------------
  interface Result {
    cost: Triple;
    basis: 'usage' | 'range';
    assumptions: string[];
    excluded: string[];
  }
  const each = (f: (i: 0 | 1 | 2) => number): Triple => [f(0), f(1), f(2)];
  const basisOf = (...vols: Volume[]): 'usage' | 'range' => (vols.some((x) => x.basis === 'range') ? 'range' : 'usage');
  const usd = (n: number) => `$${Number(n.toPrecision(6))}`;
  const perMillion = (n: number) => `$${Number((n * 1e6).toPrecision(6))} per million`;

  const models: Record<string, (r: Resource) => Result> = {
    [FUNCTION](r) {
      const n = vol(r, 'requests');
      const arm = r.settings['architecture'] === 'arm64';
      const memory = typeof r.settings['memory'] === 'number' ? r.settings['memory'] : DEFAULT_MEMORY;
      const givenDuration = own(r, 'duration');
      const duration = givenDuration ?? spec(r, 'duration')!.default!;
      const request = arm ? p.lambda.requestArm.usd : p.lambda.request.usd;
      const gbSecond = arm ? p.lambda.gbSecondArm.usd : p.lambda.gbSecond.usd;
      return {
        cost: each((i) => n.v[i] * request + n.v[i] * (duration / 1000) * (memory / 1024) * gbSecond),
        basis: n.basis,
        assumptions: [
          `Invocations: ${n.note}.`,
          `${duration} ms a run${givenDuration === undefined ? ' (assumed: set cost.duration)' : ''}, ${memory} MB${typeof r.settings['memory'] === 'number' ? '' : ' (the default)'}, ${arm ? 'arm64' : 'x86_64'}.`,
          `${perMillion(request)} requests and ${usd(gbSecond)} per GB-second.`,
        ],
        excluded: [],
      };
    },
    [TABLE](r) {
      const excluded: string[] = [];
      const assumptions: string[] = [];
      const indexes = typeof r.settings['index'] === 'object' && r.settings['index'] !== null ? Object.keys(r.settings['index']).length : 0;
      const known = somethingKnown(r);
      const givenStorage = own(r, 'storage');
      let storage: Volume | undefined;
      if (givenStorage !== undefined) storage = { v: [givenStorage, givenStorage, givenStorage], basis: 'usage', note: `${formatCount(givenStorage)} GB stored (cost.storage)` };
      else if (!known) {
        const levels = spec(r, 'storage')!.levels!;
        storage = { v: [...levels], basis: 'range', note: `${amount(levels)} GB stored: cost.storage is not set, so low, medium and high are shown` };
      } else excluded.push('Storage: set cost.storage to include it');
      const storageCost = (i: number) => (storage ? storage.v[i] * p.dynamodb.storageGbMonth.usd : 0);
      if (storage) assumptions.push(`Storage: ${storage.note}, at ${usd(p.dynamodb.storageGbMonth.usd)} per GB-month.`);
      if (r.settings['pitr'] === true) excluded.push('Point-in-time recovery');

      if (r.settings['billing'] === 'provisioned') {
        const rcu = typeof r.settings['readCapacity'] === 'number' ? r.settings['readCapacity'] : 5;
        const wcu = typeof r.settings['writeCapacity'] === 'number' ? r.settings['writeCapacity'] : 5;
        const copies = 1 + indexes;
        const capacity = copies * HOURS_PER_MONTH * (rcu * p.dynamodb.rcuHour.usd + wcu * p.dynamodb.wcuHour.usd);
        assumptions.unshift(
          `Provisioned capacity: ${rcu} read and ${wcu} write units for ${HOURS_PER_MONTH} hours${indexes > 0 ? `, for the table and each of its ${indexes} global secondary index${indexes === 1 ? '' : 'es'}` : ''}.`,
          `${usd(p.dynamodb.rcuHour.usd)} per read unit-hour and ${usd(p.dynamodb.wcuHour.usd)} per write unit-hour. Usage does not change this charge.`,
        );
        return { cost: each((i) => capacity + storageCost(i)), basis: storage ? storage.basis : 'usage', assumptions, excluded };
      }
      const reads = vol(r, 'reads');
      const writes = vol(r, 'writes');
      const givenSize = own(r, 'itemSize');
      const size = givenSize ?? spec(r, 'itemSize')!.default!;
      const readUnits = Math.max(1, Math.ceil(size / 4096));
      const writeUnits = Math.max(1, Math.ceil(size / 1024));
      assumptions.unshift(
        `Reads: ${reads.note}.`,
        `Writes: ${writes.note}.`,
        `On-demand billing; items of ${formatSize(size)}${givenSize === undefined ? ' (assumed: set cost.itemSize)' : ''}, so ${readUnits} read unit${readUnits === 1 ? '' : 's'} a read (strongly consistent) and ${writeUnits} write unit${writeUnits === 1 ? '' : 's'} a write.`,
        `${perMillion(p.dynamodb.readRequestUnit.usd)} read units and ${perMillion(p.dynamodb.writeRequestUnit.usd)} write units.`,
      );
      if (indexes > 0) excluded.push('Writes to global secondary indexes');
      return {
        cost: each((i) => reads.v[i] * readUnits * p.dynamodb.readRequestUnit.usd + writes.v[i] * writeUnits * p.dynamodb.writeRequestUnit.usd + storageCost(i)),
        basis: basisOf(reads, writes, ...(storage ? [storage] : [])),
        assumptions,
        excluded,
      };
    },
    [BUCKET](r) {
      const excluded: string[] = [];
      const known = somethingKnown(r);
      const writes = vol(r, 'writes');
      const reads = vol(r, 'reads');
      const givenStorage = own(r, 'storage');
      const objectSize = own(r, 'objectSize');
      let storage: Volume | undefined;
      if (givenStorage !== undefined) storage = { v: [givenStorage, givenStorage, givenStorage], basis: 'usage', note: `${formatCount(givenStorage)} GB stored (cost.storage)` };
      else if (!known && objectSize === undefined) {
        const levels = spec(r, 'storage')!.levels!;
        storage = { v: [...levels], basis: 'range', note: `${amount(levels)} GB stored: cost.storage is not set, so low, medium and high are shown` };
      } else if (objectSize !== undefined) {
        const expire = typeof r.settings['expireAfter'] === 'number' ? r.settings['expireAfter'] : undefined;
        const months = expire === undefined ? 1 : expire / 3600 / HOURS_PER_MONTH;
        const v = each((i) => (writes.v[i] * objectSize * months) / 1024 ** 3);
        const kept = expire === undefined ? 'one month of writes kept (the bill grows each month until objects are deleted)' : `objects kept for ${Number((expire / 86400).toFixed(1))} days (expireAfter)`;
        storage = { v, basis: writes.basis, note: `${amount(v)} GB stored: writes of ${formatSize(objectSize)} each (cost.objectSize), ${kept}` };
      } else excluded.push('Storage: set cost.storage, or cost.objectSize to work it out from the writes');
      const assumptions = [`Writes: ${writes.note}.`, `Reads: ${reads.note}.`];
      if (storage) assumptions.push(`Storage: ${storage.note}, at ${usd(p.s3.storageGbMonth.usd)} per GB-month (S3 Standard).`);
      assumptions.push(`${usd(p.s3.putRequest.usd * 1000)} per 1,000 PUT, COPY, POST and LIST requests and ${usd(p.s3.getRequest.usd * 1000)} per 1,000 GET and other requests.`);
      if (r.settings['versioning'] === true) excluded.push('Earlier versions of objects');
      return {
        cost: each((i) => writes.v[i] * p.s3.putRequest.usd + reads.v[i] * p.s3.getRequest.usd + (storage ? storage.v[i] * p.s3.storageGbMonth.usd : 0)),
        basis: basisOf(writes, reads, ...(storage ? [storage] : [])),
        assumptions,
        excluded,
      };
    },
    [QUEUE](r) {
      const n = vol(r, 'messages');
      const fifo = r.settings['fifo'] === true;
      const price = fifo ? p.sqs.fifoRequest.usd : p.sqs.standardRequest.usd;
      return {
        cost: each((i) => n.v[i] * 3 * price),
        basis: n.basis,
        assumptions: [`Messages: ${n.note}.`, `3 requests a message (send, receive, delete), each message up to 64 KB.`, `${perMillion(price)} ${fifo ? 'FIFO' : 'standard'} requests.`],
        excluded: ['Receives that return no messages'],
      };
    },
    [TOPIC](r) {
      const n = vol(r, 'messages');
      const fifo = r.settings['fifo'] === true;
      const price = fifo ? p.sns.fifoPublish.usd : p.sns.publish.usd;
      const targets = [...new Set(outgoing(r).map((c) => byId.get(c.to)!))];
      const toFunctions = targets.filter((t) => t.kind === FUNCTION).length;
      const toQueues = targets.filter((t) => t.kind === QUEUE).length;
      const delivery = toFunctions * p.sns.lambdaDelivery.usd + toQueues * p.sns.sqsDelivery.usd;
      const assumptions = [`Messages: ${n.note}.`, `${perMillion(price)} ${fifo ? 'FIFO ' : ''}publishes, each message up to 64 KB.`];
      if (toFunctions + toQueues > 0) {
        assumptions.push(`Deliveries to ${toFunctions} function${toFunctions === 1 ? '' : 's'} at ${perMillion(p.sns.lambdaDelivery.usd)} and ${toQueues} queue${toQueues === 1 ? '' : 's'} at ${perMillion(p.sns.sqsDelivery.usd)}, every message to every subscriber.`);
      }
      return { cost: each((i) => n.v[i] * (price + delivery)), basis: n.basis, assumptions, excluded: fifo ? ['FIFO payload and delivery charges'] : [] };
    },
    [BUS](r) {
      const n = vol(r, 'messages');
      return {
        cost: each((i) => n.v[i] * p.eventBridge.customEvent.usd),
        basis: n.basis,
        assumptions: [`Events: ${n.note}.`, `${perMillion(p.eventBridge.customEvent.usd)} custom events, each up to 64 KB. Delivery to targets in the same account is not charged.`],
        excluded: ['Events from AWS services, archives, replays and schema discovery'],
      };
    },
    [SCHEDULE](r) {
      if (outgoing(r).length === 0) return { cost: [0, 0, 0], basis: 'usage', assumptions: ['Not connected to anything, so nothing is created.'], excluded: [] };
      // A rule can only start functions, at a rate or cron expression without a time zone. The rest takes EventBridge Scheduler.
      const own = typeof r.settings['expression'] === 'string' && usesScheduler(r);
      const all = outgoing(r);
      const targets = own ? all : all.filter((c) => byId.get(c.to)!.kind !== FUNCTION);
      const free = 'An EventBridge scheduled rule: AWS does not charge for these. The function it starts is priced in its own row.';
      if (targets.length === 0) return { cost: [0, 0, 0], basis: 'usage', assumptions: [free], excluded: [] };
      const n = vol(r, 'requests');
      const why = own ? (typeof r.settings['timezone'] === 'string' ? 'a time zone is set' : 'it runs once') : `for ${[...new Set(targets.map((c) => name(byId.get(c.to)!)))].sort(compareStrings).join(', ')}`;
      return {
        cost: each((i) => n.v[i] * targets.length * p.eventBridge.scheduledInvocation.usd),
        basis: n.basis,
        assumptions: [
          `Invocations: ${n.note}${targets.length > 1 ? `, for each of ${targets.length} targets` : ''}.`,
          `EventBridge Scheduler (${why}): ${perMillion(p.eventBridge.scheduledInvocation.usd)} invocations.`,
          ...(targets.length < all.length ? [`For functions: ${free}`] : []),
        ],
        excluded: [],
      };
    },
    [ENDPOINT](r) {
      const n = vol(r, 'requests');
      if (r.settings['apiType'] === 'websocket') {
        const excluded: string[] = [];
        const given = own(r, 'connectionMinutes');
        let minutes: Volume | undefined;
        if (given !== undefined) minutes = { v: [given, given, given], basis: 'usage', note: `${formatCount(given)} connection minutes a month (cost.connectionMinutes)` };
        else if (n.basis === 'range') {
          const levels = spec(r, 'connectionMinutes')!.levels!;
          minutes = { v: [...levels], basis: 'range', note: `${amount(levels)} connection minutes a month: cost.connectionMinutes is not set, so low, medium and high are shown` };
        } else excluded.push('Connection minutes: set cost.connectionMinutes to include them');
        const assumptions = [`Messages: ${n.note}.`, `WebSocket API: ${perMillion(p.apiGateway.webSocketMessage.usd)} messages, each up to 32 KB.`];
        if (minutes) assumptions.push(`Connections: ${minutes.note}, at ${perMillion(p.apiGateway.webSocketConnectionMinute.usd)} minutes.`);
        return {
          cost: each((i) => n.v[i] * p.apiGateway.webSocketMessage.usd + (minutes ? minutes.v[i] * p.apiGateway.webSocketConnectionMinute.usd : 0)),
          basis: basisOf(n, ...(minutes ? [minutes] : [])),
          assumptions,
          excluded,
        };
      }
      return {
        cost: each((i) => n.v[i] * p.apiGateway.httpRequest.usd),
        basis: n.basis,
        assumptions: [`Requests: ${n.note}.`, `HTTP API: ${perMillion(p.apiGateway.httpRequest.usd)} requests, each up to 512 KB.`],
        excluded: [],
      };
    },
    [CLIENT]() {
      return { cost: [0, 0, 0], basis: 'usage', assumptions: ['Not an AWS resource: nothing is billed for it.'], excluded: [] };
    },
  };

  /** A price model from the catalog. Undefined, with a diagnostic, when it could not be used. */
  function fromCatalog(r: Resource, cost: KindCost): Result | string | undefined {
    const ctx: CostHookContext = { region, prices: p, hoursPerMonth: HOURS_PER_MONTH, resource: (id) => byId.get(id)!, incoming, outgoing };
    try {
      const answer = cost.estimate(r, ctx);
      if (typeof answer === 'string') return answer;
      const used = new Map<string, Volume>();
      const excluded = [...(answer.excluded ?? [])];
      const read = (wanted: string): Volume => {
        const s = spec(r, wanted);
        if (!s) throw new Error(`'${wanted}' is not one of its usage names`);
        const done = used.get(s.name);
        if (done) return done;
        const fixed = (n: number, note: string): Volume => ({ v: [n, n, n], basis: 'usage', note });
        const given = own(r, s.name);
        const text = (n: number) => (s.type === 'size' ? formatSize(n) : s.type === 'duration' ? `${n} ms` : s.type === 'storage' ? `${formatCount(n)} GB` : `${formatCount(n)} a month`);
        let value: Volume;
        if (s.type === 'rate') {
          value = given === undefined && !s.levels && s.default !== undefined && feeds(r, s.name).length === 0 ? fixed(s.default, `${text(s.default)} (assumed: set cost.${s.name})`) : vol(r, s.name);
        } else if (given !== undefined) value = fixed(given, `${text(given)} (cost.${s.name})`);
        else if (s.default !== undefined) value = fixed(s.default, `${text(s.default)} (assumed: set cost.${s.name})`);
        else if (s.levels) value = { v: [...s.levels], basis: 'range', note: `${s.levels.map(text).join(' / ')}: cost.${s.name} is not set, so low, medium and high are shown` };
        else {
          value = fixed(0, `not set, so it is not counted (cost.${s.name})`);
          excluded.push(`${s.name}: set cost.${s.name} to include it`);
        }
        used.set(s.name, value);
        return value;
      };
      const usdAt = each((i) => answer.usd((wanted) => read(wanted).v[i]));
      if (!usdAt.every((n) => Number.isFinite(n) && n >= 0)) throw new Error(`the price model gave ${usdAt.join(', ')}`);
      return {
        cost: usdAt,
        basis: basisOf(...used.values()),
        assumptions: [...[...used].map(([key, u]) => `${key[0].toUpperCase()}${key.slice(1)}: ${u.note}.`), ...(answer.assumptions ?? []), `Prices from a plugin, not checked by aws-viz: ${cost.priceSource}`],
        excluded,
      };
    } catch (e) {
      problem(`The cost of ${name(r)} could not be worked out: ${hookError(e)}.`, r);
      return undefined;
    }
  }

  // ---- Rows ------------------------------------------------------------------------------------
  const rows: CostRow[] = resources.map((r) => {
    const base = { resourceId: r.id, logicalId: r.logicalId, label: r.label, kind: r.kind };
    const hook = catalog.kind(r.kind)?.cost;
    const model = Object.prototype.hasOwnProperty.call(models, r.kind) ? models[r.kind] : undefined;
    const priced = hook ? fromCatalog(r, hook) : undefined;
    if (hook && (priced === undefined || typeof priced === 'string')) {
      return { ...base, estimated: false, low: 0, medium: 0, high: 0, basis: 'none' as const, assumptions: [`Not estimated: ${typeof priced === 'string' ? priced.replace(/\.$/, '') : 'the price model of the plugin failed'}. It is not in the total.`] };
    }
    if (!hook && !model) {
      const title = catalog.kind(r.kind)?.title ?? r.kind;
      return { ...base, estimated: false, low: 0, medium: 0, high: 0, basis: 'none' as const, assumptions: [`Not estimated: aws-viz has no price model for ${title} yet. It is not in the total.`] };
    }
    const result = hook ? (priced as Result) : model!(r);
    const assumptions = [...result.assumptions];
    if (typeof r.settings['external'] === 'string') assumptions.push('This resource already exists (external), so the charge may be on another bill.');
    return {
      ...base,
      estimated: true,
      low: round(result.cost[0]),
      medium: round(result.cost[1]),
      high: round(result.cost[2]),
      basis: result.basis,
      assumptions,
      ...(result.excluded.length > 0 ? { excluded: result.excluded } : {}),
    };
  });

  const sum = (pick: (r: CostRow) => number) => round(rows.filter((r) => r.estimated).reduce((total, r) => total + pick(r), 0));
  const warnings: string[] = [];
  if (!data.verified || data.source === 'manual') warnings.push(UNVERIFIED_PRICES_WARNING);
  const nat = model.containers.filter((c) => c.kind === VPC && c.settings['nat'] === true && !isExternal(c)).map((c) => `'${c.label || c.logicalId}'`).sort(compareStrings);
  if (nat.length > 0) {
    warnings.push(`The NAT gateway of ${nat.join(', ')} is not in this estimate or its total. AWS charges for it by the hour, used or not, and by the gigabyte: see https://aws.amazon.com/vpc/pricing/.`);
  }
  const fromPlugins = rows.filter((r) => r.estimated && catalog.kind(r.kind)?.cost).map((r) => r.label);
  if (fromPlugins.length > 0) warnings.push(`Prices from plugins, which aws-viz has not checked, are used for: ${fromPlugins.join(', ')}.`);
  return {
    region,
    priceDate: data.date,
    currency: 'USD',
    priceSource: data.source,
    pricesVerified: data.verified,
    warnings,
    rows,
    totals: { low: sum((r) => r.low), medium: sum((r) => r.medium), high: sum((r) => r.high) },
    notEstimated: rows.filter((r) => !r.estimated).map((r) => r.label),
    assumptions: [
      `On-demand prices for ${region} from ${data.source === 'manual' ? 'a table entered by hand' : 'the AWS price list'} dated ${data.date}, in US dollars.`,
      `A month is ${HOURS_PER_MONTH} hours.`,
      'Usage is read from cost.* properties on shapes and follows the arrows: each arrow carries one operation per event unless the shape it points at has its own usage.',
      'Where no usage is known, a row shows the cost at low, medium and high usage rather than a single number.',
    ],
    excluded: [...COST_EXCLUDED],
    diagnostics,
  };
}
