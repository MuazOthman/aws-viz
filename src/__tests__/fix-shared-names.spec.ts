import { drawio, memoryProject, MemoryProject, TestPage } from '../testing.js';
import { normaliseConfig } from '../core/config.js';
import type { Plan } from '../core/plan.js';

const VPC = 'shape=mxgraph.aws4.group;grIcon=mxgraph.aws4.group_vpc;';
const SECRET = 'shape=mxgraph.aws4.resourceIcon;resIcon=mxgraph.aws4.secrets_manager;';
const found = (p: Plan, code: string) => p.changeSet.diagnostics.filter((d) => d.code === code);
const errors = (p: Plan) => p.changeSet.diagnostics.filter((d) => d.severity === 'error').map((d) => d.code);
const ops = (p: Plan) => p.changeSet.resources.map((r) => `${r.op} ${r.logicalId}`);
const types = (p: Plan) => Object.fromEntries(Object.entries(p.deployed.template!['Resources'] as Record<string, { Type: string }>).map(([id, r]) => [id, r.Type]));
const vpcs = (p: Plan) => Object.entries(types(p)).filter(([, t]) => t === 'AWS::EC2::VPC').map(([id]) => id).sort();
/** A page with a VPC and a function in it. */
const net = (id: string, label: string, props: Record<string, string> = {}): TestPage => ({
  id,
  shapes: [{ id: 'v', type: VPC, label, props }, { id: 'f', type: 'function', label: `Work ${id}`, parent: 'v' }],
});
const start = (pages: TestPage | TestPage[], config: object = {}): MemoryProject => {
  const project = memoryProject({ 'app.drawio': drawio(pages) }, config);
  expect(errors(project.generate())).toEqual([]);
  return project;
};
const redraw = (project: MemoryProject, pages: TestPage | TestPage[]) => {
  project.files['app.drawio'] = drawio(pages);
  return project.plan();
};
const LOCK = 'aws-viz.lock.json';
const editLock = (project: MemoryProject, edit: (lock: Record<string, any>) => void) => {
  const lock = JSON.parse(project.files[LOCK]);
  edit(lock);
  project.files[LOCK] = JSON.stringify(lock);
};

describe('two VPC boxes that get the same name later', () => {
  test('settings that differ are an error', () => {
    const project = start([net('a', 'Main', { cidr: '10.1.0.0/16' }), net('b', 'Other', { cidr: '10.2.0.0/16' })]);
    const p = redraw(project, [net('a', 'Main', { cidr: '10.1.0.0/16' }), net('b', 'Main', { cidr: '10.2.0.0/16' })]);
    expect(errors(p)).toEqual(['AVZ204']);
    expect(found(p, 'AVZ204')[0].message).toContain('cidr=10.1.0.0/16 on one box and cidr=10.2.0.0/16');
  });

  test('otherwise they stay two, which is said, and logicalId makes them one', () => {
    const project = start([net('a', 'Main'), net('b', 'Other')]);
    const p = redraw(project, [net('a', 'Main'), net('b', 'Main')]);
    expect(errors(p)).toEqual([]);
    expect(vpcs(p)).toEqual(['Main', 'Other']);
    expect(found(p, 'AVZ224')).toEqual([expect.objectContaining({ severity: 'warning', message: expect.stringContaining("'Main' and 'Other'"), hint: expect.stringContaining('logicalId=Main') })]);
    const joined = redraw(project, [net('a', 'Main', { logicalId: 'Main' }), net('b', 'Main', { logicalId: 'Main' })]);
    expect(vpcs(joined)).toEqual(['Main']);
    expect(found(joined, 'AVZ224')).toEqual([]);
    expect(found(joined, 'AVZ222')[0].message).toContain('is now Main, which exists already');
  });

  test('each with a logicalId of its own are two on purpose', () => {
    const p = memoryProject({ 'app.drawio': drawio([net('a', 'Main', { logicalId: 'One' }), net('b', 'Main', { logicalId: 'Two', cidr: '10.2.0.0/16' })]) }).plan();
    expect(p.changeSet.diagnostics.filter((d) => ['AVZ204', 'AVZ224'].includes(d.code))).toEqual([]);
  });

  test('one VPC on two pages, given a new name one page at a time', () => {
    const project = start([net('a', 'Main'), net('b', 'Main')]);
    const p = redraw(project, [net('a', 'Core'), net('b', 'Main')]);
    expect(vpcs(p)).toEqual(['Core', 'Main']);
    expect(found(p, 'AVZ220')).toHaveLength(1);
    expect(project.generate().blocked).toBe(false);
    expect(found(project.plan(), 'AVZ220')).toEqual([]);
    expect(found(redraw(project, [net('a', 'Core'), net('b', 'Core')]), 'AVZ224')).toHaveLength(1);
    // Both at once is only a new name.
    const other = start([net('a', 'Main'), net('b', 'Main')]);
    const both = redraw(other, [net('a', 'Core'), net('b', 'Core')]);
    expect(vpcs(both)).toEqual(['Main']);
    expect(both.changeSet.diagnostics.filter((d) => ['AVZ220', 'AVZ224'].includes(d.code))).toEqual([]);
  });
});

describe.each(['cdk', 'terraform'])('target %s does not write VPCs and stacks, so nothing stops for them', (target) => {
  test('a new label or logicalId on a VPC box, also after an upgrade', () => {
    const project = start(net('a', 'Main'), { target });
    for (const old of [false, true]) {
      if (old) editLock(project, (l) => delete l.containers);
      for (const page of [net('a', 'Core'), net('a', 'Main', { logicalId: 'Shared' })]) {
        const p = redraw(project, page);
        expect(found(p, 'AVZ222')).toEqual([]);
        expect(p.blocked).toBe(false);
        expect(ops(p).filter((o) => !o.startsWith('update'))).toEqual([]);
        expect(found(p, 'AVZ413').length).toBeGreaterThan(0);
      }
    }
  });

  test('boxes with one name', () => {
    const p = memoryProject({ 'app.drawio': drawio([net('a', 'Main', { cidr: '10.1.0.0/16' }), net('b', 'Main', { cidr: '10.2.0.0/16' })]) }, { target }).plan();
    expect(errors(p)).toEqual([]);
    expect(found(p, 'AVZ204')).toHaveLength(1);
    const project = start([net('a', 'Main'), net('b', 'Other')], { target });
    expect(found(redraw(project, [net('a', 'Main'), net('b', 'Main')]), 'AVZ224')).toEqual([]);
  });

  test('a change to a secret, which is left out too', () => {
    const page = (props: Record<string, string>): TestPage => ({ shapes: [{ id: 's', type: SECRET, label: 'Stripe Key', props }, { id: 'f', type: 'function', label: 'Pay' }] });
    const project = start(page({}), { target });
    const p = redraw(project, page({ length: '48' }));
    expect(errors(p)).toEqual([]);
    expect(p.changeSet.resources.filter((r) => r.dataLoss !== 'none')).toEqual([]);
    expect(errors(redraw(project, { shapes: [{ id: 'f', type: 'function', label: 'Pay' }] }))).toEqual([]);
    // SAM does write it, and so did the last run if that was with SAM.
    const sam = start(page({}));
    expect(errors(redraw(sam, page({ length: '48' })))).toEqual(['AVZ404']);
    expect(errors(sam.plan({ config: normaliseConfig({ target }) }))).toContain('AVZ404');
  });

  test('a table is still asked about', () => {
    const project = start({ shapes: [{ id: 't', type: 'table', label: 'Orders' }, { id: 'f', type: 'function', label: 'Pay' }] }, { target });
    expect(errors(redraw(project, { shapes: [{ id: 'f', type: 'function', label: 'Pay' }] }))).toEqual(['AVZ403']);
  });

  test('a stack box keeps its name for when SAM is used again', () => {
    const page = (label: string): TestPage => ({ shapes: [{ id: 's', type: 'box', label, props: { 'aws-viz.kind': 'stack' } }, { id: 't', type: 'topic', label: 'Alerts', parent: 's' }] });
    const project = start(page('Main'));
    const other = { config: normaliseConfig({ target }) };
    expect(project.generate(other).blocked).toBe(false);
    project.files['app.drawio'] = drawio(page('Core'));
    expect(project.generate(other).blocked).toBe(false);
    expect(Object.keys(project.plan().stackTemplates)).toEqual(['template.Main.yaml']);
  });
});

describe('a lock file that is lost', () => {
  const stack = (label: string, props: Record<string, string> = {}): TestPage => ({
    shapes: [{ id: 's', type: 'box', label, props: { 'aws-viz.kind': 'stack', ...props } }, { id: 't', type: 'table', label: 'orders', parent: 's' }, { id: 'f', type: 'function', label: 'Worker' }],
  });
  const table = (label: string, props: Record<string, string> = {}): TestPage => ({ shapes: [{ id: 't', type: 'table', label, props }, { id: 'f', type: 'function', label: 'Worker' }] });
  const lost = (before: TestPage, after: TestPage) => {
    const project = start(before);
    project.files['app.drawio'] = drawio(after);
    project.generate();
    delete project.files[LOCK];
    return project;
  };

  test.each([
    ['stack', stack('Main'), stack('Core'), 'MainStack', stack('Core', { logicalId: 'MainStack' })],
    ['VPC', net('a', 'Main'), net('a', 'Core'), 'Main', net('a', 'Core', { logicalId: 'Main' })],
    ['table', table('Orders'), table('Customer Orders'), 'Orders', table('Customer Orders', { logicalId: 'Orders' })],
  ])('a %s with a new label may be what is in the template, and logicalId says so', (_what, before, after, id, answer) => {
    const project = lost(before, after);
    const p = project.plan();
    expect(p.blocked).toBe(true);
    expect(found(p, 'AVZ427')).toEqual([expect.objectContaining({ severity: 'error', message: expect.stringContaining(`'${id}'`), hint: expect.stringContaining(`to ${id} if`) })]);
    expect(found(project.plan({ adoptOnly: true }), 'AVZ427').map((d) => d.severity)).toEqual(['warning']);
    expect(found(project.plan({ adoptOnly: true, repair: true }), 'AVZ427').map((d) => d.severity)).toEqual(['error']);
    project.files['app.drawio'] = drawio(answer);
    const settled = project.plan({ adoptOnly: true, repair: true });
    expect(errors(settled)).toEqual([]);
    Object.assign(project.files, settled.writes);
    expect(ops(project.plan())).toEqual([]);
  });

  test('a table that is now drawn outside its stack', () => {
    const project = start(stack('Main'));
    project.files['app.drawio'] = drawio({ shapes: [{ id: 't', type: 'table', label: 'orders' }, { id: 'f', type: 'function', label: 'Worker' }] });
    delete project.files[LOCK];
    expect(project.plan().blocked).toBe(true);
    expect(project.plan({ allowRemove: ['Orders'] }).blocked).toBe(false);
    expect(found(project.plan(), 'AVZ427')[0].message).toContain("is 'Orders' in template.Main.yaml, but the diagram puts it in template.yaml");
  });

  test('a new function beside one that is not drawn is not asked about, and neither is an unchanged project', () => {
    const project = start(stack('Main'));
    delete project.files[LOCK];
    expect(found(project.plan(), 'AVZ427')).toEqual([]);
    const other = lost({ shapes: [{ id: 'f', type: 'function', label: 'One' }] }, { shapes: [{ id: 'f', type: 'function', label: 'Two' }] });
    expect(found(other.plan(), 'AVZ427')).toEqual([]);
  });

  test('lock --repair with a lock file from before boxes were recorded', () => {
    const project = start(net('a', 'Main'));
    editLock(project, (l) => delete l.containers);
    project.files['app.drawio'] = drawio(net('a', 'Core'));
    expect(found(project.plan({ adoptOnly: true, repair: true }), 'AVZ427').map((d) => d.severity)).toEqual(['error']);
  });
});

test('a function and its VPC with one name: one error', () => {
  const p = memoryProject({ 'app.drawio': drawio({ shapes: [{ id: 'v', type: VPC, label: 'Pay' }, { id: 'f', type: 'function', label: 'Pay', parent: 'v' }] }) }).plan();
  expect(errors(p)).toEqual(['AVZ211']);
});

describe('names that every JavaScript object has', () => {
  const page = (id: (n: string) => string): TestPage => ({
    shapes: [
      { id: 's', type: 'box', label: 'Box', props: { 'aws-viz.kind': 'stack' } },
      { id: 't', type: 'table', label: 'T', props: { logicalId: id('T') }, parent: 's' },
      { id: 'q', type: 'queue', label: 'Q', props: { logicalId: id('Q'), dlq: 'true' } },
      { id: 'f', type: 'function', label: 'F', props: { logicalId: id('F') } },
      { id: 'b', type: 'bucket', label: 'B', props: { logicalId: id('B') } },
    ],
    edges: [{ from: 'f', to: 't', label: 'read' }, { from: 'q', to: 'f' }, { from: 'f', to: 'b', label: 'write' }],
  });
  test.each(['sam', 'cdk', 'terraform'].flatMap((target) => ['T', 'Q', 'F', 'B'].flatMap((shape) => ['constructor', 'toString', 'valueOf', 'hasOwnProperty'].map((name) => [target, shape, name] as const))))('%s: %s with logicalId=%s', (target, shape, name) => {
    const run = (as: string) => {
      const project = memoryProject({ 'app.drawio': drawio(page((n) => (n === shape ? as : n))) }, { target });
      const p = project.generate();
      expect(errors(project.plan())).toEqual([]);
      expect(project.plan().changeSet.files).toEqual([]);
      return { found: p.changeSet.diagnostics.map((d) => d.code).sort(), ops: p.changeSet.resources.map((r) => `${r.op} ${r.logicalId === as ? '*' : r.logicalId}`).sort(), types: Object.keys(types(p)).map((n) => n.replaceAll(as, '*')).sort() };
    };
    expect(run(name)).toEqual(run('ordinary'));
  });
});

describe('a tag of a table that differs by environment', () => {
  const project = (props: Record<string, string>) =>
    memoryProject(
      { 'app.drawio': drawio({ shapes: [{ id: 't', type: 'table', label: 'Items', props }, { id: 'f', type: 'function', label: 'Get' }] }) },
      { environments: { dev: {}, prod: { resources: { Items: { tags: { tier: 'gold' } } } } } },
    );

  test('is a lookup, and the other tags stay as they are', () => {
    const p = project({ 'tags.tier': 'basic', 'tags.team': 'shop' });
    expect(errors(p.generate())).toEqual([]);
    const template = p.plan().template as Record<string, any>;
    expect(template['Resources']['Items']['Properties']['Tags']).toEqual(
      expect.arrayContaining([{ Key: 'team', Value: 'shop' }, { Key: 'tier', Value: { 'Fn::FindInMap': ['Environments', { Ref: 'EnvironmentName' }, 'ItemsTagstier'] } }]),
    );
    expect(template['Mappings']['Environments']).toEqual({ dev: { ItemsTagstier: 'basic' }, prod: { ItemsTagstier: 'gold' } });
    expect(p.plan().changeSet.files).toEqual([]);
  });

  test('has to be there in every environment', () => {
    const [d] = found(project({ 'tags.team': 'shop' }).plan(), 'AVZ214');
    expect(d.hint).toContain('give it a value on the shape');
  });
});

describe('an endpoint whose arrow has the route', () => {
  const plan = (edges: string[], shapes: TestPage['shapes'] = [], config: object = {}) =>
    memoryProject({ 'app.drawio': drawio({ shapes: [{ id: 'e', type: 'endpoint', label: 'Orders API' }, ...edges.map((_, i) => ({ id: `f${i}`, type: 'function', label: `Work ${i}` })), ...shapes], edges: [...edges.map((label, i) => ({ from: 'e', to: `f${i}`, label })), ...shapes.filter((s) => s.type === 'endpoint').map((s) => ({ from: s.id, to: 'f0' }))] }) }, config).plan();

  test.each(['sam', 'cdk', 'terraform'])('is an HTTP route, for target %s', (target) => {
    const p = plan(['GET /items'], [], { target });
    expect(errors(p)).toEqual([]);
    const text = JSON.stringify([p.template, p.writes]);
    expect(text).not.toMatch(/websocket/i);
    expect(p.template['Resources']).toMatchObject({ Work0: { Properties: { Events: { OrdersAPIApi: { Type: 'HttpApi', Properties: { Path: '/items', Method: 'GET' } } } } } });
    if (target !== 'sam') expect(Object.entries(p.writes).filter(([f]) => /^(lib|infra)\//.test(f)).map(([, t]) => t).join()).toContain('/items');
    expect(p.writes['openapi.yaml'] ?? p.writes['openapi.json'] ?? text).toContain('/items');
  });

  test('has one route, and no other endpoint has it', () => {
    expect(found(plan(['GET /items', 'POST /items']), 'AVZ208')).toEqual([expect.objectContaining({ message: expect.stringContaining('GET /items, POST /items'), hint: expect.stringContaining('an endpoint for each route') })]);
    expect(found(plan(['GET /items'], [{ id: 'x', type: 'endpoint', label: 'GET /items' }]), 'AVZ208')).toEqual([expect.objectContaining({ message: expect.stringContaining('are both the route GET /items') })]);
  });

  test('a route key still makes a WebSocket API', () => {
    expect(JSON.stringify(plan(['sendMessage']).template)).toContain('WEBSOCKET');
  });
});
