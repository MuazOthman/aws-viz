import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { CommandContext } from '../cli/command.js';
import { liveCommands } from '../cli/commands/live.js';
import { defaultCatalog } from '../core/kinds/index.js';
import { LiveSnapshot, metricQueries, MetricQuery, TracePath } from '../core/live/index.js';
import { AwsCliError, CommandRunner } from '../node/aws.js';
import { getMetricData, getSpend, getTrace, LIVE_BATCH_SIZE, LIVE_POLICY, liveCacheFile, readLiveCache, resolvePhysicalIds, writeLiveCache } from '../node/live.js';
import { drawio, memoryProject } from '../testing.js';

// Nothing here calls AWS. The runner is a fake, and its JSON is shaped like the output of the AWS CLI.

const catalog = defaultCatalog();
const ACCOUNT = '111122223333';
const NESTED = `arn:aws:cloudformation:eu-west-1:${ACCOUNT}:stack/shop-Data-1ABCDEF/0a1b2c3d-0000-1111-2222-333344445555`;
const TRACE = '1-69b55040-0123456789abcdef01234567';
const START = new Date('2026-03-14T12:00:30.000Z');

const DIAGRAM = drawio({
  shapes: [
    { id: 'e', type: 'endpoint', label: 'GET /items' },
    { id: 'f', type: 'function', label: 'Get Items' },
    { id: 'w', type: 'function', label: 'Worker' },
    { id: 't', type: 'table', label: 'Items' },
    { id: 'q', type: 'queue', label: 'Jobs', props: { dlq: 'true' } },
    { id: 'u', type: 'bucket', label: 'Uploads' },
  ],
  edges: [
    { from: 'e', to: 'f' },
    { from: 'f', to: 't', label: 'read' },
    { from: 'f', to: 'q' },
    { from: 'q', to: 'w' },
    { from: 'w', to: 'u', label: 'write' },
  ],
});
const model = memoryProject({ 'app.drawio': DIAGRAM }).plan().model;
const index = (logicalId: string) => model.resources.findIndex((r) => r.logicalId === logicalId);

const stackResource = (logical: string, physical: string, type: string, stack = 'shop') => ({
  StackName: stack,
  StackId: `arn:aws:cloudformation:eu-west-1:${ACCOUNT}:stack/${stack}/1a2b`,
  LogicalResourceId: logical,
  PhysicalResourceId: physical,
  ResourceType: type,
  Timestamp: '2026-03-01T10:00:00.000000+00:00',
  ResourceStatus: 'CREATE_COMPLETE',
  DriftInformation: { StackResourceDriftStatus: 'NOT_CHECKED' },
});
const ROOT = [
  stackResource('GetItems', 'shop-GetItems-1A2B3C', 'AWS::Lambda::Function'),
  stackResource('GetItemsRole', 'shop-GetItemsRole-XYZ', 'AWS::IAM::Role'),
  stackResource('Worker', 'shop-Worker-4D5E6F', 'AWS::Lambda::Function'),
  stackResource('HttpApiResource', 'a1b2c3d4e5', 'AWS::ApiGatewayV2::Api'),
  stackResource('Jobs', `https://sqs.eu-west-1.amazonaws.com/${ACCOUNT}/shop-Jobs-AAAA`, 'AWS::SQS::Queue'),
  stackResource('JobsDLQ', `https://sqs.eu-west-1.amazonaws.com/${ACCOUNT}/shop-JobsDLQ-BBBB`, 'AWS::SQS::Queue'),
  stackResource('Uploads', 'shop-uploads-eeee', 'AWS::S3::Bucket'),
  stackResource('Data', NESTED, 'AWS::CloudFormation::Stack'),
];
const CHILD = [stackResource('Items', 'shop-Data-Items-7G8H9I', 'AWS::DynamoDB::Table', 'shop-Data-1ABCDEF')];

/** What CloudWatch has: query key → values. Metrics that are not listed come back without values, as they do for an idle resource. */
const DATA: Record<string, number[]> = {
  [`q${index('GetItems')}_invocations`]: [340],
  [`q${index('GetItems')}_errors`]: [12],
  [`q${index('GetItems')}_throttles`]: [0],
  [`q${index('GetItems')}_p99`]: [840.5],
  [`q${index('Jobs')}_depth`]: [3],
  [`q${index('Jobs')}_age`]: [45],
  [`q${index('Jobs')}_dlqdepth`]: [2],
  [`q${index('Items')}_read`]: [120],
  [`q${index('Items')}_write`]: [8],
  [`q${index('GETitems')}_count`]: [900],
  [`q${index('GETitems')}_servererrors`]: [0],
  [`q${index('GETitems')}_p99`]: [95],
};

interface Fake {
  run: CommandRunner;
  calls: string[][];
  of(service: string, operation?: string): string[][];
}

function fakeAws(options: { costGroups?: unknown[]; trace?: unknown; fail?: Record<string, string>; resources?: unknown[] } = {}): Fake {
  const calls: string[][] = [];
  const ok = (value: unknown) => ({ code: 0, stdout: JSON.stringify(value), stderr: '' });
  const arg = (args: string[], flag: string) => args[args.indexOf(flag) + 1];
  const run: CommandRunner = async (command, args) => {
    calls.push([command, ...args]);
    const key = `${args[0]} ${args[1]}`;
    if (options.fail?.[key] !== undefined) return { code: 254, stdout: '', stderr: `\n${options.fail[key]}\n` };
    switch (key) {
      case 'cloudformation describe-stack-resources':
        return ok({ StackResources: arg(args, '--stack-name') === NESTED ? CHILD : (options.resources ?? ROOT) });
      case 'cloudwatch get-metric-data': {
        const queries = JSON.parse(arg(args, '--metric-data-queries')) as Array<{ Id: string; MetricStat: { Metric: { MetricName: string } } }>;
        return ok({
          MetricDataResults: queries.map((q) => ({ Id: q.Id, Label: q.MetricStat.Metric.MetricName, Timestamps: (DATA[q.Id] ?? []).map(() => '2026-03-14T11:45:00+00:00'), Values: DATA[q.Id] ?? [], StatusCode: 'Complete' })),
          Messages: [],
        });
      }
      case 'ce get-cost-and-usage':
        return ok({ ResultsByTime: [{ TimePeriod: { Start: '2026-03-01', End: '2026-03-15' }, Total: {}, Groups: options.costGroups ?? [], Estimated: true }], DimensionValueAttributes: [] });
      case 'xray batch-get-traces':
        return ok(options.trace ?? { Traces: [], UnprocessedTraceIds: [] });
      default:
        return { code: 2, stdout: '', stderr: `unexpected call: aws ${args.join(' ')}` };
    }
  };
  return { run, calls, of: (service, operation) => calls.filter((c) => c[1] === service && (operation === undefined || c[2] === operation)) };
}

describe('the node layer, through a fake runner', () => {
  test('physical IDs: one call per stack, nested stacks followed, the parent first', async () => {
    const aws = fakeAws();
    const physical = await resolvePhysicalIds('shop', { run: aws.run, region: 'eu-west-1', profile: 'dev' });
    expect(aws.calls).toEqual([
      ['aws', 'cloudformation', 'describe-stack-resources', '--stack-name', 'shop', '--region', 'eu-west-1', '--profile', 'dev', '--output', 'json'],
      ['aws', 'cloudformation', 'describe-stack-resources', '--stack-name', NESTED, '--region', 'eu-west-1', '--profile', 'dev', '--output', 'json'],
    ]);
    expect(physical.ids).toMatchObject({ GetItems: 'shop-GetItems-1A2B3C', Items: 'shop-Data-Items-7G8H9I', HttpApiResource: 'a1b2c3d4e5' });
    // The nested stack itself is not a resource to measure.
    expect(physical.ids['Data']).toBeUndefined();
    expect(physical.notes).toEqual([]);
  });

  test('a stack at the limit of the API is said to be', async () => {
    const many = Array.from({ length: 100 }, (_, i) => stackResource(`R${i}`, `r-${i}`, 'AWS::SNS::Topic'));
    const physical = await resolvePhysicalIds('shop', { run: fakeAws({ resources: many }).run });
    expect(physical.notes).toEqual(['The stack shop has 100 resources or more, and CloudFormation lists only the first 100 this way. Shapes beyond that have no numbers.']);
  });

  test('bad names never reach the command line; a failing call is explained', async () => {
    const aws = fakeAws({ fail: { 'cloudformation describe-stack-resources': 'An error occurred (AccessDenied) when calling the DescribeStackResources operation: not authorized' } });
    await expect(resolvePhysicalIds('shop; rm -rf /', { run: aws.run })).rejects.toThrow("is not a stack name");
    await expect(resolvePhysicalIds('shop', { run: aws.run, profile: 'a b' })).rejects.toThrow("can't be used for --profile");
    await expect(getTrace('1-xyz', { run: aws.run })).rejects.toThrow('is not an X-Ray trace ID');
    expect(aws.calls).toEqual([]);
    const denied = await resolvePhysicalIds('shop', { run: aws.run }).catch((e: unknown) => e);
    expect(denied).toBeInstanceOf(AwsCliError);
    expect((denied as AwsCliError).message).toContain('aws cloudformation describe-stack-resources failed');
    expect((denied as AwsCliError).hint).toContain("'aws-viz live --print-policy'");
    const missing = await resolvePhysicalIds('shop', { run: async () => ({ code: 127, stdout: '', stderr: '' }) }).catch((e: unknown) => e);
    expect((missing as AwsCliError).message).toBe('The AWS CLI is not installed, or not on the PATH.');
  });

  test('metrics: batches within the limits, one window, every query answered', async () => {
    const aws = fakeAws();
    const template = metricQueries(model, catalog, { GetItems: 'fn' }, { minutes: 15 })[0];
    const queries: MetricQuery[] = Array.from({ length: 2 * LIVE_BATCH_SIZE + 20 }, (_, i) => ({ ...template, id: `q${i}_errors` }));
    const data = await getMetricData(queries, { run: aws.run, region: 'eu-west-1', now: () => START });
    expect(data.calls).toBe(3);
    const sent = aws.of('cloudwatch', 'get-metric-data');
    expect(sent.map((c) => (JSON.parse(c[c.indexOf('--metric-data-queries') + 1]) as unknown[]).length)).toEqual([50, 50, 20]);
    // 12:00:30 is cut to the minute; 15 minutes back from there.
    for (const c of sent) expect(c.slice(c.indexOf('--start-time'), c.indexOf('--start-time') + 4)).toEqual(['--start-time', '2026-03-14T11:45:00Z', '--end-time', '2026-03-14T12:00:00Z']);
    expect(data.results).toHaveLength(120);
    expect(data.results.every((r) => r.fetchedAt === '2026-03-14T12:00:30.000Z')).toBe(true);
    // No queries, no call.
    expect((await getMetricData([], { run: aws.run })).calls).toBe(0);
    expect(aws.of('cloudwatch')).toHaveLength(3);
  });

  test('spend: one request to Cost Explorer in us-east-1, whatever the region of the stack', async () => {
    const aws = fakeAws({ costGroups: [{ Keys: ['aws:cloudformation:logical-id$GetItems'], Metrics: { UnblendedCost: { Amount: '1.5', Unit: 'USD' } } }] });
    const spend = await getSpend(`arn:aws:cloudformation:eu-west-1:${ACCOUNT}:stack/shop/1a2b`, { run: aws.run, region: 'eu-west-1', now: () => START });
    expect(aws.calls).toEqual([
      ['aws', 'ce', 'get-cost-and-usage', '--time-period', 'Start=2026-03-01,End=2026-03-15', '--granularity', 'MONTHLY', '--metrics', 'UnblendedCost', '--group-by', 'Type=TAG,Key=aws:cloudformation:logical-id', '--filter', '{"Tags":{"Key":"aws:cloudformation:stack-name","Values":["shop"]}}', '--region', 'us-east-1', '--output', 'json'],
    ]);
    expect(spend).toMatchObject({ status: 'ok', byLogicalId: { GetItems: 1.5 }, total: 1.5 });
  });

  test('the cache keeps an answer for a short time, in a file whose name says nothing', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-live-cache-'));
    try {
      const file = liveCacheFile('shop', { minutes: 15 }, dir);
      expect(path.basename(file)).toMatch(/^[0-9a-f]{32}\.json$/);
      expect(liveCacheFile('shop', { minutes: 30 }, dir)).not.toBe(file);
      expect(liveCacheFile('other', { minutes: 15 }, dir)).not.toBe(file);
      expect(readLiveCache(file, START)).toBeUndefined();
      writeLiveCache(file, { fetchedAt: START.toISOString(), physicalIds: { A: 'a' }, notes: [], results: [] });
      expect(readLiveCache(file, new Date(START.getTime() + 59_000))?.physicalIds).toEqual({ A: 'a' });
      expect(readLiveCache(file, new Date(START.getTime() + 60_000))).toBeUndefined();
      expect(readLiveCache(file, new Date(START.getTime() + 20_000), 10)).toBeUndefined();
      // A clock that went back, and a damaged file, are a miss.
      expect(readLiveCache(file, new Date(START.getTime() - 1000))).toBeUndefined();
      fs.writeFileSync(file, '{not json');
      expect(readLiveCache(file, START)).toBeUndefined();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('the policy is exactly the four read-only actions', () => {
    expect(LIVE_POLICY.Statement.flatMap((s) => [...s.Action])).toEqual(['cloudformation:DescribeStackResources', 'cloudwatch:GetMetricData', 'ce:GetCostAndUsage', 'xray:BatchGetTraces']);
    expect(LIVE_POLICY.Statement.every((s) => s.Effect === 'Allow')).toBe(true);
  });
});

describe('aws-viz live', () => {
  let dir: string;
  let cacheDir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-live-'));
    cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-live-cache-'));
    fs.writeFileSync(path.join(dir, 'app.drawio'), DIAGRAM);
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(cacheDir, { recursive: true, force: true });
  });

  interface Invoke {
    aws?: Fake;
    answer?: boolean;
    now?: () => Date;
    maxCycles?: number;
    sleeps?: number[];
  }
  const invoke = async (flags: CommandContext['flags'], options: Invoke = {}) => {
    let out = '';
    let err = '';
    const questions: string[] = [];
    const ctx: CommandContext = {
      cwd: dir,
      args: [],
      flags,
      out: (t) => (out += t),
      err: (t) => (err += t),
      color: false,
      confirm: async (q) => {
        questions.push(q);
        return options.answer ?? false;
      },
      interactive: options.answer !== undefined,
      env: {},
    };
    const run: CommandRunner = options.aws?.run ?? (async () => { throw new Error('AWS was called'); });
    const code = await liveCommands({
      run,
      now: options.now ?? (() => START),
      cacheDir,
      sleep: async (ms) => {
        options.sleeps?.push(ms);
      },
      ...(options.maxCycles !== undefined ? { maxCycles: options.maxCycles } : {}),
    })[0].run(ctx);
    return { code, out, err, questions };
  };
  const page = () => fs.readFileSync(path.join(dir, 'live.html'), 'utf-8');

  test('says what it will ask and that it is charged, asks, then writes the page', async () => {
    const aws = fakeAws();
    const r = await invoke({ stack: 'shop', region: 'eu-west-1' }, { aws, answer: true });
    expect(r.code).toBe(0);
    // Two functions (4 each), an API (4), a table (4), a queue with a dead-letter queue (3): 19. The bucket has none.
    expect(r.out).toContain('It asks CloudWatch for up to 19 metrics (GetMetricData), for the last 15 minutes. CloudWatch makes a small per-metric charge; see CloudWatch pricing.');
    expect(r.out).toContain("This reads stack 'shop' with your own AWS CLI, read-only. Nothing is sent anywhere else.");
    expect(r.out).toContain('Results are kept for 60 seconds');
    expect(r.questions).toEqual(['Go on?']);
    // Two stacks described, one request for all 19 metrics, and nothing else.
    expect(aws.calls.map((c) => `${c[1]} ${c[2]}`)).toEqual(['cloudformation describe-stack-resources', 'cloudformation describe-stack-resources', 'cloudwatch get-metric-data']);
    expect((JSON.parse(aws.of('cloudwatch')[0][4]) as unknown[]).length).toBe(19);
    expect(r.out).toMatch(/warning {2}Get Items {2,}12 errors · p99 841 ms {2}\(0 s old\)/);
    expect(r.out).toMatch(/error {4}Jobs {2,}3 waiting · oldest 45 s · 2 in DLQ/);
    expect(r.out).toContain('2 messages in the dead-letter queue.');
    // Worker is deployed and idle: CloudWatch has no data, and that is not "ok".
    expect(r.out).toMatch(/unknown {2}Worker {2,}no data/);
    expect(r.out).toContain('Wrote live.html. Open it in a browser.');
    const html = page();
    expect(html).toContain('<title>aws-viz live: shop</title>');
    expect(html).toContain('! 12 errors · p99 841 ms');
    expect(html).not.toMatch(/<script/i);
  });

  test('refusing makes no AWS call and writes nothing', async () => {
    const aws = fakeAws();
    const refused = await invoke({ stack: 'shop', spend: true, trace: TRACE }, { aws, answer: false });
    expect(refused.code).toBe(2);
    expect(refused.questions).toEqual(['Go on?']);
    expect(refused.err).toBe('Nothing was asked of AWS.\n');
    // Without a terminal and without --yes it is not even asked.
    const silent = await invoke({ stack: 'shop' }, { aws });
    expect(silent.code).toBe(2);
    expect(silent.questions).toEqual([]);
    expect(silent.err).toBe('Nothing was asked of AWS. Pass --yes to go on without being asked.\n');
    expect(aws.calls).toEqual([]);
    expect(fs.existsSync(path.join(dir, 'live.html'))).toBe(false);
    expect(fs.readdirSync(cacheDir)).toEqual([]);
  });

  test('--json prints the snapshot; missing metrics are unknown; the nested table has numbers', async () => {
    const aws = fakeAws();
    const r = await invoke({ stack: 'shop', json: true, yes: true, minutes: '30' }, { aws });
    expect(r.code).toBe(0);
    expect(r.questions).toEqual([]);
    // With --json the notice goes to the error stream, so that the output is only JSON.
    expect(r.err).toContain('It asks CloudWatch for up to 19 metrics');
    const snapshot = JSON.parse(r.out) as LiveSnapshot;
    expect(snapshot).toMatchObject({ stack: 'shop', now: '2026-03-14T12:00:30.000Z', minutes: 30 });
    const health = Object.fromEntries(snapshot.resources.map((x) => [x.logicalId, x.health]));
    expect(health).toEqual({ GETitems: 'ok', GetItems: 'warning', Items: 'ok', Jobs: 'error', Uploads: 'unknown', Worker: 'unknown' });
    expect(snapshot.resources.find((x) => x.logicalId === 'Items')!.headline).toBe('120 RCU · 8 WCU');
    expect(snapshot.resources.find((x) => x.logicalId === 'Worker')!.metrics.every((m) => m.value === undefined)).toBe(true);
    expect(aws.of('cloudwatch')[0]).toEqual(expect.arrayContaining(['--start-time', '2026-03-14T11:30:00Z', '--end-time', '2026-03-14T12:00:00Z']));
    // No page unless one is named.
    expect(fs.existsSync(path.join(dir, 'live.html'))).toBe(false);
  });

  test('the second run within a minute asks AWS nothing, does not ask the user, and shows the age', async () => {
    const aws = fakeAws();
    await invoke({ stack: 'shop', yes: true }, { aws });
    expect(aws.calls).toHaveLength(3);
    // 40 seconds later, and without --yes: nothing is charged, so nothing is asked.
    const again = await invoke({ stack: 'shop' }, { aws, now: () => new Date(START.getTime() + 40_000) });
    expect(again.code).toBe(0);
    expect(aws.calls).toHaveLength(3);
    expect(again.questions).toEqual([]);
    expect(again.out).not.toContain('It asks CloudWatch');
    expect(again.out).toContain('These are the results read 40 s ago; AWS was not asked again. Pass --no-cache to ask now.');
    expect(again.out).toMatch(/Get Items {2,}12 errors · p99 841 ms {2}\(40 s old\)/);
    expect(page()).toContain('40 s old');
    // After a minute, or with --no-cache, or for another question, AWS is asked again.
    await invoke({ stack: 'shop', yes: true }, { aws, now: () => new Date(START.getTime() + 61_000) });
    expect(aws.calls).toHaveLength(6);
    await invoke({ stack: 'shop', yes: true, 'no-cache': true }, { aws, now: () => new Date(START.getTime() + 62_000) });
    expect(aws.calls).toHaveLength(9);
    await invoke({ stack: 'shop', yes: true, minutes: '5' }, { aws, now: () => new Date(START.getTime() + 63_000) });
    expect(aws.calls).toHaveLength(12);
  });

  test('--spend: says what it needs and that it is charged; amounts on shapes', async () => {
    const group = (id: string, amount: string) => ({ Keys: [`aws:cloudformation:logical-id$${id}`], Metrics: { UnblendedCost: { Amount: amount, Unit: 'USD' } } });
    const aws = fakeAws({ costGroups: [group('GetItems', '1.2345'), group('Items', '0.5'), group('GetItemsLogGroup', '0.07')] });
    const r = await invoke({ stack: 'shop', spend: true, yes: true, json: true, out: 'spend.html' }, { aws });
    expect(r.err).toContain('It makes 1 request to Cost Explorer (GetCostAndUsage).');
    expect(r.err).toContain('to be activated in the Billing console');
    expect(r.err).toContain('each request to its API is charged');
    expect(r.err).toContain('about a day behind');
    expect(aws.of('ce')).toHaveLength(1);
    const snapshot = JSON.parse(r.out) as LiveSnapshot;
    expect(snapshot.resources.find((x) => x.logicalId === 'GetItems')!.spend).toEqual({ amount: 1.2345, currency: 'USD' });
    expect(snapshot.spend).toMatchObject({ status: 'ok', notInDiagram: { GetItemsLogGroup: 0.07 } });
    expect(fs.readFileSync(path.join(dir, 'spend.html'), 'utf-8')).toContain('<h2>Spend this month</h2>');
  });

  test('--spend with the cost allocation tags inactive: says so, shows no zeros', async () => {
    const aws = fakeAws({ costGroups: [] });
    const r = await invoke({ stack: 'shop', spend: true, yes: true }, { aws });
    expect(r.code).toBe(0);
    expect(r.out).toContain('Cost Explorer has no spend with the tag');
    expect(r.out).toContain('are not activated in the Billing console');
    expect(r.out).not.toContain('this month\n  ');
    expect(r.out).not.toContain('Total with these tags');
    expect(page()).not.toContain('$0');
  });

  test('--trace: the path of one request, and what is not in the diagram', async () => {
    const T0 = 1773489600;
    const doc = (d: Record<string, unknown>) => ({ Id: String(d['id']), Document: JSON.stringify(d) });
    const trace = {
      Traces: [
        {
          Id: TRACE,
          Duration: 0.3,
          Segments: [
            doc({ id: 'a', name: 'a1b2c3d4e5/$default', origin: 'AWS::ApiGateway::Stage', start_time: T0, end_time: T0 + 0.3, aws: { api_gateway: { api_id: 'a1b2c3d4e5' } } }),
            doc({ id: 'b', name: 'shop-GetItems-1A2B3C', origin: 'AWS::Lambda::Function', start_time: T0 + 0.01, end_time: T0 + 0.29, subsegments: [
              { id: 'c', name: 'DynamoDB', namespace: 'aws', start_time: T0 + 0.05, end_time: T0 + 0.1, aws: { operation: 'Query', table_name: 'shop-Data-Items-7G8H9I' } },
              { id: 'd', name: 'SNS', namespace: 'aws', start_time: T0 + 0.15, end_time: T0 + 0.2, error: true, aws: { operation: 'Publish', topic_arn: 'arn:aws:sns:eu-west-1:111122223333:elsewhere' } },
            ] }),
          ],
        },
      ],
      UnprocessedTraceIds: [],
    };
    const aws = fakeAws({ trace });
    const r = await invoke({ stack: 'shop', trace: TRACE, yes: true }, { aws });
    expect(r.out).toContain('It makes 1 request to X-Ray (BatchGetTraces).');
    expect(aws.of('xray')).toEqual([['aws', 'xray', 'batch-get-traces', '--trace-ids', TRACE, '--output', 'json']]);
    expect(r.out).toContain(`Trace ${TRACE}, 300 ms in all:\n  1. GETitems  +0 ms, took 300 ms\n  2. GetItems  +10 ms, took 280 ms\n  3. Items (Query)  +50 ms, took 50 ms\nNot in the diagram:\n  - SNS (Publish)  +150 ms, took 50 ms  [error]\n`);
    const html = page();
    expect(html).toContain('#3 · 50 ms');
    expect(html).toContain('<h2>Not in the diagram</h2>');

    // With --json the path is part of the output. A trace without segments says what is needed.
    const empty = await invoke({ stack: 'shop', trace: TRACE, yes: true, json: true, 'no-cache': true }, { aws: fakeAws() });
    const path2 = (JSON.parse(empty.out) as { trace: TracePath }).trace;
    expect(path2.found).toBe(false);
    expect(path2.message).toContain('Tracing must be on');
  });

  test('--watch reads again and rewrites the page (one cycle here)', async () => {
    const aws = fakeAws();
    const sleeps: number[] = [];
    const one = await invoke({ stack: 'shop', watch: '30', yes: true }, { aws, maxCycles: 1, sleeps });
    expect(one.code).toBe(0);
    expect(one.out).toContain('With --watch it does this again every 30 seconds until you stop it (Ctrl+C), and each time is charged.');
    expect(one.out).toContain('Wrote live.html. It reloads itself every 30 seconds.');
    expect(page()).toContain('<meta http-equiv="refresh" content="30" />');
    expect(aws.of('cloudwatch')).toHaveLength(1);
    expect(sleeps).toEqual([]);

    // Two cycles, 30 seconds apart: the second one asks AWS again, because the first answer is 30 s old by then.
    let t = START.getTime() + 120_000;
    const invokeTwice = liveCommands({ run: aws.run, now: () => new Date(t), cacheDir, maxCycles: 2, sleep: async (ms) => { sleeps.push(ms); t += ms; } })[0];
    let out = '';
    const code = await invokeTwice.run({ cwd: dir, args: [], flags: { stack: 'shop', watch: '30', yes: true }, out: (x) => (out += x), err: () => undefined, color: false, confirm: async () => false, interactive: false, env: {} });
    expect(code).toBe(0);
    expect(sleeps).toEqual([30_000]);
    expect(aws.of('cloudwatch')).toHaveLength(3);
    expect(out.match(/Wrote live\.html/g)).toHaveLength(2);
    // Even when a result is fresh, --watch asks before it starts: it will be charged again and again.
    const asked = await invoke({ stack: 'shop', watch: '30' }, { aws, answer: false, now: () => new Date(t) });
    expect(asked.questions).toEqual(['Go on?']);
    expect(asked.code).toBe(2);
  });

  test('wrong arguments are explained before anything else happens; AWS errors are reported', async () => {
    expect((await invoke({})).err).toBe('Name the deployed stack to read: aws-viz live --stack <name>\n');
    expect((await invoke({ stack: 'shop', minutes: '0' })).err).toContain('--minutes takes a whole number from 1 to 1440.');
    expect((await invoke({ stack: 'shop', watch: '2' })).err).toContain('--watch takes a number of seconds, at least 10.');
    expect((await invoke({ stack: 'shop', trace: 'abc' })).err).toContain("'abc' is not an X-Ray trace ID.");
    const policy = await invoke({ 'print-policy': true });
    expect(JSON.parse(policy.out)).toEqual(LIVE_POLICY);
    const denied = await invoke({ stack: 'shop', yes: true }, { aws: fakeAws({ fail: { 'cloudwatch get-metric-data': 'An error occurred (AccessDenied) when calling the GetMetricData operation: not authorized' } }) });
    expect(denied.code).toBe(1);
    expect(denied.err).toContain('aws cloudwatch get-metric-data failed');
    expect(denied.err).toContain("'aws-viz live --print-policy'");
    const notDeployed = await invoke({ stack: 'shop', yes: true, 'no-cache': true }, { aws: fakeAws({ resources: [ROOT[0]] }) });
    expect(notDeployed.out).toContain('Not found in the stack under their logical ID, so without numbers: Items, Jobs, Uploads, Worker.');
  });
});
