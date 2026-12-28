import { drawio, memoryProject, TestPage } from '../testing.js';
import { diffModels, formatModelDiff } from '../core/diff.js';
import type { Plan } from '../core/plan.js';

const VPC = 'shape=mxgraph.aws4.group;grIcon=mxgraph.aws4.group_vpc;';
const SUBNET = 'shape=mxgraph.aws4.group;grIcon=mxgraph.aws4.group_private_subnet;';
const vpc = (label: string, props?: Record<string, string>): TestPage => ({
  shapes: [{ id: 'v', type: VPC, label, ...(props ? { props } : {}) }, { id: 'f', type: 'function', label: 'Worker', parent: 'v' }],
});
const stack = (label: string, props: Record<string, string> = {}): TestPage => ({
  shapes: [{ id: 's', type: 'box', label, props: { 'aws-viz.kind': 'stack', ...props } }, { id: 't', type: 'topic', label: 'Alerts', parent: 's' }],
});
const inTemplate = (p: Plan) => Object.keys(p.template['Resources'] as object).sort();
const start = (page: TestPage) => {
  const project = memoryProject({ 'app.drawio': drawio(page) });
  expect(project.generate().blocked).toBe(false);
  return project;
};
const ops = (p: Plan) => p.changeSet.resources.map((r) => `${r.op} ${r.logicalId}`);
const found = (p: Plan) => p.changeSet.diagnostics.filter((d) => d.severity !== 'info').map((d) => d.code);

describe('the name of a box', () => {
  test.each([['VPC', vpc, 'Main'], ['stack', stack, 'MainStack']] as const)('a new label on a %s box changes nothing that is deployed', (_name, page, id) => {
    const project = start(page('Main'));
    const names = inTemplate(project.plan());
    expect(names).toContain(id);
    project.files['app.drawio'] = drawio(page('Core network'));
    const p = project.generate();
    expect(inTemplate(p)).toEqual(names);
    expect(ops(p)).toContain(`relabel ${id}`);
    expect(ops(project.plan())).toEqual([]);
    // Drawn again, with other shape IDs.
    project.files['app.drawio'] = drawio({ id: 'other', shapes: page('Core network').shapes.map((s) => ({ ...s, id: `n${s.id}`, ...(s.parent ? { parent: `n${s.parent}` } : {}) })) });
    expect(inTemplate(project.plan())).toEqual(names);
  });

  test('a box that takes a name in use elsewhere gets another one', () => {
    const project = start(vpc('Main'));
    project.files['app.drawio'] = drawio({ shapes: [...vpc('Core network').shapes, { id: 'w', type: VPC, label: 'Main' }, { id: 'g', type: 'function', label: 'Other', parent: 'w' }] });
    const p = project.plan();
    expect(inTemplate(p)).toEqual(expect.arrayContaining(['Main', 'MainVpc']));
    expect(found(p)).toContain('AVZ205');
  });

  test.each([['VPC', vpc, 'Main'], ['stack', stack, 'MainStack']] as const)('a logicalId on a %s box is used, and replacing the box is shown', (_name, page, id) => {
    const project = start(page('Main'));
    const before = project.plan();
    project.files['app.drawio'] = drawio(page('Main', { logicalId: 'Shared' }));
    const p = project.plan();
    expect(inTemplate(p)).toContain('Shared');
    expect(ops(p)).toContain(`replace ${id}`);
    expect(found(p)).toContain('AVZ222');
    const diff = diffModels(before.model, p.model, { before: before.deployed, after: p.deployed, catalog: p.catalog });
    expect(formatModelDiff(diff, before.model, p.model, p.catalog)).toContain(`is replaced: its logical ID changes from ${id} to Shared`);
  });

  test('a lock file from before boxes were recorded: the same names, and a replacement is shown', () => {
    const project = start(vpc('Main'));
    const lock = JSON.parse(project.files['aws-viz.lock.json']);
    expect(Object.values(lock.containers)).toEqual([expect.objectContaining({ kind: 'aws.vpc', logicalId: 'Main' })]);
    delete lock.containers;
    project.files['aws-viz.lock.json'] = JSON.stringify(lock);
    expect(ops(project.plan())).toEqual([]);
    project.files['app.drawio'] = drawio(vpc('Core network'));
    expect(ops(project.plan())).toContain('replace Main');
    // A logicalId on a box had no effect before, so using it now must not replace a network unasked.
    project.files['app.drawio'] = drawio(vpc('Main', { logicalId: 'Shared' }));
    expect(project.plan().blocked).toBe(true);
    expect(project.plan({ allowRemove: ['Main'] }).blocked).toBe(false);
    project.files['app.drawio'] = drawio(vpc('Main', { logicalId: 'Main' }));
    expect(ops(project.plan())).toEqual([]);
  });

  test('a box that is gone is listed', () => {
    const project = start(vpc('Main'));
    project.files['app.drawio'] = drawio({ shapes: [{ id: 'f', type: 'function', label: 'Worker' }] });
    expect(ops(project.plan())).toContain('remove Main');
  });

  test('two boxes that ask for the same logicalId are an error', () => {
    const page = { shapes: [...stack('A', { logicalId: 'Shared' }).shapes, { id: 's2', type: 'box', label: 'B', props: { 'aws-viz.kind': 'stack', logicalId: 'Shared' } }] };
    expect(found(memoryProject({ 'app.drawio': drawio(page) }).plan())).toContain('AVZ211');
  });
});

describe('the settings of a box', () => {
  const group = (props: Record<string, string>, kind = 'group'): TestPage => ({
    shapes: [{ id: 'g', type: 'box', label: 'Payments', props: { 'aws-viz.kind': kind, ...props } }, { id: 'f', type: 'function', label: 'Charge', parent: 'g' }, { id: 'q', type: 'queue', label: 'Jobs', parent: 'g', props: { dlq: 'true' } }],
  });
  const plan = (page: TestPage) => memoryProject({ 'app.drawio': drawio(page) }).plan();

  test.each(['group', 'stack'])('a secret on a %s box stops generation and is not written', (kind) => {
    for (const props of <Array<Record<string, string>>>[{ 'env.DB_PASSWORD': 'hunter2secret' }, { 'env.STRIPE': 'sk_live_abcdefghijklmnop1234' }]) {
      const p = plan(group(props, kind));
      expect(found(p)).toContain('AVZ207');
      expect(p.blocked).toBe(true);
      expect(JSON.stringify([p.template, p.lock])).not.toContain(Object.values(props)[0]);
    }
  });

  test('a secret in the tags of a VPC is found too', () => {
    expect(found(plan(vpc('Main', { 'tags.token': 'abcdef' })))).toContain('AVZ207');
  });

  test.each([[{ memroy: '1024' }, "'memroy' is not a setting", "Did you mean 'memory'?"], [{ memory: '99999999' }, "'memory' must be at most", undefined], [{ timeout: 'abc' }, "'timeout' must be a length of time", undefined]])('%o is an error', (props, text, hint) => {
    const d = plan(group(props as Record<string, string>)).changeSet.diagnostics.filter((x) => x.code === 'AVZ203');
    expect(d).toEqual([expect.objectContaining({ severity: 'error', message: expect.stringContaining(text), ...(hint ? { hint } : {}) })]);
  });

  test('valid settings give no message', () => {
    expect(found(plan(group({ memory: '1024', 'tags.team': 'payments', 'env.LEVEL': 'debug', 'x-note': 'mine' })))).not.toContain('AVZ203');
  });

  test('they reach shapes in boxes within the box, and the nearest box wins', () => {
    const p = plan({
      shapes: [
        { id: 'g', type: 'box', label: 'Payments', props: { 'aws-viz.kind': 'group', 'tags.team': 'payments', 'env.LEVEL': 'debug', memory: '1024', timeout: '10' } },
        { id: 'v', type: VPC, label: 'Main', parent: 'g' },
        { id: 's', type: SUBNET, label: 'Private', parent: 'v' },
        { id: 'h', type: 'box', label: 'Inner', parent: 's', props: { 'aws-viz.kind': 'group', memory: '512', 'env.MORE': 'yes' } },
        { id: 'f', type: 'function', label: 'Charge', parent: 'h' },
      ],
    });
    expect(p.blocked).toBe(false);
    expect(p.model.resources[0].settings).toMatchObject({ tags: { team: 'payments' }, env: { LEVEL: 'debug', MORE: 'yes' }, memory: 512, timeout: 10 });
  });
});
