/** Gaps found when the fixes were checked: a lost lock file, paths in templates, webpack, loops after hand edits, prefixes. */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parse as parseYaml } from 'yaml';
import { main } from '../cli/main.js';
import { normaliseConfig } from '../core/config.js';
import { defaultCatalog } from '../core/kinds/index.js';
import { PIPELINE_PATH } from '../core/ops/index.js';
import { plan, PlanInput } from '../core/plan.js';
import { readYaml } from '../core/yaml/cfn.js';
import { drawio, TestPage } from '../testing.js';

const icon = (name: string) => `shape=mxgraph.aws4.resourceIcon;resIcon=mxgraph.aws4.${name};`;
/** An in-memory project whose drawing and config can change between runs. */
function project(page: TestPage, config: Record<string, unknown> = {}, files: Record<string, string> = {}) {
  const p = {
    files: { ...files, 'app.drawio': drawio(page) } as Record<string, string>,
    set: (next: Record<string, unknown>) => (config = next),
    plan: (options: Partial<PlanInput> = {}) => plan({ diagrams: [{ file: 'app.drawio', text: p.files['app.drawio'] }], config: normaliseConfig({ version: 1, ...config }), catalog: defaultCatalog(), read: (f) => p.files[f], ...options }),
    run(options: Partial<PlanInput> = {}) {
      const r = p.plan(options);
      if (!r.blocked) {
        Object.assign(p.files, r.writes);
        for (const d of r.deletes) delete p.files[d];
      }
      return r;
    },
    edit(file: string, from: string | RegExp, to: string) {
      const text = p.files[file].replace(from, to);
      expect(text).not.toBe(p.files[file]);
      p.files[file] = text;
    },
  };
  return p;
}
type Result = ReturnType<typeof plan>;
const found = (p: Result, code: string) => p.changeSet.diagnostics.filter((d) => d.code === code).map((d) => d.message);
const errors = (p: Result) => p.changeSet.diagnostics.filter((d) => d.severity === 'error').map((d) => d.code);
const yaml = (text: string) => readYaml(text).value as any;
const box = (id: string, label: string) => ({ id, type: 'box', label, props: { 'aws-viz.kind': 'stack' }, width: 400, height: 300 });

const inBox: TestPage = {
  shapes: [box('s', 'Orders'), { id: 't', type: 'table', label: 'Items', parent: 's' }, { id: 'q', type: 'queue', label: 'Jobs', parent: 's' }, { id: 'b', type: 'bus', label: 'Events' }, { id: 'f', type: 'function', label: 'Get Items' }],
  edges: [{ from: 'f', to: 't', label: 'read' }, { from: 'b', to: 'q', label: 'source=a' }],
};

describe.each(['cdk', 'terraform'])('from SAM with nested stacks to %s without a lock file', (target) => {
  const start = (config: Record<string, unknown> = {}) => {
    const p = project(inBox, config);
    expect(p.run().blocked).toBe(false);
    delete p.files['aws-viz.lock.json'];
    p.set({ ...config, target });
    return p;
  };

  test('what holds data in the nested stack is asked about, and nothing is called an edit', () => {
    const p = start();
    const asked = p.plan();
    expect(asked.blocked).toBe(true);
    expect(errors(asked)).toEqual(['AVZ404', 'AVZ404']);
    expect(found(asked, 'AVZ404').sort()).toEqual([expect.stringMatching(/^'Items' is in the nested stack of template\.Orders\.yaml/), expect.stringMatching(/^'Jobs' is in the nested stack/)]);
    expect(found(asked, 'AVZ406')).toEqual([]);
    expect(asked.changeSet.resources.filter((r) => r.op === 'add').map((r) => r.logicalId)).not.toContain('Items');
    // Accepting the diagram is about edits, not about data.
    expect(errors(p.plan({ acceptDiagram: ['*'] }))).toEqual(['AVZ404', 'AVZ404']);
    expect(p.run({ allowRemove: ['Items', 'Jobs'] }).blocked).toBe(false);
    expect(p.plan().changeSet.files).toEqual([]);
    expect(p.plan().blocked).toBe(false);
  });

  test('real edits are still found, in both templates and in a subfolder', () => {
    const p = start({ template: 'infra/template.yaml' });
    p.edit('infra/template.Orders.yaml', /Resources:\n/, 'Resources:\n  Mine:\n    Type: AWS::S3::Bucket\n');
    p.edit('infra/template.yaml', /Resources:\n/, 'Resources:\n  Own:\n    Type: AWS::SNS::Topic\n');
    const asked = p.plan({ allowRemove: ['*'] });
    expect(errors(asked)).toEqual(['AVZ425', 'AVZ425']);
    const text = found(asked, 'AVZ425').join('\n');
    expect(text).toContain('/Resources/Mine (only in the template)');
    expect(text).toContain('/Resources/Own (only in the template)');
    expect(text).not.toContain('OrdersStack');
    expect(errors(p.plan())).toEqual(expect.arrayContaining(['AVZ404', 'AVZ425']));
  });

  test('a project without nested stacks is not asked', () => {
    const p = project({ ...inBox, shapes: inBox.shapes.filter((s) => s.id !== 's').map(({ parent: _, ...s }) => s) });
    p.run();
    delete p.files['aws-viz.lock.json'];
    p.set({ target });
    expect(errors(p.plan())).toEqual([]);
  });
});

test('a CDK project from before does not hear that a nested stack is deleted that never existed', () => {
  const p = project({ shapes: inBox.shapes.slice(0, 3) });
  p.run();
  // The lock file is as the older version wrote it for a CDK app: with the stack, whose template was never written.
  const lock = JSON.parse(p.files['aws-viz.lock.json']);
  for (const f of ['template.yaml', 'template.Orders.yaml']) delete p.files[f];
  p.set({ target: 'cdk' });
  for (const containers of [lock.containers, undefined]) {
    p.files['aws-viz.lock.json'] = JSON.stringify({ ...lock, containers });
    expect(p.plan().changeSet).toMatchObject({ resources: [], shared: [] });
  }
  // One that was deployed is announced.
  const real = project(inBox);
  real.run();
  real.set({ target: 'cdk' });
  expect(real.plan().changeSet.resources).toContainEqual(expect.objectContaining({ op: 'remove', logicalId: 'OrdersStack' }));
});

describe('paths in a template are relative to its folder', () => {
  const shapes = (parent?: string): TestPage => ({
    shapes: [
      box('s', 'Orders'),
      { id: 'w', type: icon('step_functions'), label: 'Flow', props: { definition: 'flows/a.asl.json' }, ...(parent ? { parent } : {}) },
      { id: 'g', type: icon('appsync'), label: 'Api', props: { schema: './graphql/schema.graphql' }, ...(parent ? { parent } : {}) },
      { id: 'f', type: 'function', label: 'Work', ...(parent ? { parent } : {}) },
      { id: 'p', type: 'function', label: 'Snake', props: { runtime: 'python3.13' }, ...(parent ? { parent } : {}) },
      { id: 't', type: 'table', label: 'Items', ...(parent ? { parent } : {}) },
    ],
    edges: [{ from: 'w', to: 'f' }, { from: 'g', to: 't', label: 'read' }],
  });
  const written = (parent: string | undefined, template: string) => {
    const p = project(shapes(parent), { template });
    expect(errors(p.run())).toEqual([]);
    const r = yaml(p.files[parent ? template.replace('.yaml', '.Orders.yaml') : template]).Resources;
    return { definition: r.Flow.Properties.DefinitionUri, schema: Object.values<any>(r).find((x) => x.Type === 'AWS::AppSync::GraphQLSchema').Properties.DefinitionS3Location, code: [r.Work.Properties.CodeUri, r.Snake.Properties.CodeUri] };
  };
  test.each([undefined, 's'])('workflow definition, GraphQL schema and code (in box: %s)', (parent) => {
    expect(written(parent, 'infra/template.yaml')).toEqual({ definition: '../flows/a.asl.json', schema: '../graphql/schema.graphql', code: ['../', '../src/handlers/Snake/'] });
    expect(written(parent, 'infra/sam/template.yaml')).toMatchObject({ definition: '../../flows/a.asl.json' });
    expect(written(parent, 'template.yaml')).toEqual({ definition: 'flows/a.asl.json', schema: './graphql/schema.graphql', code: ['./', 'src/handlers/Snake/'] });
  });
  test('an address in S3 is no path', () => {
    const p = project({ shapes: [{ id: 'g', type: icon('appsync'), label: 'Api', props: { schema: 's3://files/schema.graphql' } }] }, { template: 'infra/template.yaml' });
    p.run();
    expect(p.files['infra/template.yaml']).toContain('DefinitionS3Location: s3://files/schema.graphql');
  });
});

describe('a project that bundles with webpack', () => {
  let root: string;
  beforeEach(() => (root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-webpack-')))));
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
  const run = async (args: string[], env: NodeJS.ProcessEnv = {}) => {
    let err = '';
    const code = await main(args, { out: () => {}, err: (t) => (err += t), isTTY: false, env, cwd: root });
    return { code, err };
  };
  const write = (config: Record<string, unknown>, props: Record<string, string> = {}) => {
    fs.writeFileSync(path.join(root, 'app.drawio'), drawio({ shapes: [{ id: 'f', type: 'function', label: 'Work', props }] }));
    fs.writeFileSync(path.join(root, 'aws-viz.config.json'), JSON.stringify({ version: 1, ...config }));
  };

  test.each([
    ['webpack', { build: 'webpack' }, {}, true],
    ['esbuild', {}, {}, false],
    ['webpack, but only Python', { build: 'webpack' }, { runtime: 'python3.13' }, false],
  ])('the workflow for %s', async (_, config, props, expected) => {
    write(config, props as Record<string, string>);
    expect((await run(['pipeline'])).code).toBe(0);
    const steps = (parseYaml(fs.readFileSync(path.join(root, PIPELINE_PATH), 'utf-8')).jobs.build.steps as Array<{ run?: string }>).map((s) => s.run ?? '');
    const [webpack, install, build] = ['npx --no-install webpack', 'npm ci', 'sam build'].map((c) => steps.findIndex((s) => s.includes(c)));
    expect(webpack >= 0).toBe(expected);
    if (expected) expect([install, webpack, build]).toEqual([install, webpack, build].sort((a, b) => a - b));
  });

  // The stand-ins are scripts, which Windows can't start by name.
  test.skipIf(process.platform === 'win32')('deploy bundles first, and stops if that fails', async () => {
    write({ build: 'webpack' });
    expect((await run(['generate', '--yes'])).code).toBe(0);
    const bin = path.join(root, '.bin');
    const log = path.join(root, 'calls.log');
    fs.mkdirSync(bin);
    for (const name of ['npx', 'sam']) {
      fs.writeFileSync(path.join(bin, name), `#!${process.execPath}\nrequire('fs').appendFileSync(${JSON.stringify(log)}, '${name} ' + process.argv.slice(2).join(' ') + '\\n'); process.exitCode = '${name}' === 'sam' ? 0 : Number(process.env.WEBPACK);`, { mode: 0o755 });
    }
    const env = (webpack: string) => ({ ...process.env, PATH: `${bin}${path.delimiter}${process.env['PATH']}`, WEBPACK: webpack });
    const failed = await run(['deploy', '--yes'], env('2'));
    expect(failed.code).toBe(1);
    expect(failed.err).toContain('could not be bundled with webpack');
    expect(fs.readFileSync(log, 'utf-8')).toBe('npx --no-install webpack\n');
    fs.rmSync(log);
    await run(['deploy', '--yes'], env('0'));
    expect(fs.readFileSync(log, 'utf-8').split('\n').slice(0, 2)).toEqual(['npx --no-install webpack', 'sam build --template template.yaml']);
  });
});

describe('loops, as the template will be', () => {
  const pair = (boxes = false): TestPage => ({
    shapes: [...(boxes ? [box('s', 'One'), box('t', 'Two')] : []), { id: 'a', type: 'function', label: 'Alpha', ...(boxes ? { parent: 's' } : {}) }, { id: 'b', type: 'function', label: 'Beta', ...(boxes ? { parent: 't' } : {}) }],
    edges: [{ from: 'a', to: 'b' }],
  });
  const both = (page: TestPage) => drawio({ ...page, edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'a' }] });
  const ARN = 'arn:aws:lambda:eu-west-1:123456789012:function:alpha-fn';

  /** A project as an older version left it: the loop was generated, and then broken by hand. */
  const broken = () => {
    const p = project(pair());
    // With the rule off, today's version writes the loop too.
    p.files['app.drawio'] = both(pair());
    p.set({ rules: { AVZ351: 'off' } });
    expect(p.run().blocked).toBe(false);
    p.set({});
    expect(errors(p.plan())).toEqual(['AVZ351']);
    p.edit('template.yaml', /( {2}Alpha:\n(?: {4}.*\n)*? {4}Properties:\n)/, '$1      FunctionName: alpha-fn\n');
    p.edit('template.yaml', /!Ref Alpha\b/g, 'alpha-fn');
    p.edit('template.yaml', /!GetAtt Alpha\.Arn/g, ARN);
    return p;
  };

  test('one that was broken by hand passes', () => {
    const p = broken();
    const next = p.run();
    expect(next.blocked).toBe(false);
    expect(next.changeSet.resources).toEqual([]);
    expect(p.files['template.yaml']).toContain(ARN);
    // For CDK the edit is not in the output, so there the loop is real.
    p.set({ target: 'cdk' });
    expect(errors(p.plan({ acceptDiagram: ['*'] }))).toEqual(['AVZ351']);
  });

  test('one that is closed by hand is refused, and the message says where it comes from', () => {
    const p = project(pair());
    p.run();
    p.edit('template.yaml', /( {2}Beta:\n(?: {4}.*\n)*? {4}Properties:\n)/, '$1      Description: !Ref Alpha\n');
    const next = p.plan();
    expect(errors(next)).toEqual(['AVZ351']);
    const d = next.changeSet.diagnostics.find((x) => x.code === 'AVZ351')!;
    expect(d.message).toContain("'Alpha' → 'Beta' → 'Alpha'");
    expect(d.hint).toContain('an edit in the template closes it');
  });

  test('a name of its own in a Fn::Sub, and policies that a role replaces, are no reference', () => {
    const p = project(pair());
    p.run();
    p.edit('template.yaml', /( {2}Beta:\n(?: {4}.*\n)*? {4}Properties:\n)/, "$1      Description: !Sub ['${Alpha}', { Alpha: x }]\n");
    expect(errors(p.plan())).toEqual([]);
    p.edit('template.yaml', /( {2}Beta:\n(?: {4}.*\n)*? {4}Properties:\n)/, "$1      Role: arn:aws:iam::123456789012:role/mine\n      Policies:\n        - Statement: [{ Effect: Allow, Action: 'lambda:InvokeFunction', Resource: !GetAtt Alpha.Arn }]\n");
    expect(errors(p.plan())).toEqual([]);
  });

  test('a loop among resources aws-viz does not write is not judged', () => {
    const p = project(pair());
    p.run();
    p.edit('template.yaml', /Resources:\n/, 'Resources:\n  X:\n    Type: AWS::SNS::Topic\n    DependsOn: Y\n  Y:\n    Type: AWS::SNS::Topic\n    DependsOn: X\n');
    expect(errors(p.plan())).toEqual([]);
  });

  test('across nested stacks: refused, and accepted when broken by hand', () => {
    const p = project(pair(true));
    p.files['app.drawio'] = both(pair(true));
    expect(errors(p.plan())).toEqual(['AVZ351']);
    p.set({ rules: { AVZ351: 'off', AVZ213: 'off' } });
    p.run();
    p.set({});
    expect(errors(p.plan())).toEqual(['AVZ351']);
    // The value that Two gets from One is written out.
    const root = yaml(p.files['template.yaml']).Resources;
    expect(Object.keys(root.TwoStack.Properties.Parameters)).toContain('AlphaArn');
    p.edit('template.yaml', /!GetAtt OneStack\.Outputs\.AlphaArn/g, ARN);
    p.edit('template.yaml', /!GetAtt OneStack\.Outputs\.Alpha\b/g, 'alpha-fn');
    expect(errors(p.plan())).toEqual([]);
  });

  test('what the target leaves out closes no loop', () => {
    const page: TestPage = {
      shapes: [{ id: 'w', type: icon('step_functions'), label: 'Flow' }, { id: 'a', type: 'function', label: 'Work' }, { id: 'b', type: 'function', label: 'Two' }],
      edges: [{ from: 'w', to: 'a' }, { from: 'a', to: 'b' }, { from: 'b', to: 'w' }],
    };
    expect(errors(project(page).plan())).toEqual(['AVZ351']);
    const cdk = project(page, { target: 'cdk' }).plan();
    expect(errors(cdk)).toEqual([]);
    expect(found(cdk, 'AVZ413').join()).toContain("'Flow'");
    // The rest is still looked at.
    expect(errors(project({ ...page, edges: [...page.edges!, { from: 'b', to: 'a' }] }, { target: 'cdk' }).plan())).toEqual(['AVZ351']);
  });
});

describe('a bucket prefix that looks like a value (AVZ365)', () => {
  const page = (prefix: string, props: Record<string, string> = {}): TestPage => ({
    shapes: [{ id: 'f', type: 'function', label: 'Up', props }, { id: 'b', type: 'bucket', label: 'Files' }],
    edges: [{ from: 'f', to: 'b', label: `read; prefix=${prefix}` }],
  });
  const said = (prefix: string, config: Record<string, unknown> = {}, files: Record<string, string> = {}, props: Record<string, string> = {}) => found(project(page(prefix, props), config, files).plan(), 'AVZ365');

  test.each([['${EnvironmentName}/', 'the parameter EnvironmentName'], ['${AWS::AccountId}/x/', 'the pseudo parameter AWS::AccountId'], ['${Files.Arn}/', 'the resource Files']])('%s is named', (prefix, what) => {
    for (const target of ['sam', 'cdk', 'terraform']) {
      expect(said(prefix, { target })).toEqual([expect.stringContaining(what)]);
      expect(said(prefix, { target })[0]).toContain('may have access that this takes away');
    }
  });
  test('a parameter that only the template has counts, and other text does not', () => {
    const template = { 'template.yaml': "AWSTemplateFormatVersion: '2010-09-09'\nTransform: AWS::Serverless-2016-10-31\nParameters:\n  Tenant:\n    Type: String\nResources: {}\n" };
    expect(said('${Tenant}/', {}, template)).toEqual([expect.stringContaining('the parameter Tenant')]);
    for (const prefix of ['${Tenant}/', '${!EnvironmentName}/', 'EnvironmentName/', '${/']) expect(said(prefix)).toEqual([]);
    expect(said('${EnvironmentName}/', {}, {}, { 'aws-viz.ignore': 'AVZ365: the keys are written like this' })).toEqual([]);
  });
  test('notifications to a function and to a queue', () => {
    for (const type of ['function', 'queue']) {
      const p = project({ shapes: [{ id: 'b', type: 'bucket', label: 'Files' }, { id: 'x', type, label: 'Work' }], edges: [{ from: 'b', to: 'x', label: 'prefix=${EnvironmentName}/' }] }).plan();
      expect(errors(p)).toEqual([]);
      expect(found(p, 'AVZ365')).toEqual([expect.stringContaining('nothing would arrive')]);
    }
  });
});
