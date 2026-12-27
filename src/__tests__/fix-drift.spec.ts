import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { CommandContext } from '../cli/command.js';
import { driftCommands } from '../cli/commands/drift.js';
import { acceptanceKey, DRIFT_ACCEPTED_FILE_NAME, DriftReport } from '../core/drift/index.js';
import type { CommandRunner } from '../node/aws.js';
import { planProject } from '../node/project.js';
import { drawio, TestPage } from '../testing.js';

/** `aws-viz drift` on a project on disk, with a stand-in for the AWS CLI. Nothing here calls AWS. */
let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-fixdrift-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const file = (name: string) => path.join(dir, name);
const read = (name: string) => fs.readFileSync(file(name), 'utf-8');
const edit = (name: string, from: string | RegExp, to: string) => {
  const before = read(name);
  fs.writeFileSync(file(name), before.replace(from, to));
  expect(read(name)).not.toBe(before);
};
const generate = (page: TestPage, config?: object) => {
  fs.writeFileSync(file('app.drawio'), drawio(page));
  if (config) fs.writeFileSync(file('aws-viz.config.json'), JSON.stringify(config));
  const plan = planProject({ root: dir });
  expect(plan.changeSet.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
  for (const [name, text] of Object.entries(plan.writes)) {
    fs.mkdirSync(path.dirname(file(name)), { recursive: true });
    fs.writeFileSync(file(name), text);
  }
};
const invoke = async (flags: CommandContext['flags'], run?: CommandRunner) => {
  let out = '';
  let err = '';
  const ctx: CommandContext = { cwd: dir, args: [], flags, out: (t) => (out += t), err: (t) => (err += t), color: false, confirm: async () => false, interactive: false, env: {} };
  const code = await driftCommands({ ...(run ? { run } : {}), sleep: async () => undefined })[0].run(ctx);
  return { code, out, err };
};
const report = async (flags: CommandContext['flags'], run?: CommandRunner) => {
  const r = await invoke({ ...flags, json: true }, run);
  return { code: r.code, ...(JSON.parse(r.out) as DriftReport) };
};

const page = (memory = '256'): TestPage => ({ shapes: [{ id: 'f', type: 'function', label: 'Get Items', props: { memory } }, { id: 't', type: 'table', label: 'Items' }], edges: [{ from: 'f', to: 't', label: 'read' }] });

interface Stack {
  template?: string;
  status?: object;
  resources?: Array<{ id: string; type: string; status?: string; physical?: string }>;
  /** Drifted resources by page. */
  pages?: Array<Array<{ id: string; status: string }>>;
}
/** An `aws` that knows these stacks, by name or ARN. */
const aws = (stacks: Record<string, Stack>): CommandRunner => async (_command, args) => {
  const ok = (value: unknown) => ({ code: 0, stdout: JSON.stringify(value), stderr: '' });
  const value = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
  const name = value('--stack-name') ?? value('--stack-drift-detection-id')!;
  const s = stacks[name];
  if (!s) return { code: 254, stdout: '', stderr: `An error occurred (ValidationError): Stack ${name} does not exist` };
  switch (args[1]) {
    case 'detect-stack-drift':
      return ok({ StackDriftDetectionId: name });
    case 'describe-stack-drift-detection-status':
      return ok({ StackId: `arn:aws:cloudformation:eu-west-1:111122223333:stack/${name}/1`, DetectionStatus: 'DETECTION_COMPLETE', ...s.status });
    case 'list-stack-resources':
      return ok({ StackResourceSummaries: (s.resources ?? []).map((r) => ({ LogicalResourceId: r.id, ResourceType: r.type, PhysicalResourceId: r.physical ?? r.id })) });
    case 'describe-stack-resource-drifts': {
      const at = Number(value('--next-token') ?? 0);
      const pages = s.pages ?? [[]];
      return ok({ StackResourceDrifts: pages[at].map((d) => ({ LogicalResourceId: d.id, ResourceType: 'AWS::X::Y', PropertyDifferences: [], StackResourceDriftStatus: d.status })), ...(at + 1 < pages.length ? { NextToken: String(at + 1) } : {}) });
    }
    case 'get-template':
      return ok({ TemplateBody: s.template });
    default:
      return { code: 2, stdout: '', stderr: 'unexpected' };
  }
};

describe('a check that did not finish is not agreement', () => {
  beforeEach(() => generate(page()));

  test.each([
    ['failed', { status: { DetectionStatus: 'DETECTION_FAILED', DetectionStatusReason: 'denied' } }, 'failed (denied)'],
    ['never ended', { status: { DetectionStatus: 'DETECTION_IN_PROGRESS' } }, 'did not finish in time'],
    ['left out a resource', { resources: [{ id: 'Items', type: 'AWS::DynamoDB::Table' }], pages: [[{ id: 'Items', status: 'UNKNOWN' }]] }, 'could not check Items'],
  ])('detection that %s', async (_what, stack, note) => {
    const run = aws({ shop: { template: read('template.yaml'), ...stack } });
    const text = await invoke({ stack: 'shop' }, run);
    expect(text.code).toBe(1);
    expect(text.out).toContain(note);
    expect(text.out).not.toMatch(/Everything agrees|No drift\./);
    expect(await report({ stack: 'shop' }, run)).toMatchObject({ code: 1, inSync: false, complete: false });
  });

  test('a deployed template that cannot be read', async () => {
    const r = await report({ stack: 'shop' }, async (c, a) => (a[1] === 'get-template' ? { code: 254, stdout: '', stderr: 'AccessDenied' } : aws({ shop: {} })(c, a)));
    expect(r).toMatchObject({ code: 1, complete: false });
  });

  test('every page of the result is read', async () => {
    const run = aws({ shop: { template: read('template.yaml'), pages: [[{ id: 'GetItems', status: 'IN_SYNC' }], [], [{ id: 'Items', status: 'MODIFIED' }]] } });
    const r = await report({ stack: 'shop' }, run);
    expect(r.code).toBe(2);
    expect(r.differences.map((d) => d.id)).toEqual(['aws:Items']);
  });
});

describe('nested stacks and the rest of the template', () => {
  const stacks = (): TestPage => ({
    shapes: [
      { id: 's', type: 'box', label: 'Orders', props: { 'aws-viz.kind': 'stack' }, x: 40, y: 40, width: 500, height: 300 },
      { id: 'f', type: 'function', label: 'Work', parent: 's', x: 40, y: 40, props: { memory: '256' } },
      { id: 'q', type: 'queue', label: 'Jobs', parent: 's', x: 240, y: 40 },
    ],
    edges: [{ from: 'f', to: 'q' }],
  });
  const NESTED = 'arn:aws:cloudformation:eu-west-1:111122223333:stack/shop-Orders-1/abc';

  test('hand edits in a nested template are found', async () => {
    generate(stacks());
    expect((await invoke({})).code).toBe(0);
    edit('template.Orders.yaml', 'MemorySize: 256', 'MemorySize: 3008');
    edit('template.Orders.yaml', 'sqs:SendMessage', 'sqs:*');
    edit('template.Orders.yaml', 'Resources:\n', 'Resources:\n  Extra:\n    Type: AWS::SNS::Topic\n');
    const r = await report({});
    expect(r.code).toBe(2);
    expect(r.differences.map((d) => [d.kind, d.id])).toEqual([
      ['code-edited', 'template.Orders.yaml#/Resources/Work/Properties/MemorySize'],
      ['code-edited', 'template.Orders.yaml#/Resources/Work/Properties/Policies'],
      ['only-in-code', 'template.Orders.yaml#Extra'],
    ]);
    // The edit can still be taken over by the diagram, and be accepted.
    expect((await invoke({ apply: ['template.Orders.yaml#/Resources/Work/Properties/MemorySize'] })).out).toContain('Set memory=3008');
  });

  test('a nested stack is checked in AWS too, and compared with its own template', async () => {
    generate(stacks());
    const main = { template: read('template.yaml'), resources: [{ id: 'OrdersStack', type: 'AWS::CloudFormation::Stack', physical: NESTED }] };
    const run = (nested: Stack) => aws({ shop: main, [NESTED]: { template: read('template.Orders.yaml'), ...nested } });
    expect(await report({ stack: 'shop' }, run({}))).toMatchObject({ code: 0, notChecked: [] });
    const drifted = await report({ stack: 'shop' }, run({ template: read('template.Orders.yaml').replace('MemorySize: 256', 'MemorySize: 128'), pages: [[{ id: 'Jobs', status: 'DELETED' }]] }));
    expect(drifted.differences.map((d) => d.id)).toEqual(['deploy:OrdersStack/Work', 'aws:OrdersStack/Jobs']);
    // A nested stack that can't be read is said, and is not agreement.
    expect(await report({ stack: 'shop' }, aws({ shop: main }))).toMatchObject({ code: 1, complete: false });
  });

  test('a value that only differs in Mappings is not deployed yet', async () => {
    const config = (memory: number) => ({ environments: { dev: {}, prod: { resources: { GetItems: { memory } } } } });
    generate(page(), config(512));
    const deployed = read('template.yaml');
    generate(page(), config(3008));
    const r = await report({ stack: 'shop' }, aws({ shop: { template: deployed } }));
    expect(r.code).toBe(2);
    expect(r.differences.map((d) => [d.kind, d.id])).toEqual([['not-deployed', expect.stringMatching(/^deploy:\/Mappings\//)]]);
  });
});

describe('acceptances belong to a stack', () => {
  const stacks = () => {
    const template = read('template.yaml');
    return aws({ prod: { template, pages: [[{ id: 'Items', status: 'DELETED' }]] }, dev: { template, pages: [[{ id: 'Items', status: 'DELETED' }, { id: 'GetItems', status: 'MODIFIED' }]] } });
  };

  test('accepting for one stack neither covers nor drops what is accepted for another', async () => {
    generate(page());
    const run = stacks();
    expect((await invoke({ stack: 'prod', accept: ['aws:Items'], reason: 'on purpose' }, run)).code).toBe(0);
    const dev = await report({ stack: 'dev' }, run);
    expect(dev.differences.map((d) => d.accepted)).toEqual([undefined, undefined]);
    await invoke({ stack: 'dev', accept: ['aws:GetItems'], reason: 'experiment' }, run);
    expect(Object.keys(JSON.parse(read(DRIFT_ACCEPTED_FILE_NAME)))).toEqual(['aws:GetItems@eu-west-1/dev', 'aws:Items@eu-west-1/prod']);
    expect((await invoke({ stack: 'prod' }, run)).code).toBe(0);
  });

  test('what is gone from the stack that was checked is dropped, and that is said', async () => {
    generate(page());
    await invoke({ stack: 'dev', accept: ['aws:GetItems'], reason: 'x' }, stacks());
    const later = aws({ dev: { template: read('template.yaml'), pages: [[{ id: 'Items', status: 'DELETED' }]] } });
    const r = await invoke({ stack: 'dev', accept: ['aws:Items'], reason: 'y' }, later);
    expect(r.out).toContain('Dropped, because the difference is gone: aws:GetItems@eu-west-1/dev.');
  });

  test('an entry of an older version, without a stack, is not used, and that is said', async () => {
    generate(page());
    const run = stacks();
    await invoke({ stack: 'prod', accept: ['aws:Items'], reason: 'x' }, run);
    fs.writeFileSync(file(DRIFT_ACCEPTED_FILE_NAME), read(DRIFT_ACCEPTED_FILE_NAME).replace('aws:Items@eu-west-1/prod', 'aws:Items'));
    const r = await invoke({ stack: 'prod' }, run);
    expect(r.code).toBe(2);
    expect(r.out).toContain("The entry 'aws:Items' in aws-viz.drift-accepted.json does not say for which stack it was accepted");
    expect(acceptanceKey('/Resources/A', { stack: 'prod' })).toBe('/Resources/A');
    expect(acceptanceKey('aws:A', { stack: 'arn:aws:cloudformation:us-east-1:111122223333:stack/prod/1' })).toBe('aws:A@prod');
  });
});

test('after a switch to another target, the template that is left over is not compared', async () => {
  generate(page());
  generate(page('256'), { target: 'cdk' });
  generate(page('512'), { target: 'cdk' });
  const r = await report({});
  expect(r).toMatchObject({ code: 0, differences: [] });
  expect(r.notes.join()).toContain('template.yaml was not compared: the target of this project writes files of its own');
  const stack = await report({ stack: 'shop' }, aws({ shop: { template: 'Resources: {}\n', pages: [[{ id: 'X', status: 'MODIFIED' }]] } }));
  expect(stack.differences.map((d) => d.id)).toEqual(['aws:X']);
});

test('a policy added by hand is listed, without counting as drift', async () => {
  generate(page());
  edit('template.yaml', /( +)Policies:\n/, '$1Policies:\n$1  - AdministratorAccess\n');
  const r = await invoke({});
  expect(r.code).toBe(0);
  expect(r.out).toContain("Added by hand (not counted as drift; 'aws-viz review' checks them)");
  expect(r.out).toContain('+ /Resources/GetItems/Properties/Policies: AdministratorAccess');
  expect(r.out).not.toContain('Everything agrees.');
});

test('--apply does not edit a diagram that is not UTF-8', async () => {
  generate(page());
  edit('template.yaml', 'MemorySize: 256', 'MemorySize: 512');
  const before = Buffer.concat([Buffer.from('<!-- Caf\xe9 -->\n', 'latin1'), fs.readFileSync(file('app.drawio'))]);
  fs.writeFileSync(file('app.drawio'), before);
  const { differences } = await report({});
  const id = differences.find((d) => d.choices.some((c) => c.edits))!.id;
  await expect(invoke({ apply: [id] })).rejects.toThrow(/AVZ422.*app\.drawio/);
  expect(fs.readFileSync(file('app.drawio')).equals(before)).toBe(true);
  // The same edit goes through once the file is UTF-8.
  fs.writeFileSync(file('app.drawio'), before.toString('latin1'));
  expect((await invoke({ apply: [id] })).out).toContain('memory=512');
  expect(read('app.drawio')).toContain('Caf\u00e9');
});
