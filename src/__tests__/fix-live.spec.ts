import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { CommandContext } from '../cli/command.js';
import { liveCommands } from '../cli/commands/live.js';
import { defaultCatalog } from '../core/kinds/index.js';
import { estimateMetricCount, LiveSnapshot, metricQueries, summarise } from '../core/live/index.js';
import { emitAlarms } from '../core/ops/alarms.js';
import type { CommandRunner } from '../node/aws.js';
import { awsTarget, resolvePhysicalIds } from '../node/live.js';
import { drawio, memoryProject, TestEdge, TestShape } from '../testing.js';

// Nothing here calls AWS: the runner is a fake.

const catalog = defaultCatalog();
const planOf = (shapes: TestShape[], edges: TestEdge[]) => memoryProject({ 'app.drawio': drawio({ shapes, edges }) }).plan();

describe('event buses', () => {
  const plan = planOf(
    [
      { id: 'b', type: 'bus', label: 'Events' }, { id: 'b2', type: 'bus', label: 'Other' }, { id: 'q', type: 'queue', label: 'Jobs' }, { id: 'q2', type: 'queue', label: 'Jobs2' },
      { id: 't', type: 'topic', label: 'Alerts' }, { id: 'f', type: 'function', label: 'Worker' },
    ],
    [
      { id: 'a1', from: 'b', to: 'q', label: 'source=a' }, { id: 'a2', from: 'b', to: 'q', label: 'source=b' }, { id: 'a3', from: 'b', to: 't', label: 'source=a' },
      { id: 'a4', from: 'b', to: 'f', label: 'source=a' }, { id: 'a5', from: 'b', to: 'f', label: 'source=b' }, { id: 'a6', from: 'b', to: 'b2', label: 'source=a' },
      { id: 'a7', from: 'b2', to: 'q2', label: 'source=a' },
    ],
  );
  const templateRules = Object.entries(plan.template['Resources'] as Record<string, { Type: string }>).filter(([, r]) => r.Type === 'AWS::Events::Rule').map(([id]) => id);
  const ids: Record<string, string> = { Events: 'ev', Other: 'ot', WorkerEventsRule: 'ev|r', WorkerEventsRule2: 'ev|r2' };
  for (const id of templateRules) ids[id] = `ev|${id}`;

  test('every rule of the template is asked about, by the name it has there', () => {
    expect(templateRules.sort()).toEqual(['EventsToAlertsRule', 'EventsToJobs2Rule', 'EventsToJobsRule', 'EventsToOtherRule', 'OtherToJobs2Rule']);
    const problems: string[] = [];
    const queries = metricQueries(plan.model, catalog, ids, { minutes: 15, problems });
    const rules = (id: string) => queries.filter((q) => q.logicalId === id && q.metricName === 'FailedInvocations').map((q) => q.dimensions[1].Value);
    expect(rules('Events')).toEqual(['EventsToAlertsRule', 'EventsToJobs2Rule', 'EventsToJobsRule', 'EventsToOtherRule', 'r', 'r2']);
    expect(rules('Other')).toEqual(['OtherToJobs2Rule']);
    expect(problems).toEqual([]);
    // The number announced before the first call covers all of them.
    expect(estimateMetricCount(plan.model, catalog)).toBe(metricQueries(plan.model, catalog, { ...ids, Jobs: 'u/j', Jobs2: 'u/j2', Alerts: 'a:t', Worker: 'w' }, { minutes: 15 }).length);
  });

  test('failed deliveries to a queue make the bus an error', () => {
    const queries = metricQueries(plan.model, catalog, ids, { minutes: 15 });
    const results = queries.map((q) => ({ id: q.id, values: q.dimensions[1]?.Value === 'EventsToJobsRule' ? [q.metricName === 'Invocations' ? 100 : 90] : [] }));
    expect(summarise(plan.model, results, { now: '2026-03-14T12:00:00.000Z', queries }).resources.find((r) => r.logicalId === 'Events')).toMatchObject({ health: 'error', headline: '90 failed · 100 delivered' });
  });

  test('a rule that is not in the stack is named, not passed over', () => {
    const problems: string[] = [];
    metricQueries(plan.model, catalog, { ...ids, EventsToAlertsRule: '' }, { minutes: 15, problems });
    expect(problems).toEqual(['The numbers of Events leave out its deliveries to Alerts: the rule for them was not found in the stack.']);
  });
});

describe('a dead-letter queue named with other spelling', () => {
  const shapes: TestShape[] = [{ id: 'q', type: 'queue', label: 'Jobs', props: { dlq: 'failed-jobs' } }, { id: 'd', type: 'queue', label: 'Failed Jobs' }, { id: 'f', type: 'function', label: 'Redrive' }];
  const plan = planOf(shapes, [{ from: 'd', to: 'f' }]);

  test('is a dead-letter queue for the template, the alarms, live and the check', () => {
    expect((plan.template['Resources'] as any).Jobs.Properties.RedrivePolicy.deadLetterTargetArn).toEqual({ 'Fn::GetAtt': ['FailedJobs', 'Arn'] });
    const alarms = Object.keys(emitAlarms(plan.model, catalog));
    expect(alarms).toContain('FailedJobsMessagesAlarm');
    expect(alarms).not.toContain('FailedJobsAgeAlarm');
    const queries = metricQueries(plan.model, catalog, { FailedJobs: 'https://sqs/1/failed' }, { minutes: 15 });
    const snapshot = summarise(plan.model, queries.map((q) => ({ id: q.id, values: q.key === 'depth' ? [500] : [] })), { now: '2026-03-14T12:00:00.000Z', queries });
    expect(snapshot.resources.find((r) => r.logicalId === 'FailedJobs')).toMatchObject({ health: 'error', reasons: ['500 messages in this dead-letter queue.'] });
    expect(plan.changeSet.diagnostics.filter((d) => d.code === 'AVZ312')).toEqual([]);
  });
});

describe('the command', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-fix-live-'));
    fs.writeFileSync(path.join(dir, 'app.drawio'), drawio({ shapes: [{ id: 'f', type: 'function', label: 'Worker' }] }));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const NESTED = 'arn:aws:cloudformation:eu-west-1:111122223333:stack/shop-Data-1ABCDEF/0a1b2c3d';
  const DEEP = 'arn:aws:cloudformation:eu-west-1:111122223333:stack/shop-Data-1ABCDEF-Inner-2X/0a1b2c3e';
  const stack = (LogicalResourceId: string, PhysicalResourceId: string, ResourceType: string) => ({ LogicalResourceId, PhysicalResourceId, ResourceType });
  const fake = () => {
    const calls: string[][] = [];
    const run: CommandRunner = async (_command, args) => {
      calls.push(args);
      const name = args[args.indexOf('--stack-name') + 1];
      const answer = args[0] === 'cloudformation'
        ? { StackResources: name === NESTED ? [stack('Inner', DEEP, 'AWS::CloudFormation::Stack')] : name === DEEP ? [] : [stack('Worker', 'w', 'AWS::Lambda::Function'), stack('Data', NESTED, 'AWS::CloudFormation::Stack')] }
        : {};
      return { code: 0, stdout: JSON.stringify(answer), stderr: '' };
    };
    return { run, calls };
  };
  const live = async (run: CommandRunner, flags: CommandContext['flags'], env: NodeJS.ProcessEnv) => {
    let out = '';
    const code = await liveCommands({ run, now: () => new Date('2026-03-14T12:00:30.000Z'), cacheDir: path.join(dir, 'cache') })[0].run({
      cwd: dir, args: [], flags: { stack: 'shop', yes: true, json: true, ...flags }, out: (t) => (out += t), err: () => undefined, color: false, confirm: async () => false, interactive: false, env,
    });
    expect(code).toBe(0);
    return JSON.parse(out) as LiveSnapshot;
  };

  test('a cached answer is not shown for another account or region of the environment', async () => {
    const aws = fake();
    const asked = async (env: NodeJS.ProcessEnv) => {
      const before = aws.calls.length;
      await live(aws.run, {}, env);
      return aws.calls.length > before;
    };
    expect(await asked({ AWS_PROFILE: 'staging' })).toBe(true);
    expect(await asked({ AWS_PROFILE: 'staging', HOME: '/elsewhere' })).toBe(false);
    for (const env of [{ AWS_PROFILE: 'prod' }, { AWS_PROFILE: 'staging', AWS_REGION: 'eu-west-1' }, { AWS_PROFILE: 'staging', AWS_DEFAULT_REGION: 'eu-west-1' }, { AWS_ACCESS_KEY_ID: 'AKIAEXAMPLE1' }, { AWS_ACCESS_KEY_ID: 'AKIAEXAMPLE2' }]) expect(await asked(env)).toBe(true);
    expect(awsTarget({ AWS_ACCESS_KEY_ID: 'AKIAEXAMPLE1' })).not.toContain('AKIA');
  });

  test('--spend asks for the stack and every stack nested in it, in one request', async () => {
    const aws = fake();
    await live(aws.run, { spend: true }, {});
    const requests = aws.calls.filter((c) => c[0] === 'ce');
    expect(requests).toHaveLength(1);
    expect(JSON.parse(requests[0][requests[0].indexOf('--filter') + 1])).toEqual({ Tags: { Key: 'aws:cloudformation:stack-name', Values: ['shop', 'shop-Data-1ABCDEF', 'shop-Data-1ABCDEF-Inner-2X'] } });
    expect((await resolvePhysicalIds('shop', { run: fake().run })).stacks).toEqual(['shop', 'shop-Data-1ABCDEF', 'shop-Data-1ABCDEF-Inner-2X']);
  });
});
