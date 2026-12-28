import { drawio, memoryProject } from '../testing.js';

const diagram = drawio({
  shapes: [{ id: 'e', type: 'endpoint', label: 'GET /items' }, { id: 'f', type: 'function', label: 'Get Items' }, { id: 't', type: 'table', label: 'Items' }],
  edges: [{ from: 'e', to: 'f' }, { from: 'f', to: 't', label: 'read' }],
});

describe('other targets through the planner (T-11, X-04)', () => {
  test('target cdk writes a CDK app instead of a template, and a second run changes nothing', () => {
    const project = memoryProject({ 'app.drawio': diagram }, { version: 1, target: 'cdk' });
    const plan = project.generate();
    expect(plan.blocked).toBe(false);
    expect(project.files['template.yaml']).toBeUndefined();
    expect(project.files['lib/generated/stack.ts']).toContain('dynamodb:GetItem');
    expect(project.files['lib/generated/stack.ts']).not.toContain('dynamodb:PutItem');
    expect(project.files['lib/app-stack.ts']).toBeDefined();
    expect(JSON.parse(project.files['package.json']).dependencies['aws-cdk-lib'] ?? JSON.parse(project.files['package.json']).devDependencies['aws-cdk-lib']).toBeDefined();
    expect(plan.changeSet.permissions.added.map((g) => g.actions[0])).toContain('dynamodb:GetItem');
    expect(project.plan().changeSet.files).toEqual([]);
    // Your stack file is yours; the generated one follows the diagram.
    project.files['lib/app-stack.ts'] += '// mine\n';
    project.files['app.drawio'] = diagram.replace('value="read"', 'value="write"');
    project.generate();
    expect(project.files['lib/app-stack.ts']).toContain('// mine');
    expect(project.files['lib/generated/stack.ts']).toContain('dynamodb:PutItem');
  });

  test('target terraform writes .tf files instead of a template', () => {
    const project = memoryProject({ 'app.drawio': diagram }, { version: 1, target: 'terraform' });
    expect(project.generate().blocked).toBe(false);
    expect(project.files['template.yaml']).toBeUndefined();
    expect(project.files['infra/generated/main.tf']).toContain('resource "aws_dynamodb_table" "items"');
    expect(project.files['infra/generated/iam.tf']).toContain('dynamodb:GetItem');
    expect(project.files['infra/providers.tf']).toBeDefined();
    expect(project.plan().changeSet.files).toEqual([]);
  });

  test('removing a shape still needs confirmation with another target', () => {
    const project = memoryProject({ 'app.drawio': diagram }, { version: 1, target: 'terraform' });
    project.generate();
    project.files['app.drawio'] = drawio({ shapes: [{ id: 'f', type: 'function', label: 'Get Items' }] });
    expect(project.plan().changeSet.resources.find((r) => r.op === 'remove' && r.stateful)?.logicalId).toBe('Items');
  });
});

describe('review findings on the first pull request', () => {
  const tables = drawio({ shapes: [{ id: 't', type: 'table', label: 'Items' }, { id: 'b', type: 'bucket', label: 'Files' }] });
  const onlyBucket = drawio({ shapes: [{ id: 'b', type: 'bucket', label: 'Files' }] });

  test('a CDK project without a TypeScript function still gets its package.json', () => {
    const project = memoryProject({ 'app.drawio': tables }, { version: 1, target: 'cdk' });
    expect(project.generate().blocked).toBe(false);
    const pkg = JSON.parse(project.files['package.json']);
    expect({ ...pkg.dependencies, ...pkg.devDependencies }).toHaveProperty('aws-cdk-lib');
    expect({ ...pkg.dependencies, ...pkg.devDependencies }).toHaveProperty('constructs');
    expect(Object.keys(project.plan().changeSet.files)).toEqual([]);
  });

  test.each(['cdk', 'terraform'])('removing a table needs confirmation with target %s, which has no template on disk', (target) => {
    const project = memoryProject({ 'app.drawio': tables }, { version: 1, target });
    project.generate();
    expect(project.files['template.yaml']).toBeUndefined();
    project.files['app.drawio'] = onlyBucket;
    const blocked = project.plan();
    expect(blocked.blocked).toBe(true);
    expect(blocked.changeSet.diagnostics.map((d) => d.code)).toContain('AVZ403');
    // The table was written with DeletionPolicy: Retain, so its data would be kept but unmanaged.
    expect(blocked.changeSet.resources.find((r) => r.op === 'remove')).toMatchObject({ logicalId: 'Items', stateful: true, dataLoss: 'orphaned' });
    expect(project.plan({ allowRemove: ['Items'] }).blocked).toBe(false);
  });

  test('removing a table that lives in a nested stack needs confirmation', () => {
    const inStack = (withTable: boolean) =>
      drawio({
        shapes: [
          { id: 's', type: 'box', label: 'Orders', props: { 'aws-viz.kind': 'stack' }, width: 400, height: 300 },
          { id: 'q', type: 'queue', label: 'Jobs', parent: 's' },
          ...(withTable ? [{ id: 't', type: 'table', label: 'Items', parent: 's' }] : []),
        ],
      });
    const project = memoryProject({ 'app.drawio': inStack(true) });
    project.generate();
    expect(project.files['template.Orders.yaml']).toContain('Items:');
    project.files['app.drawio'] = inStack(false);
    const blocked = project.plan();
    expect(blocked.blocked).toBe(true);
    expect(blocked.changeSet.resources.find((r) => r.op === 'remove')).toMatchObject({ logicalId: 'Items', dataLoss: 'orphaned' });
    const allowed = project.generate({ allowRemove: ['Items'] });
    expect(allowed.blocked).toBe(false);
    expect(project.files['template.Orders.yaml']).not.toContain('Items:');
  });

  test('reserved concurrency from the config defaults reaches every function', () => {
    const project = memoryProject(
      { 'app.drawio': drawio({ shapes: [{ id: 'a', type: 'function', label: 'One' }, { id: 'b', type: 'function', label: 'Two', props: { concurrency: '2' } }] }) },
      { version: 1, defaults: { 'aws.lambda.function': { concurrency: 5 } } },
    );
    project.generate();
    const t = project.files['template.yaml'];
    expect(t).toMatch(/One:[\s\S]*?ReservedConcurrentExecutions: 5/);
    expect(t).toMatch(/Two:[\s\S]*?ReservedConcurrentExecutions: 2/);
  });
});
