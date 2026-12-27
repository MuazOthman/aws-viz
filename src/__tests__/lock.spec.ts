import { drawio, memoryProject, TestPage } from '../testing.js';
import { parseLock, serialiseLock } from '../core/lock.js';
import { Diagnostics } from '../core/diagnostics.js';

const page = (over: Partial<TestPage> = {}): TestPage => ({
  id: 'p1',
  shapes: [{ id: 'f', type: 'function', label: 'Get Items' }, { id: 't', type: 'table', label: 'Orders' }],
  edges: [{ id: 'e', from: 'f', to: 't', label: 'read' }],
  ...over,
});
const start = () => {
  const project = memoryProject({ 'app.drawio': drawio(page()) });
  const first = project.generate();
  const ids = Object.fromEntries(first.model.resources.map((r) => [r.logicalId, r.id]));
  return { project, ids };
};
const ops = (p: ReturnType<ReturnType<typeof memoryProject>['plan']>) => p.changeSet.resources.map((r) => `${r.op} ${r.logicalId}`);

describe('lock file identity (F-14)', () => {
  test('rename: the label changes, the deployed name and ID do not', () => {
    const { project, ids } = start();
    project.files['app.drawio'] = drawio(page({ shapes: [{ id: 'f', type: 'function', label: 'Get Items' }, { id: 't', type: 'table', label: 'Customer Orders' }] }));
    const p = project.generate();
    expect(ops(p)).toEqual(['relabel Orders']);
    const orders = p.model.resources.find((r) => r.logicalId === 'Orders')!;
    expect(orders).toMatchObject({ id: ids['Orders'], label: 'Customer Orders', match: 'shape' });
    expect(project.files['template.yaml']).toContain('OrdersTableName');
    expect(project.plan().changeSet.files).toEqual([]);
  });

  test('move between pages: matched by name, nothing changes', () => {
    const { project, ids } = start();
    project.files['app.drawio'] = drawio([{ id: 'p1', shapes: [{ id: 'f', type: 'function', label: 'Get Items' }] }, { id: 'p2', shapes: [{ id: 'f2', type: 'function', label: 'Get Items' }, { id: 't9', type: 'table', label: 'Orders' }], edges: [{ id: 'e', from: 'f2', to: 't9', label: 'read' }] }]);
    const p = project.generate();
    expect(p.changeSet.resources).toEqual([]);
    expect(p.model.resources.find((r) => r.logicalId === 'Orders')).toMatchObject({ id: ids['Orders'], match: 'name' });
    expect(p.changeSet.diagnostics.map((d) => d.code)).toContain('AVZ407');
  });

  test('copy and paste: a copy with the same name is the same resource', () => {
    const { project, ids } = start();
    project.files['app.drawio'] = drawio(page({ shapes: [...page().shapes, { id: 'copy', type: 'table', label: 'Orders' }] }));
    const p = project.generate();
    expect(p.changeSet.resources).toEqual([]);
    expect(p.model.resources.find((r) => r.logicalId === 'Orders')!.shapes).toHaveLength(2);
    expect(p.model.resources.find((r) => r.logicalId === 'Orders')!.id).toBe(ids['Orders']);
  });

  test('delete needs confirmation for a stateful resource; restore brings back the same name', () => {
    const { project } = start();
    const without = drawio(page({ shapes: [{ id: 'f', type: 'function', label: 'Get Items' }], edges: [] }));
    project.files['app.drawio'] = without;
    const blocked = project.plan();
    expect(blocked.blocked).toBe(true);
    const removal = blocked.changeSet.resources.find((r) => r.op === 'remove')!;
    // The table has DeletionPolicy: Retain, so its data is kept but nothing manages it any more.
    expect(removal).toMatchObject({ logicalId: 'Orders', stateful: true, dataLoss: 'orphaned' });
    expect(project.generate({ allowRemove: ['orders'] }).blocked).toBe(false);
    expect(project.files['template.yaml']).not.toContain('Orders:');
    project.files['app.drawio'] = drawio(page());
    const restored = project.generate();
    expect(ops(restored)).toEqual(['update GetItems', 'add Orders']);
  });

  test('an AI-style redraw with all-new IDs changes nothing', () => {
    const { project, ids } = start();
    project.files['app.drawio'] = drawio({ id: 'brand-new-page', shapes: [{ id: 'n1', type: 'table', label: 'Orders' }, { id: 'n2', type: 'function', label: 'Get Items' }], edges: [{ id: 'n3', from: 'n2', to: 'n1', label: 'read' }] });
    const p = project.generate();
    expect(p.changeSet.resources).toEqual([]);
    expect(Object.fromEntries(p.model.resources.map((r) => [r.logicalId, r.id]))).toEqual(ids);
    expect(p.changeSet.files.map((f) => f.path)).toEqual(['aws-viz.lock.json']);
  });

  test('an explicit logicalId property fixes the name', () => {
    const project = memoryProject({ 'app.drawio': drawio({ shapes: [{ id: 't', type: 'table', label: 'Customer Orders', props: { logicalId: 'OrdersV2' } }] }) });
    expect(project.generate().model.resources[0].logicalId).toBe('OrdersV2');
  });

  test('replacing a shape with another kind of the same name removes the old resource, which needs confirmation', () => {
    const { project } = start();
    project.files['app.drawio'] = drawio(page({ shapes: [{ id: 'f', type: 'function', label: 'Get Items' }, { id: 't', type: 'bucket', label: 'Orders' }], edges: [] }));
    const p = project.plan();
    // CloudFormation can't change the type of a resource, so the bucket needs a logical ID of its own.
    expect(p.changeSet.resources.find((r) => r.op === 'remove')).toMatchObject({ logicalId: 'Orders', kind: 'aws.dynamodb.table' });
    expect(p.changeSet.resources.find((r) => r.op === 'add')).toMatchObject({ logicalId: 'OrdersBucket', kind: 'aws.s3.bucket' });
    expect(p.changeSet.diagnostics.map((d) => d.code)).toContain('AVZ403');
  });

  test('two people generating from the same diagram get the same lock file', () => {
    const a = memoryProject({ 'app.drawio': drawio(page()) });
    const b = memoryProject({ 'app.drawio': drawio(page()) });
    a.generate();
    b.generate();
    expect(a.files['aws-viz.lock.json']).toBe(b.files['aws-viz.lock.json']);
    expect(a.files['aws-viz.lock.json']).toMatch(/"r_[0-9a-f]{6}"/);
  });

  test('the lock file is sorted and round-trips', () => {
    const { project } = start();
    const text = project.files['aws-viz.lock.json'];
    expect(serialiseLock(parseLock(text)!)).toBe(text);
  });

  test('a lock file with merge conflict markers is reported, and repair rebuilds it', () => {
    const { project } = start();
    const good = project.files['aws-viz.lock.json'];
    project.files['aws-viz.lock.json'] = `<<<<<<< HEAD\n${good}=======\n${good}>>>>>>> other\n`;
    const d = new Diagnostics();
    expect(parseLock(project.files['aws-viz.lock.json'], d)).toBeUndefined();
    expect(d.items[0].message).toContain('merge conflict markers');
    expect(project.plan().blocked).toBe(true);
    const repaired = project.plan({ adoptOnly: true });
    project.files['aws-viz.lock.json'] = repaired.writes['aws-viz.lock.json'];
    expect(Object.keys(repaired.writes)).toEqual(['aws-viz.lock.json']);
    const after = project.plan();
    expect(after.blocked).toBe(false);
    expect(after.changeSet.resources).toEqual([]);
  });

  test('a lock file from a newer version is refused', () => {
    const d = new Diagnostics();
    expect(parseLock('{"lockVersion": 99}', d)).toBeUndefined();
    expect(d.items[0].code).toBe('AVZ405');
  });
});

describe('adopting a project made with 0.0.x (F-21, F-24)', () => {
  const old = `AWSTemplateFormatVersion: '2010-09-09'
Transform: 'AWS::Serverless-2016-10-31'
Description: SAM template generated by aws-viz.
Globals:
  Function:
    Runtime: nodejs14.x
    Timeout: 29
    MemorySize: 128
    Environment:
      Variables:
        AWS_NODEJS_CONNECTION_REUSE_ENABLED: 1
        EnvironmentName: !Ref EnvironmentName
Resources:
  GetItems:
    Properties:
      CodeUri: build/GetItems
      Handler: GetItems.Handler
      Policies:
        - DynamoDBCrudPolicy:
            TableName: !Ref Orders
        - AWSXRayDaemonWriteAccess   # added by hand
      Environment:
        Variables:
          OrdersTableName: !Ref Orders
      Events: {}
    Type: 'AWS::Serverless::Function'
  Orders:
    Properties:
      AttributeDefinitions:
        - AttributeName: PK
          AttributeType: S
        - AttributeName: SK
          AttributeType: S
      KeySchema:
        - AttributeName: PK
          KeyType: HASH
        - AttributeName: SK
          KeyType: RANGE
      BillingMode: PAY_PER_REQUEST
      SSESpecification:
        SSEEnabled: true
    Type: 'AWS::DynamoDB::Table'
    DeletionPolicy: Retain
    UpdateReplacePolicy: Retain
  Leftover:
    Type: 'AWS::SQS::Queue'
Parameters:
  EnvironmentName:
    Type: String
    Description: The Environment Name
Outputs: {}
`;
  const files = () => ({
    'app.drawio': drawio({ shapes: [{ id: 'f', type: 'function', label: 'GetItems' }, { id: 't', type: 'table', label: 'Orders' }], edges: [{ from: 'f', to: 't', label: 'read' }] }),
    'template.yaml': old,
    'webpack.config.ts': '// existing build',
    'package.json': '{\n  "name": "mine",\n  "scripts": { "build": "webpack" },\n  "dependencies": { "aws-sdk": "^2.1045.0" }\n}\n',
    'src/handlers/GetItems/GetItems.ts': "import DocumentClient from 'aws-sdk/clients/dynamodb';\nexport const Handler = async () => {};\n",
  });

  test('adopt writes only the lock file', () => {
    const project = memoryProject(files());
    const p = project.plan({ adoptOnly: true });
    expect(Object.keys(p.writes)).toEqual(['aws-viz.lock.json']);
    expect(p.lock.project.build).toBe('webpack');
    expect(p.changeSet.diagnostics.find((d) => d.code === 'AVZ406')?.message).toContain('Leftover');
  });

  test('the first plan after adopting lists the corrections and keeps the webpack build, handlers and hand edits', () => {
    const project = memoryProject(files());
    Object.assign(project.files, project.plan({ adoptOnly: true }).writes);
    const p = project.generate();
    expect(p.blocked).toBe(false);
    const t = project.files['template.yaml'];
    // The retired runtime is corrected, and the broad policy is replaced by exact read access.
    expect(t).toContain('Runtime: nodejs26.x');
    expect(t).not.toContain('DynamoDBCrudPolicy');
    expect(t).toContain('dynamodb:GetItem');
    expect(t).not.toContain('dynamodb:PutItem');
    // Things aws-viz never generated are untouched.
    expect(t).toContain('- AWSXRayDaemonWriteAccess   # added by hand');
    expect(t).toContain('AWS_NODEJS_CONNECTION_REUSE_ENABLED: 1');
    expect(t).toContain("Leftover:\n    Type: 'AWS::SQS::Queue'");
    // The webpack layout is kept.
    expect(t).toContain('CodeUri: build/GetItems');
    expect(t).not.toContain('BuildMethod');
    expect(project.files['src/handlers/GetItems/GetItems.ts']).toContain("from 'aws-sdk/clients/dynamodb'");
    expect(JSON.parse(project.files['package.json']).scripts).toEqual({ build: 'webpack' });
    expect(project.plan().changeSet.files).toEqual([]);
  });

  test('a leftover is removed only when asked', () => {
    const project = memoryProject(files());
    project.generate({ prune: ['Leftover'], allowRemove: ['*'] });
    expect(project.files['template.yaml']).not.toContain('Leftover');
  });
});
