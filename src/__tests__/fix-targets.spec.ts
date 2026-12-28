/** CDK, Terraform and the switch between targets: data, names, defaults, and the deployment workflow. */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parse as parseYaml } from 'yaml';
import { main } from '../cli/main.js';
import { literalSub, parseSub } from '../core/emit/cdk/blueprint.js';
import { checkSwitch } from '../core/emit/cdk/index.js';
import { PIPELINE_PATH, pipelineTemplate } from '../core/ops/index.js';
import { normaliseConfig } from '../core/config.js';
import { defaultCatalog } from '../core/kinds/index.js';
import { plan } from '../core/plan.js';
import { drawio, memoryProject, TestPage } from '../testing.js';

/** An in-memory project whose config can change between runs. */
function project(page: TestPage, config: Record<string, unknown> = {}) {
  const p = memoryProject({ 'app.drawio': drawio(page) }, { version: 1, ...config });
  return {
    files: p.files,
    set: (next: Record<string, unknown>) => (config = next),
    plan: (options = {}) => plan({ diagrams: [{ file: 'app.drawio', text: p.files['app.drawio'] }], config: normaliseConfig({ version: 1, ...config }), catalog: defaultCatalog(), read: (f) => p.files[f], ...options }),
    run(options = {}) {
      const r = this.plan(options);
      if (!r.blocked) {
        Object.assign(p.files, r.writes);
        for (const d of r.deletes) delete p.files[d];
      }
      return r;
    },
  };
}
const codes = (p: { changeSet: { diagnostics: Array<{ code: string; message: string }> } }, code: string) => p.changeSet.diagnostics.filter((d) => d.code === code).map((d) => d.message);
const STACK = 'lib/generated/stack.ts';

describe('nested stacks and a target with one stack', () => {
  const page: TestPage = {
    shapes: [
      { id: 's', type: 'box', label: 'Orders', props: { 'aws-viz.kind': 'stack' }, width: 400, height: 300 },
      { id: 't', type: 'table', label: 'Items', parent: 's' }, { id: 'q', type: 'queue', label: 'Jobs', parent: 's' }, { id: 'f', type: 'function', label: 'Get Items' },
    ],
    edges: [{ from: 'f', to: 't', label: 'read' }],
  };

  test('switch: a nested stack that would be deleted stops the move, because what is in it is unknown', () => {
    const table = { Type: 'AWS::DynamoDB::Table', Properties: {} };
    const r = checkSwitch({ Resources: { OrdersStack: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'https://s3/x' } } } }, { Resources: { Items: table } });
    expect(r.blocked).toBe(true);
    expect(r.replaced).toEqual([{ logicalId: 'OrdersStack', type: 'AWS::CloudFormation::Stack', stateful: true, reason: 'removed' }]);
    expect(r.message).toContain('OrdersStack is a nested stack.');
    const kept = checkSwitch({ Resources: { S: { Type: 'AWS::CloudFormation::Stack' } } }, { Resources: { S: { Type: 'AWS::CloudFormation::Stack' } } });
    expect(kept.blocked).toBe(false);
    expect(kept.risks).toEqual(['S is a nested stack in both templates. What is in it is not compared.']);
  });

  test.each(['cdk', 'terraform'])('planner: moving to %s asks about everything in the nested stack that holds data, once', (target) => {
    const p = project(page);
    p.run();
    expect(p.files['template.Orders.yaml']).toContain('Items:');
    p.set({ target });
    const asked = p.plan();
    expect(asked.blocked).toBe(true);
    expect(codes(asked, 'AVZ404').sort()).toEqual([expect.stringMatching(/^'Items' is in the nested stack of template\.Orders\.yaml/), expect.stringMatching(/^'Jobs' is in the nested stack/)]);
    expect(p.run({ allowRemove: ['Items', 'Jobs'] }).blocked).toBe(false);
    // The files are left over, as template.yaml is, and the question is not asked again.
    expect(p.files['template.Orders.yaml']).toBeDefined();
    const again = p.plan();
    expect(again.blocked).toBe(false);
    expect(again.changeSet.files).toEqual([]);
    // Back to nested stacks is a move as well.
    p.set({});
    expect(codes(p.plan(), 'AVZ404')).toHaveLength(2);
  });

  test('a CDK project that always had one stack is not asked, also with a lock file from before', () => {
    const p = project(page, { target: 'cdk' });
    expect(p.run().blocked).toBe(false);
    const lock = JSON.parse(p.files['aws-viz.lock.json']);
    const items = Object.values(lock.resources as Record<string, any>).find((r) => r.logicalId === 'Items');
    lock.stacks = { 'template.Orders.yaml': items.generated };
    items.generated = {};
    p.files['aws-viz.lock.json'] = JSON.stringify(lock);
    const next = p.plan();
    expect(next.blocked).toBe(false);
    expect(next.changeSet.resources).toEqual([]);
    // Real losses are still seen in that run.
    p.files['app.drawio'] = drawio({ ...page, shapes: page.shapes.map((s) => (s.id === 't' ? { ...s, props: { partitionKey: 'id' } } : s)) });
    expect(codes(p.plan(), 'AVZ404')).toEqual([expect.stringContaining("KeySchema can't be changed in place")]);
  });
});

describe('commands that run in a folder', () => {
  let root: string;
  let out: string;
  const run = (args: string[], env: NodeJS.ProcessEnv = {}) => main(args, { out: (t) => (out += t), err: (t) => (out += t), isTTY: false, env, cwd: root });
  beforeEach(() => {
    out = '';
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-targets-')));
    fs.writeFileSync(path.join(root, 'app.drawio'), drawio({ shapes: [{ id: 'f', type: 'function', label: 'Get Items' }] }));
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  test('switch leaves the config alone and says how to look into the nested stack', async () => {
    fs.writeFileSync(path.join(root, 'sam.json'), JSON.stringify({ Resources: { OrdersStack: { Type: 'AWS::CloudFormation::Stack' } } }));
    fs.writeFileSync(path.join(root, 'cdk.json'), JSON.stringify({ Resources: { Items: { Type: 'AWS::DynamoDB::Table' } } }));
    expect(await run(['switch', 'cdk', '--sam-template', 'sam.json', '--cdk-template', 'cdk.json', '--yes'])).toBe(1);
    expect(out).toContain('! OrdersStack  (AWS::CloudFormation::Stack; not in the CDK template)  HOLDS DATA');
    expect(out).toContain('aws cloudformation list-stack-resources');
    expect(fs.existsSync(path.join(root, 'aws-viz.config.json'))).toBe(false);
  });

  (process.platform === 'win32' ? test.skip : test)('deploy lets sam build find the packages of the project', async () => {
    fs.mkdirSync(path.join(root, 'bin'));
    fs.writeFileSync(path.join(root, 'bin', 'sam'), '#!/bin/sh\necho "$PATH" > path.txt\nexit 1\n', { mode: 0o755 });
    expect(await run(['generate', '--yes'])).toBe(0);
    await run(['deploy', '--yes'], { ...process.env, PATH: `${path.join(root, 'bin')}:${process.env['PATH']}` });
    expect(fs.readFileSync(path.join(root, 'path.txt'), 'utf-8').trim().endsWith(`:${path.join(root, 'node_modules', '.bin')}`)).toBe(true);
  });
});

describe('the HTTP API of a CDK app', () => {
  const page: TestPage = { shapes: [{ id: 'e', type: 'endpoint', label: 'GET /items' }, { id: 'f', type: 'function', label: 'Get Items' }], edges: [{ from: 'e', to: 'f' }] };
  test('keeps its style, and so its address, when the old SAM template is deleted', () => {
    const p = project(page);
    p.run();
    p.set({ target: 'cdk' });
    p.run();
    expect(p.files[STACK]).toContain("addPropertyDeletionOverride('ProtocolType')");
    expect(JSON.parse(p.files['aws-viz.lock.json']).project.httpApi).toBe('openapi');
    delete p.files['template.yaml'];
    expect(p.plan().changeSet.files).toEqual([]);
    // The same for a project whose lock file was written before the style was recorded.
    const lock = JSON.parse(p.files['aws-viz.lock.json']);
    delete lock.project.httpApi;
    p.files['aws-viz.lock.json'] = JSON.stringify(lock);
    expect(p.plan().writes[STACK]).toBeUndefined();
  });
  test('an app that started with CDK keeps separate routes, also when a template appears', () => {
    const p = project(page, { target: 'cdk' });
    p.run();
    expect(p.files[STACK]).toContain('.addRoutes(');
    p.files['template.yaml'] = 'Resources: {}\n';
    expect(p.plan().changeSet.files).toEqual([]);
  });
  test('going back to SAM forgets the style, since a stack deployed with SAM needs the document', () => {
    const p = project(page, { target: 'cdk' });
    p.run();
    p.set({});
    p.run({ acceptDiagram: ['*'] });
    expect(JSON.parse(p.files['aws-viz.lock.json']).project.httpApi).toBeUndefined();
    delete p.files[STACK];
    p.set({ target: 'cdk' });
    p.run();
    expect(p.files[STACK]).toContain("addPropertyDeletionOverride('ProtocolType')");
  });
  test('a SAM template left over after the change is reported (AVZ434), and says when it can go', () => {
    const p = project(page);
    expect(codes(p.run(), 'AVZ434')).toEqual([]);
    p.set({ target: 'cdk' });
    const first = p.run().changeSet.diagnostics.find((d) => d.code === 'AVZ434')!;
    expect(first.message).toContain('would deploy an outdated application');
    expect(first.hint).toMatch(/^Keep it until 'aws-viz generate' has run/);
    expect(p.plan().changeSet.diagnostics.find((d) => d.code === 'AVZ434')!.hint).toMatch(/^Stop every workflow/);
    p.files['template.yaml'] = 'Resources: {}\n';
    expect(codes(p.plan(), 'AVZ434')).toEqual([]);
  });
});

test('Python functions of a CDK app get the packages in requirements.txt', () => {
  const p = project({ shapes: [{ id: 'f', type: 'function', label: 'Report', props: { runtime: 'python3.13', architecture: 'arm64' } }] }, { target: 'cdk' });
  p.run();
  expect(p.files[STACK]).toContain("code: pythonCode(path.join(__dirname, '../../src/handlers/Report'), 'python3.13', 'arm64')");
  expect(p.files[STACK]).toContain("'--requirement', 'requirements.txt'");
  const ts = project({ shapes: [{ id: 'f', type: 'function', label: 'Report' }] }, { target: 'cdk' });
  ts.run();
  expect(ts.files[STACK]).not.toContain('pythonCode');
});

describe('alarms', () => {
  const page: TestPage = { shapes: [{ id: 'q', type: 'queue', label: 'Jobs', props: { dlq: 'true' } }, { id: 'f', type: 'function', label: 'Worker' }], edges: [{ from: 'q', to: 'f' }] };
  test('the CDK app has the same alarms and dashboard as the SAM template', () => {
    const p = project(page, { target: 'cdk', alarms: true, alarmTopic: 'arn:aws:sns:us-east-1:111122223333:ops' });
    const r = p.run();
    for (const id of ['WorkerErrorsAlarm', 'WorkerThrottlesAlarm', 'WorkerDurationAlarm', 'JobsAgeAlarm', 'JobsDLQMessagesAlarm', 'OperationsDashboard']) {
      expect(p.files[STACK]).toMatch(new RegExp(`keepLogicalId\\([^,]+, '${id}'\\)`));
      expect((r.template['Resources'] as object)).toHaveProperty(id);
    }
    expect(p.files[STACK]).toContain("AlarmActions: ['arn:aws:sns:us-east-1:111122223333:ops']");
    expect(codes(r, 'AVZ413')).toEqual([]);
  });
  test('Terraform says that they are left out', () => {
    expect(codes(project(page, { target: 'terraform', alarms: true }).run(), 'AVZ413')).toEqual([expect.stringContaining('alarms in aws-viz.config.json')]);
    expect(codes(project(page, { target: 'terraform' }).run(), 'AVZ413')).toEqual([]);
  });
});

describe('environment values', () => {
  test.each(['Hello ${Name}', '${a} ${!b} ${', '${${x}}', 'plain'])('%s stays text', (text) => {
    expect(parseSub(literalSub(text))).toEqual([{ text }]);
  });
  test('${Name} means the same in every target, wherever the value is set', () => {
    const page: TestPage = { shapes: [{ id: 't', type: 'table', label: 'Orders' }, { id: 'f', type: 'function', label: 'Greet', props: { 'env.OWN': 'Hi ${Orders}' } }] };
    const more = { defaults: { 'aws.lambda.function': { env: { SHARED: 'All ${Orders}' } } }, legacy: { additionalGlobalEnvironmentVariables: { OLD: 'Old ${Orders}' } } };
    const cdk = project(page, { target: 'cdk', ...more });
    cdk.run();
    const tf = project(page, { target: 'terraform', ...more });
    tf.run();
    for (const [name, text] of [['OWN', 'Hi'], ['SHARED', 'All'], ['OLD', 'Old']]) {
      expect(cdk.files[STACK]).toContain(`${name}: '${text} \${Orders}'`);
      expect(tf.files['infra/generated/main.tf']).toMatch(new RegExp(`${name}\\s+= "${text} \\$\\$\\{Orders\\}"`));
    }
  });
  test('the default environment is the first in the config, as in the SAM template', () => {
    const page: TestPage = { shapes: [{ id: 'f', type: 'function', label: 'Greet' }] };
    const environments = { staging: {}, prod: {} };
    const cdk = project(page, { target: 'cdk', environments });
    cdk.run();
    expect(cdk.files[STACK]).toContain("default: 'staging' }).valueAsString");
    const tf = project(page, { target: 'terraform', environments });
    tf.run();
    for (const f of ['infra/main.tf', 'infra/generated/variables.tf']) expect(tf.files[f]).toMatch(/variable "environment_name" \{[^}]*default\s+= "staging"/);
  });
});

describe('names with a limit', () => {
  const page: TestPage = {
    shapes: [{ id: 'f', type: 'function', label: 'Send Order Confirmation Notification To The Customer' }, { id: 'b', type: 'bus', label: 'Customer Events' }, { id: 's', type: 'schedule', label: 'Nightly', props: { expression: 'rate(1 day)', timezone: 'Europe/Paris' } }],
    edges: [{ from: 'b', to: 'f', label: 'detail-type=OrderPaid' }, { from: 'b', to: 'f', label: 'detail-type=OrderShipped' }, { from: 's', to: 'f' }],
  };
  const id = 'SendOrderConfirmationNotificationToTheCustomer';
  test('Terraform cuts long names of rules, schedules and functions with a hash of the full name', () => {
    const p = project(page, { target: 'terraform' });
    p.run();
    const main = p.files['infra/generated/main.tf'];
    for (const name of [id, `${id}CustomerEventsRule`, `${id}CustomerEventsRule2`, `${id}NightlyTimerRule`]) expect(main).toMatch(new RegExp(`name\\s+= local\\.names\\["${name}"\\]`));
    expect(main).toContain('substr(sha1("${var.environment_name}-${id}"), 0, 8)');
    expect(main).toContain('<= 64 ? "${var.environment_name}-${id}" :');
  });
  test('target IDs have at most 64 characters, cut as the SAM transform does', () => {
    const p = project(page, { target: 'cdk' });
    p.run();
    const ids = [...p.files[STACK].matchAll(/'Targets\.0\.Id', '([^']+)'/g)].map((m) => m[1]);
    expect(ids).toEqual([`${`${id}CustomerEventsRule`.slice(0, 52)}LambdaTarget`, `${`${id}CustomerEventsRule2`.slice(0, 52)}LambdaTarget`]);
    expect(ids.every((x) => x.length === 64)).toBe(true);
  });
});

test('a Terraform project with a webpack build packages what webpack made', () => {
  const page: TestPage = { shapes: [{ id: 'f', type: 'function', label: 'Get Items' }] };
  const p = project(page, { target: 'terraform', build: 'webpack' });
  p.run();
  expect(p.files['infra/build.sh']).toContain('npx --no-install webpack\n');
  expect(p.files['infra/build.sh']).toContain('cp -R "build/$name" "dist/$name"');
  expect(p.files['infra/build.sh']).not.toContain('esbuild');
  expect(p.files['infra/generated/main.tf']).toMatch(/handler\s+= "GetItems\.Handler"/);
  const plain = project(page, { target: 'terraform' });
  plain.run();
  expect(plain.files['infra/build.sh']).toContain('npx --no-install esbuild');
  expect(plain.files['infra/build.sh']).not.toContain('webpack');
});

test('a new SAM project has esbuild where sam build finds it; one that has it elsewhere is left alone', () => {
  const page: TestPage = { shapes: [{ id: 'f', type: 'function', label: 'Get Items' }] };
  const p = project(page);
  p.run();
  const pkg = JSON.parse(p.files['package.json']);
  expect(pkg.dependencies.esbuild).toBeDefined();
  expect(pkg.devDependencies.esbuild).toBeUndefined();
  const old = project(page);
  old.files['package.json'] = '{\n  "devDependencies": { "esbuild": "^0.25.0" }\n}\n';
  old.run();
  expect(JSON.parse(old.files['package.json']).devDependencies.esbuild).toBe('^0.25.0');
  expect(JSON.parse(old.files['package.json']).dependencies?.esbuild).toBeUndefined();
});

describe('aws-viz pipeline', () => {
  let root: string;
  beforeEach(() => (root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-pipeline-')))));
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
  async function run(config: Record<string, unknown>, page: TestPage) {
    fs.writeFileSync(path.join(root, 'app.drawio'), drawio(page));
    fs.writeFileSync(path.join(root, 'aws-viz.config.json'), JSON.stringify({ version: 1, ...config }));
    let out = '';
    let err = '';
    const code = await main(['pipeline'], { out: (t) => (out += t), err: (t) => (err += t), isTTY: false, env: {}, cwd: root });
    const file = path.join(root, PIPELINE_PATH);
    const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : undefined;
    const steps = (job: string) => (parseYaml(text!).jobs[job].steps as Array<{ run?: string; uses?: string; with?: Record<string, unknown> }>);
    return { code, out, err, text, steps };
  }
  const fn = (props: Record<string, string> = {}): TestPage => ({ shapes: [{ id: 'f', type: 'function', label: 'Get Items', props }] });

  test.each(['cdk', 'terraform'])('refuses for target %s, where it would deploy an old SAM template', async (target) => {
    const r = await run({ target }, fn());
    expect(r.code).toBe(1);
    expect(r.err).toContain(`"target": "${target}"`);
    expect(r.err).toContain(target === 'cdk' ? 'npx cdk deploy' : 'terraform -chdir=infra apply');
    expect(r.text).toBeUndefined();
  });
  test('a TypeScript project installs npm packages, and sam build finds esbuild among them', async () => {
    const r = await run({}, fn());
    expect(r.code).toBe(0);
    const runs = r.steps('build').map((s) => s.run).filter(Boolean);
    expect(runs).toContain('npm ci');
    expect(runs).toContain('PATH="$PATH:$PWD/node_modules/.bin" sam build');
    expect(r.text).not.toContain('setup-python');
    expect(r.text).toContain('--capabilities CAPABILITY_IAM\n');
    expect(r.out).toContain('needs a package-lock.json');
  });
  test('a Python project gets the Python version it runs on, and no npm', async () => {
    const r = await run({ handlers: { language: 'python', directory: 'lambda/fns' } }, { shapes: [...fn({ runtime: 'python3.13' }).shapes, { id: 'g', type: 'function', label: 'Other' }] });
    expect(r.code).toBe(0);
    expect(r.steps('build').find((s) => s.uses?.startsWith('actions/setup-python'))!.with).toEqual({ 'python-version': '3.13\n3.15\n' });
    expect(r.text).not.toMatch(/npm (ci|test)/);
    expect(r.text).toContain('run: sam build\n');
    expect(r.text).toContain('for file in "lambda/fns"/*/requirements.txt');
  });
  test('the template of the config is built, and nested stacks get their capability', async () => {
    const r = await run({ template: 'infra/app.yaml' }, { shapes: [{ id: 's', type: 'box', label: 'Orders', props: { 'aws-viz.kind': 'stack' }, width: 400, height: 300 }, { id: 'q', type: 'queue', label: 'Jobs', parent: 's' }, ...fn().shapes] });
    expect(r.code).toBe(0);
    expect(r.text).toContain('sam build --template infra/app.yaml\n');
    expect(r.steps('deploy-dev').find((s) => s.run?.startsWith('sam deploy'))!.run).toContain('--capabilities CAPABILITY_IAM CAPABILITY_AUTO_EXPAND ');
  });
  test('names that could change the workflow are refused', () => {
    for (const bad of [{ template: 'a.yaml: x' }, { template: '$(id).yaml' }, { python: ['3.13\n x: y'] }, { handlersDirectory: '"; id; "' }]) expect(() => pipelineTemplate('github', { environments: ['dev'], ...bad })).toThrow(/can't be used/);
  });
});
