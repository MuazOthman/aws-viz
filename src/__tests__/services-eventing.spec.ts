import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { drawio, memoryProject, TestPage } from '../testing.js';
import type { Plan } from '../core/plan.js';

// ---- helpers (each services-*.spec.ts carries its own copy, so the files stand alone) ----------
const icon = (name: string) => `shape=mxgraph.aws4.resourceIcon;resIcon=mxgraph.aws4.${name};`;
const shape = (name: string) => `shape=mxgraph.aws4.${name};`;
const sampleText = (name: string) => fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'Sample Files', 'services', `${name}.drawio`), 'utf8');
const projectOf = (page: TestPage) => memoryProject({ 'app.drawio': drawio(page) });
const planOf = (page: TestPage) => projectOf(page).plan();
const resources = (p: Plan) => p.template['Resources'] as Record<string, any>;
const codes = (p: Plan, severity?: string) => p.changeSet.diagnostics.filter((d) => severity === undefined || d.severity === severity).map((d) => d.code);
/** Every action a principal is granted, from the model. */
const actionsOf = (p: Plan, principal: string) => {
  const id = p.model.resources.find((r) => r.logicalId === principal)!.id;
  return p.model.connections.flatMap((c) => c.grants.filter((g) => g.principal === id).flatMap((g) => g.actions)).sort();
};
/** The same items in any order. */
const sorted = (items: unknown[]) => [...items].map((x) => JSON.stringify(x)).sort();
// Not every file uses every helper.
void [icon, shape, projectOf, actionsOf, sorted];
const allActions = (p: Plan) => p.model.connections.flatMap((c) => c.grants.flatMap((g) => g.actions));
const hasCfnLint = spawnSync('cfn-lint', ['--version'], { encoding: 'utf8' }).status === 0;
/** Lines of cfn-lint output that are errors. Warnings and notes are not failures. */
function lintErrors(name: string, text: string): string[] {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avz-services-'));
  try {
    fs.writeFileSync(path.join(dir, name), text);
    const r = spawnSync('cfn-lint', ['--format', 'parseable', name], { cwd: dir, encoding: 'utf8' });
    return `${r.stdout}${r.stderr}`.split('\n').filter((line) => /:E\d{4}:/.test(line) || /^E\d{4}\b/.test(line));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
/** The sample generates without errors, passes cfn-lint, and a second run changes nothing. */
function checkSample(name: string): void {
  describe(`sample ${name}.drawio`, () => {
    const project = memoryProject({ 'app.drawio': sampleText(name) });
    const first = project.generate();
    test('generates without errors and uses every shape and arrow', () => {
      expect(codes(first, 'error')).toEqual([]);
      expect(first.blocked).toBe(false);
      expect(first.model.unused).toEqual([]);
      expect(first.model.connections.length).toBeGreaterThan(0);
    });
    test('grants no wildcard actions', () => {
      expect(allActions(first).filter((a) => a.includes('*'))).toEqual([]);
    });
    test('a second generate changes nothing', () => {
      const second = project.plan();
      expect(second.changeSet.files).toEqual([]);
      expect(second.changeSet.resources).toEqual([]);
    });
    (hasCfnLint ? test : test.skip)('the template passes cfn-lint with no errors', () => {
      expect(lintErrors('template.yaml', project.files['template.yaml'])).toEqual([]);
    }, 120000);
  });
}
// -------------------------------------------------------------------------------------------------

checkSample('eventing');

/** Finds a circular dependency between resources of a template, as CloudFormation would. */
function findCycle(template: Record<string, any>): string[] | undefined {
  const names = new Set(Object.keys(template['Resources']));
  const collect = (node: any, out: Set<string>): void => {
    if (Array.isArray(node)) return node.forEach((x) => collect(x, out));
    if (!node || typeof node !== 'object') return;
    for (const [k, v] of Object.entries<any>(node)) {
      if (k === 'Ref' && typeof v === 'string') out.add(v);
      else if (k === 'Fn::GetAtt') out.add(Array.isArray(v) ? v[0] : String(v).split('.')[0]);
      else if (k === 'Fn::Sub') for (const m of String(Array.isArray(v) ? v[0] : v).matchAll(/\$\{([A-Za-z0-9]+)(\.[^}]*)?\}/g)) out.add(m[1]);
      else if (k === 'DependsOn') ([] as string[]).concat(v).forEach((x) => out.add(x));
      else collect(v, out);
    }
  };
  const deps = new Map<string, string[]>();
  for (const [name, body] of Object.entries(template['Resources'])) {
    const out = new Set<string>();
    collect(body, out);
    out.delete(name);
    deps.set(name, [...out].filter((x) => names.has(x)));
  }
  const state = new Map<string, number>();
  const stack: string[] = [];
  const visit = (n: string): string[] | undefined => {
    if (state.get(n) === 2) return undefined;
    if (state.get(n) === 1) return [...stack.slice(stack.indexOf(n)), n];
    state.set(n, 1);
    stack.push(n);
    for (const d of deps.get(n) ?? []) {
      const cycle = visit(d);
      if (cycle) return cycle;
    }
    stack.pop();
    state.set(n, 2);
    return undefined;
  };
  for (const n of names) {
    const cycle = visit(n);
    if (cycle) return cycle;
  }
  return undefined;
}

describe('event bus to queues, topics, workflows and buses', () => {
  const busPage = (target: TestPage['shapes'][number], label: string, extra: Partial<TestPage> = {}): TestPage => ({
    shapes: [{ id: 'bus', type: 'bus', label: 'Orders' }, { ...target, id: 't' }, ...(extra.shapes ?? [])],
    edges: [{ from: 'bus', to: 't', label }, ...(extra.edges ?? [])],
  });

  test('bus → queue creates a rule with the queue as target, and a policy statement for that rule only', () => {
    const p = planOf(busPage({ type: 'queue', label: 'Audit' } as any, 'source=orders\ndetail-type=OrderPlaced'));
    expect(codes(p)).toEqual([]);
    expect(resources(p)['OrdersToAuditRule']).toEqual({
      Type: 'AWS::Events::Rule',
      Properties: { EventBusName: { Ref: 'Orders' }, EventPattern: { 'detail-type': ['OrderPlaced'], source: ['orders'] }, State: 'ENABLED', Targets: [{ Id: 'Target', Arn: { 'Fn::GetAtt': ['Audit', 'Arn'] } }] },
    });
    expect(resources(p)['AuditPolicy'].Properties.PolicyDocument.Statement).toEqual([{
      Effect: 'Allow', Principal: { Service: 'events.amazonaws.com' }, Action: 'sqs:SendMessage', Resource: { 'Fn::GetAtt': ['Audit', 'Arn'] },
      Condition: { ArnEquals: { 'aws:SourceArn': { 'Fn::GetAtt': ['OrdersToAuditRule', 'Arn'] } } },
    }]);
    expect(actionsOf(p, 'Orders')).toEqual(['sqs:SendMessage']);
    // No role is needed for a queue.
    expect(Object.values(resources(p)).filter((r) => r.Type === 'AWS::IAM::Role')).toEqual([]);
  });

  test('a queue fed by a bus and a topic has one policy with both statements', () => {
    const p = planOf(busPage({ type: 'queue', label: 'Audit' } as any, 'source=orders', { shapes: [{ id: 'topic', type: 'topic', label: 'News' }], edges: [{ from: 'topic', to: 't' }] }));
    expect(codes(p, 'error')).toEqual([]);
    expect(Object.values(resources(p)).filter((r) => r.Type === 'AWS::SQS::QueuePolicy')).toHaveLength(1);
    expect(resources(p)['AuditPolicy'].Properties.PolicyDocument.Statement.map((s: any) => s.Principal.Service).sort()).toEqual(['events.amazonaws.com', 'sns.amazonaws.com']);
  });

  test('bus → topic adds a statement to the one policy of the topic', () => {
    const p = planOf(busPage({ type: 'topic', label: 'Alerts' } as any, 'source=orders'));
    expect(codes(p)).toEqual([]);
    expect(resources(p)['OrdersToAlertsRule'].Properties.Targets).toEqual([{ Id: 'Target', Arn: { Ref: 'Alerts' } }]);
    expect(resources(p)['AlertsPolicy']).toEqual({
      Type: 'AWS::SNS::TopicPolicy',
      Properties: {
        Topics: [{ Ref: 'Alerts' }],
        PolicyDocument: { Version: '2012-10-17', Statement: [{ Effect: 'Allow', Principal: { Service: 'events.amazonaws.com' }, Action: 'sns:Publish', Resource: { Ref: 'Alerts' }, Condition: { ArnEquals: { 'aws:SourceArn': { 'Fn::GetAtt': ['OrdersToAlertsRule', 'Arn'] } } } }] },
      },
    });
  });

  test('bus → workflow and bus → bus use a role with exactly one action on that target', () => {
    const toFlow = planOf(busPage({ type: icon('step_functions'), label: 'Refund', props: { definition: 'refund.asl.json' } } as any, 'source=orders'));
    expect(codes(toFlow)).toEqual([]);
    expect(resources(toFlow)['OrdersToRefundRule'].Properties.Targets).toEqual([{ Id: 'Target', Arn: { Ref: 'Refund' }, RoleArn: { 'Fn::GetAtt': ['OrdersToRefundRuleRole', 'Arn'] } }]);
    expect(resources(toFlow)['OrdersToRefundRuleRole'].Properties.Policies[0].PolicyDocument.Statement).toEqual([{ Effect: 'Allow', Action: ['states:StartExecution'], Resource: [{ Ref: 'Refund' }] }]);
    expect(resources(toFlow)['OrdersToRefundRuleRole'].Properties.AssumeRolePolicyDocument.Statement[0].Principal).toEqual({ Service: 'events.amazonaws.com' });
    const toBus = planOf(busPage({ type: 'bus', label: 'Analytics' } as any, 'source=orders'));
    expect(codes(toBus)).toEqual([]);
    expect(resources(toBus)['OrdersToAnalyticsRuleRole'].Properties.Policies[0].PolicyDocument.Statement).toEqual([{ Effect: 'Allow', Action: ['events:PutEvents'], Resource: [{ 'Fn::GetAtt': ['Analytics', 'Arn'] }] }]);
    expect(resources(toBus)['OrdersToAnalyticsRule'].Properties.EventBusName).toEqual({ Ref: 'Orders' });
  });

  test('an arrow from a bus with no filter is an error, whatever the target', () => {
    for (const target of [{ type: 'queue', label: 'T' }, { type: 'topic', label: 'T' }, { type: 'bus', label: 'T' }, { type: icon('step_functions'), label: 'T', props: { definition: 'x.asl.json' } }]) {
      const p = planOf(busPage(target as any, ''));
      expect(codes(p, 'error')).toEqual(['AVZ305']);
      expect(p.blocked).toBe(true);
    }
  });

  test('retries, a dead-letter queue and the default bus', () => {
    const p = planOf({ shapes: [{ id: 'bus', type: 'bus', label: 'default' }, { id: 'q', type: 'queue', label: 'Audit' }, { id: 'd', type: 'queue', label: 'Failed' }], edges: [{ from: 'bus', to: 'q', label: 'source=aws.ec2\nretries=2\ndlq=Failed' }] });
    expect(codes(p, 'error')).toEqual([]);
    const rule = resources(p)['DefaultToAuditRule'].Properties;
    expect(rule.EventBusName).toBeUndefined();
    expect(rule.Targets[0]).toEqual({ Id: 'Target', Arn: { 'Fn::GetAtt': ['Audit', 'Arn'] }, RetryPolicy: { MaximumRetryAttempts: 2 }, DeadLetterConfig: { Arn: { 'Fn::GetAtt': ['Failed', 'Arn'] } } });
    expect(codes(planOf({ shapes: [{ id: 'bus', type: 'bus', label: 'Orders' }, { id: 'q', type: 'queue', label: 'Audit' }], edges: [{ from: 'bus', to: 'q', label: 'source=orders\ndlq=Missing' }] }), 'error')).toEqual(['AVZ310']);
  });
});

describe('bucket notifications to queues, topics and buses', () => {
  const page = (target: any, label = '', bucketProps?: Record<string, string>): TestPage => ({
    shapes: [{ id: 'b', type: 'bucket', label: 'Uploads', ...(bucketProps ? { props: bucketProps } : {}) }, { ...target, id: 't' }],
    edges: [{ from: 'b', to: 't', label }],
  });

  test('an unlabelled arrow to a queue notifies it of s3:ObjectCreated:*', () => {
    const p = planOf(page({ type: 'queue', label: 'Jobs' }));
    expect(codes(p)).toEqual([]);
    expect(resources(p)['Uploads'].Properties.NotificationConfiguration).toEqual({ QueueConfigurations: [{ Event: 's3:ObjectCreated:*', Queue: { 'Fn::GetAtt': ['Jobs', 'Arn'] } }] });
    expect(actionsOf(p, 'Uploads')).toEqual(['sqs:SendMessage']);
  });

  test('the queue has one policy, created before the bucket, and there is no circular dependency', () => {
    const p = planOf(page({ type: 'queue', label: 'Jobs' }));
    expect(Object.values(resources(p)).filter((r) => r.Type === 'AWS::SQS::QueuePolicy')).toHaveLength(1);
    expect(resources(p)['JobsPolicy'].Properties.PolicyDocument.Statement).toEqual([{
      Effect: 'Allow', Principal: { Service: 's3.amazonaws.com' }, Action: 'sqs:SendMessage', Resource: { 'Fn::GetAtt': ['Jobs', 'Arn'] },
      Condition: { StringEquals: { 'aws:SourceAccount': { Ref: 'AWS::AccountId' } } },
    }]);
    expect(resources(p)['Uploads'].DependsOn).toEqual(['JobsPolicy']);
    expect(findCycle(p.template)).toBeUndefined();
  });

  test('event names, prefix and suffix on an arrow to a topic', () => {
    const p = planOf(page({ type: 'topic', label: 'Notices' }, 's3:ObjectRemoved:*\nprefix=in/\nsuffix=.pdf'));
    expect(codes(p)).toEqual([]);
    expect(resources(p)['Uploads'].Properties.NotificationConfiguration).toEqual({
      TopicConfigurations: [{ Event: 's3:ObjectRemoved:*', Topic: { Ref: 'Notices' }, Filter: { S3Key: { Rules: [{ Name: 'prefix', Value: 'in/' }, { Name: 'suffix', Value: '.pdf' }] } } }],
    });
    expect(resources(p)['NoticesPolicy'].Properties.PolicyDocument.Statement).toEqual([{
      Effect: 'Allow', Principal: { Service: 's3.amazonaws.com' }, Action: 'sns:Publish', Resource: { Ref: 'Notices' },
      Condition: { StringEquals: { 'aws:SourceAccount': { Ref: 'AWS::AccountId' } } },
    }]);
    expect(resources(p)['Uploads'].DependsOn).toEqual(['NoticesPolicy']);
    expect(findCycle(p.template)).toBeUndefined();
  });

  test('a bucket that notifies a queue, a topic and a function still has no circular dependency', () => {
    const p = planOf({
      shapes: [{ id: 'b', type: 'bucket', label: 'Uploads' }, { id: 'q', type: 'queue', label: 'Jobs' }, { id: 'n', type: 'topic', label: 'Notices' }, { id: 'f', type: 'function', label: 'Worker' }],
      edges: [{ from: 'b', to: 'q', label: 'prefix=a/' }, { from: 'b', to: 'n', label: 'prefix=b/' }, { from: 'q', to: 'f' }, { from: 'n', to: 'q' }],
    });
    expect(codes(p, 'error')).toEqual([]);
    expect(findCycle(p.template)).toBeUndefined();
    expect(resources(p)['JobsPolicy'].Properties.PolicyDocument.Statement.map((s: any) => s.Principal.Service).sort()).toEqual(['s3.amazonaws.com', 'sns.amazonaws.com']);
  });

  test('bucket → default bus turns on EventBridge notifications; another bus also gets a forwarding rule', () => {
    const toDefault = planOf(page({ type: 'bus', label: 'default' }));
    expect(codes(toDefault)).toEqual([]);
    expect(resources(toDefault)['Uploads'].Properties.NotificationConfiguration).toEqual({ EventBridgeConfiguration: { EventBridgeEnabled: true } });
    expect(Object.values(resources(toDefault)).filter((r) => r.Type === 'AWS::Events::Rule')).toEqual([]);
    const toCustom = planOf(page({ type: 'bus', label: 'Files' }, 'prefix=in/'));
    expect(codes(toCustom)).toEqual([]);
    expect(resources(toCustom)['UploadsToFilesRule'].Properties).toEqual({
      EventPattern: { source: ['aws.s3'], 'detail-type': ['Object Created'], detail: { bucket: { name: [{ Ref: 'Uploads' }] }, object: { key: [{ prefix: 'in/' }] } } },
      State: 'ENABLED',
      Targets: [{ Id: 'Target', Arn: { 'Fn::GetAtt': ['Files', 'Arn'] }, RoleArn: { 'Fn::GetAtt': ['UploadsToFilesRuleRole', 'Arn'] } }],
    });
    expect(resources(toCustom)['UploadsToFilesRuleRole'].Properties.Policies[0].PolicyDocument.Statement).toEqual([{ Effect: 'Allow', Action: ['events:PutEvents'], Resource: [{ 'Fn::GetAtt': ['Files', 'Arn'] }] }]);
  });

  test('a bucket that already exists, and a label that is not an S3 event, are errors', () => {
    const external = planOf(page({ type: 'queue', label: 'Jobs' }, '', { external: 'existing-bucket' }));
    expect(codes(external, 'error')).toEqual(['AVZ352']);
    expect(external.blocked).toBe(true);
    expect(codes(planOf(page({ type: 'queue', label: 'Jobs' }, 'created')), 'error')).toEqual(['AVZ302']);
  });
});

describe('schedule to queues, topics and workflows', () => {
  const page = (target: any, label = '', props: Record<string, string> | undefined = { expression: 'rate(1 hour)' }): TestPage => ({
    shapes: [{ id: 's', type: 'schedule', label: 'Hourly', ...(props ? { props } : {}) }, { ...target, id: 't' }],
    edges: [{ from: 's', to: 't', label }],
  });

  test('schedule → queue creates a Scheduler schedule whose role can send to that queue only', () => {
    const p = planOf(page({ type: 'queue', label: 'Jobs' }));
    expect(codes(p)).toEqual([]);
    expect(resources(p)['HourlyToJobsSchedule']).toEqual({
      Type: 'AWS::Scheduler::Schedule',
      Properties: { ScheduleExpression: 'rate(1 hour)', FlexibleTimeWindow: { Mode: 'OFF' }, State: 'ENABLED', Target: { Arn: { 'Fn::GetAtt': ['Jobs', 'Arn'] }, RoleArn: { 'Fn::GetAtt': ['HourlyToJobsScheduleRole', 'Arn'] } } },
    });
    const role = resources(p)['HourlyToJobsScheduleRole'].Properties;
    expect(role.AssumeRolePolicyDocument.Statement).toEqual([{ Effect: 'Allow', Principal: { Service: 'scheduler.amazonaws.com' }, Action: 'sts:AssumeRole', Condition: { StringEquals: { 'aws:SourceAccount': { Ref: 'AWS::AccountId' } } } }]);
    expect(role.Policies[0].PolicyDocument.Statement).toEqual([{ Effect: 'Allow', Action: ['sqs:SendMessage'], Resource: [{ 'Fn::GetAtt': ['Jobs', 'Arn'] }] }]);
  });

  test('schedule → topic and schedule → workflow grant sns:Publish and states:StartExecution', () => {
    const toTopic = planOf(page({ type: 'topic', label: 'Digest' }));
    expect(actionsOf(toTopic, 'Hourly')).toEqual(['sns:Publish']);
    expect(resources(toTopic)['HourlyToDigestSchedule'].Properties.Target.Arn).toEqual({ Ref: 'Digest' });
    const toFlow = planOf(page({ type: icon('step_functions'), label: 'Report', props: { definition: 'report.asl.json' } }, "input={'kind':'daily','n':1}", { expression: 'cron(0 6 * * ? *)', timezone: 'Asia/Dubai' }));
    expect(codes(toFlow)).toEqual([]);
    expect(actionsOf(toFlow, 'Hourly')).toEqual(['states:StartExecution']);
    expect(resources(toFlow)['HourlyToReportSchedule'].Properties).toMatchObject({ ScheduleExpression: 'cron(0 6 * * ? *)', ScheduleExpressionTimezone: 'Asia/Dubai', Target: { Arn: { Ref: 'Report' }, Input: '{"kind":"daily","n":1}' } });
  });

  test('a schedule with no expression uses the daily parameter, with a warning', () => {
    const p = planOf(page({ type: 'queue', label: 'Jobs' }, '', {}));
    expect(codes(p)).toEqual(['AVZ308']);
    expect((p.template['Parameters'] as any)['HourlyExpression']).toEqual({ Type: 'String', Default: 'rate(1 day)' });
    expect(resources(p)['HourlyToJobsSchedule'].Properties.ScheduleExpression).toEqual({ Ref: 'HourlyExpression' });
  });

  test('an expression that is not one, and an unknown option, are errors', () => {
    expect(codes(planOf(page({ type: 'queue', label: 'Jobs' }, '', { expression: 'every hour' })), 'error')).toEqual(['AVZ203']);
    expect(codes(planOf(page({ type: 'queue', label: 'Jobs' }, 'payload=x')), 'error')).toEqual(['AVZ302']);
  });
});

describe('EventBridge pipe', () => {
  const pipe = { id: 'p', type: shape('eventbridge_pipes'), label: 'Mover' };

  test('queue → pipe → function: the role can receive from that queue and invoke that function, and nothing else', () => {
    const project = projectOf({ shapes: [{ id: 'q', type: 'queue', label: 'Inbox' }, pipe, { id: 'f', type: 'function', label: 'Handle' }], edges: [{ from: 'q', to: 'p' }, { from: 'p', to: 'f' }] });
    const p = project.generate();
    expect(codes(p)).toEqual([]);
    expect(resources(p)['Mover']).toEqual({
      Type: 'AWS::Pipes::Pipe',
      Properties: { RoleArn: { 'Fn::GetAtt': ['MoverRole', 'Arn'] }, Source: { 'Fn::GetAtt': ['Inbox', 'Arn'] }, Target: { 'Fn::GetAtt': ['Handle', 'Arn'] }, TargetParameters: { LambdaFunctionParameters: { InvocationType: 'REQUEST_RESPONSE' } } },
    });
    const role = resources(p)['MoverRole'].Properties;
    expect(role.AssumeRolePolicyDocument.Statement[0]).toEqual({ Effect: 'Allow', Principal: { Service: 'pipes.amazonaws.com' }, Action: 'sts:AssumeRole', Condition: { StringEquals: { 'aws:SourceAccount': { Ref: 'AWS::AccountId' } } } });
    expect(sorted(role.Policies[0].PolicyDocument.Statement)).toEqual(sorted([
      { Effect: 'Allow', Action: ['sqs:ReceiveMessage', 'sqs:DeleteMessage', 'sqs:GetQueueAttributes'], Resource: [{ 'Fn::GetAtt': ['Inbox', 'Arn'] }] },
      { Effect: 'Allow', Action: ['lambda:InvokeFunction'], Resource: [{ 'Fn::GetAtt': ['Handle', 'Arn'] }] },
    ]));
    // The function is invoked by the pipe, not by the queue: no event source mapping.
    expect(resources(p)['Handle'].Properties.Events).toBeUndefined();
    expect(project.files['src/generated/Handle.ts']).toContain('export type Event = unknown[];');
  });

  test('stream → pipe → workflow, queue and bus', () => {
    const page = (target: any, sourceLabel = '', targetLabel = ''): TestPage => ({ shapes: [{ id: 's', type: icon('kinesis_data_streams'), label: 'Clicks' }, pipe, { ...target, id: 't' }], edges: [{ from: 's', to: 'p', label: sourceLabel }, { from: 'p', to: 't', label: targetLabel }] });
    const toFlow = planOf(page({ type: icon('step_functions'), label: 'Flow', props: { definition: 'flow.asl.json' } }, 'batch=10\nwindow=5s\nstart=TRIM_HORIZON'));
    expect(codes(toFlow)).toEqual([]);
    expect(resources(toFlow)['Mover'].Properties).toMatchObject({
      Source: { 'Fn::GetAtt': ['Clicks', 'Arn'] }, SourceParameters: { KinesisStreamParameters: { StartingPosition: 'TRIM_HORIZON', BatchSize: 10, MaximumBatchingWindowInSeconds: 5 } },
      Target: { Ref: 'Flow' }, TargetParameters: { StepFunctionStateMachineParameters: { InvocationType: 'FIRE_AND_FORGET' } },
    });
    expect(actionsOf(toFlow, 'Mover')).toEqual(['kinesis:DescribeStream', 'kinesis:DescribeStreamSummary', 'kinesis:GetRecords', 'kinesis:GetShardIterator', 'kinesis:ListShards', 'states:StartExecution']);
    const toQueue = planOf(page({ type: 'queue', label: 'Out' }));
    expect(resources(toQueue)['Mover'].Properties.SourceParameters).toEqual({ KinesisStreamParameters: { StartingPosition: 'LATEST' } });
    expect(actionsOf(toQueue, 'Mover')).toContain('sqs:SendMessage');
    const toBus = planOf(page({ type: 'bus', label: 'Events' }, '', 'source=clicks\ndetailType=Click'));
    expect(codes(toBus)).toEqual([]);
    expect(resources(toBus)['Mover'].Properties.TargetParameters).toEqual({ EventBridgeEventBusParameters: { Source: 'clicks', DetailType: 'Click' } });
    expect(actionsOf(toBus, 'Mover')).toContain('events:PutEvents');
  });

  test('a pipe needs exactly one source and one target', () => {
    const noTarget = planOf({ shapes: [{ id: 'q', type: 'queue', label: 'Inbox' }, pipe], edges: [{ from: 'q', to: 'p' }] });
    expect(codes(noTarget, 'error')).toEqual(['AVZ350']);
    expect(noTarget.blocked).toBe(true);
    expect(resources(noTarget)['Mover']).toBeUndefined();
    const noSource = planOf({ shapes: [pipe, { id: 'f', type: 'function', label: 'Handle' }], edges: [{ from: 'p', to: 'f' }] });
    expect(codes(noSource, 'error')).toEqual(['AVZ350']);
    const twoSources = planOf({ shapes: [{ id: 'q', type: 'queue', label: 'A' }, { id: 'r', type: 'queue', label: 'B' }, pipe, { id: 'f', type: 'function', label: 'Handle' }], edges: [{ from: 'q', to: 'p' }, { from: 'r', to: 'p' }, { from: 'p', to: 'f' }] });
    expect(codes(twoSources, 'error')).toEqual(['AVZ350']);
    // A topic can't feed a pipe.
    const wrong = planOf({ shapes: [{ id: 't', type: 'topic', label: 'News' }, pipe, { id: 'f', type: 'function', label: 'Handle' }], edges: [{ from: 't', to: 'p' }, { from: 'p', to: 'f' }] });
    expect(codes(wrong, 'error')).toContain('AVZ301');
  });
});
