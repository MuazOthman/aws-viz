import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { batchQueries, metricDataQueries, MetricQuery, MetricResult, readSpend, spendArguments, TRACE_ID } from '../core/live/index.js';
import type { LiveSpend } from '../core/live/index.js';
import { isPlainObject, sha256 } from '../core/util.js';
import { AwsCliError, awsCli, AwsOptions } from './aws.js';

/**
 * What `aws-viz live` asks of AWS. As everywhere in aws-viz, it runs the AWS CLI the user already has,
 * with the user's own profile: aws-viz never reads, stores or passes on credentials. Every call here only reads.
 */

/** The exact permissions `aws-viz live` needs. All are read-only. The last two are for --spend and --trace. */
export const LIVE_POLICY = {
  Version: '2012-10-17',
  Statement: [
    { Sid: 'AwsVizLive', Effect: 'Allow', Action: ['cloudformation:DescribeStackResources', 'cloudwatch:GetMetricData'], Resource: '*' },
    { Sid: 'AwsVizLiveSpend', Effect: 'Allow', Action: ['ce:GetCostAndUsage'], Resource: '*' },
    { Sid: 'AwsVizLiveTrace', Effect: 'Allow', Action: ['xray:BatchGetTraces'], Resource: '*' },
  ],
} as const;

/** How long results are kept on disk, so that running the command again soon costs nothing. */
export const LIVE_CACHE_SECONDS = 60;

/**
 * Queries per `get-metric-data` call. The API takes 500; a command line does not: the queries travel as
 * one argument, and Windows limits a whole command line to about 32,000 characters.
 */
export const LIVE_BATCH_SIZE = 50;

/** DescribeStackResources returns at most this many resources of a stack. */
export const DESCRIBE_STACK_RESOURCES_LIMIT = 100;

const STACK_NAME = /^(?:[A-Za-z][A-Za-z0-9-]{0,127}|arn:[a-z-]+:cloudformation:[a-z0-9-]+:\d{12}:stack\/[A-Za-z][A-Za-z0-9-]{0,127}\/[A-Za-z0-9-]+)$/;
const PLAIN = /^[A-Za-z0-9_.-]+$/;

export interface LiveAwsOptions extends AwsOptions {
  /** The time, for the window of the metrics and the age of cached results. Replaced in tests. */
  now?: () => Date;
}

function checkStack(stack: string): void {
  if (!STACK_NAME.test(stack)) throw new AwsCliError(`'${stack}' is not a stack name.`, 'A stack name starts with a letter and has letters, digits and hyphens. A stack ARN also works.');
}

/** `shop` for both `shop` and the ARN of the stack. */
export function stackNameOf(stack: string): string {
  return stack.startsWith('arn:') ? (stack.split('/')[1] ?? stack) : stack;
}

/** Runs one read-only AWS CLI command and returns its JSON. */
async function aws(options: AwsOptions, service: string, args: string[], region: string | undefined = options.region): Promise<unknown> {
  const run = options.run ?? awsCli;
  const extra: string[] = [];
  for (const [flag, value] of [['--region', region], ['--profile', options.profile]] as const) {
    if (value === undefined) continue;
    if (!PLAIN.test(value)) throw new AwsCliError(`'${value}' can't be used for ${flag}.`);
    extra.push(flag, value);
  }
  const result = await run('aws', [service, ...args, ...extra, '--output', 'json']);
  if (result.code === 127) throw new AwsCliError('The AWS CLI is not installed, or not on the PATH.', "aws-viz uses your own AWS CLI and profile. Install it, then run 'aws sts get-caller-identity' to check that it is signed in.", result.stderr);
  if (result.code !== 0) {
    const message = result.stderr.trim().split('\n').filter(Boolean).pop() ?? `exit code ${result.code}`;
    const denied = /AccessDenied|not authorized/i.test(result.stderr);
    throw new AwsCliError(`aws ${service} ${args[0]} failed: ${message}`, denied ? "Your AWS identity lacks a permission. 'aws-viz live --print-policy' prints the read-only policy aws-viz needs." : undefined, result.stderr);
  }
  if (result.stdout.trim() === '') return {};
  try {
    return JSON.parse(result.stdout) as unknown;
  } catch {
    throw new AwsCliError(`aws ${service} ${args[0]} did not return JSON.`);
  }
}

export interface PhysicalIds {
  /** Logical ID → physical ID, for the stack and the stacks nested in it. */
  ids: Record<string, string>;
  /** Names of the stack and of every stack nested in it. */
  stacks: string[];
  /** Things the user should know: a stack at the limit of the API, a nested stack that could not be read. */
  notes: string[];
}

/**
 * The physical ID of every resource of a stack, with nested stacks followed.
 * When a logical ID appears in several stacks, the one nearest the top wins.
 */
export async function resolvePhysicalIds(stack: string, options: AwsOptions = {}): Promise<PhysicalIds> {
  checkStack(stack);
  const out: PhysicalIds = { ids: {}, stacks: [stackNameOf(stack)], notes: [] };
  const seen = new Set<string>();
  let level = [stack];
  for (let depth = 0; depth < 5 && level.length > 0; depth++) {
    const next: string[] = [];
    for (const name of level) {
      if (seen.has(name)) continue;
      seen.add(name);
      let answer: unknown;
      try {
        answer = await aws(options, 'cloudformation', ['describe-stack-resources', '--stack-name', name]);
      } catch (e) {
        if (depth === 0 || !(e instanceof AwsCliError)) throw e;
        out.notes.push(`The nested stack ${stackNameOf(name)} could not be read (${e.message}), so its resources have no numbers.`);
        continue;
      }
      const resources = isPlainObject(answer) && Array.isArray(answer['StackResources']) ? answer['StackResources'].filter(isPlainObject) : [];
      if (resources.length >= DESCRIBE_STACK_RESOURCES_LIMIT) {
        out.notes.push(`The stack ${stackNameOf(name)} has ${DESCRIBE_STACK_RESOURCES_LIMIT} resources or more, and CloudFormation lists only the first ${DESCRIBE_STACK_RESOURCES_LIMIT} this way. Shapes beyond that have no numbers.`);
      }
      for (const r of resources) {
        const logical = r['LogicalResourceId'];
        const physical = r['PhysicalResourceId'];
        if (typeof logical !== 'string' || typeof physical !== 'string' || physical === '') continue;
        if (r['ResourceType'] === 'AWS::CloudFormation::Stack') {
          // The physical ID of a nested stack is its ARN.
          if (!STACK_NAME.test(physical)) continue;
          next.push(physical);
          if (!out.stacks.includes(stackNameOf(physical))) out.stacks.push(stackNameOf(physical));
          continue;
        }
        if (!Object.prototype.hasOwnProperty.call(out.ids, logical)) out.ids[logical] = physical;
      }
    }
    level = next;
  }
  return out;
}

function isoMinute(date: Date): string {
  return new Date(Math.floor(date.getTime() / 60000) * 60000).toISOString().replace('.000Z', 'Z');
}

/**
 * Reads the metrics from CloudWatch, in as few `get-metric-data` calls as the command line allows.
 * CloudWatch charges per metric requested, so the caller asks the user first.
 */
export async function getMetricData(queries: MetricQuery[], options: LiveAwsOptions = {}): Promise<{ results: MetricResult[]; calls: number; fetchedAt: string }> {
  const now = (options.now ?? (() => new Date()))();
  const fetchedAt = now.toISOString();
  const results: MetricResult[] = [];
  if (queries.length === 0) return { results, calls: 0, fetchedAt };
  const seconds = queries[0].period;
  const end = Math.floor(now.getTime() / 60000) * 60000;
  const start = end - seconds * 1000;
  let calls = 0;
  for (const batch of batchQueries(queries, LIVE_BATCH_SIZE)) {
    calls++;
    const answer = await aws(options, 'cloudwatch', ['get-metric-data', '--metric-data-queries', JSON.stringify(metricDataQueries(batch)), '--start-time', isoMinute(new Date(start)), '--end-time', isoMinute(new Date(end)), '--scan-by', 'TimestampAscending']);
    const returned = new Map<string, Record<string, unknown>>();
    for (const r of isPlainObject(answer) && Array.isArray(answer['MetricDataResults']) ? answer['MetricDataResults'] : []) if (isPlainObject(r) && typeof r['Id'] === 'string') returned.set(r['Id'], r);
    for (const q of batch) {
      const r = returned.get(q.id);
      const values = r && Array.isArray(r['Values']) ? r['Values'].filter((v): v is number => typeof v === 'number' && Number.isFinite(v)) : [];
      const result: MetricResult = { id: q.id, values, fetchedAt };
      if (r && Array.isArray(r['Timestamps'])) result.timestamps = r['Timestamps'].map(String);
      if (r && typeof r['StatusCode'] === 'string') result.status = r['StatusCode'];
      results.push(result);
    }
  }
  return { results, calls, fetchedAt };
}

/**
 * Spend of the stack this month by logical ID, from Cost Explorer. One request, which AWS charges for.
 * The tag with the stack's name holds the name of the nested stack on what a nested stack creates, so
 * `nested` takes those names: `resolvePhysicalIds` gives them.
 * Cost Explorer has one endpoint, in us-east-1, whatever region the stack is in.
 */
export async function getSpend(stack: string, options: LiveAwsOptions = {}, nested: string[] = []): Promise<Omit<LiveSpend, 'notInDiagram' | 'ageSeconds'>> {
  checkStack(stack);
  const now = (options.now ?? (() => new Date()))().toISOString();
  const answer = await aws(options, 'ce', spendArguments([...new Set([stackNameOf(stack), ...nested])], now), 'us-east-1');
  return readSpend(answer, { now, fetchedAt: now });
}

/** The segments of one trace, as `aws xray batch-get-traces` returns them. */
export async function getTrace(traceId: string, options: AwsOptions = {}): Promise<unknown> {
  if (!TRACE_ID.test(traceId)) throw new AwsCliError(`'${traceId}' is not an X-Ray trace ID.`, 'A trace ID looks like 1-5759e988-bd862e3fe1be46a994272793. It is in the X-Amzn-Trace-Id header of the response, after "Root=".');
  return aws(options, 'xray', ['batch-get-traces', '--trace-ids', traceId]);
}

// ---------------------------------------------------------------------------------------------
// A short-lived cache, so that running the command again within a minute costs nothing

export interface LiveCacheEntry {
  /** ISO time the data was read from AWS. */
  fetchedAt: string;
  physicalIds: Record<string, string>;
  notes: string[];
  results: MetricResult[];
  spend?: Omit<LiveSpend, 'notInDiagram' | 'ageSeconds'>;
  trace?: unknown;
}

/** A folder of the user, not the shared temp folder: there, someone else could make it first and choose what is read. */
export function liveCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  const given = process.platform === 'win32' ? env['LOCALAPPDATA'] : env['XDG_CACHE_HOME'];
  // The XDG specification says to ignore a path that is not absolute.
  return path.join(given && path.isAbsolute(given) ? given : path.join(os.homedir(), '.cache'), 'aws-viz', 'live');
}

/** Settings from the environment that decide which account and region the AWS CLI asks. */
const AWS_TARGET_VARIABLES = [
  'AWS_PROFILE', 'AWS_DEFAULT_PROFILE', 'AWS_REGION', 'AWS_DEFAULT_REGION', 'AWS_CONFIG_FILE', 'AWS_SHARED_CREDENTIALS_FILE',
  'AWS_ACCESS_KEY_ID', 'AWS_ROLE_ARN', 'AWS_WEB_IDENTITY_TOKEN_FILE', 'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI', 'AWS_CONTAINER_CREDENTIALS_FULL_URI',
  'AWS_ENDPOINT_URL', 'AWS_ENDPOINT_URL_CLOUDFORMATION', 'AWS_ENDPOINT_URL_CLOUDWATCH',
];

/** Says which account and region the environment points at, as a hash. Part of what a cached answer is kept under. */
export function awsTarget(env: NodeJS.ProcessEnv): string {
  return sha256(JSON.stringify(AWS_TARGET_VARIABLES.map((name) => env[name] ?? '')));
}

/** The file for one stack and one set of questions. The name says nothing about either. */
export function liveCacheFile(stack: string, question: unknown, dir: string = liveCacheDir()): string {
  return path.join(dir, `${sha256(JSON.stringify([stack, question])).slice(0, 32)}.json`);
}

/** The cached answer, if there is one that is younger than `maxAgeSeconds`. */
export function readLiveCache(file: string, now: Date, maxAgeSeconds: number = LIVE_CACHE_SECONDS): LiveCacheEntry | undefined {
  try {
    const entry = JSON.parse(fs.readFileSync(file, 'utf-8')) as unknown;
    if (!isPlainObject(entry) || typeof entry['fetchedAt'] !== 'string' || !isPlainObject(entry['physicalIds']) || !Array.isArray(entry['results'])) return undefined;
    const age = (now.getTime() - Date.parse(entry['fetchedAt'])) / 1000;
    if (!Number.isFinite(age) || age < 0 || age >= maxAgeSeconds) return undefined;
    return entry as unknown as LiveCacheEntry;
  } catch {
    return undefined;
  }
}

/** Saves an answer for the next run. Failing to save is not an error: the next run asks AWS again. */
export function writeLiveCache(file: string, entry: LiveCacheEntry): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    // A new file under another name first: that never follows a link, and nobody reads half an answer.
    const temp = `${file}.${process.pid}.tmp`;
    fs.rmSync(temp, { force: true });
    fs.writeFileSync(temp, JSON.stringify(entry), { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, file);
  } catch {
    // The cache only saves calls.
  }
}
