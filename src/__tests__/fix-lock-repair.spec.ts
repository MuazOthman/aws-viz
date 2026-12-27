import { drawio, memoryProject, MemoryProject, TestPage, TestShape } from '../testing.js';

const LOCK = 'aws-viz.lock.json';
const page = (table: string, props: Record<string, string> = {}): TestPage => ({ shapes: [{ id: 'f', type: 'function', label: 'Worker' }, { id: 't', type: 'table', label: table, props }], edges: [{ from: 'f', to: 't', label: 'read' }] });
const repair = (project: MemoryProject) => {
  const p = project.plan({ adoptOnly: true });
  Object.assign(project.files, p.writes);
  return p;
};
const codes = (p: ReturnType<MemoryProject['plan']>) => p.changeSet.diagnostics.map((d) => d.code);
const renamed = () => {
  const project = memoryProject({ 'app.drawio': drawio(page('Orders')) });
  project.generate();
  project.files['app.drawio'] = drawio(page('Customer Orders'));
  project.generate();
  return project;
};

describe('lock --repair keeps which shape is which resource', () => {
  test('after a rename, with a lock file that can be read', () => {
    const project = renamed();
    const before = project.files[LOCK];
    expect(codes(repair(project))).not.toContain('AVZ406');
    const p = project.plan();
    expect(p.changeSet.resources).toEqual([]);
    expect(p.model.resources.map((r) => r.logicalId).sort()).toEqual(['Orders', 'Worker']);
    project.generate();
    expect(project.files[LOCK]).toBe(before);
  });

  test('from either side of a merge conflict', () => {
    const project = renamed();
    const lines = project.files[LOCK].split('\n');
    const at = lines.findIndex((l) => l.includes('"label": "Customer Orders"'));
    lines.splice(at, 1, '<<<<<<< HEAD', '      "label": "Orders",', '||||||| base', '      "label": "Old",', '=======', lines[at], '>>>>>>> other');
    project.files[LOCK] = lines.join('\n');
    expect(project.plan().blocked).toBe(true);
    repair(project);
    expect(project.plan().changeSet.resources).toEqual([]);
  });

  test('without a usable lock file it asks, and logicalId answers', () => {
    const project = renamed();
    project.files[LOCK] = 'broken';
    const p = project.plan({ adoptOnly: true });
    const ask = p.changeSet.diagnostics.find((d) => d.code === 'AVZ427')!;
    expect(ask.severity).toBe('error');
    expect(ask.message).toContain("'Orders'");
    project.files['app.drawio'] = drawio(page('Customer Orders', { logicalId: 'Orders' }));
    expect(codes(repair(project))).not.toContain('AVZ427');
    expect(project.plan().changeSet.resources).toEqual([]);
    project.files['app.drawio'] = drawio(page('Customer Orders', { logicalId: 'CustomerOrders' }));
    expect(codes(project.plan({ adoptOnly: true }))).not.toContain('AVZ427');
  });

  test('what was not generated yet is still new afterwards', () => {
    const project = memoryProject({ 'app.drawio': drawio(page('Orders')) });
    project.generate();
    project.files['app.drawio'] = drawio({ shapes: [...page('Orders').shapes, { id: 'q', type: 'queue', label: 'Jobs' }] , edges: page('Orders').edges! });
    repair(project);
    expect(project.plan().changeSet.resources).toEqual([expect.objectContaining({ op: 'add', logicalId: 'Jobs' })]);
  });

  test('a permission aws-viz wrote is still removed with its arrow', () => {
    const project = memoryProject({ 'app.drawio': drawio(page('Orders')) });
    project.generate();
    project.files['app.drawio'] = drawio({ ...page('Orders'), edges: [] });
    repair(project);
    project.generate();
    expect(project.files['template.yaml']).not.toContain('dynamodb:GetItem');
  });

  test('the target of the last run is not forgotten', () => {
    const project = memoryProject({ 'app.drawio': drawio(page('Orders')) }, { target: 'cdk' });
    project.generate();
    const before = project.files[LOCK];
    repair(project);
    expect(project.plan().changeSet.resources).toEqual([]);
    project.generate();
    expect(project.files[LOCK]).toBe(before);
  });
});

describe('lock --repair with nested stacks records what is in their files', () => {
  const box: TestShape = { id: 's', type: 'box', label: 'Work', props: { 'aws-viz.kind': 'stack' }, width: 400, height: 400 };
  const fn = (memory: string): TestShape => ({ id: 'f', type: 'function', label: 'Worker', parent: 's', props: { memory } });

  test('a pending change is still applied, and a new queue is added', () => {
    const project = memoryProject({ 'app.drawio': drawio({ shapes: [box, fn('256')] }) }, { defaults: { 'aws.lambda.function': { runtime: 'nodejs24.x' } } });
    project.generate();
    project.files['app.drawio'] = drawio({ shapes: [box, fn('512'), { id: 'q', type: 'queue', label: 'Jobs', parent: 's' }] });
    const now = memoryProject(project.files);
    repair(now);
    const p = now.generate();
    expect(p.changeSet.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    expect(p.changeSet.resources).toEqual([expect.objectContaining({ op: 'add', logicalId: 'Jobs' }), expect.objectContaining({ op: 'update', logicalId: 'Worker' })]);
    const nested = now.files['template.Work.yaml'];
    expect(nested).toContain('MemorySize: 512');
    expect(nested).toContain('  Jobs:');
    expect(nested).toContain('Runtime: nodejs26.x');
    expect(now.plan().changeSet.files).toEqual([]);
  });

  test('a stack box that was not generated yet', () => {
    const project = memoryProject({ 'app.drawio': drawio({ shapes: [{ id: 'g', type: 'function', label: 'Other' }] }) });
    project.generate();
    project.files['app.drawio'] = drawio({ shapes: [{ id: 'g', type: 'function', label: 'Other' }, box, { id: 't', type: 'table', label: 'Items', parent: 's' }] });
    repair(project);
    expect(project.generate().blocked).toBe(false);
    expect(project.files['template.Work.yaml']).toContain('  Items:');
  });
});

test('two lock entries for one table, from a merge of two branches, become one without a question', () => {
  const project = memoryProject({ 'app.drawio': drawio([{ id: 'p1', shapes: [{ id: 't', type: 'table', label: 'Orders' }] }, { id: 'p2', shapes: [{ id: 'u', type: 'table', label: 'Orders' }] }]) });
  project.generate();
  const lock = JSON.parse(project.files[LOCK]) as { resources: Record<string, { shapes: unknown[] }> };
  const [[id, entry]] = Object.entries(lock.resources);
  lock.resources = { [id]: { ...entry, shapes: [entry.shapes[0]] }, r_000000: { ...entry, shapes: [entry.shapes[1]] } };
  project.files[LOCK] = JSON.stringify(lock);
  const p = project.generate();
  expect(p.blocked).toBe(false);
  expect(p.changeSet.resources).toEqual([]);
  expect(Object.keys((JSON.parse(project.files[LOCK]) as typeof lock).resources)).toHaveLength(1);
  expect(project.files['template.yaml']).toContain('  Orders:');
});
