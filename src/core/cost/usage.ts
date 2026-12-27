/**
 * Expected usage, written on shapes as `cost.<name>=<value>`: what the names are for each kind,
 * and how the values are read. The table is data, so the documentation is generated from it.
 */
import { BUCKET, BUS, ENDPOINT, FUNCTION, QUEUE, SCHEDULE, TABLE, TOPIC } from '../kinds/aws/helpers.js';
import type { Catalog } from '../kinds/registry.js';
import { compareStrings } from '../util.js';

/** A month is 730 hours everywhere in the estimate (8,760 hours a year / 12). */
export const HOURS_PER_MONTH = 730;

/**
 * - `rate`: how often something happens, kept per month. `2M/month`, `100/second`, `1.5K per day`, `40000`.
 *   A number with no period is per month. A word for what is counted may follow the number; any other word is an error.
 * - `duration`: kept in milliseconds. `120ms`, `1.5s`, `2min`. A bare number is milliseconds.
 * - `size`: kept in bytes. `512B`, `4KB`, `1.5MB`. A bare number is bytes. 1 KB is 1,024 bytes.
 * - `storage`: kept in GB. `50GB`, `2TB`, `500MB`. A bare number is GB.
 */
export type UsageType = 'rate' | 'duration' | 'size' | 'storage';

export interface UsageSpec {
  /** Written as `cost.<name>`. */
  name: string;
  /** Other spellings that mean the same. */
  aliases?: string[];
  type: UsageType;
  doc: string;
  example: string;
  /** Used when the value is not given, and stated in the estimate. In the unit the type is kept in. */
  default?: number;
  /** Low, medium and high usage, used to give a range when nothing is known about a resource. */
  levels?: [number, number, number];
}

const K = 1e3;
const M = 1e6;
const B = 1e9;

/** Usage names by kind, for the built-in price models. A plugin gives those of its kinds in `cost.usage`. */
export const COST_USAGE: Record<string, UsageSpec[]> = {
  [FUNCTION]: [
    { name: 'requests', aliases: ['invocations'], type: 'rate', doc: 'Invocations.', example: 'cost.requests=2M/month', levels: [100 * K, 10 * M, B] },
    { name: 'duration', type: 'duration', doc: 'Average run time of one invocation.', example: 'cost.duration=120ms', default: 100 },
  ],
  [TABLE]: [
    { name: 'reads', type: 'rate', doc: 'Read requests.', example: 'cost.reads=5M/month', levels: [100 * K, 10 * M, B] },
    { name: 'writes', type: 'rate', doc: 'Write requests.', example: 'cost.writes=1M/month', levels: [100 * K, 10 * M, B] },
    { name: 'storage', type: 'storage', doc: 'Data stored, including indexes.', example: 'cost.storage=50GB', levels: [1, 10, 100] },
    { name: 'itemSize', type: 'size', doc: 'Average item size. A read unit covers 4 KB and a write unit 1 KB.', example: 'cost.itemSize=2KB', default: 1024 },
  ],
  [BUCKET]: [
    { name: 'storage', type: 'storage', doc: 'Data stored (S3 Standard).', example: 'cost.storage=50GB', levels: [1, 100, 10000] },
    { name: 'writes', aliases: ['puts', 'uploads'], type: 'rate', doc: 'PUT, COPY, POST and LIST requests.', example: 'cost.writes=100K/month', levels: [10 * K, M, 100 * M] },
    { name: 'reads', aliases: ['gets', 'downloads'], type: 'rate', doc: 'GET and all other requests.', example: 'cost.reads=1M/month', levels: [100 * K, 10 * M, B] },
    { name: 'objectSize', type: 'size', doc: 'Average object size. With writes it gives the storage, when cost.storage is not set.', example: 'cost.objectSize=2MB' },
  ],
  [QUEUE]: [{ name: 'messages', aliases: ['requests'], type: 'rate', doc: 'Messages sent to the queue.', example: 'cost.messages=3M/month', levels: [100 * K, 10 * M, B] }],
  [TOPIC]: [{ name: 'messages', aliases: ['publishes', 'requests'], type: 'rate', doc: 'Messages published.', example: 'cost.messages=3M/month', levels: [100 * K, 10 * M, B] }],
  [BUS]: [{ name: 'messages', aliases: ['events', 'requests'], type: 'rate', doc: 'Custom events put on the bus.', example: 'cost.messages=3M/month', levels: [100 * K, 10 * M, B] }],
  [SCHEDULE]: [
    { name: 'requests', aliases: ['invocations'], type: 'rate', doc: 'Times the schedule fires. Only needed for cron expressions; rate(...) is worked out.', example: 'cost.requests=22/month', levels: [730 / 24, 730, 730 * 60] },
  ],
  [ENDPOINT]: [
    { name: 'requests', aliases: ['messages'], type: 'rate', doc: 'HTTP requests, or WebSocket messages in both directions.', example: 'cost.requests=2M/month', levels: [100 * K, 10 * M, B] },
    { name: 'connectionMinutes', type: 'rate', doc: 'WebSocket APIs: minutes clients stay connected, in total.', example: 'cost.connectionMinutes=500K/month', levels: [10 * K, M, 100 * M] },
  ],
};

/** Usage names of a kind: those of its definition in the catalog, or else the built-in ones. */
export function usageOf(kind: string, catalog?: Catalog): UsageSpec[] | undefined {
  return catalog?.kind(kind)?.cost?.usage ?? (Object.prototype.hasOwnProperty.call(COST_USAGE, kind) ? COST_USAGE[kind] : undefined);
}

/** Finds a usage name or alias for a kind, ignoring case. */
export function usageSpec(kind: string, name: string, catalog?: Catalog): UsageSpec | undefined {
  const n = name.toLowerCase();
  return (usageOf(kind, catalog) ?? []).find((s) => s.name.toLowerCase() === n || (s.aliases ?? []).some((a) => a.toLowerCase() === n));
}

const SCALE: Record<string, number> = { k: K, thousand: K, thousands: K, m: M, mn: M, million: M, millions: M, b: B, bn: B, billion: B, billions: B };
const PER_MONTH: Record<string, number> = {
  s: HOURS_PER_MONTH * 3600, sec: HOURS_PER_MONTH * 3600, second: HOURS_PER_MONTH * 3600,
  min: HOURS_PER_MONTH * 60, minute: HOURS_PER_MONTH * 60,
  h: HOURS_PER_MONTH, hr: HOURS_PER_MONTH, hour: HOURS_PER_MONTH,
  d: HOURS_PER_MONTH / 24, day: HOURS_PER_MONTH / 24,
  w: HOURS_PER_MONTH / 168, wk: HOURS_PER_MONTH / 168, week: HOURS_PER_MONTH / 168,
  mo: 1, month: 1,
  y: 1 / 12, yr: 1 / 12, year: 1 / 12,
};
/** Words that name a period by themselves. */
const PERIOD_WORDS: Record<string, string> = {
  rps: 'second', tps: 'second', qps: 'second', rpm: 'minute', tpm: 'minute', hourly: 'hour', daily: 'day', weekly: 'week', monthly: 'month', yearly: 'year', annually: 'year',
};
/** What a rate may count. Any other word is refused: a period or a scale that is not known must not be read as nothing. */
const COUNTED = [
  'request', 'message', 'event', 'invocation', 'execution', 'run', 'call', 'read', 'write', 'operation', 'item', 'record', 'object', 'file',
  'upload', 'download', 'put', 'get', 'publish', 'delivery', 'connection', 'user', 'order', 'time',
  'req', 'msg', 'op', 'exec', 'conn', 'txn', 'transaction', 'query', 'search', 'lookup', 'insert', 'update', 'delete', 'hit', 'view', 'page', 'visit',
  'click', 'session', 'job', 'task', 'notification', 'email', 'document', 'image', 'photo', 'video', 'row', 'customer', 'device', 'client', 'trigger',
];
const MILLISECONDS: Record<string, number> = { ms: 1, millisecond: 1, milliseconds: 1, s: 1000, sec: 1000, secs: 1000, second: 1000, seconds: 1000, m: 60000, min: 60000, mins: 60000, minute: 60000, minutes: 60000 };
const BYTES: Record<string, number> = { b: 1, byte: 1, bytes: 1, kb: 1024, kib: 1024, mb: 1024 ** 2, mib: 1024 ** 2, gb: 1024 ** 3, gib: 1024 ** 3, tb: 1024 ** 4, tib: 1024 ** 4, pb: 1024 ** 5, pib: 1024 ** 5 };

const NUMBER = '(\\d{1,3}(?:,\\d{3})+(?:\\.\\d+)?|\\d+(?:\\.\\d+)?|\\.\\d+)';

function number(text: string): number {
  return Number(text.replace(/,/g, ''));
}

export type Parsed = { value: number } | { error: string };

/** The counted words with their plurals, as part of a pattern. Longer words first, so that none stops at the start of another. */
function countedPattern(names: string[]): string {
  const all = [...COUNTED, ...names.flatMap((n) => [n, ...n.split(/(?=[A-Z])/)]).map((n) => n.toLowerCase()).filter((n) => /^[a-z]+$/.test(n))];
  const forms = all.flatMap((w) => [w, `${w}s`, `${w}es`, w.replace(/y$/, 'ies')]).filter((w) => !Object.prototype.hasOwnProperty.call(PERIOD_WORDS, w));
  return [...new Set(forms)].sort((a, b) => b.length - a.length || compareStrings(a, b)).join('|');
}

/**
 * Reads one usage value. Never throws; returns what was wrong instead.
 * `names` are more words for what a rate counts: the usage name and its aliases, so `cost.searches=200 searches/day` works.
 * A period or scale that is not known is an error, never left out: `100 rps` is 100 a second, not 100 a month.
 */
export function parseUsage(type: UsageType, raw: unknown, names: string[] = []): Parsed {
  const text = String(raw ?? '').trim().toLowerCase();
  if (text === '') return { error: 'is empty' };
  let value: number;
  if (type === 'rate') {
    const m = new RegExp(`^${NUMBER}\\s*(${Object.keys(SCALE).join('|')})?(?:\\s+(?:${countedPattern(names)}))?\\s*(?:(?:/|\\bper\\b|\\ba\\b|\\ban\\b)\\s*([a-z]+)|(${Object.keys(PERIOD_WORDS).join('|')}))?$`).exec(text);
    if (!m) return { error: "is not an amount such as '2M/month', '100/second' or '40000'" };
    const given = m[3] ?? (m[4] !== undefined ? PERIOD_WORDS[m[4]] : 'month');
    const period = PER_MONTH[given] ?? PER_MONTH[given.replace(/s$/, '')];
    if (period === undefined) return { error: `has a period '${given}' that is not second, minute, hour, day, week, month or year` };
    value = number(m[1]) * (m[2] ? SCALE[m[2]] : 1) * period;
  } else if (type === 'duration') {
    const m = new RegExp(`^${NUMBER}\\s*([a-z]+)?$`).exec(text);
    if (!m) return { error: "is not a length of time such as '120ms' or '1.5s'" };
    const unit = m[2] === undefined ? 1 : MILLISECONDS[m[2]];
    if (unit === undefined) return { error: `has a unit '${m[2]}' that is not ms, s or min` };
    value = number(m[1]) * unit;
  } else {
    const m = new RegExp(`^${NUMBER}\\s*([a-z]+)?$`).exec(text);
    if (!m) return { error: type === 'storage' ? "is not a size such as '50GB'" : "is not a size such as '4KB'" };
    const unit = m[2] === undefined ? (type === 'storage' ? BYTES['gb'] : 1) : BYTES[m[2]];
    if (unit === undefined) return { error: `has a unit '${m[2]}' that is not B, KB, MB, GB or TB` };
    value = number(m[1]) * unit;
    if (type === 'storage') value /= BYTES['gb'];
  }
  if (!Number.isFinite(value) || value < 0) return { error: 'is not a number that can be used' };
  return { value };
}
