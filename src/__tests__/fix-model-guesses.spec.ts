import { drawio, memoryProject, TestPage } from '../testing.js';

const VPC = 'shape=mxgraph.aws4.group;grIcon=mxgraph.aws4.group_vpc;';
type Diagnosed = { changeSet: { diagnostics: Array<{ code: string; severity: string; message: string; shapes: unknown[] }> } };
const errors = (p: Diagnosed) => p.changeSet.diagnostics.filter((d) => d.severity === 'error').map((d) => d.code);
const having = (p: Diagnosed, code: string) => p.changeSet.diagnostics.filter((d) => d.code === code);

describe('two VPC boxes with one name', () => {
  const page = (id: string, label: string, props: Record<string, string>): TestPage => ({
    id,
    shapes: [{ id: 'v', type: VPC, label, props, width: 400, height: 400 }, { id: 'f', type: 'function', label: `Work ${id}`, parent: 'v' }],
  });
  const planOf = (a: TestPage, b: TestPage) => memoryProject({ 'app.drawio': drawio([a, b]) }).plan();

  test('different settings are an error, each named once', () => {
    const p = planOf(page('p1', 'Main', { cidr: '10.0.0.0/16', azs: '2' }), page('p2', 'Main', { cidr: '10.9.0.0/16', azs: '3', nat: 'true' }));
    expect(errors(p)).toEqual(['AVZ204', 'AVZ204']);
    expect(having(p, 'AVZ204').map((d) => d.message)).toEqual([expect.stringContaining('azs=2 on one box and azs=3'), expect.stringContaining('cidr=10.0.0.0/16 on one box and cidr=10.9.0.0/16')]);
    expect(having(p, 'AVZ204')[0].shapes).toHaveLength(2);
  });

  test.each([[0, 1], [1, 0]])('a setting on one of them holds for both, in either order', (i, j) => {
    const pages = [page('p1', 'Main', { cidr: '10.9.0.0/16', azs: '3' }), page('p2', 'Main', {})];
    const p = planOf(pages[i], pages[j]);
    expect(errors(p)).toEqual([]);
    const resources = p.template['Resources'] as Record<string, { Properties: Record<string, unknown> }>;
    expect(resources['Main'].Properties['CidrBlock']).toBe('10.9.0.0/16');
    for (const id of ['Workp1', 'Workp2']) expect((resources[id] ?? resources[id.replace('p', 'P')]).Properties['VpcConfig']).toMatchObject({ SubnetIds: [{ Ref: 'MainPrivateSubnet1' }, { Ref: 'MainPrivateSubnet2' }, { Ref: 'MainPrivateSubnet3' }] });
  });

  test('different names are different VPCs', () => {
    expect(errors(planOf(page('p1', 'Main', { cidr: '10.0.0.0/16' }), page('p2', 'Other', { cidr: '10.9.0.0/16' })))).toEqual([]);
  });
});

describe('an API endpoint that is not named like a route', () => {
  const api = (label: string, arrow?: string, props?: Record<string, string>) =>
    memoryProject({ 'app.drawio': drawio({ shapes: [{ id: 'e', type: 'endpoint', label, ...(props ? { props } : {}) }, { id: 'f', type: 'function', label: 'Work' }], edges: [{ from: 'e', to: 'f', ...(arrow ? { label: arrow } : {}) }] }) }).plan();

  test.each(['Orders API', 'GET items', '/items'])('%s is an error, not a WebSocket API', (label) => {
    const p = api(label);
    expect(errors(p)).toEqual(['AVZ208']);
    expect(JSON.stringify(p.template)).not.toContain('WEBSOCKET');
  });

  test('a route key or apiType makes it a WebSocket API', () => {
    for (const p of [api('Chat', '$default'), api('Chat', undefined, { apiType: 'websocket' })]) {
      expect(errors(p)).toEqual([]);
      expect(JSON.stringify(p.template)).toContain('WEBSOCKET');
    }
    expect(errors(api('ANY /{proxy+}'))).toEqual([]);
  });
});

describe('ignoreBusNamePattern', () => {
  const page: TestPage = {
    shapes: [{ id: 'i', type: 'function', label: 'In' }, { id: 'o', type: 'function', label: 'Out' }, { id: 'b', type: 'bus', label: 'SharedBus' }],
    edges: [{ from: 'i', to: 'b' }, { from: 'b', to: 'o', label: 'source=x' }],
  };
  const config = { legacy: { ignoreBusNamePattern: '^Shared' } };
  const text = (p: { template: unknown }) => JSON.stringify(p.template);

  test.each([
    ['parameter', 'Parameters:\n  SharedBus:\n    Type: String\n    Default: corp-events-prod\n'],
    ['resource', 'Resources:\n  SharedBus:\n    Type: AWS::Events::EventBus\n    Properties:\n      Name: corp-events-prod\n'],
  ])('refers to a %s with the name of the bus', (_what, template) => {
    const project = memoryProject({ 'app.drawio': drawio(page), 'template.yaml': template }, config);
    const p = project.generate();
    expect(p.blocked).toBe(false);
    expect(text(p)).toContain('"EventBusName":{"Ref":"SharedBus"}');
    expect(text(p)).toContain('event-bus/${SharedBus}');
    expect(having(p, 'AVZ231')).toEqual([]);
    expect(project.files['template.yaml']).toContain('corp-events-prod');
    expect(project.plan().changeSet.files).toEqual([]);
  });

  test('uses the name on the shape when nothing is declared, and says so', () => {
    const p = memoryProject({ 'app.drawio': drawio(page) }, config).plan();
    expect(text(p)).toContain('"EventBusName":"SharedBus"');
    expect(having(p, 'AVZ231')).toHaveLength(1);
  });

  test('does not refer to a bus that aws-viz created and now drops', () => {
    const project = memoryProject({ 'app.drawio': drawio(page) });
    project.generate();
    const p = memoryProject(project.files, config).plan();
    expect(text(p)).toContain('"EventBusName":"SharedBus"');
    expect(having(p, 'AVZ231')).toHaveLength(1);
  });
});

describe('colours from 0.0.x', () => {
  const config = { legacy: { runtimeColorMapping: { '111111': 'nodejs22.x', '222222': 'nodejs24.x' } } };
  const planOf = (first: Record<string, string> | undefined) =>
    memoryProject({ 'app.drawio': drawio({ shapes: [{ id: 'a', type: 'function', label: 'Work', style: 'fillColor=#111111;', ...(first ? { props: first } : {}) }, { id: 'b', type: 'function', label: 'Work', style: 'fillColor=#222222;' }] }) }, config).plan();

  test('two that mean different runtimes for one function are an error', () => {
    expect(errors(planOf(undefined))).toEqual(['AVZ204']);
  });

  test('a runtime on the shape settles it', () => {
    const p = planOf({ runtime: 'nodejs26.x' });
    expect(errors(p)).toEqual([]);
    expect(p.model.resources[0].settings['runtime']).toBe('nodejs26.x');
  });
});

describe('a Python function in a webpack project from 0.0.x', () => {
  const config = { legacy: { runtimeColorMapping: { '76608A': 'python3.13' } } };
  const old = (runtime: string) => `Resources:\n  Work:\n    Type: AWS::Serverless::Function\n    Properties:\n      CodeUri: build/Work\n      Handler: Work.Handler\n      Runtime: ${runtime}\n`;
  const project = (runtime: string) =>
    memoryProject({ 'app.drawio': drawio({ shapes: [{ id: 'f', type: 'function', label: 'Work', style: 'fillColor=#76608A;' }] }), 'template.yaml': old(runtime), 'webpack.config.ts': '' }, config);

  test('keeps its code, and gets no new handler', () => {
    const p = project('python3.13');
    expect(having(p.generate(), 'AVZ232')).toHaveLength(1);
    expect(p.files['template.yaml']).toContain('CodeUri: build/Work');
    expect(p.files['template.yaml']).toContain('Handler: Work.Handler');
    expect(Object.keys(p.files).filter((f) => f.endsWith('.py') || f === 'pytest.ini')).toEqual([]);
    expect(p.plan().changeSet.files).toEqual([]);
  });

  test('can be moved to the layout of aws-viz as the hint says', () => {
    const p = project('python3.13');
    p.generate();
    p.files['template.yaml'] = p.files['template.yaml'].replace('build/Work', 'src/handlers/Work/').replace('Work.Handler', 'handler.handler');
    const next = p.generate();
    expect(next.blocked).toBe(false);
    expect(having(next, 'AVZ232')).toEqual([]);
    expect(p.files['src/handlers/Work/handler.py']).toBeDefined();
  });

  test('one that only now becomes Python gets the new layout', () => {
    const p = project('nodejs14.x');
    p.generate();
    expect(p.files['template.yaml']).toContain('CodeUri: src/handlers/Work/');
    expect(p.files['src/handlers/Work/handler.py']).toBeDefined();
  });
});
