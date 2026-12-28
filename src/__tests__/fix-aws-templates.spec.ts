import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { dependencyGraph, findCycles } from '../core/emit/graph.js';
import type { Plan } from '../core/plan.js';
import { drawio, memoryProject, TestPage, TestShape } from '../testing.js';
import { readYaml } from '../core/yaml/cfn.js';

const icon = (name: string) => `shape=mxgraph.aws4.resourceIcon;resIcon=mxgraph.aws4.${name};`;
const KINDS: Record<string, string> = {
  workflow: icon('step_functions'), stream: icon('kinesis_data_streams'), firehose: icon('kinesis_data_firehose'), distribution: icon('cloudfront'),
  graphql: icon('appsync'), database: icon('aurora'), vpc: 'shape=mxgraph.aws4.group;grIcon=mxgraph.aws4.group_vpc;container=1;', stack: 'rounded=0;html=1;', alb: icon('application_load_balancer'), pool: icon('cognito'),
};
/** `['f', 'function', 'Alpha', { timeout: '5' }, 'parent']` is a shape, and `['f', 'g', 'invoke']` an arrow. */
type S = [id: string, type: string, label: string, props?: Record<string, string>, parent?: string];
type E = [from: string, to: string, label?: string];
const page = (shapes: S[], edges: E[] = []): TestPage => ({
  shapes: shapes.map(([id, type, label, props, parent]): TestShape => ({ id, type: KINDS[type] ?? type, label, props: { ...(type === 'stack' ? { 'aws-viz.kind': 'stack' } : {}), ...props }, ...(parent ? { parent } : {}) })),
  edges: edges.map(([from, to, label], i) => ({ id: `e${i}`, from, to, ...(label ? { label } : {}) })),
});
const project = (shapes: S[], edges: E[] = [], config: Record<string, unknown> = {}) => memoryProject({ 'app.drawio': drawio(page(shapes, edges)) }, config);
const planOf = (shapes: S[], edges: E[] = [], config: Record<string, unknown> = {}) => project(shapes, edges, config).plan();
const resources = (p: Plan) => p.template['Resources'] as Record<string, any>;
const found = (p: Plan, code: string) => p.changeSet.diagnostics.filter((d) => d.code === code).map((d) => d.message);
const errors = (p: Plan) => p.changeSet.diagnostics.filter((d) => d.severity === 'error').map((d) => d.code);
const policies = (r: any): any[] => (r.Properties.Policies ?? []).flatMap((x: any) => x.Statement ?? []);
const yaml = (text: string) => readYaml(text).value as any;

const hasCfnLint = spawnSync('cfn-lint', ['--version'], { encoding: 'utf8' }).status === 0;
/** Every template generated here, by a file name of its own. They are checked together in the last test, because each start of cfn-lint takes seconds. */
const templates: Record<string, string> = {};
/** Generates, and keeps the templates for the check with cfn-lint. */
function generated(shapes: S[], edges: E[], config: Record<string, unknown> = {}) {
  const p = project(shapes, edges, config);
  const plan = p.generate();
  expect(errors(plan)).toEqual([]);
  const run = Object.keys(templates).length;
  if ((config['target'] ?? 'sam') === 'sam') for (const [f, text] of Object.entries(p.files)) if (/^template.*\.yaml$/.test(f)) templates[`${run}/${f}`] = text;
  return { plan, files: p.files, project: p };
}

describe('resources that need each other', () => {
  const two: S[] = [['a', 'function', 'Alpha'], ['b', 'function', 'Beta']];

  test('functions that call each other or themselves are refused, except with Terraform, which can create them', () => {
    const p = planOf(two, [['a', 'b'], ['b', 'a']]);
    expect(errors(p)).toEqual(['AVZ351']);
    expect(p.blocked).toBe(true);
    expect(found(p, 'AVZ351')[0]).toContain("'Alpha' → 'Beta' → 'Alpha'");
    expect(found(planOf(two, [['a', 'a']]), 'AVZ351')).toEqual([expect.stringContaining("'Alpha' uses itself")]);
    expect(errors(planOf(two, [['a', 'b'], ['b', 'a']], { target: 'cdk' }))).toEqual(['AVZ351']);
    expect(errors(planOf(two, [['a', 'b'], ['b', 'a']], { target: 'terraform' }))).toEqual([]);
    expect(errors(planOf(two, [['a', 'b']]))).toEqual([]);
  });

  test('a workflow started again through a second function is found, and the direct loop is reported once', () => {
    const shapes: S[] = [...two, ['w', 'workflow', 'Flow']];
    expect(errors(planOf(shapes, [['w', 'a'], ['a', 'b'], ['b', 'w']]))).toEqual(['AVZ351']);
    expect(errors(planOf(shapes, [['w', 'a'], ['a', 'w']]))).toEqual(['AVZ351']);
    expect(errors(planOf(shapes, [['a', 'w'], ['w', 'b']]))).toEqual([]);
  });

  test('a bucket whose events lead back to it through other shapes uses EventBridge', () => {
    const { plan } = generated([...two, ['s', 'bucket', 'Files']], [['s', 'a'], ['a', 'b'], ['b', 's', 'write']]);
    expect(found(plan, 'AVZ303')).toHaveLength(1);
    expect(resources(plan)['Alpha'].Properties.Events.FilesBucket.Type).toBe('EventBridgeRule');
    expect(resources(plan)['Files'].Properties.NotificationConfiguration).toEqual({ EventBridgeConfiguration: { EventBridgeEnabled: true } });
    // Through a second bucket and its function: one of the two is enough.
    const chain = generated([...two, ['s', 'bucket', 'Files'], ['t', 'bucket', 'Thumbs']], [['s', 'a'], ['a', 't', 'write'], ['t', 'b'], ['b', 's', 'write']]).plan;
    expect(['Alpha', 'Beta'].map((f) => (Object.values(resources(chain)[f].Properties.Events)[0] as any).Type).sort()).toEqual(['EventBridgeRule', 'S3']);
    // Nothing changes without a loop, nor for Terraform, which creates the notification on its own.
    expect(found(planOf([...two, ['s', 'bucket', 'Files']], [['s', 'a'], ['a', 'b']]), 'AVZ303')).toEqual([]);
    expect(found(planOf([...two, ['s', 'bucket', 'Files']], [['s', 'a'], ['a', 'b'], ['b', 's', 'write']], { target: 'terraform' }), 'AVZ303')).toEqual([]);
  });

  test('the graph reads every form of reference, and not what is only text', () => {
    const graph = (a: unknown, b: unknown) => findCycles(dependencyGraph({ A: { Type: 'X', Properties: a } as any, B: { Type: 'X', Properties: b } as any }));
    const toB = [{ Ref: 'B' }, { 'Fn::GetAtt': 'B.Arn' }, { 'Fn::GetAtt': ['B', 'Arn'] }, { 'Fn::Sub': 'x${B.Arn}' }, { 'Fn::Sub': ['${B}${y}', { y: 1 }] }, { 'Fn::Sub': ['${y}', { y: { Ref: 'B' } }] }];
    for (const x of toB) expect(graph([x], { Ref: 'A' })).toEqual([['A', 'B', 'A']]);
    expect(graph({ 'Fn::Sub': '${!B}' }, { Ref: 'A' })).toEqual([]);
    expect(graph('B', { Ref: 'A' })).toEqual([]);
  });
});

describe('stack boxes', () => {
  const orders: S = ['s', 'stack', 'Orders'];
  test('an event bus outside can deliver to a queue or a topic in a stack', () => {
    for (const type of ['queue', 'topic']) {
      const { files } = generated([orders, ['b', 'bus', 'Events'], ['q', type, 'Jobs', {}, 's']], [['b', 'q', 'detail-type=OrderCreated']]);
      const statement = yaml(files['template.Orders.yaml']).Resources.JobsPolicy.Properties.PolicyDocument.Statement;
      expect(statement).toHaveLength(1);
      expect(statement[0].Condition.ArnEquals['aws:SourceArn']).toEqual({ 'Fn::Sub': 'arn:${AWS::Partition}:events:${AWS::Region}:${AWS::AccountId}:rule/${Events}/*' });
    }
  });

  test('the bus can be in the stack and the queue outside, or each in its own', () => {
    generated([orders, ['b', 'bus', 'Events', {}, 's'], ['q', 'queue', 'Jobs']], [['b', 'q', 'source=a']]);
    const { files } = generated([orders, ['t', 'stack', 'Work'], ['b', 'bus', 'Events', {}, 's'], ['q', 'queue', 'Jobs', {}, 't']], [['b', 'q', 'source=a']]);
    expect(files['template.Work.yaml']).toContain(':rule/${EnvironmentName}-Events/*');
  });

  test('without a boundary the policy names the one rule', () => {
    const p = planOf([['b', 'bus', 'Events'], ['q', 'queue', 'Jobs']], [['b', 'q', 'source=a']]);
    expect(resources(p)['JobsPolicy'].Properties.PolicyDocument.Statement[0].Condition.ArnEquals['aws:SourceArn']).toEqual({ 'Fn::GetAtt': ['EventsToJobsRule', 'Arn'] });
  });

  test('a loop through something outside, or through three boxes, is refused', () => {
    const socket = planOf([orders, ['api', 'endpoint', 'Chat', {}, 's'], ['f', 'function', 'Talk']], [['api', 'f', 'send'], ['f', 'api']]);
    expect(errors(socket)).toEqual(['AVZ213']);
    expect(found(socket, 'AVZ213')[0]).toContain("The stack 'Orders' → 'Talk' → the stack 'Orders'");
    const ring = planOf(
      [['a', 'stack', 'A'], ['b', 'stack', 'B'], ['c', 'stack', 'C'], ['fa', 'function', 'FA', {}, 'a'], ['fb', 'function', 'FB', {}, 'b'], ['fc', 'function', 'FC', {}, 'c'], ['qa', 'queue', 'QA', {}, 'a'], ['qb', 'queue', 'QB', {}, 'b'], ['qc', 'queue', 'QC', {}, 'c']],
      [['fa', 'qb'], ['fb', 'qc'], ['fc', 'qa']],
    );
    expect(errors(ring)).toEqual(['AVZ213']);
    expect(found(ring, 'AVZ213')[0]).toContain('need each other');
  });

  test('functions in two boxes that call each other are one problem, not two', () => {
    expect(errors(planOf([orders, ['t', 'stack', 'Work'], ['a', 'function', 'Alpha', {}, 's'], ['b', 'function', 'Beta', {}, 't']], [['a', 'b'], ['b', 'a']]))).toEqual(['AVZ351']);
  });
});

describe('resources that already exist', () => {
  test('a table, bucket or topic given by name gets a full ARN in the permission', () => {
    const { plan } = generated(
      [['f', 'function', 'Work'], ['t', 'table', 'Orders', { external: 'orders-prod' }], ['b', 'bucket', 'Files', { external: 'files-prod' }], ['n', 'topic', 'Alerts', { external: 'alerts-prod' }]],
      [['f', 't', 'read'], ['f', 'b', 'read'], ['f', 'n']],
    );
    const text = JSON.stringify(policies(resources(plan)['Work']));
    expect(text).toContain('arn:${AWS::Partition}:dynamodb:${AWS::Region}:${AWS::AccountId}:table/orders-prod/index/*');
    expect(text).toContain('arn:${AWS::Partition}:s3:::files-prod/*');
    const topic = { 'Fn::Sub': 'arn:${AWS::Partition}:sns:${AWS::Region}:${AWS::AccountId}:alerts-prod' };
    expect(resources(plan)['Work'].Properties.Environment.Variables).toEqual({ OrdersTableName: 'orders-prod', FilesBucketName: 'files-prod', AlertsTopicArn: topic });
    const tf = planOf([['f', 'function', 'Work'], ['t', 'table', 'Orders', { external: 'orders-prod' }]], [['f', 't', 'read']], { target: 'terraform' });
    expect(found(tf, 'AVZ413')).toEqual([]);
  });

  test('one that would have to be changed to trigger a function is refused', () => {
    const arn = 'arn:aws:dynamodb:eu-west-1:111122223333:table/orders';
    expect(errors(planOf([['f', 'function', 'Work'], ['t', 'table', 'Orders', { external: arn }]], [['t', 'f']]))).toEqual(['AVZ352']);
    const bucket: S[] = [['f', 'function', 'Work'], ['b', 'bucket', 'Files', { external: 'files-prod' }]];
    expect(errors(planOf(bucket, [['b', 'f']]))).toEqual(['AVZ352']);
    const { plan } = generated(bucket, [['b', 'f', 'via=eventbridge']]);
    expect(resources(plan)['Work'].Properties.Events.FilesBucket.Properties.Pattern.detail.bucket).toEqual({ name: ['files-prod'] });
  });

  test('external on a function is refused instead of ignored', () => {
    expect(errors(planOf([['f', 'function', 'Work', { external: 'work-prod' }]]))).toEqual(['AVZ352']);
  });
});

describe('bucket notifications', () => {
  const shapes: S[] = [['b', 'bucket', 'Uploads'], ['f', 'function', 'Thumbs'], ['g', 'function', 'Index'], ['q', 'queue', 'Jobs'], ['t', 'topic', 'News']];
  test('two targets for the same objects are refused, whatever kind they are', () => {
    for (const edges of [[['b', 'f'], ['b', 'g']], [['b', 'f'], ['b', 'q']], [['b', 'q'], ['b', 't', 'suffix=.jpg']], [['b', 'f', 'prefix=in/'], ['b', 'g', 'prefix=in/a']], [['b', 'f', 's3:ObjectCreated:Put'], ['b', 'g']]] as E[][]) {
      expect(errors(planOf(shapes, edges))).toEqual(['AVZ362']);
    }
    expect(errors(planOf(shapes, [['b', 'f', 's3:ObjectCreated:*\ns3:ObjectCreated:Put']]))).toEqual(['AVZ362']);
  });
  test('filters or events that never meet are fine, and so is EventBridge', () => {
    for (const edges of [[['b', 'f', 'prefix=a/'], ['b', 'q', 'prefix=b/']], [['b', 'f', 'prefix=a/; suffix=.jpg'], ['b', 'g', 'prefix=a/; suffix=.png']], [['b', 'f'], ['b', 'g', 's3:ObjectRemoved:*']], [['b', 'f'], ['b', 'g', 'via=eventbridge']]] as E[][]) {
      generated(shapes, edges);
    }
  });
  test('events keep their meaning when they go through EventBridge', () => {
    const types = (label: string) => (Object.values(resources(planOf(shapes, [['b', 'f', `${label}; via=eventbridge`]]))['Thumbs'].Properties.Events)[0] as any).Properties.Pattern['detail-type'];
    expect(types('s3:ObjectTagging:Put')).toEqual(['Object Tags Added']);
    expect(types('s3:ObjectRestore:*')).toEqual(['Object Restore Initiated', 'Object Restore Completed', 'Object Restore Expired']);
    expect(types('s3:ObjectRemoved:Delete')).toEqual(['Object Deleted']);
    expect(types('s3:ObjectCreated:*')).toEqual(['Object Created']);
    expect(errors(planOf(shapes, [['b', 'f', 's3:Replication:*; via=eventbridge']]))).toEqual(['AVZ302']);
  });
  test('a FIFO queue or topic is refused', () => {
    expect(errors(planOf([['b', 'bucket', 'Uploads'], ['q', 'queue', 'Jobs', { fifo: 'true' }]], [['b', 'q']]))).toEqual(['AVZ301']);
    expect(errors(planOf([['b', 'bucket', 'Uploads'], ['q', 'topic', 'News', { fifo: 'true' }]], [['b', 'q']]))).toEqual(['AVZ301']);
  });
});

test('dlq on a Kinesis arrow lets the function write to the queue', () => {
  const { plan } = generated([['s', 'stream', 'Clicks'], ['f', 'function', 'Worker'], ['q', 'queue', 'Failed']], [['s', 'f', 'dlq=Failed; retries=3']]);
  expect(policies(resources(plan)['Worker'])).toEqual([{ Effect: 'Allow', Action: ['sqs:SendMessage'], Resource: [{ 'Fn::GetAtt': ['Failed', 'Arn'] }] }]);
});

describe('CloudFront', () => {
  const site: S[] = [['d', 'distribution', 'Site', { spa: 'true' }], ['b', 'bucket', 'Web'], ['e', 'endpoint', 'ANY /api/{proxy+}'], ['f', 'function', 'Api'], ['x', 'bucket', 'Docs']];
  const config = (p: Plan) => resources(p)['Site'].Properties.DistributionConfig;

  test('spa=true beside an API rewrites page paths only, and leaves the errors of the API alone', () => {
    const { plan } = generated(site, [['d', 'b'], ['d', 'e'], ['e', 'f']]);
    expect(config(plan).CustomErrorResponses).toBeUndefined();
    expect(config(plan).DefaultCacheBehavior.FunctionAssociations).toEqual([{ EventType: 'viewer-request', FunctionARN: { 'Fn::GetAtt': ['SiteSpaRewrite', 'FunctionARN'] } }]);
    expect(config(plan).CacheBehaviors[0].FunctionAssociations).toBeUndefined();
    const handler = new Function(`${resources(plan)['SiteSpaRewrite'].Properties.FunctionCode}; return handler;`)() as (e: unknown) => { uri: string };
    const uri = (x: string) => handler({ request: { uri: x } }).uri;
    expect(['/', '/users/7', '/app.js', '/v1.2/page'].map(uri)).toEqual(['/index.html', '/index.html', '/app.js', '/index.html']);
    // Without an API nothing changes for sites that are already deployed.
    const plain = planOf(site.slice(0, 2), [['d', 'b']]);
    expect(config(plain).CustomErrorResponses).toHaveLength(2);
    expect(resources(plain)['SiteSpaRewrite']).toBeUndefined();
  });

  test('a specific path comes before a broad one, whatever the shapes are called', () => {
    const paths = (p: Plan) => config(p).CacheBehaviors.map((b: any) => b.PathPattern);
    expect(paths(generated(site, [['d', 'b'], ['d', 'e'], ['e', 'f'], ['d', 'x', 'path=/api/docs/*']]).plan)).toEqual(['/api/docs/*', '/api/*']);
    const assets: S[] = [['d', 'distribution', 'Site'], ['w', 'bucket', 'Web'], ['a', 'bucket', 'Assets'], ['i', 'bucket', 'Images'], ['z', 'bucket', 'Zero']];
    expect(paths(planOf(assets, [['d', 'w'], ['d', 'a', 'path=/assets/*'], ['d', 'i', 'path=/assets/images/*'], ['d', 'z', 'path=/assets/images/logo.png']]))).toEqual(['/assets/images/logo.png', '/assets/images/*', '/assets/*']);
    // Paths that do not meet stay in the order they had.
    expect(paths(planOf(assets, [['d', 'w'], ['d', 'a', 'path=/a/*'], ['d', 'i', 'path=/longer/*']]))).toEqual(['/a/*', '/longer/*']);
  });
});

describe('names of generated resources', () => {
  const shapes: S[] = [['b', 'bus', 'Main'], ['q', 'queue', 'Jobs'], ['r', 'queue', 'Jobs2']];
  const targets = (p: Plan) =>
    Object.fromEntries(Object.entries(resources(p)).filter(([, r]) => r.Type === 'AWS::Events::Rule').map(([id, r]) => [id, `${r.Properties.EventPattern.source}>${r.Properties.Targets[0].Arn['Fn::GetAtt'][0]}`]));

  test('every arrow from a bus gets its own rule', () => {
    const { plan } = generated(shapes, [['b', 'q', 'source=orders'], ['b', 'q', 'source=billing'], ['b', 'r', 'source=shipping']]);
    const rules = targets(plan);
    expect(Object.values(rules).sort()).toEqual(['billing>Jobs', 'orders>Jobs', 'shipping>Jobs2']);
    expect(rules['MainToJobs2Rule']).toBe('shipping>Jobs2');
    const named = resources(plan)['JobsPolicy'].Properties.PolicyDocument.Statement.map((s: any) => s.Condition.ArnEquals['aws:SourceArn']['Fn::GetAtt'][0]);
    expect(named.every((id: string) => rules[id].endsWith('>Jobs'))).toBe(true);
  });

  test('a rule that is already deployed keeps its name when a clashing shape is added', () => {
    const edges: E[] = [['b', 'q', 'source=orders'], ['b', 'q', 'source=billing']];
    const p = project(shapes, edges);
    const before = targets(p.generate());
    expect(Object.keys(before).sort()).toEqual(['MainToJobs2Rule', 'MainToJobsRule']);
    p.files['app.drawio'] = drawio(page(shapes, [...edges, ['b', 'r', 'source=shipping']]));
    const after = p.generate();
    expect(targets(after)).toMatchObject(before);
    expect(Object.keys(targets(after))).toHaveLength(3);
    expect(p.plan().changeSet.files).toEqual([]);
    // And the new one keeps its name when the clash is gone.
    p.files['app.drawio'] = drawio(page(shapes, [edges[0], ['b', 'r', 'source=shipping']]));
    const [added] = Object.entries(targets(after)).find(([, to]) => to === 'shipping>Jobs2')!;
    expect(targets(p.generate())[added]).toBe('shipping>Jobs2');
  });

  test('WebSocket route keys that differ in punctuation are two routes, and a deployed one keeps its name', () => {
    const chat: S[] = [['a', 'endpoint', 'Chat'], ['f', 'function', 'One'], ['g', 'function', 'Two']];
    const keys = (p: Plan) => Object.fromEntries(Object.entries(resources(p)).filter(([, r]) => r.Type === 'AWS::ApiGatewayV2::Route').map(([id, r]) => [r.Properties.RouteKey, id]));
    for (const [first, second] of [[['a', 'f', 'send-message'], ['a', 'g', 'send_message']], [['a', 'g', 'send_message'], ['a', 'f', 'send-message']]] as E[][]) {
      const p = project(chat, [first]);
      expect(keys(p.generate())).toEqual({ [first[2]!]: 'ChatSendmessageRoute' });
      p.files['app.drawio'] = drawio(page(chat, [first, second]));
      const both = p.generate();
      expect(errors(both)).toEqual([]);
      expect(keys(both)[first[2]!]).toBe('ChatSendmessageRoute');
      expect(keys(both)[second[2]!]).toMatch(/^ChatSendmessage[0-9A-F]{6}Route$/);
      // The one left behind keeps the name it has.
      p.files['app.drawio'] = drawio(page(chat, [second]));
      expect(keys(p.generate())).toEqual({ [second[2]!]: keys(both)[second[2]!] });
    }
    for (const target of ['cdk', 'terraform']) {
      const p = project(chat, [['a', 'f', 'send-message'], ['a', 'g', 'send_message']], { target });
      expect(errors(p.generate())).toEqual([]);
      const text = Object.values(p.files).join('\n');
      expect(text).toContain('send-message');
      expect(text).toMatch(/Sendmessage[0-9A-F]{6}Route|sendmessage[0-9a-f_]{6,}route/i);
    }
  });

  test('AppSync fields that differ in the case of the first letter are two resolvers', () => {
    const { plan } = generated([['a', 'graphql', 'Api'], ['f', 'function', 'One'], ['g', 'function', 'Two']], [['a', 'f', 'Query.getItem'], ['a', 'g', 'Query.GetItem']]);
    const fields = Object.entries(resources(plan)).filter(([, r]) => r.Type === 'AWS::AppSync::Resolver').map(([id, r]) => [r.Properties.FieldName, id]);
    expect(fields.map(([f]) => f).sort()).toEqual(['GetItem', 'getItem']);
    expect(fields.map(([, id]) => id)).toContain('ApiQueryGetItemResolver');
  });
});

describe('a VPC without a NAT gateway', () => {
  const services = (p: Plan) =>
    Object.values(resources(p)).filter((r) => r.Type === 'AWS::EC2::VPCEndpoint').map((r) => String(r.Properties.ServiceName['Fn::Sub']).replace('com.amazonaws.${AWS::Region}.', '')).sort();
  const inside = (...more: S[]): S[] => [['v', 'vpc', 'Net'], ['f', 'function', 'Work', {}, 'v'], ...more];

  test('has an endpoint for Firehose', () => {
    expect(services(generated(inside(['h', 'firehose', 'Clicks'], ['b', 'bucket', 'Files']), [['f', 'h'], ['h', 'b']]).plan)).toEqual(['kinesis-firehose']);
  });
  test('has the endpoint of synchronous workflows when one is run that way', () => {
    const flow: S[] = inside(['w', 'workflow', 'Flow', { type: 'express' }], ['g', 'function', 'Step']);
    expect(services(generated(flow, [['f', 'w', 'sync=true'], ['w', 'g']]).plan)).toEqual(['sync-states']);
    expect(services(planOf(flow, [['f', 'w'], ['w', 'g']]))).toEqual(['states']);
  });
  test('has no endpoint that would cut off a public WebSocket API, and says what is needed', () => {
    const chat = (props: Record<string, string>): S[] => [['v', 'vpc', 'Net', props], ['f', 'function', 'Work', {}, 'v'], ['a', 'endpoint', 'Chat'], ['g', 'function', 'On']];
    const p = planOf(chat({}), [['f', 'a'], ['a', 'g', '$connect']]);
    expect(services(p)).toEqual([]);
    expect(found(p, 'AVZ363')).toEqual([expect.stringContaining('WebSocket API')]);
    expect(found(planOf(chat({ nat: 'true' }), [['f', 'a'], ['a', 'g', '$connect']]), 'AVZ363')).toEqual([]);
  });
});

test('two boxes with one name are one VPC for what connects across them', () => {
  const p = planOf([['v', 'vpc', 'Net'], ['w', 'vpc', 'Net'], ['f', 'function', 'Work', {}, 'v'], ['d', 'database', 'Data', {}, 'w']], [['f', 'd']]);
  expect(found(p, 'AVZ215')).toEqual([]);
  expect(resources(p)['DataSecurityGroup'].Properties.SecurityGroupIngress).toEqual([{ IpProtocol: 'tcp', FromPort: 5432, ToPort: 5432, SourceSecurityGroupId: { Ref: 'WorkSecurityGroup' } }]);
  expect(found(planOf([['v', 'vpc', 'Net'], ['w', 'vpc', 'Other'], ['f', 'function', 'Work', {}, 'v'], ['d', 'database', 'Data', {}, 'w']], [['f', 'd']]), 'AVZ215')).toHaveLength(1);
});

describe('settings AWS refuses', () => {
  const trigger = (label: string, props: Record<string, string> = {}, target = 'sam') => planOf([['q', 'queue', 'Jobs', { dlq: 'true', ...props }], ['f', 'function', 'Work']], [['q', 'f', label]], { target });

  test('batch and window follow the type of queue', () => {
    const fifo = { fifo: 'true' };
    expect(errors(trigger('batch=100; window=10', fifo))).toEqual(['AVZ364', 'AVZ364']);
    expect(errors(trigger('window=5', fifo))).toEqual(['AVZ364']);
    expect(errors(trigger('batch=10', fifo))).toEqual([]);
    expect(errors(trigger('batch=11', { external: 'jobs.fifo' }))).toEqual(['AVZ364']);
    expect(errors(trigger('batch=100; window=0'))).toEqual(['AVZ364']);
    expect(resources(trigger('batch=100'))['Work'].Properties.Events.JobsQueue.Properties).toMatchObject({ BatchSize: 100, MaximumBatchingWindowInSeconds: 1 });
    expect(resources(trigger('batch=10'))['Work'].Properties.Events.JobsQueue.Properties.MaximumBatchingWindowInSeconds).toBeUndefined();
  });

  test('the address range of a VPC must exist and have room, and small ones get small subnets', () => {
    const vpc = (cidr: string): [S[], E[]] => [[['v', 'vpc', 'Net', { cidr }], ['f', 'function', 'Work', {}, 'v']], []];
    for (const bad of ['999.0.0.0/99', '10.0.0.0/33', '10.0.0.0/8', '10.0.0.0/26']) expect(errors(planOf(...vpc(bad)))).toEqual(['AVZ203']);
    const bits = (cidr: string) => resources(generated(...vpc(cidr)).plan)['NetPrivateSubnet1'].Properties.CidrBlock['Fn::Select'][1]['Fn::Cidr'][2];
    expect(['10.0.0.0/16', '10.0.0.0/21', '10.0.0.0/22', '10.0.0.0/24', '10.0.0.0/25'].map(bits)).toEqual([8, 8, 7, 5, 4]);
  });

  test('the smallest capacity of a database is not above the largest', () => {
    const db = (props: Record<string, string>) => planOf([['v', 'vpc', 'Net'], ['d', 'database', 'Data', props, 'v']]);
    expect(errors(db({ minCapacity: '4' }))).toEqual(['AVZ203']);
    expect(errors(db({ minCapacity: '4', maxCapacity: '4' }))).toEqual([]);
  });

  test('reserved and invalid variable names are refused, from the shape and from the config', () => {
    const fn = (props: Record<string, string>, config = {}) => planOf([['f', 'function', 'Work', props], ['g', 'function', 'Other']], [], config);
    expect(found(fn({ 'env.AWS_REGION': 'x', 'env.my-var': 'x', 'env.LOG_LEVEL': 'x', 'env.TZ': 'x' }), 'AVZ203')).toEqual([expect.stringContaining('AWS_REGION'), expect.stringContaining('my-var')]);
    expect(found(fn({}, { defaults: { 'aws.lambda.function': { env: { AWS_REGION: 'x' } } } }), 'AVZ203')).toEqual([expect.stringContaining('aws-viz.config.json')]);
  });
});

test('at(...) on a function uses EventBridge Scheduler, also without a time zone', () => {
  const shapes: S[] = [['s', 'schedule', 'Once', { expression: 'at(2027-03-01T09:00:00)' }], ['f', 'function', 'Work']];
  const { plan } = generated(shapes, [['s', 'f']]);
  expect(resources(plan)['Work'].Properties.Events.OnceTimerRule).toEqual({ Type: 'ScheduleV2', Properties: { ScheduleExpression: 'at(2027-03-01T09:00:00)', OmitName: true } });
  expect(generated(shapes, [['s', 'f']], { target: 'cdk' }).files['lib/generated/stack.ts']).toContain('new scheduler.CfnSchedule');
  const tf = Object.values(generated(shapes, [['s', 'f']], { target: 'terraform' }).files).join('\n');
  expect(tf).toContain('aws_scheduler_schedule');
  expect(tf).not.toContain('schedule_expression_timezone');
});

test('a policy variable in a prefix stays text', () => {
  for (const written of ['${aws:PrincipalTag/team}/', '${!aws:PrincipalTag/team}/']) {
    const { plan } = generated([['f', 'function', 'Work'], ['b', 'bucket', 'Files']], [['f', 'b', `read; list=true; prefix=${written}`]]);
    const [get, list] = policies(resources(plan)['Work']);
    expect(get.Resource).toEqual([{ 'Fn::Sub': '${Files.Arn}/${!aws:PrincipalTag/team}/*' }]);
    expect(list.Condition).toEqual({ StringLike: { 's3:prefix': ['${aws:PrincipalTag/team}/*'] } });
  }
});

test.runIf(hasCfnLint)(
  'cfn-lint finds no errors in the templates above',
  () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avz-fix-'));
    try {
      expect(Object.keys(templates).length).toBeGreaterThan(20);
      for (const [f, text] of Object.entries(templates)) {
        fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
        fs.writeFileSync(path.join(dir, f), text);
      }
      const r = spawnSync('cfn-lint', ['--format', 'parseable', ...Object.keys(templates)], { cwd: dir, encoding: 'utf8' });
      expect(`${r.stdout}${r.stderr}`.split('\n').filter((line) => /:E\d{4}:/.test(line) || /^E\d{4}\b/.test(line))).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
  120_000,
);
