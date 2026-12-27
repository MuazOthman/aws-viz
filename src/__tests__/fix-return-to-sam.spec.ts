import { drawio, memoryProject, MemoryProject, TestPage } from '../testing.js';

const page = (memory: string, more: TestPage['shapes'] = []): TestPage => ({ shapes: [{ id: 'f', type: 'function', label: 'Get', props: { memory } }, { id: 't', type: 'table', label: 'Items' }, ...more], edges: [{ from: 'f', to: 't', label: 'read' }] });
const queue = { id: 'q', type: 'queue', label: 'Jobs' };
const topic = { id: 'n', type: 'topic', label: 'News' };
const switched = (project: MemoryProject, target: string) => memoryProject(project.files, { target });
const found = (p: ReturnType<MemoryProject['plan']>) => p.changeSet.diagnostics.filter((d) => d.code === 'AVZ445');
const MEMORY = '/Resources/Get/Properties/MemorySize';

/** SAM with hand edits, then a while with another target in which the diagram changed, then SAM again. */
function returned(target: string): MemoryProject {
  const sam = memoryProject({ 'app.drawio': drawio(page('256', [topic])) });
  sam.generate();
  sam.files['template.yaml'] = sam.files['template.yaml']
    .replace('      MemorySize: 256\n', '      MemorySize: 256\n      ReservedConcurrentExecutions: 5\n')
    .replace('Resources:\n', 'Resources:\n  Audit:\n    Type: AWS::DynamoDB::Table\n');
  expect(sam.files['template.yaml']).toContain('ReservedConcurrentExecutions: 5');
  const other = switched(sam, target);
  expect(other.generate({ acceptDiagram: ['*'] }).blocked).toBe(false);
  other.files['app.drawio'] = drawio(page('512', [queue]));
  expect(other.generate({ allowRemove: ['*'] }).blocked).toBe(false);
  return switched(other, 'sam');
}

describe.each(['cdk', 'terraform'])('going back from %s to sam', (target) => {
  test('stops and names what may be out of date', () => {
    const project = returned(target);
    const before = project.files['template.yaml'];
    const p = project.generate();
    expect(p.blocked).toBe(true);
    expect(project.files['template.yaml']).toBe(before);
    const [d] = found(p);
    expect(d.severity).toBe('error');
    expect(d.message).toContain(`before target '${target}'`);
    expect(d.message).toContain(`${MEMORY} (now 256, the diagram has 512)`);
    for (const path of ['/Resources/Get/Properties/ReservedConcurrentExecutions', '/Resources/Audit', '/Resources/News']) expect(d.message).toContain(`${path} (not in the diagram)`);
    expect(d.message).toMatch(/are added: .*\/Resources\/Jobs/);
    expect(d.message).not.toContain('/Resources/Items');
  });

  test("--accept-diagram '*' updates it, and leaves in it what only the file has, with a warning, once", () => {
    const project = returned(target);
    const p = project.generate({ acceptDiagram: ['*'] });
    expect(p.blocked).toBe(false);
    const text = project.files['template.yaml'];
    expect(text).toContain('MemorySize: 512');
    expect(text).toContain('ReservedConcurrentExecutions: 5');
    expect(text).toContain('  Audit:\n');
    expect(text).toContain('  Jobs:\n');
    expect(found(p)[0]).toMatchObject({ severity: 'warning', message: expect.stringContaining('/Resources/Audit') });
    const next = project.plan();
    expect(found(next)).toEqual([]);
    expect(next.changeSet.files).toEqual([]);
  });

  test("--keep-mine '*' keeps every value, and still adds what is missing", () => {
    const project = returned(target);
    expect(project.generate({ keepMine: ['*'] }).blocked).toBe(false);
    expect(project.files['template.yaml']).toMatch(/MemorySize: 256\n[^]*Jobs:|Jobs:[^]*MemorySize: 256\n/);
    expect(project.plan().changeSet.files).toEqual([]);
  });

  test('a path decides for that path only, and a table that is named still needs --allow-remove', () => {
    const project = returned(target);
    const one = project.plan({ acceptDiagram: [MEMORY] });
    expect(found(one)[0].message).not.toContain(MEMORY);
    expect(found(one)[0].message).toContain('/Resources/Audit');
    const rest = { acceptDiagram: [MEMORY, '/Resources/News', '/Resources/Audit'], keepMine: ['/Resources/Get'] };
    const p = project.plan(rest);
    expect(found(p).filter((d) => d.severity === 'error')).toEqual([]);
    expect(p.changeSet.diagnostics.find((d) => d.code === 'AVZ403')?.message).toContain('Audit');
    expect(project.generate({ ...rest, allowRemove: ['Audit'] }).blocked).toBe(false);
    expect(project.files['template.yaml']).toContain('ReservedConcurrentExecutions: 5');
    expect(project.files['template.yaml']).not.toMatch(/Audit|News/);
  });
});

test('an old permission is named, and goes when the diagram is accepted', () => {
  const sam = memoryProject({ 'app.drawio': drawio(page('256')) });
  sam.generate();
  const cdk = switched(sam, 'cdk');
  cdk.generate();
  cdk.files['app.drawio'] = drawio({ ...page('256'), edges: [] });
  cdk.generate();
  const project = switched(cdk, 'sam');
  expect(found(project.plan())[0].message).toContain('/Resources/Get/Properties/Policies');
  expect(project.generate({ acceptDiagram: ['/Resources/Get'] }).blocked).toBe(false);
  expect(project.files['template.yaml']).not.toContain('dynamodb:');
});

test('the template of a nested stack is checked too', () => {
  const box = (memory: string): TestPage => ({ shapes: [{ id: 's', type: 'box', label: 'Work', props: { 'aws-viz.kind': 'stack' }, width: 400, height: 400 }, { id: 'f', type: 'function', label: 'Worker', parent: 's', props: { memory } }] });
  const sam = memoryProject({ 'app.drawio': drawio(box('256')) });
  sam.generate();
  const cdk = switched(sam, 'cdk');
  cdk.generate();
  cdk.files['app.drawio'] = drawio(box('512'));
  cdk.generate();
  const project = switched(cdk, 'sam');
  const p = project.plan();
  expect(p.blocked).toBe(true);
  expect(found(p).map((d) => d.file)).toContain('template.Work.yaml');
  expect(project.generate({ acceptDiagram: ['*'] }).blocked).toBe(false);
  expect(project.files['template.Work.yaml']).toContain('MemorySize: 512');
  expect(project.plan().changeSet.files).toEqual([]);
});

test('nothing is asked when the template is still what the diagram asks for, or is gone', () => {
  for (const remove of [false, true]) {
    const sam = memoryProject({ 'app.drawio': drawio(page('256')) });
    sam.generate();
    const cdk = switched(sam, 'cdk');
    cdk.generate();
    if (remove) delete cdk.files['template.yaml'];
    const project = switched(cdk, 'sam');
    const p = project.generate();
    expect(found(p)).toEqual([]);
    expect(p.blocked).toBe(false);
    expect(project.files['template.yaml']).toBe(sam.files['template.yaml']);
  }
});
