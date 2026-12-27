import { normaliseConfig } from '../core/config.js';
import { Diagnostics } from '../core/diagnostics.js';
import { applyDiagramEdits } from '../core/diagram-edit.js';
import { detectDrift } from '../core/drift/index.js';
import { formatChangeSet } from '../core/format.js';
import { importToDrawio } from '../core/import/index.js';
import { defaultCatalog } from '../core/kinds/index.js';
import { parseDrawio } from '../core/parser/drawio.js';
import type { Plan } from '../core/plan.js';
import { review } from '../core/review/index.js';
import { walkEvent } from '../core/simulate/index.js';
import { getAt } from '../core/util.js';
import { readYaml } from '../core/yaml/cfn.js';
import { drawio, MemoryProject, memoryProject, TestPage } from '../testing.js';

/** What a template has must survive a visit to another target, a lost lock file, and shapes that are drawn for it later. */
const catalog = defaultCatalog();
const yaml = (text: string) => readYaml(text).value as any;
const resources = (project: MemoryProject, file = 'template.yaml') => yaml(project.files[file]).Resources;
const said = (p: Plan, code: string) => p.changeSet.diagnostics.filter((d) => d.code === code);
const errors = (p: Plan) => p.changeSet.diagnostics.filter((d) => d.severity === 'error').map((d) => `${d.code} ${d.message}`);
const text = (p: Plan) => formatChangeSet(p.changeSet, p.model);
const imported = (template: string): MemoryProject => memoryProject({ 'app.drawio': importToDrawio(template, { catalog, file: 'template.yaml' }).drawio, 'template.yaml': template });
const using = (project: MemoryProject, target: string) => memoryProject(project.files, { target });
const drift = (project: MemoryProject) => detectDrift({ plan: project.plan(), catalog, templateText: project.files['template.yaml'], diagram: 'app.drawio' }).differences.map((d) => d.summary);
const edit = (project: MemoryProject, from: string | RegExp, to: string) => {
  const next = project.files['template.yaml'].replace(from, to);
  expect(next).not.toBe(project.files['template.yaml']);
  project.files['template.yaml'] = next;
};
/** A run with another target, and back. */
function visit(project: MemoryProject, target: string, during?: () => void): MemoryProject {
  expect(errors(using(project, target).generate({ acceptDiagram: ['*'], allowRemove: ['*'] }))).toEqual([]);
  during?.();
  expect(errors(using(project, target).generate({ acceptDiagram: ['*'], allowRemove: ['*'] }))).toEqual([]);
  return using(project, 'sam');
}
function setOnShape(project: MemoryProject, label: string, key: string, value: string) {
  const [page] = parseDrawio(project.files['app.drawio'], 'app.drawio', new Diagnostics()).pages;
  const shape = { file: 'app.drawio', pageId: page.id, cellId: page.cells.find((c) => c.label === label)!.id };
  project.files['app.drawio'] = applyDiagramEdits(project.files['app.drawio'], [{ op: 'setProperty', shape, key, value }], 'app.drawio');
}

const FOREIGN = `Transform: AWS::Serverless-2016-10-31
Resources:
  Tiny: { Type: AWS::Serverless::SimpleTable }
  Pool: { Type: AWS::Cognito::UserPool, DeletionPolicy: Retain, UpdateReplacePolicy: Retain }
  Str: { Type: AWS::Kinesis::Stream, Properties: { ShardCount: 1 } }
  Sec: { Type: AWS::SecretsManager::Secret, Properties: { Name: prod/db } }
  Bus: { Type: AWS::Events::EventBus, Properties: { Name: prod-bus } }
  Flow: { Type: AWS::Serverless::StateMachine, Properties: { Definition: { StartAt: Work, States: { Work: { Type: Wait, Seconds: 5, End: true } } } } }
`;

describe.each(['cdk', 'terraform'])('what was kept when a template was taken over, after a visit to %s', (target) => {
  test.each([['--keep-mine', { keepMine: ['*'] }], ['--accept-diagram', { acceptDiagram: ['*'] }]])("is still kept, with %s '*'", (_flag, options) => {
    const project = imported(FOREIGN);
    project.generate();
    const before = resources(project);
    for (const id of Object.keys(yaml(FOREIGN).Resources)) expect(before[id]).toMatchObject(yaml(FOREIGN).Resources[id]);
    const sam = visit(project, target);
    expect(errors(sam.plan(options))).toEqual([]);
    sam.generate(options);
    expect(resources(sam)).toEqual(before);
    const again = sam.generate();
    expect(errors(again)).toEqual([]);
    expect(again.changeSet.files).toEqual([]);
    expect(drift(sam)).toEqual([]);
  });

  test('also when the project never ran with sam, and when the lock file is lost meanwhile', () => {
    for (const lost of [false, true]) {
      const project = imported(FOREIGN);
      const sam = visit(project, target, () => lost && delete project.files['aws-viz.lock.json']);
      expect(errors(sam.generate({ keepMine: ['*'] }))).toEqual([]);
      expect(resources(sam).Tiny).toEqual({ Type: 'AWS::Serverless::SimpleTable' });
      expect(resources(sam).Sec.Properties).toEqual({ Name: 'prod/db' });
    }
  });

  test('but a value that the diagram asks for since then is a question again', () => {
    const project = imported(FOREIGN);
    project.generate();
    const sam = visit(project, target, () => setOnShape(project, 'Sec', 'length', '64'));
    const p = sam.plan({ acceptDiagram: ['*'] });
    expect(errors(p)).toEqual([expect.stringMatching(/^AVZ404 'Sec' .* would lose the value it holds now/)]);
  });
});

describe('one more run of the other target, and what aws-viz itself wrote', () => {
  const page = (intent: string, props: Record<string, string> = {}): TestPage => ({ shapes: [{ id: 'f', type: 'function', label: 'Worker' }, { id: 't', type: 'table', label: 'Orders', props: { partitionKey: 'id', ...props } }], edges: [{ from: 'f', to: 't', label: intent }] });
  const start = (intent = 'read', props = {}) => {
    const project = memoryProject({ 'app.drawio': drawio(page(intent, props)) });
    project.generate();
    return project;
  };

  test("--accept-diagram '*' replaces an old permission of aws-viz, and never one written by hand", () => {
    const project = start();
    edit(project, '      Policies:\n', '      Policies:\n        - S3ReadPolicy: { BucketName: my-own }\n');
    const sam = visit(project, 'cdk', () => (project.files['app.drawio'] = drawio(page('write'))));
    const [question] = said(sam.plan(), 'AVZ445');
    expect(question.message).toContain('/Resources/Worker/Properties/Policies (only the file has {"S3ReadPolicy":{"BucketName":"my-own"}})');
    const p = sam.generate({ acceptDiagram: ['*'] });
    expect(said(p, 'AVZ445')).toEqual([expect.objectContaining({ severity: 'warning', message: expect.stringContaining('S3ReadPolicy') })]);
    const policies = JSON.stringify(resources(sam).Worker.Properties.Policies);
    expect(policies).toContain('S3ReadPolicy');
    expect(policies).toContain('dynamodb:PutItem');
    expect(policies).not.toContain('dynamodb:GetItem');
    expect(sam.plan().changeSet.files).toEqual([]);
  });

  test('its own path does remove it', () => {
    const project = start();
    edit(project, '      Policies:\n', '      Policies:\n        - S3ReadPolicy: { BucketName: my-own }\n');
    const sam = visit(project, 'cdk');
    sam.generate({ acceptDiagram: ['/Resources/Worker/Properties/Policies'] });
    expect(JSON.stringify(resources(sam).Worker)).not.toContain('S3ReadPolicy');
  });

  test('a condition around the policies is not replaced either', () => {
    const project = start();
    const [now] = [resources(project).Worker.Properties.Policies];
    edit(project, /      Policies:\n(?: {8}.*\n)+/, `      Policies: !If [C, ${JSON.stringify(now)}, [AWSXrayWriteOnlyAccess]]\n`);
    const sam = visit(project, 'cdk');
    expect(errors(sam.generate({ acceptDiagram: ['*'] }))).toEqual([]);
    expect(resources(sam).Worker.Properties.Policies['Fn::If']).toHaveLength(3);
    expect(sam.plan().changeSet.files).toEqual([]);
  });

  test('tags, an index and rules that only the file has stay, and what is in an empty map', () => {
    const project = memoryProject({ 'app.drawio': drawio({ shapes: [{ id: 't', type: 'table', label: 'Orders', props: { partitionKey: 'id', 'index.byDate': 'date', 'tags.team': 'a' } }, { id: 'n', type: 'topic', label: 'News' }] }) });
    project.generate();
    edit(project, 'AttributeDefinitions:\n', 'AttributeDefinitions:\n        - { AttributeName: mine, AttributeType: S }\n');
    edit(project, 'GlobalSecondaryIndexes:\n', 'GlobalSecondaryIndexes:\n        - { IndexName: byMine, KeySchema: [{ AttributeName: mine, KeyType: HASH }], Projection: { ProjectionType: ALL } }\n');
    edit(project, 'Tags:\n', 'Tags:\n        - { Key: own, Value: x }\n');
    edit(project, 'Type: AWS::SNS::Topic\n', 'Type: AWS::SNS::Topic\n    Properties: { DisplayName: Mine }\n');
    const before = resources(project);
    const sam = visit(project, 'cdk');
    const p = sam.generate({ acceptDiagram: ['*'] });
    expect(errors(p)).toEqual([]);
    expect(resources(sam)).toEqual(before);
    expect(sam.plan().changeSet.files).toEqual([]);
  });

  test('an index is not added to a table that keeps attributes without its key', () => {
    const project = start();
    const sam = visit(project, 'cdk', () => (project.files['app.drawio'] = drawio(page('read', { 'index.byDate': 'date' }))));
    const files = { ...sam.files };
    const p = sam.generate({ keepMine: ['*'] });
    expect(said(p, 'AVZ445')[0].message).toContain('/Resources/Orders/Properties/GlobalSecondaryIndexes (not added, because the table keeps its AttributeDefinitions)');
    expect(resources(sam).Orders.Properties.GlobalSecondaryIndexes).toBeUndefined();
    const other = using(memoryProject(files), 'sam');
    other.generate({ acceptDiagram: ['*'] });
    expect(JSON.stringify(resources(other).Orders.Properties.AttributeDefinitions)).toContain('"date"');
    expect(resources(other).Orders.Properties.GlobalSecondaryIndexes).toHaveLength(1);
  });

  test('a shape that became another kind takes nothing of the old one along', () => {
    const shape = (type: string): TestPage => ({ shapes: [{ id: 'x', type, label: 'News' }] });
    const project = memoryProject({ 'app.drawio': drawio(shape('topic')) });
    project.generate();
    edit(project, 'Type: AWS::SNS::Topic\n', 'Type: AWS::SNS::Topic\n    Properties: { DisplayName: Mine }\n');
    const run = (options: object) => {
      const other = memoryProject({ ...project.files });
      // Without the lock file, the new shape takes the name.
      visit(other, 'cdk', () => {
        other.files['app.drawio'] = drawio(shape('queue'));
        delete other.files['aws-viz.lock.json'];
        delete other.files['template.yaml'];
      });
      other.files['template.yaml'] = project.files['template.yaml'];
      const sam = using(other, 'sam');
      expect(errors(sam.generate({ ...options, allowRemove: ['*'] }))).toEqual([]);
      expect(sam.plan().changeSet.files).toEqual([]);
      return resources(sam).News;
    };
    expect(run({ keepMine: ['*'] })).toEqual({ Type: 'AWS::SNS::Topic', Properties: { DisplayName: 'Mine' } });
    const taken = run({ acceptDiagram: ['*'] });
    expect(taken.Type).toBe('AWS::SQS::Queue');
    expect(taken.Properties?.DisplayName).toBeUndefined();
  });

  test('a table in a stack box: the question is about the one stack of the other target, and nothing "moves"', () => {
    const project = memoryProject({ 'app.drawio': drawio({ shapes: [{ id: 's', type: 'box', label: 'Data', props: { 'aws-viz.kind': 'stack' }, width: 400, height: 300 }, { id: 't', type: 'table', label: 'Orders', parent: 's' }] }) });
    project.generate();
    const sam = visit(project, 'cdk');
    const p = sam.plan();
    expect(said(p, 'AVZ404').map((d) => d.message)).toEqual([expect.stringContaining("'Orders' is in the one stack of target 'cdk'")]);
    expect(said(p, 'AVZ404')[0].hint).toContain('If you never deployed it, nothing moves');
    expect(text(p)).not.toContain('No resource changes.');
    const before = sam.files['template.Data.yaml'];
    expect(errors(sam.generate({ allowRemove: ['Orders'] }))).toEqual([]);
    expect(sam.files['template.Data.yaml']).toBe(before);
  });
});

describe('a shape that is drawn for a resource that is in the template already', () => {
  const empty: TestPage = { shapes: [{ id: 'n', type: 'topic', label: 'News' }] };
  const drawn = (props?: Record<string, string>) => drawio({ shapes: [...empty.shapes, { id: 'q', type: 'queue', label: 'Jobs', ...(props ? { props } : {}) }] });
  const start = (props?: Record<string, string>) => {
    const project = memoryProject({ 'app.drawio': drawio(empty) });
    project.generate();
    edit(project, 'Resources:\n', 'Resources:\n  Jobs: { Type: AWS::SQS::Queue, Properties: { VisibilityTimeout: 77 } }\n');
    project.files['app.drawio'] = drawn(props);
    return project;
  };
  const PATH = '/Resources/Jobs/Properties/VisibilityTimeout';

  // The last one is the default: setting it is asking for it all the same.
  test.each(['300', '30'])('what the shape says (visibility=%s) is a conflict, and either answer holds', (visibility) => {
    const project = start({ visibility });
    const p = project.plan();
    expect(p.blocked).toBe(true);
    expect(said(p, 'AVZ402').map((d) => d.message)).toEqual([expect.stringContaining(`${PATH} is 77 in the template, which aws-viz did not write, and the diagram wants ${visibility}.`)]);
    const other = memoryProject({ ...project.files });
    project.generate({ acceptDiagram: [PATH] });
    expect(resources(project).Jobs.Properties.VisibilityTimeout).toBe(Number(visibility));
    expect(project.plan().changeSet.files).toEqual([]);
    other.generate({ keepMine: [PATH] });
    expect(resources(other).Jobs.Properties.VisibilityTimeout).toBe(77);
    const again = other.plan();
    expect([again.blocked, again.changeSet.files]).toEqual([false, []]);
    expect(drift(other)).toEqual([expect.stringContaining(PATH)]);
  });

  test('what it does not say stays, the plan does not call it new, and drift tells', () => {
    const project = start();
    edit(project, 'Resources:\n', 'Resources:\n  Files: { Type: AWS::S3::Bucket, DeletionPolicy: Delete }\n');
    project.files['app.drawio'] = drawio({ shapes: [...empty.shapes, { id: 'b', type: 'bucket', label: 'Files' }] });
    const p = project.generate();
    expect(errors(p)).toEqual([]);
    expect(text(p)).toMatch(/~ Files/);
    expect(text(p)).not.toMatch(/Files .* new\n/);
    expect(resources(project).Files.DeletionPolicy).toBe('Delete');
    expect(project.plan().changeSet.files).toEqual([]);
    expect(drift(project)).toContainEqual(expect.stringContaining('/Resources/Files/DeletionPolicy was changed by hand: it is Delete'));
  });

  test('a tag and an option on an arrow count too', () => {
    const page = (more: TestPage['shapes'], edges: TestPage['edges'] = []) => drawio({ shapes: [{ id: 'f', type: 'function', label: 'Worker' }, ...more], edges });
    const project = memoryProject({ 'app.drawio': page([]) });
    project.generate();
    edit(project, 'Resources:\n', 'Resources:\n  Jobs: { Type: AWS::SQS::Queue, Properties: { Tags: [{ Key: team, Value: mine }] } }\n');
    edit(project, '      CodeUri: ./\n', '      CodeUri: ./\n      Events: { JobsQueue: { Type: SQS, Properties: { Queue: !GetAtt Jobs.Arn, BatchSize: 3 } } }\n');
    project.files['app.drawio'] = page([{ id: 'q', type: 'queue', label: 'Jobs', props: { 'tags.team': 'theirs' } }], [{ from: 'q', to: 'f', label: 'batch=7' }]);
    const conflicts = project.plan().changeSet.conflicts.map((c) => c.path);
    expect(conflicts).toContain('/Resources/Jobs/Properties/Tags/team');
    expect(conflicts).toContain('/Resources/Worker/Properties/Events/JobsQueue/Properties/BatchSize');
  });

  test('in a nested stack too', () => {
    const page = (props?: Record<string, string>, table = true) => drawio({ shapes: [{ id: 's', type: 'box', label: 'Data', props: { 'aws-viz.kind': 'stack' }, width: 500, height: 300 }, { id: 't', type: 'topic', label: 'News', parent: 's' }, ...(table ? [{ id: 'q', type: 'queue', label: 'Jobs', parent: 's', ...(props ? { props } : {}) }] : [])] });
    const project = memoryProject({ 'app.drawio': page(undefined, false) });
    project.generate();
    project.files['template.Data.yaml'] = project.files['template.Data.yaml'].replace('Resources:\n', 'Resources:\n  Jobs: { Type: AWS::SQS::Queue, Properties: { VisibilityTimeout: 77 } }\n');
    project.files['app.drawio'] = page({ visibility: '300' });
    expect(project.plan().changeSet.conflicts).toEqual([expect.objectContaining({ path: PATH, file: 'template.Data.yaml', current: 77, desired: 300 })]);
  });

  test('a shape that is handed over, as AVZ605 suggests', () => {
    const project = imported('Resources:\n  Par: { Type: AWS::SSM::Parameter, Properties: { Type: String, Value: hello } }\n');
    project.generate();
    expect(project.files['app.drawio']).toContain('aws-viz.existing="/Resources/Par"');
    project.files['app.drawio'] = project.files['app.drawio'].replace(' aws-viz.existing="/Resources/Par"', '');
    setOnShape(project, 'Par', 'value', 'x');
    const p = project.plan();
    expect(p.changeSet.conflicts.map((c) => c.path)).toEqual(['/Resources/Par/Properties/Value']);
  });
});

describe('arrows that only show something', () => {
  const template = `Transform: AWS::Serverless-2016-10-31
Resources:
  Orders: { Type: AWS::DynamoDB::Table, Properties: { BillingMode: PAY_PER_REQUEST, StreamSpecification: { StreamViewType: NEW_IMAGE }, AttributeDefinitions: [{ AttributeName: id, AttributeType: S }], KeySchema: [{ AttributeName: id, KeyType: HASH }] } }
  Create: { Type: AWS::Serverless::Function, Properties: { CodeUri: a, Handler: a.b, Runtime: nodejs24.x, Policies: [{ Statement: [{ Effect: Allow, Action: 'dynamodb:PutItem', Resource: !GetAtt Orders.Arn }] }] } }
  Reader: { Type: AWS::Serverless::Function, Properties: { CodeUri: a, Handler: a.b, Runtime: nodejs24.x, Events: { S: { Type: DynamoDB, Properties: { Stream: !GetAtt Orders.StreamArn, StartingPosition: LATEST, FilterCriteria: { Filters: [{ Pattern: '{"eventName":["INSERT"]}' }] } } } } } }
`;
  const findings = (project: MemoryProject) => {
    const p = project.plan();
    return review({ model: p.model, config: normaliseConfig(undefined), catalog, template: p.template, currentTemplate: yaml(project.files['template.yaml']) }).filter((d) => d.code === 'AVZ510').map((d) => d.message);
  };

  test('AVZ510 does not call the access of such an arrow undrawn, and still reports more than that', () => {
    const project = imported(template);
    project.generate();
    expect(findings(project)).toEqual([]);
    edit(project, "Action: 'dynamodb:PutItem'", "Action: ['dynamodb:PutItem', 'dynamodb:DeleteTable']");
    expect(findings(project)).toEqual([expect.stringMatching(/arrows give it: dynamodb:DeleteTable\.$/)]);
  });

  test('nothing goes along one whose event was deleted from the template', () => {
    const project = imported(template);
    project.generate();
    const outcome = () => walkEvent(project.plan().model, catalog, { start: 'Orders' }).steps.map((s) => s.outcome);
    expect(outcome()).toContain('delivered');
    edit(project, /, Events: \{.*\} \} \} \}(?= \}, Metadata)/, '');
    expect(resources(project).Reader.Properties.Events).toBeUndefined();
    expect(said(project.plan(), 'AVZ606')).toHaveLength(1);
    expect(outcome()).not.toContain('delivered');
  });
});

describe('without a lock file', () => {
  const GRAPHQL = 'aws.appsync.api';
  test('two GraphQL fields that differ only in case keep a resolver each', () => {
    const page = (fields: string[]): TestPage => ({
      shapes: [{ id: 'a', type: 'box', label: 'Api', props: { 'aws-viz.kind': GRAPHQL } }, ...fields.map((_, i) => ({ id: `f${i}`, type: 'function', label: i === 0 ? 'Work' : 'Two' }))],
      edges: fields.map((label, i) => ({ from: 'a', to: `f${i}`, label })),
    });
    const project = memoryProject({ 'app.drawio': drawio(page(['Query.getItem'])) });
    project.generate();
    project.files['app.drawio'] = drawio(page(['Query.getItem', 'Query.GetItem']));
    project.generate();
    const before = project.files['template.yaml'];
    expect(Object.values(resources(project)).filter((r: any) => r.Type === 'AWS::AppSync::Resolver')).toHaveLength(2);
    delete project.files['aws-viz.lock.json'];
    expect(errors(project.generate())).toEqual([]);
    expect(project.files['template.yaml']).toBe(before);
  });

  const box = (inside: boolean): TestPage => ({ shapes: [{ id: 's', type: 'box', label: 'Data', props: { 'aws-viz.kind': 'stack' }, width: 400, height: 300 }, { id: 'n', type: 'topic', label: 'News', parent: 's' }, { id: 't', type: 'table', label: 'Orders', ...(inside ? { parent: 's' } : {}) }] });

  test('a table drawn in another stack stops generate, and is not called a leftover', () => {
    const project = memoryProject({ 'app.drawio': drawio(box(false)) });
    project.generate();
    project.files['app.drawio'] = drawio(box(true));
    delete project.files['aws-viz.lock.json'];
    const p = project.generate();
    expect(p.blocked).toBe(true);
    expect(said(p, 'AVZ427')).toEqual([expect.objectContaining({ severity: 'error', hint: expect.stringContaining('--allow-remove Orders') })]);
    expect(said(p, 'AVZ406').map((d) => d.hint)).toEqual([expect.not.stringContaining('--prune')]);
    expect(project.plan({ lenientFirstRun: true }).blocked).toBe(false);
    expect(project.plan({ adoptOnly: true }).changeSet.diagnostics.filter((d) => d.code === 'AVZ427' && d.severity === 'error')).toEqual([]);
    expect(project.plan({ allowRemove: ['Orders'] }).blocked).toBe(false);
  });
});

describe('the text of a plan', () => {
  test('names each of the resources of a shape that move', () => {
    const page = (inside: boolean) => drawio({ shapes: [{ id: 's', type: 'box', label: 'Api', props: { 'aws-viz.kind': 'stack' }, width: 400, height: 300 }, { id: 'n', type: 'topic', label: 'News', parent: 's' }, { id: 'q', type: 'queue', label: 'Jobs', props: { dlq: 'true' }, ...(inside ? { parent: 's' } : {}) }] });
    const project = memoryProject({ 'app.drawio': page(true) });
    project.generate();
    project.files['app.drawio'] = page(false);
    const lines = text(project.plan()).split('\n').filter((l) => l.includes('moves from'));
    expect(lines).toHaveLength(2);
    expect(new Set(lines.map((l) => l.trim())).size).toBe(2);
    expect(lines.join()).toMatch(/JobsD\w+: moves from/);
  });

  test('has a permission once, and names a function that is gone', () => {
    const page: TestPage = { shapes: [{ id: 's', type: 'box', label: 'Api', props: { 'aws-viz.kind': 'stack' }, width: 400, height: 300 }, { id: 'f', type: 'function', label: 'Worker', parent: 's' }, { id: 't', type: 'table', label: 'Orders' }], edges: [{ from: 'f', to: 't', label: 'write' }] };
    const project = memoryProject({ 'app.drawio': drawio(page) });
    project.generate();
    const lines = text(using(project, 'terraform').plan()).split('\n').filter((l) => /^ {2}[+-] Worker +dynamodb/.test(l));
    expect(new Set(lines).size).toBe(lines.length);
    const report = memoryProject({ 'app.drawio': drawio({ shapes: [{ id: 'f', type: 'function', label: 'Report' }, { id: 'n', type: 'topic', label: 'News' }], edges: [{ from: 'f', to: 'n' }] }) });
    report.generate();
    report.files['app.drawio'] = drawio({ shapes: [{ id: 'n', type: 'topic', label: 'News' }] });
    expect(text(report.plan())).toMatch(/ - Report +sns:Publish/);
    expect(getAt(report.plan().changeSet.permissions.removed[0], ['principal'])).toBe('Report');
  });
});
