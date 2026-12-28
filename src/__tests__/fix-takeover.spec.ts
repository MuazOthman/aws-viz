import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { commands } from '../cli/commands/index.js';
import { Diagnostics } from '../core/diagnostics.js';
import { applyDiagramEdits } from '../core/diagram-edit.js';
import { detectDrift } from '../core/drift/index.js';
import { importToDrawio, updateDiagram } from '../core/import/index.js';
import { defaultCatalog } from '../core/kinds/index.js';
import type { ShapeRef } from '../core/model.js';
import { parseDrawio } from '../core/parser/drawio.js';
import type { Plan } from '../core/plan.js';
import { getAt } from '../core/util.js';
import { readYaml } from '../core/yaml/cfn.js';
import { drawio, MemoryProject, memoryProject } from '../testing.js';

/** Taking over a template that someone else wrote: what aws-viz can't express stays, or is announced. */
const catalog = defaultCatalog();
const yaml = (text: string) => readYaml(text).value as any;
const imported = (template: string, settings?: unknown): MemoryProject => memoryProject({ 'app.drawio': importToDrawio(template, { catalog, file: 'template.yaml' }).drawio, 'template.yaml': template }, settings);
const properties = (project: MemoryProject, id: string) => getAt(yaml(project.files['template.yaml']), ['Resources', id, 'Properties']) as any;
const said = (plan: Plan, code: string) => plan.changeSet.diagnostics.filter((d) => d.code === code).map((d) => d.message);
const drift = (project: MemoryProject) => detectDrift({ plan: project.plan(), catalog, templateText: project.files['template.yaml'], diagram: 'app.drawio' }).differences.map((d) => d.summary);
const shapeOf = (text: string, label: string): ShapeRef => {
  const [page] = parseDrawio(text, 'app.drawio', new Diagnostics()).pages;
  return { file: 'app.drawio', pageId: page.id, cellId: page.cells.find((c) => c.label === label)!.id };
};
const withProperty = (text: string, label: string, key: string, value: string) => applyDiagramEdits(text, [{ op: 'setProperty', shape: shapeOf(text, label), key, value }], 'app.drawio');
/** Generates, and checks that a second run and drift find nothing. */
function settle(project: MemoryProject, options = {}): Plan {
  const plan = project.generate(options);
  expect(plan.changeSet.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
  expect(project.generate().changeSet.files.map((f) => f.path)).toEqual([]);
  expect(drift(project)).toEqual([]);
  return plan;
}

describe('attributes of a table in another order', () => {
  const template = `Resources:
  Plain:
    Type: AWS::DynamoDB::Table
    Properties:
      BillingMode: PAY_PER_REQUEST
      AttributeDefinitions: [{ AttributeName: d, AttributeType: S }, { AttributeName: id, AttributeType: S }]
      KeySchema: [{ AttributeName: id, KeyType: HASH }]
      GlobalSecondaryIndexes: [{ IndexName: plain, KeySchema: [{ AttributeName: d, KeyType: HASH }], Projection: { ProjectionType: ALL } }]
`;
  test('are no hand edit: not in drift, not for another target, not in a merge', () => {
    const project = imported(template);
    settle(project);
    // The order in the file stays.
    expect(properties(project, 'Plain').AttributeDefinitions.map((a: any) => a.AttributeName)).toEqual(['d', 'id']);
    const cdk = memoryProject(project.files, { target: 'cdk' });
    expect(said(cdk.plan(), 'AVZ425')).toEqual([]);
    // A new index is written without a question.
    project.files['app.drawio'] = project.files['app.drawio'].replace('index.plain="d"', 'index.plain="d" index.more="e"');
    const plan = project.generate();
    expect(plan.changeSet.conflicts).toEqual([]);
    expect(properties(project, 'Plain').AttributeDefinitions).toHaveLength(3);
  });

  test('but another attribute is', () => {
    const project = imported(template);
    project.generate();
    project.files['template.yaml'] = project.files['template.yaml'].replace('AttributeName: d, AttributeType: S', 'AttributeName: d, AttributeType: N');
    expect(drift(project)).toEqual([expect.stringContaining('/Resources/Plain/Properties/AttributeDefinitions was changed by hand')]);
  });
});

describe('a secret that was there', () => {
  const template = `Transform: AWS::Serverless-2016-10-31
Resources:
  Sec: { Type: AWS::SecretsManager::Secret, Properties: { Name: prod/db } }
  Given: { Type: AWS::SecretsManager::Secret, Properties: { SecretString: !Ref Value } }
  Made: { Type: AWS::SecretsManager::Secret, Properties: { GenerateSecretString: { GenerateStringKey: password, SecretStringTemplate: '{}', PasswordLength: 20 } } }
`;
  test('keeps its value: nothing is generated, and nothing has to be allowed', () => {
    const project = imported(template);
    const plan = settle(project);
    for (const id of ['Sec', 'Given', 'Made']) expect(properties(project, id)).toEqual(yaml(template).Resources[id].Properties);
    expect(said(plan, 'AVZ607')).toContainEqual(expect.stringMatching(/^The secret 'Sec' keeps the value it has/));
  });

  test('also when the lock file is rebuilt', () => {
    const project = imported(template);
    project.generate();
    Object.assign(project.files, project.plan({ adoptOnly: true }).writes);
    settle(project);
    expect(properties(project, 'Sec')).toEqual({ Name: 'prod/db' });
  });

  test('gets a new one only when the diagram asks for it and that is allowed', () => {
    const project = imported(template);
    project.generate();
    project.files['app.drawio'] = withProperty(project.files['app.drawio'], 'Sec', 'length', '64');
    expect(project.plan().blocked).toBe(true);
    const accepted = project.plan({ acceptDiagram: ['*'] });
    expect(said(accepted, 'AVZ404')).toEqual([expect.stringContaining("'Sec' (AWS::SecretsManager::Secret) would lose the value it holds now")]);
    expect(project.generate({ acceptDiagram: ['*'], allowRemove: ['Sec'] }).blocked).toBe(false);
    expect(properties(project, 'Sec').GenerateSecretString.PasswordLength).toBe(64);
  });

  test('also one that is drawn later, by import --update', () => {
    const project = memoryProject({ 'app.drawio': drawio({ shapes: [{ id: 'q', type: 'queue', label: 'Jobs' }] }) });
    project.generate();
    project.files['template.yaml'] = project.files['template.yaml'].replace('Resources:\n', `Resources:
  Sec: { Type: AWS::SecretsManager::Secret, Properties: { Name: prod/db } }
  Old: { Type: AWS::Serverless::Function, Properties: { CodeUri: src, Handler: app.handler, Runtime: nodejs24.x } }
`);
    const lock = JSON.parse(project.files['aws-viz.lock.json']);
    project.files['app.drawio'] = updateDiagram(project.files['app.drawio'], yaml(project.files['template.yaml']), { catalog, file: 'app.drawio', lock }).drawio;
    const plan = settle(project);
    expect(properties(project, 'Sec')).toEqual({ Name: 'prod/db' });
    // The function goes on running its own code, and is not built from a handler that it does not use.
    expect(properties(project, 'Old')).toMatchObject({ CodeUri: 'src', Handler: 'app.handler' });
    expect(yaml(project.files['template.yaml']).Resources.Old.Metadata).toBeUndefined();
    expect(said(plan, 'AVZ607')).toContainEqual(expect.stringContaining(`'Old' goes on running the code of "src"`));
  });
});

describe('a state machine that was there', () => {
  const template = `Transform: AWS::Serverless-2016-10-31
Resources:
  Flow:
    Type: AWS::Serverless::StateMachine
    Properties:
      Type: EXPRESS
      Definition: { StartAt: Work, States: { Work: { Type: Wait, Seconds: 5, End: true } } }
      Policies: [CloudWatchReadOnlyAccess]
  FromFile:
    Type: AWS::Serverless::StateMachine
    Properties: { DefinitionUri: flow.asl.json, Role: !GetAtt FlowRole.Arn }
  Plain:
    Type: AWS::StepFunctions::StateMachine
    Properties: { DefinitionString: '{}', RoleArn: !GetAtt FlowRole.Arn }
  FlowRole: { Type: AWS::IAM::Role, Properties: { AssumeRolePolicyDocument: { Version: '2012-10-17', Statement: [{ Effect: Allow, Principal: { Service: states.amazonaws.com }, Action: 'sts:AssumeRole' }] } } }
`;
  test('keeps its definition, type and role', () => {
    const project = imported(template);
    const plan = project.generate();
    expect(yaml(project.files['template.yaml']).Resources).toEqual(yaml(template).Resources);
    expect(said(plan, 'AVZ607')).toEqual([
      "'Flow' (AWS::Serverless::StateMachine) stays as it is. aws-viz would have written another Definition and Type.",
      expect.stringContaining("'FromFile' (AWS::Serverless::StateMachine) stays as it is"),
      expect.stringContaining("'Plain' is an AWS::StepFunctions::StateMachine, and aws-viz writes AWS::Serverless::StateMachine"),
    ]);
    // It does have a definition.
    expect(said(plan, 'AVZ354')).toEqual([]);
    const again = project.generate();
    expect(again.changeSet.files).toEqual([]);
    expect(said(again, 'AVZ607')).toEqual([]);
    expect(said(again, 'AVZ354')).toEqual([]);
  });

  test('a task that is drawn later is not put into half of it, and that is said', () => {
    const project = imported(template);
    project.generate();
    const cell = shapeOf(project.files['app.drawio'], 'Flow').cellId;
    project.files['app.drawio'] = project.files['app.drawio'].replace(
      '</root>',
      `<mxCell id="q" value="Jobs" style="shape=mxgraph.aws4.queue;" vertex="1" parent="1"><mxGeometry x="900" y="900" width="60" height="60" as="geometry"/></mxCell><mxCell id="e" style="" edge="1" parent="1" source="${cell}" target="q"><mxGeometry relative="1" as="geometry"/></mxCell></root>`,
    );
    const plan = project.generate();
    expect(plan.changeSet.conflicts).toEqual([]);
    expect(plan.blocked).toBe(false);
    expect(properties(project, 'Flow').Definition).toEqual(yaml(template).Resources.Flow.Properties.Definition);
    expect(said(plan, 'AVZ607')).toEqual([expect.stringContaining("'Flow' (AWS::Serverless::StateMachine) stays as it is")]);
    expect(project.generate().changeSet.files).toEqual([]);
  });

  test('takes the generated one when that is accepted', () => {
    const project = imported(template);
    project.generate({ acceptDiagram: ['/Resources/Flow/Properties/Definition'] });
    expect(properties(project, 'Flow').Definition.StartAt).toBe('Done');
    expect(properties(project, 'Flow').Type).toBe('EXPRESS');
  });
});

describe('what a function takes from Globals', () => {
  const template = `Transform: AWS::Serverless-2016-10-31
Parameters: { Rt: { Type: String, Default: python3.12 } }
Globals: { Function: { CodeUri: src, Handler: app.handler, Runtime: !Ref Rt } }
Resources:
  F: { Type: AWS::Serverless::Function, Properties: { MemorySize: 256 } }
`;
  test('its code is named before it moves, and a runtime from a parameter stays', () => {
    const project = imported(template);
    const plan = settle(project);
    expect(said(plan, 'AVZ609')).toEqual([`'F' runs the code of "src" now (from Globals), and would run the handler in "./".`]);
    expect(yaml(project.files['template.yaml']).Globals.Function).toMatchObject({ CodeUri: 'src', Handler: 'app.handler', Runtime: { Ref: 'Rt' } });
    expect(said(plan, 'AVZ607')).toEqual(['Globals keep the Runtime of every function, which the template works out. aws-viz would have written "nodejs26.x".']);
  });

  test('a default from the config wins', () => {
    const project = imported(template, { defaults: { 'aws.lambda.function': { runtime: 'nodejs24.x' } } });
    project.generate();
    expect(yaml(project.files['template.yaml']).Globals.Function.Runtime).toBe('nodejs24.x');
  });
});

test('a handler in the same folder is named as that, and the same one is not named at all', () => {
  const template = (handler: string, folder = '.') => `Transform: AWS::Serverless-2016-10-31
Resources:
  F: { Type: AWS::Serverless::Function, Properties: { CodeUri: ${folder}, Handler: ${handler}, Runtime: nodejs24.x } }
`;
  expect(said(imported(template('app.handler')).plan(), 'AVZ609')).toEqual([`'F' runs the handler "app.handler" now, and would run "src/handlers/F/F.Handler" in the same folder.`]);
  expect(said(imported(template('src/handlers/F/F.Handler')).plan(), 'AVZ609')).toEqual([]);
  expect(said(imported(template('src/handlers/F/F.Handler', 'other')).plan(), 'AVZ609')).toHaveLength(1);
});

test('values that a parameter or a condition decides are not replaced by fixed ones', () => {
  const template = `Transform: AWS::Serverless-2016-10-31
Resources:
  Jobs: { Type: AWS::SQS::Queue, Properties: { VisibilityTimeout: !Ref V } }
  W: { Type: AWS::Serverless::Function, Properties: { CodeUri: w, Handler: a.h, Runtime: nodejs24.x, Timeout: 60, Events: { J: { Type: SQS, Properties: { Queue: !GetAtt Jobs.Arn, BatchSize: 10 } } } } }
  T: { Type: AWS::DynamoDB::Table, Properties: { BillingMode: !Ref B, SSESpecification: !If [C, { SSEEnabled: false }, !Ref 'AWS::NoValue'], AttributeDefinitions: [{ AttributeName: !Ref K, AttributeType: S }], KeySchema: [{ AttributeName: !Ref K, KeyType: HASH }] } }
`;
  const project = imported(template);
  const plan = settle(project);
  for (const id of ['Jobs', 'T']) expect(properties(project, id)).toEqual(yaml(template).Resources[id].Properties);
  expect(said(plan, 'AVZ607').join()).toContain("'Jobs' keeps its VisibilityTimeout");
});

test('a table of another type is left as it is instead of asking to replace it', () => {
  const template = 'Transform: AWS::Serverless-2016-10-31\nResources:\n  S: { Type: AWS::Serverless::SimpleTable }\n';
  const project = imported(template);
  const plan = settle(project);
  expect(yaml(project.files['template.yaml']).Resources.S.Type).toBe('AWS::Serverless::SimpleTable');
  expect(said(plan, 'AVZ607')).toHaveLength(1);
});

test('a shape that becomes another kind is still asked about, also where a value was kept', () => {
  const project = imported('Resources:\n  Jobs: { Type: AWS::SQS::Queue, Properties: { VisibilityTimeout: !Ref V } }\n  S: { Type: AWS::Serverless::SimpleTable }\n');
  project.generate();
  project.files['app.drawio'] = drawio({ shapes: [{ id: 'q', type: 'topic', label: 'Jobs' }, { id: 's', type: 'bucket', label: 'S', props: { logicalId: 'S' } }] });
  const plan = project.plan();
  expect(plan.blocked).toBe(true);
  expect(plan.changeSet.diagnostics.filter((d) => ['AVZ403', 'AVZ404'].includes(d.code)).length).toBeGreaterThan(0);
  expect(said(plan, 'AVZ607')).toEqual([]);
});

describe('another target for a template that aws-viz never wrote', () => {
  const template = `Transform: AWS::Serverless-2016-10-31
Resources:
  F: { Type: AWS::Serverless::Function, Properties: { CodeUri: src, Handler: app.handler, Runtime: nodejs24.x } }
`;
  test('says that it is left behind, not that it was edited, and still asks', () => {
    const project = imported(template, { target: 'cdk' });
    const plan = project.plan();
    expect(plan.blocked).toBe(true);
    expect(said(plan, 'AVZ425')).toEqual([expect.stringMatching(/^Target 'cdk' does not read template\.yaml, and template\.yaml says \d+ things that the diagram does not, which would not be in the new project: .*\/Resources\/F\/Properties\/CodeUri \(different\)/)]);
    expect(JSON.stringify(plan.changeSet.diagnostics.find((d) => d.code === 'AVZ425'))).not.toMatch(/edit/);
    expect(project.generate({ acceptDiagram: ['*'] }).blocked).toBe(false);
    expect(project.generate().changeSet.files).toEqual([]);
  });

  test('switch says so too', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-takeover-'));
    try {
      const resources = JSON.stringify({ Resources: { F: { Type: 'AWS::Lambda::Function', Properties: {} } } });
      const files = { 'template.yaml': template, 'app.drawio': imported(template).files['app.drawio'], 'sam.json': resources, 'cdk.json': resources };
      for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
      let out = '';
      const log = (t: string) => (out += t);
      await commands.find((c) => c.name === 'switch')!.run({ cwd: dir, args: ['cdk'], flags: { 'sam-template': 'sam.json', 'cdk-template': 'cdk.json' }, out: log, err: log, color: false, confirm: async () => false, interactive: false, env: {} });
      expect(out).toContain('things that the diagram does not, and that the CDK app will not have');
      expect(out).not.toContain('made by hand');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
