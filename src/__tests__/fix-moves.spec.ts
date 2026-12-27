import { formatChangeSet } from '../core/format.js';
import { drawio, memoryProject, MemoryProject, TestShape } from '../testing.js';
import { readYaml } from '../core/yaml/cfn.js';
import { getAt } from '../core/util.js';

const box = (label: string, props: Record<string, string> = {}): TestShape => ({ id: 's', type: 'box', label, props: { 'aws-viz.kind': 'stack', ...props }, width: 400, height: 400 });
/** A new label alone keeps the nested stack. This box asks for another one. */
const otherStack = () => box('Backend', { logicalId: 'BackendStack' });
const fn = (id: string, label: string, parent?: string): TestShape => ({ id, type: 'function', label, ...(parent ? { parent } : {}) });
const start = (...shapes: TestShape[]) => {
  const project = memoryProject({ 'app.drawio': drawio({ shapes }) });
  project.generate();
  return project;
};
const EDIT = '      # slow partner\n      Timeout: 300\n      VpcConfig:\n        SubnetIds:\n          - subnet-1\n';
const edit = (project: MemoryProject, file: string, name: string, extra = EDIT) => {
  const before = project.files[file];
  project.files[file] = before.replace(new RegExp(`(\\n  ${name}:\\n(?:    .*\\n)*?    Properties:\\n)`), (m) => m + extra);
  expect(project.files[file]).not.toBe(before);
  expect(project.plan().changeSet.files).toEqual([]);
};
const properties = (project: MemoryProject, file: string, name: string) => getAt(readYaml(project.files[file]).value, ['Resources', name, 'Properties']);
const text = (p: ReturnType<MemoryProject['plan']>) => formatChangeSet(p.changeSet, p.model);

describe('hand edits follow a resource to another template', () => {
  test('a new label on a stack box keeps its stack, its file and what is in it', () => {
    const project = start(box('Api'), fn('f', 'Worker', 's'));
    edit(project, 'template.Api.yaml', 'Worker');
    const before = project.files['template.Api.yaml'];
    project.files['app.drawio'] = drawio({ shapes: [box('Backend'), fn('f', 'Worker', 's')] });
    expect(project.generate().blocked).toBe(false);
    expect(project.files['template.Api.yaml']).toBe(before.replace("stack 'Api'", "stack 'Backend'"));
    expect(properties(project, 'template.yaml', 'ApiStack')).toMatchObject({ Location: './template.Api.yaml' });
    expect(project.files['template.Backend.yaml']).toBeUndefined();
  });

  test('a stack box that becomes another stack keeps everything in its template', () => {
    const project = start(box('Api'), fn('f', 'Worker', 's'));
    edit(project, 'template.Api.yaml', 'Worker');
    project.files['template.Api.yaml'] = project.files['template.Api.yaml'].replace('Resources:\n', 'Conditions:\n  Always: !Equals [a, a]\nResources:\n');
    project.files['template.yaml'] = project.files['template.yaml'].replace('      Location: ./template.Api.yaml\n', '      Location: ./template.Api.yaml\n      TimeoutInMinutes: 9\n');
    project.files['app.drawio'] = drawio({ shapes: [otherStack(), fn('f', 'Worker', 's')] });
    const p = project.generate();
    expect(p.blocked).toBe(false);
    expect(project.files['template.Api.yaml']).toBeUndefined();
    expect(project.files['template.Backend.yaml']).toContain(EDIT);
    expect(project.files['template.Backend.yaml']).toContain('Always: !Equals [a, a]');
    expect(properties(project, 'template.yaml', 'BackendStack')).toMatchObject({ Location: './template.Backend.yaml', TimeoutInMinutes: 9 });
    expect(text(p)).toContain('moves from template.Api.yaml to template.Backend.yaml');
    expect(project.plan().changeSet.files).toEqual([]);
  });

  test.each([
    ['into a box', undefined, 's', 'template.yaml', 'template.Api.yaml'],
    ['out of a box', 's', undefined, 'template.Api.yaml', 'template.yaml'],
  ])('moving a function %s', (_name, before, after, from, to) => {
    const project = start(box('Api'), fn('f', 'Worker', before), fn('g', 'Other', 's'));
    edit(project, from, 'Worker');
    project.files['app.drawio'] = drawio({ shapes: [box('Api'), fn('f', 'Worker', after), fn('g', 'Other', 's')] });
    const p = project.generate();
    expect(p.blocked).toBe(false);
    expect(properties(project, to, 'Worker')).toMatchObject({ Timeout: 300, VpcConfig: { SubnetIds: ['subnet-1'] }, CodeUri: './' });
    expect(project.files[from]).not.toContain('  Worker:');
    // One line that says what happens, not an empty '-'.
    expect(text(p)).toContain(`~ Worker          function    moves from ${from} to ${to}; comments in it are not carried over\n`);
    expect(text(p)).not.toMatch(/^ *- *$/m);
    expect(project.plan().changeSet.files).toEqual([]);
  });

  test('into a box that is new', () => {
    const project = start(fn('f', 'Worker'), fn('g', 'Other'));
    edit(project, 'template.yaml', 'Worker', '      Timeout: 300\n');
    project.files['app.drawio'] = drawio({ shapes: [box('Api'), fn('f', 'Worker', 's'), fn('g', 'Other')] });
    expect(project.generate().blocked).toBe(false);
    expect(properties(project, 'template.Api.yaml', 'Worker')).toMatchObject({ Timeout: 300 });
    expect(project.plan().changeSet.files).toEqual([]);
  });

  test('a value the diagram changes at the same time is a conflict', () => {
    const project = start(box('Api'), { ...fn('f', 'Worker'), props: { memory: '256' } });
    project.files['template.yaml'] = project.files['template.yaml'].replace('MemorySize: 256', 'MemorySize: 300');
    project.files['app.drawio'] = drawio({ shapes: [box('Api'), { ...fn('f', 'Worker', 's'), props: { memory: '512' } }] });
    const p = project.plan();
    expect(p.changeSet.conflicts).toEqual([expect.objectContaining({ path: '/Resources/Worker/Properties/MemorySize', current: 300, desired: 512 })]);
    expect(project.generate({ keepMine: ['*'] }).blocked).toBe(false);
    expect(properties(project, 'template.Api.yaml', 'Worker')).toMatchObject({ MemorySize: 300 });
  });

  test('an edit that uses something the new template does not have stops, and can be dropped', () => {
    const project = start(box('Api'), fn('f', 'Worker'), fn('g', 'Other', 's'));
    project.files['template.yaml'] = project.files['template.yaml'].replace('Resources:\n', 'Resources:\n  Key:\n    Type: AWS::KMS::Alias\n');
    edit(project, 'template.yaml', 'Worker', '      KmsKeyArn: !Ref Key\n');
    project.files['app.drawio'] = drawio({ shapes: [box('Api'), fn('f', 'Worker', 's'), fn('g', 'Other', 's')] });
    const p = project.plan();
    expect(p.blocked).toBe(true);
    expect(p.changeSet.diagnostics.find((d) => d.code === 'AVZ426')?.message).toContain("'Key'");
    const dropped = project.generate({ acceptDiagram: ['/Resources/Worker'] });
    expect(dropped.blocked).toBe(false);
    expect(text(dropped)).toContain('your edits in it are not carried over');
    expect(properties(project, 'template.Api.yaml', 'Worker')).not.toHaveProperty('KmsKeyArn');
  });

  test('a table of your own in a renamed box needs confirmation', () => {
    const project = start(box('Api'), fn('f', 'Worker', 's'));
    project.files['template.Api.yaml'] = project.files['template.Api.yaml'].replace('Resources:\n', 'Resources:\n  Audit:\n    Type: AWS::DynamoDB::Table\n');
    project.files['app.drawio'] = drawio({ shapes: [otherStack(), fn('f', 'Worker', 's')] });
    expect(project.plan().changeSet.diagnostics.find((d) => d.code === 'AVZ404')?.message).toContain("'Audit'");
    expect(project.generate({ allowRemove: ['Audit'] }).blocked).toBe(false);
    expect(project.files['template.Backend.yaml']).toContain('  Audit:');
  });
});
