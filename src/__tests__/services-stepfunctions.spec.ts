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

checkSample('stepfunctions');

const flowPage = (extra: Partial<TestPage> = {}, flowProps?: Record<string, string>): TestPage => ({
  shapes: [
    { id: 'flow', type: icon('step_functions'), label: 'Order Flow', ...(flowProps ? { props: flowProps } : {}) },
    { id: 'validate', type: 'function', label: 'Validate' },
    { id: 'orders', type: 'table', label: 'Orders' },
    { id: 'jobs', type: 'queue', label: 'Jobs' },
    { id: 'updates', type: 'topic', label: 'Updates' },
    { id: 'events', type: 'bus', label: 'Shop Events' },
    ...(extra.shapes ?? []),
  ],
  edges: [
    { from: 'flow', to: 'events', label: 'order=5' },
    { from: 'flow', to: 'updates', label: 'order=4' },
    { from: 'flow', to: 'jobs', label: 'order=3' },
    { from: 'flow', to: 'orders', label: 'order=2' },
    { from: 'flow', to: 'validate', label: 'order=1' },
    ...(extra.edges ?? []),
  ],
});

describe('Step Functions workflow', () => {
  test('each arrow from a workflow is a task, chained in the order given, with the optimised integrations', () => {
    const p = planOf(flowPage());
    expect(codes(p, 'error')).toEqual([]);
    const flow = resources(p)['OrderFlow'];
    expect(flow.Type).toBe('AWS::Serverless::StateMachine');
    const definition = flow.Properties.Definition;
    const chain: string[] = [];
    for (let name = definition.StartAt; name; name = definition.States[name].Next) chain.push(name);
    expect(chain).toEqual(['InvokeValidate', 'PutOrders', 'SendToJobs', 'PublishToUpdates', 'PutEventsOnShopEvents']);
    expect(definition.States['PutEventsOnShopEvents'].End).toBe(true);
    expect(chain.map((n) => definition.States[n].Resource)).toEqual([
      'arn:${Partition}:states:::lambda:invoke',
      'arn:${Partition}:states:::dynamodb:putItem',
      'arn:${Partition}:states:::sqs:sendMessage',
      'arn:${Partition}:states:::sns:publish',
      'arn:${Partition}:states:::events:putEvents',
    ]);
    expect(flow.Properties.DefinitionSubstitutions).toEqual({
      ValidateArn: { 'Fn::GetAtt': ['Validate', 'Arn'] },
      OrdersTableName: { Ref: 'Orders' },
      JobsQueueUrl: { Ref: 'Jobs' },
      UpdatesTopicArn: { Ref: 'Updates' },
      ShopEventsBusName: { Ref: 'ShopEvents' },
      Partition: { Ref: 'AWS::Partition' },
    });
  });

  test("the workflow's role gets exactly one action for each task, on that target only", () => {
    const p = planOf(flowPage());
    expect(actionsOf(p, 'OrderFlow')).toEqual(['dynamodb:PutItem', 'events:PutEvents', 'lambda:InvokeFunction', 'sns:Publish', 'sqs:SendMessage']);
    const statements = resources(p)['OrderFlow'].Properties.Policies.map((x: any) => x.Statement[0]);
    const byAction = Object.fromEntries(statements.map((s: any) => [s.Action.join(), s.Resource]));
    expect(byAction).toEqual({
      'lambda:InvokeFunction': [{ 'Fn::GetAtt': ['Validate', 'Arn'] }],
      'dynamodb:PutItem': [{ 'Fn::GetAtt': ['Orders', 'Arn'] }],
      'sqs:SendMessage': [{ 'Fn::GetAtt': ['Jobs', 'Arn'] }],
      'sns:Publish': [{ Ref: 'Updates' }],
      'events:PutEvents': [{ 'Fn::GetAtt': ['ShopEvents', 'Arn'] }],
    });
    // Functions get nothing from the workflow's arrows.
    expect(resources(p)['Validate'].Properties.Policies).toBeUndefined();
  });

  test('the verb on an arrow to a table chooses the one item action', () => {
    for (const [label, action, api] of [['get', 'dynamodb:GetItem', 'getItem'], ['read', 'dynamodb:GetItem', 'getItem'], ['update', 'dynamodb:UpdateItem', 'updateItem'], ['delete', 'dynamodb:DeleteItem', 'deleteItem'], ['', 'dynamodb:PutItem', 'putItem']]) {
      const p = planOf({ shapes: [{ id: 'w', type: icon('step_functions'), label: 'Flow' }, { id: 't', type: 'table', label: 'Items', props: { partitionKey: 'id', sortKey: 'none' } }], edges: [{ from: 'w', to: 't', label }] });
      expect(actionsOf(p, 'Flow')).toEqual([action]);
      const state = Object.values(resources(p)['Flow'].Properties.Definition.States)[0] as any;
      expect(state.Resource).toBe(`arn:\${Partition}:states:::dynamodb:${api}`);
      expect(state.Parameters[api === 'putItem' ? 'Item' : 'Key']).toEqual({ id: { 'S.$': '$.id' } });
    }
  });

  test('an unlabelled arrow from a function starts the workflow: states:StartExecution on it, and its ARN as a variable', () => {
    const project = projectOf(flowPage({ shapes: [{ id: 'submit', type: 'function', label: 'Submit' }], edges: [{ from: 'submit', to: 'flow' }] }));
    const p = project.generate();
    expect(p.model.connections.find((c) => c.intent === 'start')).toBeDefined();
    expect(actionsOf(p, 'Submit')).toEqual(['states:StartExecution']);
    const fn = resources(p)['Submit'].Properties;
    expect(fn.Policies).toEqual([{ Statement: [{ Effect: 'Allow', Action: ['states:StartExecution'], Resource: [{ Ref: 'OrderFlow' }] }] }]);
    expect(fn.Environment.Variables).toEqual({ OrderFlowStateMachineArn: { Ref: 'OrderFlow' } });
    expect(project.files['src/generated/Submit.ts']).toContain("import { SFNClient } from '@aws-sdk/client-sfn';");
    expect(project.files['src/generated/Submit.ts']).toContain("requireEnv('OrderFlowStateMachineArn')");
    expect(JSON.parse(project.files['package.json']).dependencies['@aws-sdk/client-sfn']).toBeDefined();
  });

  test('sync=true needs an express workflow, and then grants StartSyncExecution instead', () => {
    const page = (type: string): TestPage => ({ shapes: [{ id: 'w', type: icon('express_workflow'), label: 'Flow', props: { type } }, { id: 'f', type: 'function', label: 'Caller' }], edges: [{ from: 'f', to: 'w', label: 'sync=true' }] });
    const express = planOf(page('express'));
    expect(resources(express)['Flow'].Properties.Type).toBe('EXPRESS');
    expect(actionsOf(express, 'Caller')).toEqual(['states:StartSyncExecution']);
    const standard = planOf(page('standard'));
    expect(codes(standard, 'error')).toEqual(['AVZ302']);
  });

  test('definition=<file> uses your file and passes every connected resource as a substitution', () => {
    const p = planOf(flowPage({}, { definition: 'statemachines/orders.asl.json' }));
    const props = resources(p)['OrderFlow'].Properties;
    expect(props.Definition).toBeUndefined();
    expect(props.DefinitionUri).toBe('statemachines/orders.asl.json');
    expect(Object.keys(props.DefinitionSubstitutions).sort()).toEqual(['JobsQueueUrl', 'OrdersTableName', 'ShopEventsBusName', 'UpdatesTopicArn', 'ValidateArn']);
    // Permissions still come from the arrows.
    expect(props.Policies).toHaveLength(5);
    expect(codes(planOf(flowPage({}, { definition: 'orders.txt' })), 'error')).toEqual(['AVZ203']);
  });

  test('an HTTP route can start a workflow through a role limited to it', () => {
    const p = planOf({ shapes: [{ id: 'api', type: 'endpoint', label: 'POST /orders' }, { id: 'w', type: icon('step_functions'), label: 'Flow' }, { id: 'f', type: 'function', label: 'Work' }], edges: [{ from: 'api', to: 'w' }, { from: 'w', to: 'f' }] });
    expect(codes(p, 'error')).toEqual([]);
    const role = resources(p)['POSTordersToFlowRole'].Properties;
    expect(role.AssumeRolePolicyDocument.Statement[0].Principal).toEqual({ Service: 'apigateway.amazonaws.com' });
    expect(role.Policies[0].PolicyDocument.Statement).toEqual([{ Effect: 'Allow', Action: ['states:StartExecution'], Resource: [{ Ref: 'Flow' }] }]);
    const integration = resources(p)['HttpApiResource'].Properties.DefinitionBody.paths['/orders'].post['x-amazon-apigateway-integration'];
    expect(integration.integrationSubtype).toBe('StepFunctions-StartExecution');
    expect(integration.credentials).toEqual({ 'Fn::GetAtt': ['POSTordersToFlowRole', 'Arn'] });
    expect(integration.requestParameters).toEqual({ StateMachineArn: { Ref: 'Flow' }, Input: '$request.body' });
  });

  test('a function that starts the workflow that invokes it is reported as a circular dependency', () => {
    const p = planOf({ shapes: [{ id: 'w', type: icon('step_functions'), label: 'Flow' }, { id: 'f', type: 'function', label: 'Loop' }], edges: [{ from: 'f', to: 'w' }, { from: 'w', to: 'f' }] });
    expect(codes(p, 'error')).toEqual(['AVZ351']);
    expect(p.blocked).toBe(true);
  });

  test('a workflow with no tasks and no definition gets a placeholder and a warning', () => {
    const p = planOf({ shapes: [{ id: 'w', type: icon('step_functions'), label: 'Empty' }] });
    expect(codes(p)).toEqual(['AVZ354']);
    expect(p.changeSet.diagnostics[0].severity).toBe('warning');
    expect(resources(p)['Empty'].Properties.Definition.States).toEqual({ Done: { Type: 'Pass', End: true } });
    expect(resources(p)['Empty'].Properties.Policies).toEqual([]);
  });

  test('an option that is not a number, or a word that is not a task, is an error', () => {
    const p = planOf({ shapes: [{ id: 'w', type: icon('step_functions'), label: 'Flow' }, { id: 'q', type: 'queue', label: 'Jobs' }], edges: [{ from: 'w', to: 'q', label: 'order=first' }] });
    expect(codes(p, 'error')).toEqual(['AVZ302']);
    const q = planOf({ shapes: [{ id: 'w', type: icon('step_functions'), label: 'Flow' }, { id: 't', type: 'table', label: 'Items' }], edges: [{ from: 'w', to: 't', label: 'scan' }] });
    expect(codes(q, 'error')).toEqual(['AVZ302']);
  });

  (hasCfnLint ? test : test.skip)('the generated definitions are valid Amazon States Language', () => {
    // cfn-lint checks a definition written as an object on the plain CloudFormation type.
    const pages = [flowPage(), { shapes: [{ id: 'w', type: icon('step_functions'), label: 'Flow' }, { id: 't', type: 'table', label: 'Items', props: { sortKey: 'n:N' } }, { id: 'q', type: 'queue', label: 'Jobs', props: { fifo: 'true' } }, { id: 'm', type: icon('bedrock'), label: 'Model', props: { model: 'amazon.nova-lite-v1:0' } }], edges: [{ from: 'w', to: 't', label: 'get' }, { from: 'w', to: 't', label: 'update' }, { from: 'w', to: 't', label: 'delete' }, { from: 'w', to: 'q' }, { from: 'w', to: 'm' }] }];
    const out: Record<string, unknown> = {};
    pages.forEach((page, i) => {
      for (const [name, r] of Object.entries(resources(planOf(page)))) {
        if (r.Type !== 'AWS::Serverless::StateMachine') continue;
        const substitutions = Object.fromEntries(Object.keys(r.Properties.DefinitionSubstitutions).map((k) => [k, k === 'Partition' ? 'aws' : 'value']));
        out[`${name}${i}`] = { Type: 'AWS::StepFunctions::StateMachine', Properties: { RoleArn: 'arn:aws:iam::123456789012:role/example', Definition: r.Properties.Definition, DefinitionSubstitutions: substitutions } };
      }
    });
    expect(Object.keys(out)).toHaveLength(2);
    expect(lintErrors('template.json', JSON.stringify({ AWSTemplateFormatVersion: '2010-09-09', Resources: out }))).toEqual([]);
  }, 120000);
});
