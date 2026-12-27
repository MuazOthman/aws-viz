import { drawio, memoryProject, TestEdge, TestPage, TestShape } from '../testing.js';
import { readYaml } from '../core/yaml/cfn.js';
import { formatChangeSet } from '../core/format.js';
import { getAt } from '../core/util.js';
import type { Plan } from '../core/plan.js';

const worker = (props: Record<string, string> = {}): TestShape => ({ id: 'w', type: 'function', label: 'Worker', props });
const orders = (props: Record<string, string> = {}): TestShape => ({ id: 't', type: 'table', label: 'Orders', props });
const read: TestEdge = { id: 'r', from: 'w', to: 't', label: 'read' };
const fromJobs: TestEdge = { id: 'j', from: 'q', to: 'w' };
const jobs: TestShape = { id: 'q', type: 'queue', label: 'Jobs' };
const page = (shapes: TestShape[], edges: TestEdge[] = []): TestPage => ({ shapes, edges });

function start(first: TestPage) {
  const project = memoryProject({ 'app.drawio': drawio(first) });
  expect(project.generate().blocked).toBe(false);
  return {
    ...project,
    draw: (next: TestPage) => (project.files['app.drawio'] = drawio(next)),
    edit: (from: string | RegExp, to: string) => {
      const next = project.files['template.yaml'].replace(from, to);
      expect(next).not.toBe(project.files['template.yaml']);
      project.files['template.yaml'] = next;
    },
    at: (...path: string[]) => getAt(readYaml(project.files['template.yaml']).value, path),
    upToDate: () => expect(project.plan().changeSet.files).toEqual([]),
  };
}
const codes = (p: Plan, wanted = /^AVZ4/) => p.changeSet.diagnostics.map((d) => d.code).filter((c) => wanted.test(c));
const granted = (p: Plan) => ({ added: p.changeSet.permissions.added.length, removed: p.changeSet.permissions.removed.length });

describe('a single value becomes a map, and the other way round', () => {
  test('the first resource on a blank diagram is written', () => {
    const p = start(page([]));
    expect(p.at('Resources')).toEqual({});
    p.draw(page([worker()]));
    p.generate();
    expect(p.at('Resources', 'Worker', 'Type')).toBe('AWS::Serverless::Function');
    p.upToDate();
    p.draw(page([]));
    p.generate();
    expect(p.at('Resources')).toEqual({});
    p.draw(page([orders()]));
    expect(p.generate().blocked).toBe(false);
    expect(p.at('Resources', 'Orders', 'Type')).toBe('AWS::DynamoDB::Table');
  });

  test('resources of your own in a blank project stay', () => {
    const p = start(page([]));
    p.edit('Resources: {}', 'Resources:\n  Mine:\n    Type: AWS::S3::Bucket');
    p.draw(page([worker()]));
    const plan = p.generate();
    expect(codes(plan)).toEqual([]);
    expect(Object.keys(p.at('Resources') as object)).toEqual(expect.arrayContaining(['Mine', 'Worker']));
    p.draw(page([]));
    p.generate();
    expect(p.at('Resources')).toEqual({ Mine: { Type: 'AWS::S3::Bucket' } });
  });

  const bus = (label: string) => page([{ id: 'b', type: 'bus', label: 'Main' }, worker()], [{ from: 'b', to: 'w', props: { 'detail-type': 'Order', [label.split('=')[0]]: label.split('=')[1] } }]);
  const detail = (p: ReturnType<typeof start>) => getAt(Object.values(p.at('Resources', 'Worker', 'Properties', 'Events') as object)[0], ['Properties', 'Pattern', 'detail']);

  test('an event pattern', () => {
    const p = start(bus('detail.order=paid'));
    expect(detail(p)).toEqual({ order: ['paid'] });
    p.draw(bus('detail.order.status=paid'));
    expect(p.generate().blocked).toBe(false);
    expect(detail(p)).toEqual({ order: { status: ['paid'] } });
    p.upToDate();
    p.draw(bus('detail.order=paid'));
    expect(p.generate().blocked).toBe(false);
    expect(detail(p)).toEqual({ order: ['paid'] });
    p.upToDate();
  });

  test('a hand edit there is a conflict, not lost', () => {
    const p = start(bus('detail.order=paid'));
    p.edit('- paid', '- unpaid');
    p.draw(bus('detail.order.status=paid'));
    const plan = p.plan();
    expect(plan.changeSet.conflicts).toEqual([expect.objectContaining({ current: ['unpaid'], base: ['paid'], desired: { status: ['paid'] } })]);
    p.generate({ keepMine: ['*'] });
    expect(detail(p)).toEqual({ order: ['unpaid'] });
    p.upToDate();
  });

  test('a hand edit in a map that becomes a single value is a conflict', () => {
    const p = start(bus('detail.order.status=paid'));
    p.edit('- paid', '- unpaid');
    p.draw(bus('detail.order=paid'));
    expect(p.plan().changeSet.conflicts).toHaveLength(1);
    p.generate({ acceptDiagram: ['*'] });
    expect(detail(p)).toEqual({ order: ['paid'] });
    p.upToDate();
  });
});

describe('policies', () => {
  test.each([
    ['a name', 'Policies: AWSLambdaVPCAccessExecutionRole # vpc', 'AWSLambdaVPCAccessExecutionRole'],
    ['a map', 'Policies:\n        # mine\n        S3ReadPolicy:\n          BucketName: 012 # keep', { S3ReadPolicy: { BucketName: 12 } }],
    ['a flow map', 'Policies: { S3ReadPolicy: { BucketName: 012 } }', { S3ReadPolicy: { BucketName: 12 } }],
  ])('%s becomes the first item of a list', (_name, text, value) => {
    const p = start(page([worker(), orders()]));
    p.edit(/(\n {2}Worker:[\s\S]*?\n {4}Properties:\n)/, `$1      ${text}\n`);
    p.upToDate();
    p.draw(page([worker(), orders()], [read]));
    expect(granted(p.generate())).toEqual({ added: 1, removed: 0 });
    const list = p.at('Resources', 'Worker', 'Properties', 'Policies') as unknown[];
    expect(list).toEqual([value, expect.objectContaining({ Statement: expect.anything() })]);
    for (const own of text.match(/012|# \w+/g) ?? []) expect(p.files['template.yaml']).toContain(own);
    p.upToDate();
    p.draw(page([worker(), orders()]));
    expect(granted(p.generate())).toEqual({ added: 0, removed: 1 });
    expect(p.at('Resources', 'Worker', 'Properties', 'Policies')).toEqual([value]);
  });

  test('without a lock file too', () => {
    const p = start(page([worker(), orders()]));
    p.edit(/(\n {2}Worker:[\s\S]*?\n {4}Properties:\n)/, '$1      Policies: AWSLambdaVPCAccessExecutionRole\n');
    delete p.files['aws-viz.lock.json'];
    p.draw(page([worker(), orders()], [read]));
    expect(granted(p.generate())).toEqual({ added: 1, removed: 0 });
    expect(p.at('Resources', 'Worker', 'Properties', 'Policies')).toHaveLength(2);
  });

  test('a function in place of the list is a conflict, and no permission is claimed', () => {
    const p = start(page([worker(), orders()]));
    p.edit(/(\n {2}Worker:[\s\S]*?\n {4}Properties:\n)/, '$1      Policies: !If [InVpc, [A], [B]]\n');
    p.draw(page([worker(), orders()], [read]));
    const plan = p.plan();
    expect(plan.changeSet.conflicts.map((c) => c.path)).toEqual(['/Resources/Worker/Properties/Policies']);
    expect(granted(plan)).toEqual({ added: 0, removed: 0 });
    expect(p.generate({ keepMine: ['/Resources/Worker/Properties/Policies'] }).blocked).toBe(false);
    expect(p.at('Resources', 'Worker', 'Properties', 'Policies')).toEqual({ 'Fn::If': ['InVpc', ['A'], ['B']] });
  });

  test('a policy narrowed by hand is not reported as removed, and the plan says it stays', () => {
    const p = start(page([worker(), orders()], [read]));
    p.edit(/ +- dynamodb:Scan\n/, '');
    p.draw(page([worker(), orders()]));
    const plan = p.generate();
    expect(granted(plan)).toEqual({ added: 0, removed: 0 });
    expect(codes(plan)).toEqual(['AVZ420']);
    expect(p.at('Resources', 'Worker', 'Properties', 'Policies')).toHaveLength(1);
    expect(codes(p.plan())).toEqual([]);
  });
});

describe('an entry goes as a whole', () => {
  test('an event edited by hand is removed with its arrow, and the plan says so', () => {
    const p = start(page([worker(), jobs], [fromJobs]));
    p.edit(/BatchSize: \d+/, 'BatchSize: 1');
    p.upToDate();
    p.draw(page([worker(), jobs]));
    const plan = p.generate();
    expect(codes(plan)).toEqual(['AVZ421']);
    expect(formatChangeSet(plan.changeSet, plan.model)).toMatch(/AVZ421.*\/Events\/JobsQueue[\s\S]*"BatchSize":1/);
    expect(p.at('Resources', 'Worker', 'Properties', 'Events')).toBeUndefined();
    p.upToDate();
  });

  test('an event whose Type you changed is yours and stays complete', () => {
    const p = start(page([worker(), jobs], [fromJobs]));
    p.edit('Type: SQS', 'Type: Kinesis');
    const before = p.at('Resources', 'Worker', 'Properties', 'Events');
    p.draw(page([worker(), jobs]));
    expect(codes(p.generate())).toEqual(['AVZ420']);
    expect(p.at('Resources', 'Worker', 'Properties', 'Events')).toEqual(before);
  });

  test('an output with something added to it', () => {
    const p = start(page([{ id: 'e', type: 'endpoint', label: 'GET /' }, worker()], [{ from: 'e', to: 'w' }]));
    p.edit(/(\n {2}RootUrl:\n)/, '$1    Export:\n      Name: root\n');
    p.draw(page([worker()]));
    expect(codes(p.generate())).toEqual(['AVZ421']);
    expect(p.at('Outputs', 'RootUrl')).toBeUndefined();
  });
});

describe('something deleted by hand is not written back in pieces', () => {
  function deleted() {
    const p = start(page([worker(), orders()]));
    p.edit(/\n {2}Worker:\n(?: {3,}.*\n)+/, '\n');
    expect(p.at('Resources', 'Worker')).toBeUndefined();
    p.upToDate();
    return p;
  }

  test.each([
    ['a new value', page([worker({ 'env.LOG': 'debug' }), orders()])],
    ['a changed value', page([worker({ memory: '512' }), orders()])],
    ['a new permission', page([worker(), orders()], [read])],
  ])('%s in a deleted function is a conflict', (_name, next) => {
    const p = deleted();
    p.draw(next);
    const plan = p.generate();
    expect(plan.blocked).toBe(true);
    expect(plan.changeSet.conflicts.map((c) => c.path)).toEqual(['/Resources/Worker']);
    expect(p.at('Resources', 'Worker')).toBeUndefined();

    expect(p.generate({ keepMine: ['/Resources/Worker'] }).blocked).toBe(false);
    expect(p.at('Resources', 'Worker')).toBeUndefined();
    p.upToDate();
  });

  test('taking the version of the diagram writes the whole function', () => {
    const p = deleted();
    p.draw(page([worker({ memory: '512' }), orders()]));
    expect(p.generate({ acceptDiagram: ['*'] }).blocked).toBe(false);
    expect(p.at('Resources', 'Worker')).toEqual(expect.objectContaining({ Type: 'AWS::Serverless::Function', Properties: expect.objectContaining({ MemorySize: 512, Handler: expect.anything() }) }));
    p.upToDate();
  });

  test('a deleted event', () => {
    const p = start(page([worker(), jobs], [fromJobs]));
    p.edit(/ {6}Events:\n(?: {7,}.*\n)+/, '');
    p.draw(page([worker(), jobs], [{ ...fromJobs, props: { batch: '5' } }]));
    expect(p.plan().changeSet.conflicts.map((c) => c.path)).toEqual([expect.stringMatching(/\/Events\/JobsQueue$/)]);
  });

  test('nothing is added beside a function such as Fn::If', () => {
    const p = start(page([worker(), orders()]));
    p.edit(/(\n {2}Worker:[\s\S]*?\n {4}Properties:\n)/, '$1      Environment: !If [Dev, { Variables: { A: 1 } }, !Ref AWS::NoValue]\n');
    p.draw(page([worker(), orders()], [read]));
    const plan = p.plan();
    expect(plan.changeSet.conflicts.map((c) => c.path)).toEqual(['/Resources/Worker/Properties/Environment']);
    p.generate({ keepMine: ['/Resources/Worker/Properties/Environment'] });
    expect(Object.keys(p.at('Resources', 'Worker', 'Properties', 'Environment') as object)).toEqual(['Fn::If']);
    p.upToDate();
  });

  test('a template file that is gone is written whole, without conflicts', () => {
    const p = start(page([worker(), orders()], [read]));
    delete p.files['template.yaml'];
    p.draw(page([worker({ memory: '512' }), orders()], [read]));
    expect(p.generate().changeSet.conflicts).toEqual([]);
    expect(p.at('Resources', 'Worker', 'Properties', 'MemorySize')).toBe(512);
  });
});

describe('tags in a list are compared one by one', () => {
  const tagged = (tags: Record<string, string>, type = 'table') => page([{ id: 't', type, label: 'Orders', props: Object.fromEntries(Object.entries(tags).map(([k, v]) => [`tags.${k}`, v])) }]);
  const tags = (p: ReturnType<typeof start>) => (p.at('Resources', 'Orders', 'Properties', 'Tags') as Array<{ Key: string; Value: unknown }>).map((t) => `${t.Key}=${String(t.Value)}`);

  test.each(['table', 'bucket', 'queue', 'topic'])('a changed or deleted tag of a %s stays that way', (type) => {
    const p = start(tagged({ team: 'payments', cost: 'a' }, type));
    p.edit('Value: payments', 'Value: billing');
    p.upToDate();
    p.edit(/ +- Key: cost\n +Value: a\n/, '');
    p.upToDate();
    expect(tags(p)).toEqual(['team=billing']);
  });

  test('a tag changed on both sides is a conflict about that tag', () => {
    const p = start(tagged({ team: 'payments', cost: 'a' }));
    p.edit('Value: payments', 'Value: billing');
    p.draw(tagged({ team: 'ops', cost: 'b' }));
    const path = '/Resources/Orders/Properties/Tags/team';
    expect(p.plan().changeSet.conflicts.map((c) => c.path)).toEqual([path]);
    const mine = { ...p.files };
    p.generate({ keepMine: [path] });
    expect(tags(p).sort()).toEqual(['cost=b', 'team=billing']);
    p.upToDate();
    Object.assign(p.files, mine);
    p.generate({ acceptDiagram: [path] });
    expect(tags(p).sort()).toEqual(['cost=b', 'team=ops']);
    p.upToDate();
  });

  test('your own tags keep their place and text', () => {
    const p = start(tagged({ team: 'payments' }));
    p.edit(/( +)- Key: team\n +Value: payments\n/, '$1- Key: first\n$1  Value: 007 # agent\n$&$1- Key: last\n$1  Value: z\n');
    p.upToDate();
    p.draw(tagged({ team: 'ops', cost: 'a' }));
    p.generate();
    expect(tags(p)).toEqual(['first=7', 'team=ops', 'last=z', 'cost=a']);
    expect(p.files['template.yaml']).toContain('Value: 007 # agent');
    p.draw(tagged({ team: 'ops' }));
    p.generate();
    p.draw(tagged({}));
    p.generate();
    expect(tags(p)).toEqual(['first=7', 'last=z']);
  });

  test('your own tags survive adoption', () => {
    const p = start(tagged({ team: 'payments' }));
    p.edit(/( +)- Key: team\n/, '$1- Key: mine\n$1  Value: x\n$&');
    delete p.files['aws-viz.lock.json'];
    p.generate();
    expect(tags(p)).toEqual(['mine=x', 'team=payments']);
  });
});
