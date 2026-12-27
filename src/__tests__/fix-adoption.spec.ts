import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { formatChangeSet } from '../core/format.js';
import { getAt } from '../core/util.js';
import { readYaml } from '../core/yaml/cfn.js';
import { applyPlan } from '../node/apply.js';
import { planProject } from '../node/project.js';
import { drawio, memoryProject, MemoryProject } from '../testing.js';

const template = (table: { attributes?: string; rest?: string } = {}) => `AWSTemplateFormatVersion: '2010-09-09'
Transform: AWS::Serverless-2016-10-31
Globals:
  Function:
    Runtime: nodejs14.x
    Timeout: 29
    MemorySize: 128
Resources:
  GetItems:
    Type: AWS::Serverless::Function
    Properties:
      CodeUri: build/GetItems
      Handler: GetItems.Handler
      Events:
        ItemsStream:
          Type: DynamoDB
          Properties:
            Stream: !GetAtt Items.StreamArn
            BatchSize: 10
            StartingPosition: TRIM_HORIZON
            BisectBatchOnFunctionError: true
  Items:
    Type: AWS::DynamoDB::Table
    DeletionPolicy: Retain
    UpdateReplacePolicy: Retain
    Properties:
      AttributeDefinitions:
        - AttributeName: PK
          AttributeType: S
        - AttributeName: SK
          AttributeType: S
${table.attributes ?? ''}      KeySchema:
        - AttributeName: PK
          KeyType: HASH
        - AttributeName: SK
          KeyType: RANGE
      SSESpecification:
        SSEEnabled: true
${table.rest ?? '      BillingMode: PAY_PER_REQUEST\n      StreamSpecification:\n        StreamViewType: NEW_AND_OLD_IMAGES\n'}`;
const EDITED = template({
  attributes: '        - AttributeName: email\n          AttributeType: S\n',
  rest: `      GlobalSecondaryIndexes:
        - IndexName: byEmail
          KeySchema:
            - AttributeName: email
              KeyType: HASH
          Projection:
            ProjectionType: ALL
      BillingMode: PROVISIONED
      ProvisionedThroughput:
        ReadCapacityUnits: 5
        WriteCapacityUnits: 5
      StreamSpecification:
        StreamViewType: KEYS_ONLY
`,
});
const diagram = (props: Record<string, string> = {}, fn: Record<string, string> = {}) =>
  drawio({ shapes: [{ id: 'f', type: 'function', label: 'GetItems', props: fn }, { id: 't', type: 'table', label: 'Items', props }], edges: [{ from: 't', to: 'f' }] });
const adopt = (text: string, drawing = diagram()): MemoryProject => {
  const project = memoryProject({ 'app.drawio': drawing, 'template.yaml': text, 'webpack.config.ts': "externals: ['aws-sdk']" });
  Object.assign(project.files, project.plan({ adoptOnly: true }).writes);
  return project;
};
const table = (project: MemoryProject) => getAt(readYaml(project.files['template.yaml']).value, ['Resources', 'Items', 'Properties']);

describe('adopting a project from 0.0.x', () => {
  test.each(['after adopt', 'without adopt'])('keeps table settings changed by hand, %s', (how) => {
    const project = adopt(EDITED);
    if (how === 'without adopt') delete project.files['aws-viz.lock.json'];
    const p = project.generate();
    expect(p.blocked).toBe(false);
    expect(table(project)).toEqual(getAt(readYaml(EDITED).value, ['Resources', 'Items', 'Properties']));
    // Everything else is still corrected.
    expect(project.files['template.yaml']).toContain('Runtime: nodejs26.x');
    expect(project.plan().changeSet.files).toEqual([]);
  });

  test('a setting on the shape that disagrees with the edit is a conflict', () => {
    const project = adopt(EDITED, diagram({ streamView: 'NEW_IMAGE' }));
    expect(project.plan().changeSet.conflicts).toEqual([expect.objectContaining({ path: '/Resources/Items/Properties/StreamSpecification/StreamViewType', current: 'KEYS_ONLY', desired: 'NEW_IMAGE' })]);
  });

  test('a table as 0.0.x wrote it is updated as usual', () => {
    const project = adopt(template(), diagram({ billing: 'provisioned' }));
    expect(project.generate().blocked).toBe(false);
    expect(table(project)).toMatchObject({ BillingMode: 'PROVISIONED' });
  });

  test('--keep-mine keeps a value it names, without a conflict and from then on', () => {
    const project = adopt(template());
    const p = project.generate({ keepMine: ['/Globals/Function/Runtime'] });
    expect(p.changeSet.shared!.map((c) => c.path)).not.toContain('/Globals/Function/Runtime');
    expect(project.files['template.yaml']).toContain('Runtime: nodejs14.x');
    expect(project.plan().changeSet.files).toEqual([]);
  });

  test("--keep-mine '*' does not hold back ordinary changes", () => {
    const project = memoryProject({ 'app.drawio': diagram({}, { memory: '256' }) });
    project.generate();
    project.files['app.drawio'] = diagram({}, { memory: '512' });
    project.generate({ keepMine: ['*'] });
    expect(project.files['template.yaml']).toContain('MemorySize: 512');
  });

  test('the plan after adopting shows the runtime and warns about SDK v2 until it is dealt with', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-adopt-'));
    const write = (file: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), text);
    };
    const sdk = () => planProject({ root: dir }).changeSet.diagnostics.filter((d) => d.code === 'AVZ410');
    try {
      write('app.drawio', diagram());
      write('template.yaml', template());
      write('webpack.config.ts', "export default { externals: ['aws-sdk'] };\n");
      write('src/handlers/GetItems/GetItems.ts', "import DynamoDB from 'aws-sdk/clients/dynamodb';\n");
      applyPlan(dir, planProject({ root: dir, adoptOnly: true }));
      const p = planProject({ root: dir });
      expect(formatChangeSet(p.changeSet, p.model)).toContain('~ Globals.Function.Runtime nodejs14.x → nodejs26.x');
      expect(sdk()).toHaveLength(1);
      applyPlan(dir, p);
      expect(sdk()).toHaveLength(1);
      write('webpack.config.ts', 'export default { externals: [] };\n');
      write('package.json', '{ "dependencies": { "aws-sdk": "^2.1045.0" } }\n');
      expect(sdk()).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
