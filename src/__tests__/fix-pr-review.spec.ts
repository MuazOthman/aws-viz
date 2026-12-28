import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { main } from '../cli/main.js';
import { importTemplate } from '../core/import/index.js';
import { defaultCatalog } from '../core/kinds/index.js';
import { s3EventMatch } from '../core/kinds/aws/common.js';
import { compareTemplates } from '../node/aws.js';
import { liveCacheDir, writeLiveCache } from '../node/live.js';
import { readYaml } from '../core/yaml/cfn.js';
import { drawio, memoryProject, TestEdge, TestShape } from '../testing.js';

type Shapes = TestShape[];
type Edges = TestEdge[];

function planOf(shapes: Shapes, edges: Edges = [], config: Record<string, unknown> = {}) {
  const plan = memoryProject({ 'app.drawio': drawio({ shapes, edges }) }, { version: 1, ...config }).plan();
  const diagnostics = plan.changeSet.diagnostics;
  const text = plan.writes['template.yaml'];
  const template = (text === undefined ? {} : readYaml(text).value) as { Globals: any; Resources: Record<string, any> };
  return { plan, template, diagnostics, codes: diagnostics.map((d) => d.code) };
}

const fn = (id = 'f', label = 'Fn', props: Record<string, string> = {}) => ({ id, type: 'function' as const, label, props });

describe('a route that a user pool protects', () => {
  const shapes: Shapes = [
    { id: 'u', type: 'aws.cognito.userpool', label: 'Users', props: { 'aws-viz.kind': 'aws.cognito.userpool' } },
    { id: 'e', type: 'endpoint', label: 'GET /orders' }, { id: 'o', type: 'endpoint', label: 'GET /open' }, fn(),
  ];
  const edges: Edges = [{ from: 'u', to: 'e' }, { from: 'e', to: 'f' }, { from: 'o', to: 'f' }];
  test.each(['cdk', 'terraform'])('target %s refuses it instead of opening it to everyone', (target) => {
    const { plan, diagnostics } = planOf(shapes, edges, { target });
    expect(plan.blocked).toBe(true);
    expect(diagnostics.find((d) => d.code === 'AVZ413' && d.severity === 'error')?.message).toContain('anyone could call this route');
  });
  test.each(['cdk', 'terraform'])('target %s leaves the route out even when the rule is off', (target) => {
    const { plan } = planOf(shapes, edges, { target, rules: { AVZ413: 'off' } });
    const written = Object.values(plan.writes).join('\n');
    expect(written).toContain('/open');
    expect(written.replace(/openapi[^]*?\n\n/g, '')).not.toMatch(/routeKey: 'GET \/orders'|route_key\s*=\s*"GET \/orders"/);
  });
});

test('a schedule with a time zone gets no fixed name', () => {
  const schedule: Shapes = [{ id: 's', type: 'schedule', label: 'Tick', props: { expression: 'cron(0 9 * * ? *)', timezone: 'Asia/Dubai' } }, fn()];
  expect(planOf(schedule, [{ from: 's', to: 'f' }]).template.Resources['Fn'].Properties.Events.TickTimerRule.Properties.OmitName).toBe(true);
  const { plan } = planOf(schedule, [{ from: 's', to: 'f' }], { target: 'cdk' });
  const code = Object.entries(plan.writes).find(([f]) => f.endsWith('generated/stack.ts'))![1];
  expect(code).toContain('new scheduler.CfnSchedule');
  expect(code).not.toMatch(/name: 'FnTickTimerRule'/);
});

describe('Lambda Insights', () => {
  const arn = (name: string) => ({ 'Fn::Sub': `arn:\${AWS::Partition}:lambda:\${AWS::Region}:580247275435:layer:${name}` });
  const both: Shapes = [fn('a', 'Arm', { architecture: 'arm64' }), fn('x', 'Intel')];
  test('each function gets the layer for its architecture', () => {
    const { template } = planOf(both, [], { lambdaInsightsLayerVersion: 60, lambdaInsightsArm64LayerVersion: 31 });
    // SAM adds the layers of Globals to those of a function.
    expect(template.Globals.Function.Layers).toBeUndefined();
    expect(template.Resources['Arm'].Properties.Layers).toEqual([arn('LambdaInsightsExtension-Arm64:31')]);
    expect(template.Resources['Intel'].Properties.Layers).toEqual([arn('LambdaInsightsExtension:60')]);
  });
  test('without the version for arm64, those functions get none, and a warning', () => {
    const { template, codes } = planOf(both, [], { lambdaInsightsLayerVersion: 60 });
    expect(template.Resources['Arm'].Properties.Layers).toBeUndefined();
    expect(codes).toContain('AVZ233');
  });
  test('one layer for all stays in Globals', () => {
    expect(planOf([fn()], [], { lambdaInsightsLayerVersion: 60 }).template.Globals.Function.Layers).toEqual([arn('LambdaInsightsExtension:60')]);
  });
  test.each(['cdk', 'terraform'])('target %s does the same', (target) => {
    const written = Object.values(planOf(both, [], { target, lambdaInsightsLayerVersion: 60, lambdaInsightsArm64LayerVersion: 31 }).plan.writes).join('\n');
    expect(written).toContain('LambdaInsightsExtension-Arm64:31');
    expect(written).toContain('LambdaInsightsExtension:60');
  });
});

describe('S3 events through EventBridge', () => {
  test.each([
    [['s3:ObjectCreated:*'], {}, true],
    [['s3:ObjectCreated:Copy'], { reason: ['CopyObject'] }, true],
    [['s3:ObjectRemoved:*'], { reason: ['DeleteObject'] }, true],
    [['s3:LifecycleExpiration:Delete'], { reason: ['Lifecycle Expiration'], 'deletion-type': ['Permanently Deleted'] }, true],
    [['s3:ObjectRemoved:*', 's3:LifecycleExpiration:*'], {}, true],
    [['s3:ObjectCreated:Put', 's3:ObjectRemoved:*'], { reason: ['PutObject', 'DeleteObject'] }, true],
    [['s3:ObjectCreated:Put', 's3:ObjectTagging:Put'], {}, false],
    [['s3:ObjectRemoved:Delete', 's3:LifecycleExpiration:DeleteMarkerCreated'], {}, false],
  ])('%j', (events, narrowed, exact) => {
    expect(s3EventMatch(events)).toMatchObject({ narrowed, exact });
  });
  const shapes: Shapes = [{ id: 'b', type: 'bucket', label: 'Files' }, fn()];
  const pattern = (label: string) => planOf(shapes, [{ from: 'b', to: 'f', label: `${label}; via=eventbridge` }]).template;
  test('a function asked for copies is not run for uploads', () => {
    const event = Object.values(pattern('s3:ObjectCreated:Copy').Resources['Fn'].Properties.Events)[0] as any;
    expect(event.Properties.Pattern.detail.reason).toEqual(['CopyObject']);
  });
  test.each(['s3:ObjectCreated:Copy', 's3:ObjectRemoved:*', 's3:LifecycleExpiration:Delete', 's3:ObjectCreated:*', 's3:ObjectCreated:Put'])('%s is read back from the template', (event) => {
    const { connections, notes } = importTemplate(pattern(event), { catalog: defaultCatalog() });
    const label = connections.find((c) => c.from === 'FilesBucket' || c.from === 'Files')?.label ?? '';
    expect(label.includes('s3:') ? label : `s3:ObjectCreated:* ${label}`).toContain(event);
    expect(notes.filter((n) => /no words for/.test(n.message))).toEqual([]);
  });
  test('an older pattern for deletions keeps the lifecycle deletions it lets through', () => {
    const template = pattern('s3:ObjectRemoved:*');
    delete (Object.values(template.Resources['Fn'].Properties.Events)[0] as any).Properties.Pattern.detail.reason;
    const { connections } = importTemplate(template, { catalog: defaultCatalog() });
    expect(connections[0].label).toMatch(/s3:ObjectRemoved:\*[^]*s3:LifecycleExpiration:\*/);
  });
});

describe('queues that already exist', () => {
  const queue = (external: string) => ({ id: 'q', type: 'queue' as const, label: 'Jobs', props: { external } });
  test('a topic that delivers to one says which policy to add', () => {
    const { diagnostics } = planOf([{ id: 't', type: 'topic', label: 'News' }, queue('jobs')], [{ from: 't', to: 'q' }]);
    expect(diagnostics.find((d) => d.code === 'AVZ353')?.hint).toContain('sns.amazonaws.com');
  });
  test('a FIFO queue known by its name gets a message group from a bus and a schedule', () => {
    const { template } = planOf(
      [{ id: 'b', type: 'bus', label: 'Events' }, { id: 's', type: 'schedule', label: 'Tick', props: { expression: 'rate(1 day)' } }, queue('jobs.fifo')],
      [{ from: 'b', to: 'q', label: 'source=x' }, { from: 's', to: 'q' }],
    );
    const all = Object.values(template.Resources);
    expect(all.find((r) => r.Type === 'AWS::Events::Rule').Properties.Targets[0].SqsParameters.MessageGroupId).toBeTruthy();
    expect(all.find((r) => r.Type === 'AWS::Scheduler::Schedule').Properties.Target.SqsParameters.MessageGroupId).toBeTruthy();
  });
  test.each(['jobs-queue', 'arn:aws:sqs:eu-west-1:111122223333:jobs-queue', 'https://sqs.eu-west-1.amazonaws.com/111122223333/jobs-queue'])('an ECS service scales on the name of %s', (external) => {
    const { template } = planOf(
      [{ id: 'v', type: 'shape=mxgraph.aws4.group;grIcon=mxgraph.aws4.group_vpc;', label: 'Net', x: 0, y: 0, width: 600, height: 500 }, { id: 'w', type: 'x', label: 'Worker', parent: 'v', x: 300, y: 40, props: { 'aws-viz.kind': 'aws.ecs.service', image: 'nginx' } }, queue(external)],
      [{ from: 'q', to: 'w' }],
    );
    const policy = Object.values(template.Resources).find((r) => r.Type === 'AWS::ApplicationAutoScaling::ScalingPolicy');
    expect(JSON.stringify(policy)).toContain('{"Name":"QueueName","Value":"jobs-queue"}');
  });
});

test('a large batch from a queue to a pipe waits a second to fill', () => {
  const pipe = (more: Record<string, string>, label: string) => {
    const { template } = planOf(
      [{ id: 'q', type: 'queue', label: 'Jobs', props: more }, { id: 'p', type: 'x', label: 'Move', props: { 'aws-viz.kind': 'aws.pipes.pipe' } }, fn()],
      [{ from: 'q', to: 'p', label }, { from: 'p', to: 'f' }],
    );
    return Object.values(template.Resources).find((r) => r.Type === 'AWS::Pipes::Pipe').Properties.SourceParameters.SqsQueueParameters;
  };
  expect(pipe({}, 'batch=100')).toEqual({ BatchSize: 100, MaximumBatchingWindowInSeconds: 1 });
  expect(pipe({}, 'batch=100; window=5')).toEqual({ BatchSize: 100, MaximumBatchingWindowInSeconds: 5 });
  expect(pipe({}, 'batch=5')).toEqual({ BatchSize: 5 });
});

describe('environments', () => {
  test('settings for a name that is not in the diagram are reported', () => {
    const { diagnostics } = planOf([fn()], [], { environments: { dev: {}, prod: { resources: { Fnn: { memory: 1024 } } } } });
    expect(diagnostics.filter((d) => d.code === 'AVZ234')).toMatchObject([{ severity: 'warning', hint: "Did you mean 'Fn'?" }]);
    expect(planOf([fn()], [], { environments: { dev: {}, prod: { resources: { Fn: { memory: 1024 } } } } }).codes).not.toContain('AVZ234');
  });
  test('one default variable that differs leaves the others alone', () => {
    const defaults = (env: Record<string, string>) => ({ 'aws.lambda.function': { env } });
    const { plan, template } = planOf([fn()], [], { defaults: defaults({ LOG_LEVEL: 'info', REGION_HINT: 'eu' }), environments: { dev: {}, prod: { defaults: defaults({ LOG_LEVEL: 'warn' }) } } });
    expect(plan.blocked).toBe(false);
    const variables = template.Globals.Function.Environment.Variables;
    expect(variables.REGION_HINT).toBe('eu');
    expect(variables.LOG_LEVEL).toHaveProperty('Fn::FindInMap');
  });
});

test('variables that say where a secret is are not secrets', () => {
  const secret = (name: string, value: string) => planOf([fn('f', 'Fn', { [`env.${name}`]: value })]).codes.includes('AVZ207');
  for (const [name, value] of [['SECRET_NAME', 'shop/db'], ['API_KEY_ID', 'abc'], ['TOKEN_URL', 'https://auth.example.com/token'], ['tokenUri', 'https://a.example'], ['secret_path', '/x'], ['secretName', 'shop/db']]) expect([name, secret(name, value)]).toEqual([name, false]);
  for (const [name, value] of [['DB_PASSWORD', 'hunter2'], ['API_TOKEN', 'abc'], ['TOKEN_URL', 'https://me:hunter2@example.com'], ['SECRETSURL', 'abc'], ['PASSWORD_VALID', 'abc']]) expect([name, secret(name, value)]).toEqual([name, true]);
});

test('a dead-letter queue is found although a function has its name', () => {
  const { template, diagnostics } = planOf([fn('f', 'Failed'), { id: 'd', type: 'queue', label: 'Failed' }, { id: 'q', type: 'queue', label: 'Jobs', props: { dlq: 'Failed' } }, fn('w', 'Work')], [{ from: 'q', to: 'w' }, { from: 'd', to: 'f' }], { alarms: true });
  expect(Object.keys(template.Resources)).toContain('FailedQueueMessagesAlarm');
  expect(diagnostics.filter((d) => d.code === 'AVZ312')).toEqual([]);
});

describe('CloudFront', () => {
  const site = (label: string) => planOf(
    [{ id: 'd', type: 'x', label: 'Site', props: { 'aws-viz.kind': 'aws.cloudfront.distribution' } }, { id: 'b', type: 'bucket', label: 'Web' }, { id: 'e', type: 'endpoint', label: 'ANY /{proxy+}' }, fn()],
    [{ from: 'd', to: 'b' }, { from: 'd', to: 'e', label }, { from: 'e', to: 'f' }],
  );
  test('an API on every path is refused when a bucket is the default', () => {
    expect(site('').diagnostics.find((d) => d.code === 'AVZ350')?.hint).toContain('path=/api/*');
    expect(site('path=/api/*').codes).not.toContain('AVZ350');
  });
});

describe('comparing with what sam build deployed', () => {
  const project = () => planOf([fn()]).template;
  const built = () => {
    const t = structuredClone(project());
    const props = t.Resources['Fn'].Properties;
    props.Handler = props.Handler.split('/').pop();
    props.CodeUri = 's3://bucket/key';
    props.Environment = { Variables: { ...props.Environment?.Variables, NODE_OPTIONS: ' --enable-source-maps' } };
    return t;
  };
  test('what the build changes is no difference', () => {
    expect(compareTemplates(project(), built()).changed).toEqual([]);
  });
  test('other changes still are', () => {
    for (const change of [(p: any) => (p.Handler = 'Other.handler'), (p: any) => (p.Environment.Variables.NODE_OPTIONS += ' --inspect'), (p: any) => (p.Environment.Variables.MORE = '1')]) {
      const deployed = built();
      change(deployed.Resources['Fn'].Properties);
      expect(compareTemplates(project(), deployed).changed).toEqual(['Fn']);
    }
  });
});

describe('files', () => {
  let dir: string;
  beforeEach(() => void (dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-review-'))));
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = async (...args: string[]) => {
    let err = '';
    const code = await main([...args, '--cwd', dir], { out: () => {}, err: (t) => void (err += t), isTTY: false, env: {}, cwd: dir });
    return { code, err };
  };
  const snapshot = () => Object.fromEntries((fs.readdirSync(dir, { recursive: true }) as string[]).sort().map((f) => [f, fs.statSync(path.join(dir, f)).isFile() ? fs.readFileSync(path.join(dir, f), 'utf-8') : 'folder']));

  test('a rename that fails leaves the project as it was', async () => {
    fs.writeFileSync(path.join(dir, 'app.drawio'), drawio({ shapes: [fn('f', 'Old Fn')], edges: [] }));
    expect((await run('generate', '--yes')).code).toBe(0);
    const inTheWay = path.join(dir, 'src/generated/NewFn.ts');
    fs.mkdirSync(inTheWay);
    const before = snapshot();
    expect((await run('rename', 'Old Fn', 'New Fn', '--yes')).code).not.toBe(0);
    expect(snapshot()).toEqual(before);
    fs.rmdirSync(inTheWay);
    expect((await run('rename', 'Old Fn', 'New Fn', '--yes')).code).toBe(0);
    expect(fs.existsSync(path.join(dir, 'src/handlers/NewFn/NewFn.ts'))).toBe(true);
  });

  test('live answers are kept in a folder of the user, and a link is not followed', () => {
    expect(liveCacheDir({}).startsWith(os.homedir())).toBe(true);
    expect(liveCacheDir({ XDG_CACHE_HOME: 'relative', LOCALAPPDATA: 'relative' }).startsWith(os.homedir())).toBe(true);
    if (process.platform === 'win32') return;
    expect(liveCacheDir({ XDG_CACHE_HOME: dir })).toBe(path.join(dir, 'aws-viz', 'live'));
    const mine = path.join(dir, 'mine.txt');
    fs.writeFileSync(mine, 'keep');
    const file = path.join(dir, 'answer.json');
    fs.symlinkSync(mine, file);
    writeLiveCache(file, { fetchedAt: '2026-01-01T00:00:00Z', physicalIds: {}, notes: [], results: [] });
    expect(fs.readFileSync(mine, 'utf-8')).toBe('keep');
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(false);
  });
});
