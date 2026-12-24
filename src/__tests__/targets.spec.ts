import { drawio, memoryProject } from '../testing';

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
