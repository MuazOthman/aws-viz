import { formatChangeSet } from '../core/format.js';
import type { Plan } from '../core/plan.js';
import { drawio, memoryProject, MemoryProject, TestPage } from '../testing.js';

const text = (p: Plan) => formatChangeSet(p.changeSet, p.model);
const withConfig = (project: MemoryProject, config: unknown) => memoryProject(project.files, config);
const worker: TestPage = { shapes: [{ id: 'f', type: 'function', label: 'Worker' }] };
const api: TestPage = { shapes: [{ id: 'a', type: 'endpoint', label: 'GET /items' }, ...worker.shapes], edges: [{ from: 'a', to: 'f' }] };
const old = { defaults: { 'aws.lambda.function': { runtime: 'nodejs24.x' } } };

describe('the plan lists changes that belong to no shape', () => {
  test.each(['sam', 'cdk', 'terraform'])('target %s: a newer default runtime, memory and timeout are shown first', (target) => {
    const project = memoryProject({ 'app.drawio': drawio(worker) }, { ...old, target });
    const first = project.generate();
    // Nothing is a change in a project that is new.
    expect(first.changeSet.shared).toEqual([]);
    const p = withConfig(project, { target, defaults: { 'aws.lambda.function': { memory: 1024 } } }).plan();
    expect(p.changeSet.shared).toEqual([
      expect.objectContaining({ path: '/Globals/Function/MemorySize', before: 128, after: 1024 }),
      expect.objectContaining({ path: '/Globals/Function/Runtime', before: 'nodejs24.x', after: 'nodejs26.x' }),
    ]);
    expect(text(p)).toContain('  Shared settings\n  ~ Globals.Function.MemorySize 128 → 1024\n  ~ Globals.Function.Runtime nodejs24.x → nodejs26.x\n');
    expect(text(p)).not.toContain('No resource changes');
  });

  test.each(['sam', 'cdk', 'terraform'])('target %s: a NAT gateway in a box that was there', (target) => {
    const box = (nat: string): TestPage => ({ shapes: [{ id: 'v', type: 'box', label: 'Net', props: { 'aws-viz.kind': 'aws.vpc', nat }, width: 400, height: 400 }, { id: 'f', type: 'function', label: 'Worker', parent: 'v' }] });
    const project = memoryProject({ 'app.drawio': drawio(box('false')) }, { target });
    project.generate();
    project.files['app.drawio'] = drawio(box('true'));
    const p = project.plan();
    expect(text(p)).toContain('  + NetNatGateway: new (AWS::EC2::NatGateway)\n');
    expect(text(p)).not.toContain('No resource changes');
    project.generate();
    project.files['app.drawio'] = drawio(box('false'));
    expect(text(project.plan())).toContain('  - NetNatGateway: removed\n');
  });

  test('a value for one environment', () => {
    const config = (memory: number) => ({ environments: { dev: {}, prod: { resources: { Worker: { memory } } } } });
    const project = memoryProject({ 'app.drawio': drawio(worker) }, config(512));
    project.generate();
    const shown = text(withConfig(project, config(1024)).plan());
    expect(shown).toContain('  ~ Mappings.Environments.prod.WorkerMemorySize 512 → 1024\n');
    expect(shown).not.toContain('No resource changes');
  });

  test('CORS, and an API that comes or goes', () => {
    const project = memoryProject({ 'app.drawio': drawio(worker) });
    project.generate();
    project.files['app.drawio'] = drawio(api);
    expect(text(project.generate())).toContain('  + HttpApiResource: new (AWS::Serverless::HttpApi)\n');
    const off = text(withConfig(project, { cors: false }).plan());
    expect(off).toContain('  - Parameters.AllowedDomain: removed\n');
    expect(off).toContain('  - HttpApiResource.CorsConfiguration.AllowOrigins\n');
    project.files['app.drawio'] = drawio(worker);
    expect(text(project.plan())).toContain('  - HttpApiResource: removed\n');
  });

  test('the same change in a nested stack is one line', () => {
    const page: TestPage = { shapes: [{ id: 's', type: 'box', label: 'Work', props: { 'aws-viz.kind': 'stack' }, width: 400, height: 400 }, { id: 'f', type: 'function', label: 'Worker', parent: 's' }, { id: 'g', type: 'function', label: 'Other' }] };
    const project = memoryProject({ 'app.drawio': drawio(page) }, old);
    project.generate();
    expect(text(withConfig(project, {}).plan())).toContain('  Shared settings\n  ~ Globals.Function.Runtime nodejs24.x → nodejs26.x (also in template.Work.yaml)\n');
  });

  test('two long values that start the same are shown where they differ', () => {
    const project = memoryProject({ 'app.drawio': drawio({ shapes: [{ id: 't', type: 'table', label: 'Items', props: { 'index.byEmail': 'email' } }] }) });
    project.generate();
    project.files['app.drawio'] = drawio({ shapes: [{ id: 't', type: 'table', label: 'Items', props: { 'index.byEmail': 'phone' } }] });
    const line = /AttributeDefinitions (.*) → (.*)/.exec(text(project.plan()))!;
    expect(line[1]).toContain('email');
    expect(line[2]).toContain('phone');
  });
});

describe('--prune', () => {
  const start = (extra: string, page: TestPage = worker) => {
    const project = memoryProject({ 'app.drawio': drawio(page) });
    project.generate();
    project.files['template.yaml'] = project.files['template.yaml'].replace('Resources:\n', `Resources:\n${extra}`);
    return project;
  };

  test('is shown, and a table whose data would be deleted needs confirmation', () => {
    const project = start('  Audit:\n    Type: AWS::DynamoDB::Table\n');
    const p = project.plan({ prune: ['Audit'] });
    expect(p.changeSet.resources).toEqual([expect.objectContaining({ op: 'remove', logicalId: 'Audit', stateful: true, dataLoss: 'destroyed' })]);
    expect(p.changeSet.diagnostics.map((d) => d.code)).toContain('AVZ403');
    expect(text(p)).toContain('REMOVED. Its data is deleted on the next deployment.');
    expect(project.generate({ prune: ['Audit'], allowRemove: ['Audit'] }).blocked).toBe(false);
    expect(project.files['template.yaml']).not.toContain('Audit');
  });

  test('a resource without data only appears in the plan', () => {
    const project = start('  Alerts:\n    Type: AWS::SNS::Subscription\n');
    const p = project.generate({ prune: ['Alerts'] });
    expect(p.blocked).toBe(false);
    expect(p.changeSet.resources).toEqual([expect.objectContaining({ op: 'remove', logicalId: 'Alerts', dataLoss: 'none' })]);
    expect(p.changeSet.shared).toEqual([]);
  });

  test('is refused, and not suggested, for a role that a function uses', () => {
    const project = start('  WorkerRole:\n    Type: AWS::IAM::Role\n');
    project.files['template.yaml'] = project.files['template.yaml'].replace('      CodeUri: ./\n', '      CodeUri: ./\n      Role: !GetAtt WorkerRole.Arn\n');
    const p = project.plan({ prune: ['WorkerRole'] });
    expect(p.blocked).toBe(true);
    expect(p.changeSet.diagnostics.find((d) => d.code === 'AVZ429')?.message).toContain("'Worker' still uses it");
    delete project.files['aws-viz.lock.json'];
    const hint = project.plan().changeSet.diagnostics.find((d) => d.code === 'AVZ406')!.hint;
    expect(hint).toContain("used by 'Worker'");
    expect(hint).not.toContain('--prune');
  });
});

describe('package.json keeps the way it was written', () => {
  const run = (pkg: string) => {
    const project = memoryProject({ 'app.drawio': drawio({ shapes: [...worker.shapes, { id: 't', type: 'table', label: 'Items' }], edges: [{ from: 'f', to: 't' }] }), 'package.json': pkg });
    return { p: project.generate(), out: project.files['package.json'] };
  };
  const unix = '{\n  "name": "mine",\n  "scripts": {\n    "x": "y"\n  }\n}\n';
  const expected = run(unix).out;

  test('Windows line endings', () => {
    expect(run(unix.replace(/\n/g, '\r\n')).out).toBe(expected.replace(/\n/g, '\r\n'));
  });
  test('a blank line after the brace does not become the indentation', () => {
    expect(run(unix.replace('{\n', '{\n\n')).out).toBe(expected);
  });
  test('a byte order mark', () => {
    const { out } = run(`\uFEFF${unix}`);
    expect(out).toBe(`\uFEFF${expected}`);
    expect(out).toContain('@aws-sdk/client-dynamodb');
  });
  test('one that is not JSON is left alone, with a warning', () => {
    const { p, out } = run('{ oops');
    expect(out).toBe('{ oops');
    expect(p.changeSet.diagnostics.find((d) => d.code === 'AVZ428')?.severity).toBe('warning');
  });
});
