import { detectDrift } from '../core/drift/index.js';
import { importTemplate, importToDrawio, importToPages, writeDrawio } from '../core/import/index.js';
import { importTerraformState } from '../core/import/terraform-state.js';
import { defaultCatalog } from '../core/kinds/index.js';
import type { Plan } from '../core/plan.js';
import { getAt } from '../core/util.js';
import { readYaml } from '../core/yaml/cfn.js';
import { drawio, MemoryProject, memoryProject } from '../testing.js';

/** What aws-viz can't express must survive `import` and `generate` unchanged, or be announced. It never gets wider. */
const catalog = defaultCatalog();
const yaml = (text: string) => readYaml(text).value as any;

interface Taken {
  before: any;
  after: any;
  plan: Plan;
  project: MemoryProject;
  notes: string[];
  drawing: string;
}

/** Imports a template and generates over it, twice: the second run must change nothing. */
function takeOver(template: string): Taken {
  const { drawio: drawing, result } = importToDrawio(template, { catalog, file: 'template.yaml' });
  const project = memoryProject({ 'app.drawio': drawing, 'template.yaml': template });
  const plan = project.generate();
  expect(plan.changeSet.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
  expect(plan.blocked).toBe(false);
  const again = project.generate();
  expect(again.changeSet.files.map((f) => f.path)).toEqual([]);
  return { before: yaml(template), after: yaml(project.files['template.yaml']), plan, project, drawing, notes: result.notes.map((n) => `${n.code} ${n.message}`) };
}
const codes = (p: Plan) => p.changeSet.diagnostics.map((d) => d.code);
/** Every value that was there is still there, unchanged, under this path. */
function expectKept(taken: Taken, ...path: string[]) {
  expect(getAt(taken.before, path)).toBeDefined();
  expect(getAt(taken.after, path)).toEqual(getAt(taken.before, path));
}
const statements = (template: any, fn: string): any[] => (template.Resources[fn].Properties.Policies ?? []).flatMap((p: any) => p.Statement ?? []);

describe('lifecycle rules of a bucket', () => {
  const bucket = (rules: string) => `
Resources:
  Files:
    Type: AWS::S3::Bucket
    Properties:
      LifecycleConfiguration:
        Rules: ${rules}
`;
  test.each([
    ['a prefix', '[{ Id: tmp-only, Status: Enabled, Prefix: tmp/, ExpirationInDays: 7 }]'],
    ['tags', '[{ Status: Enabled, TagFilters: [{ Key: a, Value: b }], ExpirationInDays: 7 }]'],
    ['a size', '[{ Status: Enabled, ObjectSizeGreaterThan: "5", ExpirationInDays: 7 }]'],
    ['a second rule', '[{ Status: Enabled, ExpirationInDays: 7 }, { Status: Enabled, Prefix: logs/, ExpirationInDays: 30 }]'],
    ['a transition as well', '[{ Status: Enabled, ExpirationInDays: 700, Transitions: [{ StorageClass: GLACIER, TransitionInDays: 30 }] }]'],
  ])('with %s they are left alone, and the import says so', (_what, rules) => {
    const taken = takeOver(bucket(rules));
    expect(taken.drawing).not.toContain('expireAfter');
    expect(taken.notes).toContainEqual(expect.stringMatching(/^AVZ603 'Files' has lifecycle rules that aws-viz has no setting for/));
    expectKept(taken, 'Resources', 'Files', 'Properties', 'LifecycleConfiguration');
  });

  test('one rule for every object is still the setting expireAfter', () => {
    expect(importTemplate(yaml(bucket('[{ Status: Enabled, Prefix: "", ExpirationInDays: 90 }]')), { catalog }).resources[0].properties).toEqual({ expireAfter: '90d' });
  });

  test('a rule with a filter in Terraform state is not copied either', () => {
    const state = (rule: unknown) => ({
      version: 4,
      resources: [
        { mode: 'managed', type: 'aws_s3_bucket', name: 'files', instances: [{ attributes: { id: 'f', bucket: 'f', arn: 'arn:aws:s3:::f' } }] },
        { mode: 'managed', type: 'aws_s3_bucket_lifecycle_configuration', name: 'files', instances: [{ attributes: { bucket: 'f', rule: [rule] } }] },
      ],
    });
    const scoped = importTerraformState(state({ status: 'Enabled', expiration: [{ days: 7 }], filter: [{ prefix: 'tmp/', and: [], tag: [] }] }), { catalog });
    expect(scoped.resources[0].properties).toEqual({});
    expect(scoped.notes.map((n) => n.message)).toContainEqual(expect.stringContaining('What aws-viz generates will not have this.'));
    const plain = importTerraformState(state({ status: 'Enabled', prefix: '', expiration: [{ days: 7, date: null, expired_object_delete_marker: false }], filter: [{ prefix: '', and: [], tag: [] }], transition: [] }), { catalog });
    expect(plain.resources[0].properties).toEqual({ expireAfter: '7d' });
  });
});

describe('triggers', () => {
  const TRIGGERS = `
Transform: AWS::Serverless-2016-10-31
Resources:
  Worker:
    Type: AWS::Serverless::Function
    Properties:
      Events:
        Nightly: { Type: Schedule, Properties: { Schedule: rate(1 day), Enabled: false } }
        Hourly: { Type: Schedule, Properties: { Schedule: rate(1 hour) } }
        ListUsers: { Type: Api, Properties: { Path: /admin/users, Method: get, RestApiId: !Ref AdminApi } }
        Health: { Type: HttpApi, Properties: { Path: /health, Method: get } }
        Consume: { Type: SQS, Properties: { Queue: !GetAtt Jobs.Arn, FilterCriteria: { Filters: [{ Pattern: '{"body":{"a":["b"]}}' }] } } }
        Uploaded: { Type: S3, Properties: { Bucket: !Ref Files, Events: 's3:ObjectCreated:*' } }
        Changed: { Type: DynamoDB, Properties: { Stream: !GetAtt Items.StreamArn, StartingPosition: LATEST, BatchSize: 10, BisectBatchOnFunctionError: true } }
        Alerted: { Type: SNS, Properties: { Topic: !Ref Alerts, FilterPolicy: { level: [high] } } }
        Paid: { Type: EventBridgeRule, Properties: { Pattern: { source: [shop], detail: { amount: [{ numeric: ['>', 5] }] } } } }
  AdminApi:
    Type: AWS::Serverless::Api
    Properties: { StageName: prod, Auth: { DefaultAuthorizer: Users, Authorizers: { Users: { UserPoolArn: 'arn:aws:cognito-idp:eu-west-1:111122223333:userpool/x' } } } }
  Jobs: { Type: AWS::SQS::Queue }
  Files: { Type: AWS::S3::Bucket }
  Alerts: { Type: AWS::SNS::Topic }
  Items:
    Type: AWS::DynamoDB::Table
    Properties:
      BillingMode: PAY_PER_REQUEST
      AttributeDefinitions: [{ AttributeName: id, AttributeType: S }]
      KeySchema: [{ AttributeName: id, KeyType: HASH }]
      StreamSpecification: { StreamViewType: NEW_AND_OLD_IMAGES }
`;

  test('events under other names stay the only ones: nothing is added beside them, nothing is turned on or opened', () => {
    const taken = takeOver(TRIGGERS);
    const [before, after] = [taken.before, taken.after].map((t) => t.Resources.Worker.Properties.Events);
    expect(Object.keys(after).sort()).toEqual(Object.keys(before).sort());
    for (const key of ['Nightly', 'Hourly', 'ListUsers', 'Health', 'Consume', 'Paid', 'Uploaded']) expect(after[key]).toMatchObject(key === 'Uploaded' ? { Type: 'S3' } : before[key]);
    expect(after['Nightly']).toEqual(before['Nightly']);
    expect(after['Consume']).toEqual(before['Consume']);
    expect(taken.after.Resources['HttpApiResource']).toBeUndefined();
    expectKept(taken, 'Resources', 'AdminApi');
    // What aws-viz can express it takes over under the name it has.
    expect(taken.plan.model.connections.map((c) => c.eventName).filter(Boolean).sort()).toEqual(['Alerted', 'Changed', 'Hourly', 'Uploaded']);
    expect(taken.notes).toContainEqual(expect.stringMatching(/^AVZ605 The arrow 'Nightly' → 'Worker' shows what is already there.*it is turned off/));
    expect(taken.notes).toContainEqual(expect.stringMatching(/^AVZ605 The arrow 'Jobs' → 'Worker'.*no setting for its FilterCriteria/));
    expect(taken.notes).toContainEqual(expect.stringMatching(/^AVZ605 .*it is an Api event, and aws-viz writes HttpApi/));
    expect(codes(taken.plan).filter((c) => c === 'AVZ606')).toEqual([]);
  });

  test('drift calls neither what was kept nor what the diagram shows a hand edit, until it is changed', () => {
    const { project } = takeOver(`${TRIGGERS}  Orders: { Type: AWS::Events::EventBus, Properties: { Name: orders-prod } }
  Mapping: { Type: AWS::Lambda::EventSourceMapping, Properties: { EventSourceArn: !GetAtt Orphans.Arn, FunctionName: !Ref Worker } }
  Orphans: { Type: AWS::SQS::Queue }
`);
    const drift = () => detectDrift({ plan: project.plan(), catalog, templateText: project.files['template.yaml'] }).differences.map((d) => d.id);
    expect(drift()).toEqual([]);
    project.files['template.yaml'] = project.files['template.yaml'].replace('orders-prod', 'orders-new');
    expect(drift()).toEqual(['/Resources/Orders/Properties/Name']);
  });

  test('a later change of the label changes the event that is there', () => {
    const { project } = takeOver(TRIGGERS);
    project.files['app.drawio'] = project.files['app.drawio'].replace('level=high', 'level=low');
    const plan = project.generate();
    expect(plan.blocked).toBe(false);
    const events = yaml(project.files['template.yaml']).Resources.Worker.Properties.Events;
    expect(events['Alerted'].Properties.FilterPolicy).toEqual({ level: ['low'] });
    expect(Object.keys(events)).toHaveLength(9);
  });

  test('a copied arrow with the name of an event is reported, instead of one event written over the other', () => {
    const plan = memoryProject({
      'app.drawio': drawio({
        shapes: [{ id: 'a', type: 'queue', label: 'A' }, { id: 'b', type: 'queue', label: 'B' }, { id: 'f', type: 'function', label: 'F' }],
        edges: [{ from: 'a', to: 'f', props: { 'aws-viz.event': 'Consume' } }, { from: 'b', to: 'f', props: { 'aws-viz.event': 'Consume' } }],
      }),
    }).plan();
    expect(plan.blocked).toBe(true);
    expect(plan.changeSet.diagnostics.find((d) => d.code === 'AVZ610')!.message).toBe("Two arrows to 'F' stand for its event 'Consume': from 'A' and from 'B'.");
  });

  const SEPARATE = `
Transform: AWS::Serverless-2016-10-31
Resources:
  Worker: { Type: AWS::Serverless::Function, Properties: { Timeout: 10 } }
  Jobs: { Type: AWS::SQS::Queue }
  Alerts: { Type: AWS::SNS::Topic }
  Mapping:
    Type: AWS::Lambda::EventSourceMapping
    Properties: { EventSourceArn: !GetAtt Jobs.Arn, FunctionName: !Ref Worker }
  Sub:
    Type: AWS::SNS::Subscription
    Properties: { TopicArn: !Ref Alerts, Protocol: lambda, Endpoint: !GetAtt Worker.Arn }
  Daily:
    Type: AWS::Events::Rule
    Properties: { ScheduleExpression: rate(1 day), Targets: [{ Id: a, Arn: !GetAtt Worker.Arn }] }
  Http: { Type: AWS::ApiGatewayV2::Api, Properties: { Name: x, ProtocolType: HTTP } }
  HttpRoute: { Type: AWS::ApiGatewayV2::Route, Properties: { ApiId: !Ref Http, RouteKey: GET /a, Target: !Sub 'integrations/\${HttpIntegration}' } }
  HttpIntegration: { Type: AWS::ApiGatewayV2::Integration, Properties: { ApiId: !Ref Http, IntegrationType: AWS_PROXY, IntegrationUri: !GetAtt Worker.Arn } }
  Chat: { Type: AWS::ApiGatewayV2::Api, Properties: { Name: chat, ProtocolType: WEBSOCKET, RouteSelectionExpression: $request.body.type } }
  ChatConnectRoute: { Type: AWS::ApiGatewayV2::Route, Properties: { ApiId: !Ref Chat, RouteKey: $connect, AuthorizationType: AWS_IAM, Target: !Sub 'integrations/\${ChatConnectIntegration}' } }
  ChatConnectIntegration: { Type: AWS::ApiGatewayV2::Integration, Properties: { ApiId: !Ref Chat, IntegrationType: AWS_PROXY, IntegrationUri: !GetAtt Worker.Arn } }
`;

  test('triggers that are resources of their own get no second one', () => {
    const taken = takeOver(SEPARATE);
    expect(Object.keys(taken.after.Resources).sort()).toEqual(Object.keys(taken.before.Resources).sort());
    expect(taken.after.Resources.Worker.Properties.Events).toBeUndefined();
    for (const id of ['Mapping', 'Sub', 'Daily', 'Http', 'HttpRoute', 'Chat', 'ChatConnectRoute']) expectKept(taken, 'Resources', id);
    // They are in the diagram, so the plan does not call them unknown.
    const unknown = taken.plan.changeSet.diagnostics.filter((d) => d.code === 'AVZ406').map((d) => d.message);
    expect(unknown.join()).not.toMatch(/'(Mapping|Sub|Daily|HttpRoute)'/);
  });

  test('without the template, a trigger that can only be shown is reported and not written wider', () => {
    const { drawio: drawing } = importToDrawio(TRIGGERS, { catalog });
    const project = memoryProject({ 'app.drawio': drawing });
    const plan = project.generate();
    const missing = plan.changeSet.diagnostics.filter((d) => d.code === 'AVZ606').map((d) => d.message);
    expect(missing).toHaveLength(5);
    expect(missing).toContainEqual(expect.stringContaining("The arrow 'Nightly' → 'Worker' stands for /Resources/Worker/Properties/Events/Nightly, which is not in template.yaml"));
    expect(Object.keys(yaml(project.files['template.yaml']).Resources.Worker.Properties.Events).sort()).toEqual(['Alerted', 'Changed', 'Hourly', 'Uploaded']);
    const cdk = memoryProject({ 'app.drawio': drawing }, { target: 'cdk' }).plan();
    expect(cdk.changeSet.diagnostics.filter((d) => d.code === 'AVZ606')[0].message).toContain("Target 'cdk' has files of its own");
  });

  test('importing a project that aws-viz wrote, over its lock file, leaves an event with a filter added by hand whole', () => {
    const { drawio: first } = importToDrawio(`
Transform: AWS::Serverless-2016-10-31
Resources:
  Worker: { Type: AWS::Serverless::Function, Properties: { Events: { JobsQueue: { Type: SQS, Properties: { Queue: !GetAtt Jobs.Arn, BatchSize: 10 } } } } }
  Jobs: { Type: AWS::SQS::Queue }
`, { catalog });
    const project = memoryProject({ 'app.drawio': first });
    project.generate();
    project.files['template.yaml'] = project.files['template.yaml'].replace('BatchSize: 10', 'BatchSize: 10\n            FilterCriteria:\n              Filters: []');
    const before = yaml(project.files['template.yaml']).Resources.Worker.Properties.Events;
    expect(before.JobsQueue.Properties.FilterCriteria).toBeDefined();
    project.files['app.drawio'] = importToDrawio(project.files['template.yaml'], { catalog }).drawio;
    expect(project.generate().blocked).toBe(false);
    expect(yaml(project.files['template.yaml']).Resources.Worker.Properties.Events).toEqual(before);
  });

  test('a disabled or filtered trigger in Terraform state is not generated turned on or unfiltered', () => {
    const fn = 'arn:aws:lambda:eu-west-1:111122223333:function:w';
    const queue = 'arn:aws:sqs:eu-west-1:111122223333:jobs';
    const state = (more: object) => ({
      version: 4,
      resources: [
        { mode: 'managed', type: 'aws_lambda_function', name: 'worker', instances: [{ attributes: { arn: fn, function_name: 'w' } }] },
        { mode: 'managed', type: 'aws_sqs_queue', name: 'jobs', instances: [{ attributes: { arn: queue, id: 'jobs' } }] },
        { mode: 'managed', type: 'aws_lambda_event_source_mapping', name: 'm', instances: [{ attributes: { function_arn: fn, event_source_arn: queue, enabled: true, ...more } }] },
      ],
    });
    const drawn = (more: object) => importTerraformState(state(more), { catalog }).connections[0].properties;
    expect(drawn({})).toBeUndefined();
    expect(drawn({ enabled: false })).toEqual({ 'aws-viz.existing': '/Resources/M' });
    expect(drawn({ filter_criteria: [{ filter: [{ pattern: '{}' }] }] })).toEqual({ 'aws-viz.existing': '/Resources/M' });
  });

  test('a rule reaches what is not a function too, and a notification written on the bucket is an arrow', () => {
    const result = importTemplate(
      yaml(`
Resources:
  Audit: { Type: AWS::SQS::Queue }
  Flow: { Type: Custom::Flow }
  Worker: { Type: AWS::Serverless::Function }
  Files: { Type: AWS::S3::Bucket, Properties: { NotificationConfiguration: { LambdaConfigurations: [{ Event: 's3:ObjectRemoved:*', Function: !GetAtt Worker.Arn }] } } }
  ToQueue: { Type: AWS::Events::Rule, Properties: { EventPattern: { source: [a] }, Targets: [{ Id: q, Arn: !GetAtt Audit.Arn }, { Id: f, Arn: !Ref Flow }] } }
  ToFlow: { Type: AWS::Events::Rule, Properties: { EventPattern: { source: [b] }, Targets: [{ Id: f, Arn: !Ref Flow }] } }
`),
      { catalog },
    );
    expect(result.connections.map((c) => [c.from, c.to, c.label])).toEqual([
      ['Default', 'Audit', 'source=a'],
      ['Files', 'Worker', 's3:ObjectRemoved:*'],
      ['ToFlow', 'Flow', ''],
    ]);
    expect(result.connections[1].properties).toEqual({ 'aws-viz.existing': '/Resources/Files/Properties/NotificationConfiguration/LambdaConfigurations/0' });
    expect(result.notes.map((n) => n.message)).toContainEqual("The rule 'ToQueue' also sends events to 'Flow'. aws-viz has no arrow for that, so none was drawn.");
  });
});

describe('permissions', () => {
  const app = (policy: string) => `
Transform: AWS::Serverless-2016-10-31
Parameters: { Team: { Type: String } }
Resources:
  Fn:
    Type: AWS::Serverless::Function
    Properties:
      Policies:
        - Statement: [${policy}]
  Files: { Type: AWS::S3::Bucket }
  Items:
    Type: AWS::DynamoDB::Table
    Properties:
      BillingMode: PAY_PER_REQUEST
      AttributeDefinitions: [{ AttributeName: id, AttributeType: S }]
      KeySchema: [{ AttributeName: id, KeyType: HASH }]
`;
  const added = (t: Taken) => t.plan.changeSet.permissions.added.flatMap((g) => g.actions.map((a) => `${a} ${g.resources.join()}`)).sort();

  test('a prefix written with !Join, or with a named value in !Sub, is kept', () => {
    for (const arn of ["!Join ['', [!GetAtt Files.Arn, '/public/*']]", "!Sub ['${B}/public/*', { B: !GetAtt Files.Arn }]"]) {
      const taken = takeOver(app(`{ Effect: Allow, Action: 's3:GetObject', Resource: ${arn} }`));
      expect(taken.drawing).toContain('prefix=public/');
      expect(added(taken)).toEqual(['s3:GetObject ${Files.Arn}/public/*']);
    }
  });

  test.each([
    ['the location of a bucket', "{ Effect: Allow, Action: 's3:GetBucketLocation', Resource: !GetAtt Files.Arn }"],
    ['a table stream', "{ Effect: Allow, Action: ['dynamodb:GetRecords', 'dynamodb:GetShardIterator'], Resource: !GetAtt Items.StreamArn }"],
    ['one way of reading a table', "{ Effect: Allow, Action: 'dynamodb:GetItem', Resource: !GetAtt Items.Arn }"],
    ['a prefix that depends on a parameter', "{ Effect: Allow, Action: 's3:GetObject', Resource: !Sub '${Files.Arn}/${Team}/*' }"],
    ['one object', "{ Effect: Allow, Action: 's3:GetObject', Resource: !Sub '${Files.Arn}/config.json' }"],
    ['a condition', "{ Effect: Allow, Action: 's3:GetObject', Resource: !Sub '${Files.Arn}/*', Condition: { StringEquals: { 's3:ExistingObjectTag/a': b } } }"],
    ['everything but one action', "{ Effect: Allow, NotAction: 's3:DeleteObject', Resource: !Sub '${Files.Arn}/*' }"],
  ])('%s does not become more', (_what, policy) => {
    const taken = takeOver(app(policy));
    expect(added(taken)).toEqual([]);
    expect(statements(taken.after, 'Fn')).toEqual(statements(taken.before, 'Fn'));
    expect(taken.notes.some((n) => /^AVZ60[35] .*'Fn'/.test(n))).toBe(true);
  });

  test('a permission that already allows all of it is taken over', () => {
    const taken = takeOver(app("{ Effect: Allow, Action: 'dynamodb:*', Resource: [!GetAtt Items.Arn, !Sub 'arn:aws:dynamodb:${AWS::Region}:${AWS::AccountId}:table/${Items}/index/*'] }"));
    expect(taken.plan.model.connections.map((c) => c.intent)).toEqual(['readwrite']);
  });
});

describe('values the diagram has no setting for', () => {
  test('Globals reach the shapes, so other defaults do not replace them', () => {
    const taken = takeOver(`
Transform: AWS::Serverless-2016-10-31
Globals: { Function: { Runtime: python3.12, MemorySize: 1024, Timeout: 300, Tracing: Active } }
Resources:
  A: { Type: AWS::Serverless::Function }
  B: { Type: AWS::Serverless::Function, Properties: { MemorySize: 256 } }
`);
    const of = (id: string) => ({ ...taken.after.Globals.Function, ...taken.after.Resources[id].Properties });
    expect(of('A')).toMatchObject({ Runtime: 'python3.12', MemorySize: 1024, Timeout: 300, Tracing: 'Active' });
    expect(of('B')).toMatchObject({ Runtime: 'python3.12', MemorySize: 256, Timeout: 300 });
  });

  test.each([
    ['beside one that can be expressed', ', { IndexName: plain, KeySchema: [{ AttributeName: d, KeyType: HASH }], Projection: { ProjectionType: ALL } }'],
    ['alone', ''],
  ])('an index with several key attributes stays, with its attributes: %s', (_what, other) => {
    const taken = takeOver(`
Resources:
  Items:
    Type: AWS::DynamoDB::Table
    Properties:
      BillingMode: PAY_PER_REQUEST
      AttributeDefinitions: [${['id', 'a', 'b', 'c', 'd'].map((n) => `{ AttributeName: ${n}, AttributeType: S }`).join(', ')}]
      KeySchema: [{ AttributeName: id, KeyType: HASH }]
      GlobalSecondaryIndexes: [{ IndexName: multi, KeySchema: [{ AttributeName: a, KeyType: HASH }, { AttributeName: b, KeyType: HASH }, { AttributeName: c, KeyType: RANGE }], Projection: { ProjectionType: ALL } }${other}]
`);
    expectKept(taken, 'Resources', 'Items', 'Properties', 'GlobalSecondaryIndexes');
    expectKept(taken, 'Resources', 'Items', 'Properties', 'AttributeDefinitions');
    expect(taken.plan.changeSet.diagnostics.filter((d) => d.code === 'AVZ607').map((d) => d.message)).toEqual([expect.stringContaining("'multi' has keys made of several attributes")]);
    // An index added to the diagram later is asked about, not dropped and not written over the others.
    taken.project.files['app.drawio'] = taken.project.files['app.drawio'].replace('partitionKey="id"', 'partitionKey="id" index.late="e"');
    expect(codes(taken.project.plan())).toContain('AVZ402');
  });

  test('a bus keeps its name, a tag that is not plain text and CORS rules stay', () => {
    const taken = takeOver(`
Parameters: { Team: { Type: String } }
Resources:
  Orders: { Type: AWS::Events::EventBus, Properties: { Name: orders-prod } }
  Jobs: { Type: AWS::SQS::Queue, Properties: { Tags: [{ Key: team, Value: !Ref Team }, { Key: app, Value: shop }] } }
  Files: { Type: AWS::S3::Bucket, Properties: { CorsConfiguration: { CorsRules: [{ AllowedMethods: [PUT, GET], AllowedOrigins: ['https://example.com'] }] } } }
`);
    expectKept(taken, 'Resources', 'Orders', 'Properties', 'Name');
    expectKept(taken, 'Resources', 'Files', 'Properties', 'CorsConfiguration');
    expect(taken.after.Resources.Jobs.Properties.Tags).toEqual(taken.before.Resources.Jobs.Properties.Tags);
    expect(taken.after.Parameters['AllowedDomain']).toBeUndefined();
    expect(taken.notes).toContainEqual(expect.stringContaining("The event bus 'Orders' has the name 'orders-prod'"));
    expect(codes(taken.plan)).toContain('AVZ607');
  });

  test('adopting first and generating later keeps the same things', () => {
    const template = `
Resources:
  Orders: { Type: AWS::Events::EventBus, Properties: { Name: orders-prod } }
  Items:
    Type: AWS::DynamoDB::Table
    Properties:
      BillingMode: PAY_PER_REQUEST
      AttributeDefinitions: [{ AttributeName: id, AttributeType: S }, { AttributeName: at, AttributeType: N }]
      KeySchema: [{ AttributeName: id, KeyType: HASH }]
      GlobalSecondaryIndexes: [{ IndexName: small, KeySchema: [{ AttributeName: at, KeyType: HASH }], Projection: { ProjectionType: KEYS_ONLY } }]
  Worker: { Type: AWS::Lambda::Function, Properties: { Runtime: nodejs24.x, Handler: a.b, Role: x, Code: { ZipFile: x } } }
`;
    const drawing = importToDrawio(template, { catalog }).drawio;
    const project = memoryProject({ 'app.drawio': drawing, 'template.yaml': template });
    const adopted = project.plan({ adoptOnly: true });
    project.files['aws-viz.lock.json'] = JSON.stringify(adopted.lock);
    // The function still stops it, now that there is a lock file.
    expect(codes(project.plan())).toContain('AVZ608');
    project.files['template.yaml'] = template.replace('AWS::Lambda::Function', 'AWS::Serverless::Function').replace('Code: { ZipFile: x }', 'InlineCode: x');
    expect(project.generate().blocked).toBe(false);
    const after = yaml(project.files['template.yaml']).Resources;
    expect(after.Orders.Properties.Name).toBe('orders-prod');
    expect(after.Items.Properties).toMatchObject(yaml(template).Resources.Items.Properties);
  });

  test('a plain CloudFormation function stops generate with an explanation', () => {
    const template = `
Resources:
  Worker: { Type: AWS::Lambda::Function, Properties: { Runtime: nodejs24.x, Handler: index.handler, Role: 'arn:aws:iam::111122223333:role/x', Code: { ZipFile: 'exports.handler = async () => 1;' } } }
`;
    const { drawio: drawing, result } = importToDrawio(template, { catalog });
    expect(result.notes.map((n) => n.message)).toContainEqual(expect.stringContaining("'Worker' is a plain CloudFormation function"));
    const plan = memoryProject({ 'app.drawio': drawing, 'template.yaml': template }).plan();
    expect(plan.blocked).toBe(true);
    const [problem] = plan.changeSet.diagnostics.filter((d) => d.severity === 'error');
    expect(problem).toMatchObject({ code: 'AVZ608', hint: expect.stringContaining('Code to CodeUri') });
  });

  test('a function whose code is somewhere else is named before generate points it at a new handler', () => {
    const { plan } = takeOver(`
Transform: AWS::Serverless-2016-10-31
Resources:
  Worker: { Type: AWS::Serverless::Function, Properties: { CodeUri: ./functions/worker, Handler: app.handler } }
`);
    expect(plan.changeSet.diagnostics.find((d) => d.code === 'AVZ609')!.message).toContain('runs the code of "./functions/worker" now');
  });
});

describe('secrets', () => {
  const VARIABLES = {
    REDIS: 'redis://:PLACEHOLDER@cache.example.com:6379',
    SQL_CONNECTION: 'Server=db.example.com;Password=PLACEHOLDER',
    DB_PWD: 'PLACEHOLDER',
    DB_PASSWORD: 'PLACEHOLDER',
    HEX: 'deadbeefPLACEHOLDER'.replace('PLACEHOLDER', '0123456789abcdef01234567'),
    CALLBACK: 'https://example.com/in?token=PLACEHOLDER',
    HOOK: 'https://hooks.slack.com/services/PLACEHOLDER',
    MODE: 'fast',
  };
  const state = { version: 4, resources: [{ mode: 'managed', type: 'aws_lambda_function', name: 'fn', instances: [{ attributes: { arn: 'arn:aws:lambda:eu-west-1:111122223333:function:f', function_name: 'f', environment: [{ variables: VARIABLES }] } }] }] };
  const text = (options: object) => {
    const result = importTerraformState(state, { catalog, ...options });
    return writeDrawio(importToPages(result, catalog)) + JSON.stringify(result);
  };

  test('no value of a variable in Terraform state is copied; the names are listed', () => {
    const out = text({});
    for (const value of Object.values(VARIABLES)) expect(out).not.toContain(value);
    expect(out).toContain("The values of 8 environment variables of 'Fn' were not copied");
  });

  test('when values are asked for, and in a template, what looks like a secret is left out', () => {
    const out = text({ copyEnvironment: true });
    expect(out).toContain('env.MODE');
    expect(out).not.toMatch(/PLACEHOLDER|deadbeef/);
    const template = importTemplate({ Resources: { Fn: { Type: 'AWS::Serverless::Function', Properties: { Environment: { Variables: VARIABLES } } } } }, { catalog });
    expect(template.resources[0].properties).toEqual({ 'env.MODE': 'fast' });
  });
});
