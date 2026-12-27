/** Tests of src/core/ops: the deployment pipeline (T-14) and the alarms and dashboard (T-13). */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parse } from 'yaml';
import { defaultCatalog } from '../core/kinds/index.js';
import { ALARM_SETTINGS, alarmResources, dashboardBody, DEPLOY_ROLE_VARIABLE, emitAlarms, OIDC_TRUST_POLICY, PIPELINE_ACTIONS, PIPELINE_EXPLANATION, PIPELINE_PATH, pipelineTemplate } from '../core/ops/index.js';
import { drawio, memoryProject } from '../testing.js';

const catalog = defaultCatalog();

describe('pipelineTemplate', () => {
  const files = pipelineTemplate('github', { environments: ['dev', 'prod'], region: 'eu-west-1', stackName: 'orders', nodeVersion: 24, awsVizVersion: '1.2.3' });
  const text = files[PIPELINE_PATH];
  const workflow = parse(text);
  type Step = { uses?: string; run?: string; with?: Record<string, unknown>; env?: Record<string, string> };
  const steps = (job: string): Step[] => workflow.jobs[job].steps;

  it('is one workflow file that parses', () => {
    expect(Object.keys(files)).toEqual(['.github/workflows/deploy.yml']);
    expect(workflow.name).toBe('Deploy');
    expect(workflow.on).toEqual({ push: { branches: ['main'] } });
    expect(Object.keys(workflow.jobs)).toEqual(['build', 'deploy-dev', 'deploy-prod']);
    expect(text.endsWith('\n')).toBe(true);
    expect(pipelineTemplate('github', { environments: ['dev', 'prod'], region: 'eu-west-1', stackName: 'orders', nodeVersion: 24, awsVizVersion: '1.2.3' })).toEqual(files);
  });

  it('checks the generated files, tests, builds once and deploys to each environment in order', () => {
    const build = steps('build').map((s) => s.run ?? s.uses);
    expect(build).toEqual([PIPELINE_ACTIONS.checkout, PIPELINE_ACTIONS.setupNode, 'npm ci', 'npx --yes @muazothman/aws-viz@1.2.3 generate --check', 'npm test --if-present', PIPELINE_ACTIONS.setupSam, 'PATH="$PATH:$PWD/node_modules/.bin" sam build', PIPELINE_ACTIONS.uploadArtifact]);
    expect(workflow.jobs['deploy-dev'].needs).toBe('build');
    expect(workflow.jobs['deploy-prod'].needs).toBe('deploy-dev');
    for (const env of ['dev', 'prod']) {
      const job = workflow.jobs[`deploy-${env}`];
      expect(job.environment).toBe(env);
      const deploy = steps(`deploy-${env}`).find((s) => s.run?.startsWith('sam deploy'))!;
      expect(deploy.env).toEqual({ ENVIRONMENT: env });
      expect(deploy.run).toContain('--stack-name "$STACK_NAME-$ENVIRONMENT"');
      expect(deploy.run).toContain('--parameter-overrides "EnvironmentName=$ENVIRONMENT"');
      expect(deploy.run).not.toContain('\n');
      expect(steps(`deploy-${env}`).some((s) => s.run?.includes('sam build') || s.uses?.startsWith('actions/checkout'))).toBe(false);
    }
    expect(workflow.env).toEqual({ AWS_REGION: 'eu-west-1', STACK_NAME: 'orders' });
    expect(workflow.concurrency).toEqual({ group: 'deploy', 'cancel-in-progress': false });
  });

  it('uses short-lived credentials through OIDC and no stored keys', () => {
    for (const env of ['dev', 'prod']) {
      const creds = steps(`deploy-${env}`).find((s) => s.uses === PIPELINE_ACTIONS.awsCredentials)!;
      expect(creds.with).toEqual({ 'role-to-assume': `\${{ vars.${DEPLOY_ROLE_VARIABLE} }}`, 'aws-region': 'eu-west-1' });
    }
    expect(text).not.toMatch(/secrets\./i);
    expect(text).not.toMatch(/AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN|aws-access-key-id|aws-secret-access-key|password/i);
    // Expressions appear only where the role is named, never in a script.
    expect(text.match(/\$\{\{[^}]*\}\}/g)).toEqual([`\${{ vars.${DEPLOY_ROLE_VARIABLE} }}`, `\${{ vars.${DEPLOY_ROLE_VARIABLE} }}`]);
    for (const job of Object.keys(workflow.jobs)) for (const s of steps(job)) expect(s.run ?? '').not.toContain('${{');
  });

  it('gives id-token: write to the deployment jobs only', () => {
    expect(workflow.permissions).toEqual({});
    expect(workflow.jobs.build.permissions).toEqual({ contents: 'read' });
    expect(workflow.jobs['deploy-dev'].permissions).toEqual({ 'id-token': 'write', contents: 'read' });
    expect(workflow.jobs['deploy-prod'].permissions).toEqual({ 'id-token': 'write', contents: 'read' });
    expect(text.match(/id-token: write/g)).toHaveLength(2);
    expect(text).not.toMatch(/write-all|contents: write/);
    expect(steps('build').find((s) => s.uses === PIPELINE_ACTIONS.checkout)!.with).toEqual({ 'persist-credentials': false });
  });

  it('has defaults, and refuses names that could change the workflow', () => {
    const d = parse(pipelineTemplate('github', { environments: ['prod'] })[PIPELINE_PATH]);
    expect(d.env).toEqual({ AWS_REGION: 'us-east-1', STACK_NAME: 'my-app' });
    expect(Object.keys(d.jobs)).toEqual(['build', 'deploy-prod']);
    expect(d.jobs.build.steps[1].with).toEqual({ 'node-version': 26 });
    expect(d.jobs.build.steps[3].run).toBe('npx --yes @muazothman/aws-viz generate --check');
    expect(() => pipelineTemplate('github', { environments: [] })).toThrow(/at least one/);
    expect(() => pipelineTemplate('github', { environments: ['dev', 'Dev'] })).toThrow(/own name/);
    for (const bad of ['dev\n  permissions: write-all', 'a b', '${{ secrets.X }}', 'x: y', '', '-dev', '"x"']) expect(() => pipelineTemplate('github', { environments: [bad] })).toThrow(/can't be used/);
    expect(() => pipelineTemplate('github', { environments: ['dev'], region: 'us-east-1\nx: y' })).toThrow();
    expect(() => pipelineTemplate('github', { environments: ['dev'], stackName: '$(id)' })).toThrow();
    expect(() => pipelineTemplate('github', { environments: ['dev'], awsVizVersion: 'latest; id' })).toThrow();
    expect(() => pipelineTemplate('github', { environments: ['dev'], nodeVersion: 22.5 })).toThrow();
    expect(() => pipelineTemplate('gitlab' as 'github', { environments: ['dev'] })).toThrow(/no pipeline template/);
  });

  it('comes with the trust policy and an explanation', () => {
    const policy = JSON.parse(OIDC_TRUST_POLICY);
    const statement = policy.Statement[0];
    expect(statement.Action).toBe('sts:AssumeRoleWithWebIdentity');
    expect(statement.Principal.Federated).toBe('arn:aws:iam::<ACCOUNT_ID>:oidc-provider/token.actions.githubusercontent.com');
    expect(statement.Condition.StringEquals).toEqual({
      'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
      'token.actions.githubusercontent.com:sub': 'repo:<GITHUB_OWNER>/<GITHUB_REPOSITORY>:environment:<ENVIRONMENT>',
    });
    // The subject is pinned exactly: no wildcard that would let another repository or branch in.
    expect(JSON.stringify(statement.Condition)).not.toMatch(/\*|StringLike/);
    for (const word of ['<ACCOUNT_ID>', '<GITHUB_OWNER>', '<GITHUB_REPOSITORY>', '<ENVIRONMENT>', DEPLOY_ROLE_VARIABLE, 'Required reviewers', 'stores no AWS keys']) expect(PIPELINE_EXPLANATION).toContain(word);
  });
});

describe('emitAlarms', () => {
  const DIAGRAM = drawio({
    shapes: [
      { id: 'api', type: 'function', label: 'Place Order', props: { timeout: '10' } },
      { id: 'w', type: 'function', label: 'Worker' },
      { id: 'q', type: 'queue', label: 'Orders', props: { dlq: 'true' } },
      { id: 'q2', type: 'queue', label: 'Emails', props: { dlq: 'Failed Emails' } },
      { id: 'd', type: 'queue', label: 'Failed Emails' },
      { id: 't', type: 'table', label: 'Items' },
    ],
    edges: [
      { id: 'e1', from: 'api', to: 'q', label: 'send' },
      { id: 'e2', from: 'q', to: 'w' },
      { id: 'e3', from: 'w', to: 'q2', label: 'send' },
      { id: 'e4', from: 'w', to: 't', label: 'write' },
    ],
  });
  const planned = () => memoryProject({ 'app.drawio': DIAGRAM }).plan();
  type Res = { Type: string; Properties: Record<string, any> };
  const alarms = (options = {}) => emitAlarms(planned().model, catalog, options) as Record<string, Res>;

  it('makes the expected alarms for one diagram', () => {
    const p = planned();
    expect(p.model.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    const out = alarms();
    expect(Object.keys(out)).toEqual([
      'PlaceOrderErrorsAlarm', 'PlaceOrderThrottlesAlarm', 'PlaceOrderDurationAlarm',
      'WorkerErrorsAlarm', 'WorkerThrottlesAlarm', 'WorkerDurationAlarm',
      'EmailsAgeAlarm', 'FailedEmailsMessagesAlarm', 'OrdersAgeAlarm', 'OrdersDLQMessagesAlarm',
      'OperationsDashboard',
    ]);
    expect(out['PlaceOrderErrorsAlarm']).toEqual({
      Type: 'AWS::CloudWatch::Alarm',
      Properties: {
        AlarmDescription: 'Failed runs of the function PlaceOrder: 1 or more in 5 minutes.',
        Namespace: 'AWS/Lambda', MetricName: 'Errors', Dimensions: [{ Name: 'FunctionName', Value: { Ref: 'PlaceOrder' } }],
        Statistic: 'Sum', EvaluationPeriods: 1, Threshold: 1, ComparisonOperator: 'GreaterThanOrEqualToThreshold', Period: 300, TreatMissingData: 'notBreaching',
      },
    });
    expect(out['PlaceOrderThrottlesAlarm'].Properties).toMatchObject({ MetricName: 'Throttles', Statistic: 'Sum', Threshold: 1 });
    // p99 over 80% of the timeout: 10 s on the shape, 29 s when nothing is set.
    expect(out['PlaceOrderDurationAlarm'].Properties).toMatchObject({ MetricName: 'Duration', ExtendedStatistic: 'p99', Threshold: 8000, ComparisonOperator: 'GreaterThanThreshold' });
    expect(out['PlaceOrderDurationAlarm'].Properties.Statistic).toBeUndefined();
    expect(out['WorkerDurationAlarm'].Properties.Threshold).toBe(23200);
    expect(alarms({ defaultTimeout: 100 })['WorkerDurationAlarm'].Properties.Threshold).toBe(80000);
    expect(out['OrdersAgeAlarm'].Properties).toMatchObject({ Namespace: 'AWS/SQS', MetricName: 'ApproximateAgeOfOldestMessage', Statistic: 'Maximum', Threshold: 600, Dimensions: [{ Name: 'QueueName', Value: { 'Fn::GetAtt': ['Orders', 'QueueName'] } }] });
    // Both kinds of dead-letter queue: the one dlq=true creates, and the one named by dlq=<name>.
    for (const [id, queue] of [['OrdersDLQMessagesAlarm', 'OrdersDLQ'], ['FailedEmailsMessagesAlarm', 'FailedEmails']]) {
      expect(out[id].Properties).toMatchObject({ MetricName: 'ApproximateNumberOfMessagesVisible', Threshold: 0, ComparisonOperator: 'GreaterThanThreshold', Dimensions: [{ Name: 'QueueName', Value: { 'Fn::GetAtt': [queue, 'QueueName'] } }] });
    }
    expect(out['FailedEmailsAgeAlarm']).toBeUndefined();
    // Everything it refers to is in the template the plan wants.
    const resources = p.template['Resources'] as Record<string, unknown>;
    for (const r of Object.values(out)) for (const d of r.Properties.Dimensions ?? []) expect(Object.keys(resources)).toContain(d.Value.Ref ?? d.Value['Fn::GetAtt'][0]);
    for (const id of Object.keys(out)) expect(resources[id]).toBeUndefined();
    expect(emitAlarms(p.model, catalog)).toEqual(out);
  });

  it('tells a topic when one is given', () => {
    expect(alarms()['WorkerErrorsAlarm'].Properties.AlarmActions).toBeUndefined();
    expect(alarms({ topicArn: 'arn:aws:sns:us-east-1:123456789012:alerts' })['WorkerErrorsAlarm'].Properties).toMatchObject({ AlarmActions: ['arn:aws:sns:us-east-1:123456789012:alerts'], OKActions: ['arn:aws:sns:us-east-1:123456789012:alerts'] });
    expect(alarms({ topicArn: { Ref: 'Alerts' } })['OrdersAgeAlarm'].Properties.AlarmActions).toEqual([{ Ref: 'Alerts' }]);
    expect(alarms({ topicArn: 'x' })['OperationsDashboard'].Properties.AlarmActions).toBeUndefined();
  });

  it('reads thresholds from the alarm map of a resource', () => {
    const model = planned().model;
    const set = (label: string, alarm: Record<string, unknown>) => (model.resources.find((r) => r.label === label)!.settings['alarm'] = alarm);
    set('Place Order', { errors: '5', throttles: 'off', duration: '50%' });
    set('Worker', { duration: '20s', errors: 'many', throttles: '-1' });
    set('Orders', { age: '30m', dlq: '10' });
    set('Emails', { age: 'off' });
    set('Failed Emails', { dlq: 'off' });
    const out = emitAlarms(model, catalog) as Record<string, Res>;
    expect(out['PlaceOrderErrorsAlarm'].Properties.Threshold).toBe(5);
    expect(out['PlaceOrderThrottlesAlarm']).toBeUndefined();
    expect(out['PlaceOrderDurationAlarm'].Properties.Threshold).toBe(5000);
    expect(out['WorkerDurationAlarm'].Properties.Threshold).toBe(20000);
    // What cannot be read is ignored: the default stays.
    expect(out['WorkerErrorsAlarm'].Properties.Threshold).toBe(1);
    expect(out['WorkerThrottlesAlarm'].Properties.Threshold).toBe(1);
    expect(out['OrdersAgeAlarm'].Properties.Threshold).toBe(1800);
    expect(out['OrdersDLQMessagesAlarm'].Properties.Threshold).toBe(10);
    expect(out['EmailsAgeAlarm']).toBeUndefined();
    expect(out['FailedEmailsMessagesAlarm']).toBeUndefined();
    expect(Object.keys(ALARM_SETTINGS['aws.lambda.function'])).toEqual(['errors', 'throttles', 'duration']);
    expect(Object.keys(ALARM_SETTINGS['aws.sqs.queue'])).toEqual(['age', 'dlq']);
  });

  it('builds one dashboard with a row per function and queue, from logical IDs only', () => {
    const hostile = memoryProject({ 'app.drawio': drawio({ shapes: [{ id: 'f', type: 'function', label: 'Fn ${AWS::AccountId} "} ${Secret.Arn}' }, { id: 'q', type: 'queue', label: 'Q ${!x} \\" </script>' }], edges: [{ id: 'e', from: 'q', to: 'f' }] }) }).plan().model;
    for (const model of [planned().model, hostile]) {
      const out = emitAlarms(model, catalog) as Record<string, Res>;
      const dashboards = Object.values(out).filter((r) => r.Type === 'AWS::CloudWatch::Dashboard');
      expect(dashboards).toHaveLength(1);
      expect(Object.keys(dashboards[0].Properties)).toEqual(['DashboardBody']);
      const sub = dashboards[0].Properties.DashboardBody['Fn::Sub'] as string;
      expect(typeof sub).toBe('string');
      const body = JSON.parse(sub);
      const ids = new Set(model.resources.map((r) => r.logicalId));
      // Every ${...} is the region, a function's name or a queue's name.
      for (const m of sub.matchAll(/\$\{([^}]*)\}/g)) {
        expect(m[1] === 'AWS::Region' || ids.has(m[1]) || ids.has(m[1].replace(/DLQ\.QueueName$|\.QueueName$/, ''))).toBe(true);
        expect(m[1]).toMatch(/^[A-Za-z0-9:.]+$/);
      }
      expect(sub.split('$').length - 1).toBe([...sub.matchAll(/\$\{/g)].length);
      for (const r of model.resources) if (r.label !== r.logicalId) expect(sub).not.toContain(r.label);
      const functions = model.resources.filter((r) => r.kind === 'aws.lambda.function').length;
      const queues = model.resources.filter((r) => r.kind === 'aws.sqs.queue').length + model.resources.filter((r) => r.settings['dlq'] === true).length;
      expect(body.widgets).toHaveLength(functions * 3 + queues * 2);
      // One row each: widgets of a row share y and fill the 24 columns.
      const rows = new Map<number, number>();
      for (const w of body.widgets) rows.set(w.y, (rows.get(w.y) ?? 0) + w.width);
      expect([...rows.values()].every((width) => width === 24)).toBe(true);
      expect(rows.size).toBe(functions + queues);
    }
    expect(alarms({ dashboard: false })['OperationsDashboard']).toBeUndefined();
    expect(dashboardBody(['Ok', 'bad id', '${x}'], ['a.b']).widgets).toHaveLength(3);
    expect(dashboardBody(Array.from({ length: 400 }, (_, k) => `F${k}`), []).widgets.length).toBeLessThanOrEqual(500);
  });

  it('skips what is not in the template, and never takes a name that is in use', () => {
    const p = memoryProject({ 'app.drawio': drawio({ shapes: [{ id: 'f', type: 'function', label: 'Worker' }, { id: 'g', type: 'function', label: 'Worker Errors Alarm' }, { id: 't', type: 'table', label: 'Items' }] }) }).plan();
    const list = alarmResources(p.model, catalog);
    expect(list.map((r) => r.logicalId)).toContain('WorkerErrorsAlarm2');
    expect(new Set(list.map((r) => r.logicalId)).size).toBe(list.length);
    expect(list.filter((r) => r.ownerId === undefined).map((r) => r.body.Type)).toEqual(['AWS::CloudWatch::Dashboard']);
    const ids = new Set(p.model.resources.map((r) => r.id));
    for (const r of list) if (r.ownerId !== undefined) expect(ids.has(r.ownerId)).toBe(true);
    p.model.resources[0].settings['external'] = 'arn:aws:lambda:us-east-1:123456789012:function:x';
    expect(alarmResources(p.model, catalog).some((r) => r.ownerId === p.model.resources[0].id)).toBe(false);
    expect(emitAlarms({ ...p.model, resources: [], connections: [] }, catalog)).toEqual({});
  });

  const cfnLint = spawnSync('cfn-lint', ['--version'], { encoding: 'utf-8' }).status === 0;
  (cfnLint ? it : it.skip)('passes cfn-lint in a template that includes the alarms', () => {
    const p = planned();
    const template = { ...p.template, Resources: { ...(p.template['Resources'] as Record<string, unknown>), ...emitAlarms(p.model, catalog, { topicArn: { Ref: 'AlertsTopic' } }), AlertsTopic: { Type: 'AWS::SNS::Topic' } } };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-alarms-'));
    try {
      const file = path.join(dir, 'template.json');
      fs.writeFileSync(file, JSON.stringify(template, null, 2));
      const r = spawnSync('cfn-lint', [file], { encoding: 'utf-8' });
      expect(`${r.stdout}${r.stderr}`.trim()).toBe('');
      expect(r.status).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 120000);
});
