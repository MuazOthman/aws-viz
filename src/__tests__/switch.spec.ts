import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { CommandContext } from '../cli/command.js';
import { formatSwitchReport, setTargetInConfig, switchCommands, SWITCH_POLICY } from '../cli/commands/switch.js';
import { checkSwitch } from '../core/emit/cdk/index.js';
import type { CommandRunner } from '../node/aws.js';
import { drawio } from '../testing.js';

// Nothing here calls AWS: the templates are small fakes, and the runner is a fake shaped like the AWS CLI.

const table = (key = 'PK') => ({ Type: 'AWS::DynamoDB::Table', DeletionPolicy: 'Retain', Properties: { KeySchema: [{ AttributeName: key, KeyType: 'HASH' }], BillingMode: 'PAY_PER_REQUEST' } });
const fn = { Type: 'AWS::Lambda::Function', Properties: { Handler: 'index.handler' } };
const PROCESSED = { AWSTemplateFormatVersion: '2010-09-09', Resources: { Items: table(), GetItems: fn, GetItemsRole: { Type: 'AWS::IAM::Role', Properties: {} } } };
const CDK_CLEAN = { Resources: { Items: table(), GetItems: fn, GetItemsServiceRole1A2B: { Type: 'AWS::IAM::Role', Properties: {} }, CDKMetadata: { Type: 'AWS::CDK::Metadata' } } };
const CDK_REKEYED = { Resources: { Items: table('id'), GetItems: fn } };

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-switch-'));
  fs.writeFileSync(path.join(dir, 'app.drawio'), drawio({ shapes: [{ id: 'f', type: 'function', label: 'Get Items' }, { id: 't', type: 'table', label: 'Items' }], edges: [{ from: 'f', to: 't', label: 'read' }] }));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const write = (file: string, value: unknown) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), typeof value === 'string' ? value : JSON.stringify(value, null, 2));
};
const config = () => (fs.existsSync(path.join(dir, 'aws-viz.config.json')) ? fs.readFileSync(path.join(dir, 'aws-viz.config.json'), 'utf-8') : undefined);

function fakeAws(processed: unknown = PROCESSED, fail?: string): { run: CommandRunner; calls: string[][] } {
  const calls: string[][] = [];
  const run: CommandRunner = async (command, args) => {
    calls.push([command, ...args]);
    if (fail !== undefined) return { code: 254, stdout: '', stderr: fail };
    // The CLI returns a JSON template as an object under TemplateBody.
    return { code: 0, stdout: JSON.stringify({ TemplateBody: processed, StagesAvailable: ['Original', 'Processed'] }), stderr: '' };
  };
  return { run, calls };
}

async function invoke(flags: CommandContext['flags'], options: { run?: CommandRunner; args?: string[]; answer?: boolean } = {}) {
  let out = '';
  let err = '';
  const questions: string[] = [];
  const ctx: CommandContext = {
    cwd: dir,
    args: options.args ?? ['cdk'],
    flags,
    out: (t) => (out += t),
    err: (t) => (err += t),
    color: false,
    confirm: async (q) => {
      questions.push(q);
      return options.answer ?? false;
    },
    interactive: options.answer !== undefined,
    env: {},
  };
  // Without a runner given, any AWS call fails the test.
  const run: CommandRunner = options.run ?? (async () => { throw new Error('AWS was called'); });
  const code = await switchCommands({ run })[0].run(ctx);
  return { code, out, err, questions };
}

describe('aws-viz switch cdk', () => {
  test('a clean switch: reports kept, replaced and added, asks, then sets the target', async () => {
    write('processed.json', PROCESSED);
    write('cdk.out/shop.template.json', CDK_CLEAN);
    const r = await invoke({ 'sam-template': 'processed.json' }, { answer: true });
    expect(r.code).toBe(0);
    expect(r.out).toContain('Compared processed.json with cdk.out/shop.template.json.');
    expect(r.out).toContain('Kept (same logical ID, same type): 2\n  = GetItems\n  = Items\n');
    expect(r.out).toContain('  - GetItemsRole  (AWS::IAM::Role; not in the CDK template)\n');
    expect(r.out).toContain('  + GetItemsServiceRole1A2B  (AWS::IAM::Role)\n');
    expect(r.out).toContain('keeps every resource that holds data');
    expect(r.questions).toEqual(['Set "target": "cdk" in aws-viz.config.json?']);
    expect(JSON.parse(config()!)).toEqual({ version: 1, target: 'cdk' });
    expect(r.out).toContain("run 'aws-viz generate'");
  });

  test('the config is changed only after confirmation', async () => {
    write('processed.json', PROCESSED);
    write('aws-viz.config.json', '{\n    "version": 1,\n    "target": "sam",\n    "cors": true\n}\n');
    const before = config();
    // Answering no changes nothing.
    const no = await invoke({ 'sam-template': 'processed.json', 'cdk-template': 'cdk.json' }, { answer: false }).catch((e: Error) => e);
    expect(no).toBeInstanceOf(Error); // cdk.json does not exist: explained as a ProjectError by the CLI
    write('synth.json', CDK_CLEAN);
    const refused = await invoke({ 'sam-template': 'processed.json', 'cdk-template': 'synth.json' }, { answer: false });
    expect(refused.code).toBe(0);
    expect(refused.questions).toHaveLength(1);
    expect(refused.out).toContain('aws-viz.config.json was not changed.');
    expect(config()).toBe(before);
    // No terminal and no --yes: not asked, not changed.
    const silent = await invoke({ 'sam-template': 'processed.json', 'cdk-template': 'synth.json' });
    expect(silent.questions).toEqual([]);
    expect(config()).toBe(before);
    // --yes: not asked, changed; other keys, their order and the indentation stay.
    const yes = await invoke({ 'sam-template': 'processed.json', 'cdk-template': 'synth.json', yes: true });
    expect(yes.code).toBe(0);
    expect(yes.questions).toEqual([]);
    expect(config()).toBe('{\n    "version": 1,\n    "target": "cdk",\n    "cors": true\n}\n');
    // Run again: nothing to do.
    const again = await invoke({ 'sam-template': 'processed.json', 'cdk-template': 'synth.json', yes: true });
    expect(again.code).toBe(0);
    expect(again.out).toContain('already has "target": "cdk"');
  });

  test('blocked: a table whose key schema differs stops the switch, even with --yes', async () => {
    write('processed.json', PROCESSED);
    write('synth.json', CDK_REKEYED);
    write('aws-viz.config.json', '{ "version": 1 }\n');
    const r = await invoke({ 'sam-template': 'processed.json', 'cdk-template': 'synth.json', yes: true }, { answer: true });
    expect(r.code).toBe(1);
    expect(r.out).toContain("  ! Items  (AWS::DynamoDB::Table; KeySchema can't be changed in place)  HOLDS DATA\n");
    expect(r.out).toContain('Switching to CDK would replace a resource that holds data: Items');
    expect(r.err).toContain('The switch was stopped, and aws-viz.config.json was not changed.');
    expect(r.questions).toEqual([]);
    expect(config()).toBe('{ "version": 1 }\n');
  });

  test('--stack reads the processed template with the AWS CLI, and nothing else', async () => {
    write('synth.json', CDK_CLEAN);
    const { run, calls } = fakeAws();
    const r = await invoke({ stack: 'shop', 'cdk-template': 'synth.json', region: 'eu-west-1', profile: 'dev', json: true }, { run });
    expect(r.code).toBe(0);
    expect(calls).toEqual([['aws', 'cloudformation', 'get-template', '--stack-name', 'shop', '--template-stage', 'Processed', '--region', 'eu-west-1', '--profile', 'dev', '--output', 'json']]);
    const json = JSON.parse(r.out) as { blocked: boolean; kept: string[]; switched: boolean; sam: string };
    expect(json).toMatchObject({ blocked: false, kept: ['GetItems', 'Items'], switched: false, sam: "stack 'shop' (processed template)" });
    // --json without --yes never asks and never writes.
    expect(r.questions).toEqual([]);
    expect(config()).toBeUndefined();
  });

  test('a failing AWS call is explained and changes nothing', async () => {
    write('synth.json', CDK_CLEAN);
    const { run } = fakeAws(undefined, 'An error occurred (AccessDenied) when calling the GetTemplate operation: User is not authorized');
    const r = await invoke({ stack: 'shop', 'cdk-template': 'synth.json', yes: true }, { run });
    expect(r.code).toBe(1);
    expect(r.err).toContain('aws cloudformation get-template failed');
    expect(r.err).toContain("'aws-viz switch --print-policy'");
    expect(r.err).not.toContain('import --print-policy');
    expect(config()).toBeUndefined();
  });

  test('missing inputs are explained, with the exact commands, and no AWS call is made', async () => {
    const none = await invoke({ yes: true });
    expect(none.code).toBe(1);
    expect(none.err).toContain('both are missing. Nothing was changed.');
    expect(none.err).toContain('aws-viz switch cdk --stack <name>');
    expect(none.err).toContain('aws cloudformation get-template --stack-name <name> --template-stage Processed --query TemplateBody --output json > processed.json');
    expect(none.err).toContain('npx cdk synth -c stackName=<name> --no-staging --quiet');
    expect(none.err).toContain('aws-viz does not install or run CDK for you');
    expect(config()).toBeUndefined();

    write('processed.json', PROCESSED);
    const one = await invoke({ 'sam-template': 'processed.json', yes: true });
    expect(one.code).toBe(1);
    expect(one.err).toContain('one is missing');
    expect(one.err).toContain('aws-viz switch cdk --sam-template processed.json --cdk-template ../cdk-check/cdk.out/<name>.template.json');

    write('cdk.out/a.template.json', CDK_CLEAN);
    write('cdk.out/b.template.json', CDK_CLEAN);
    const two = await invoke({ 'sam-template': 'processed.json', yes: true });
    expect(two.code).toBe(1);
    expect(two.err).toContain('cdk.out has 2: cdk.out/a.template.json, cdk.out/b.template.json');
    expect(config()).toBeUndefined();
  });

  test('a template that still has SAM resources is refused, with how to get the processed one', async () => {
    write('template.json', { Transform: 'AWS::Serverless-2016-10-31', Resources: { GetItems: { Type: 'AWS::Serverless::Function' } } });
    write('synth.json', CDK_CLEAN);
    const r = await invoke({ 'sam-template': 'template.json', 'cdk-template': 'synth.json', yes: true });
    expect(r.code).toBe(1);
    expect(r.err).toContain('The check needs the processed template');
    expect(config()).toBeUndefined();
  });

  test('wrong arguments and --print-policy', async () => {
    expect((await invoke({}, { args: [] })).err).toContain('The only switch is to CDK: aws-viz switch cdk');
    expect((await invoke({}, { args: ['terraform'] })).code).toBe(1);
    expect((await invoke({ stack: 'shop', 'sam-template': 'x.json' })).err).toContain('not both');
    const policy = await invoke({ 'print-policy': true });
    expect(JSON.parse(policy.out)).toEqual(SWITCH_POLICY);
    expect(SWITCH_POLICY.Statement[0].Action).toEqual(['cloudformation:GetTemplate']);
  });
});

describe('helpers', () => {
  test('setTargetInConfig keeps what JSON allows it to keep', () => {
    expect(setTargetInConfig(undefined)).toBe('{\n  "version": 1,\n  "target": "cdk"\n}\n');
    // No target key: added at the end, same indentation.
    expect(setTargetInConfig('{\n\t"version": 1,\n\t"alarms": true\n}\n')).toBe('{\n\t"version": 1,\n\t"alarms": true,\n\t"target": "cdk"\n}\n');
    // A nested key called target as well: the file is rewritten as data, and only the top-level one changes.
    const nested = JSON.parse(setTargetInConfig('{"target":"sam","defaults":{"x":{"target":"keep"}}}')) as Record<string, any>;
    expect(nested.target).toBe('cdk');
    expect(nested.defaults.x.target).toBe('keep');
    expect(() => setTargetInConfig('[1]')).toThrow('not a JSON object');
  });

  test('formatSwitchReport lists risks', () => {
    const report = checkSwitch({ Resources: { Items: table() } }, { Resources: { Items: { ...table(), DeletionPolicy: 'Delete' } } });
    expect(formatSwitchReport(report)).toContain('Risks to check before you deploy:\n  ~ Items (AWS::DynamoDB::Table) is kept on deletion in the SAM template but not in the CDK template.');
  });
});
