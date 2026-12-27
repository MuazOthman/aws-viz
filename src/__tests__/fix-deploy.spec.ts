import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { nestedChangeSetRequest, readChangeSet, statefulTypes } from '../cli/change-set.js';
import { main } from '../cli/main.js';
import { defaultDeployOptions, optionValue, samDeploySettings } from '../cli/sam-options.js';
import { findOnWindows, invocation, quoteForBatch } from '../cli/tools.js';
import { defaultCatalog } from '../core/kinds/index.js';
import { drawio } from '../testing.js';

const ARN = 'arn:aws:cloudformation:us-west-2:123456789012:changeSet/samcli-deploy1/abc';
const LOOK = 'arn:aws:cloudformation:us-west-2:123456789012:changeSet/look/def';
const CHILD = 'arn:aws:cloudformation:us-west-2:123456789012:changeSet/child/ghi';
const STACK = 'arn:aws:cloudformation:us-west-2:123456789012:stack/my-app/123';
type Change = Record<string, unknown>;
const described = (changes: Change[], more: Record<string, unknown> = {}) => ({ StackId: STACK, StackName: 'my-app', Status: 'CREATE_COMPLETE', Changes: changes.map((c) => ({ Type: 'Resource', ResourceChange: c })), ...more });
const change = (Action: string, LogicalResourceId: string, ResourceType: string, more: Change = {}): Change => ({ Action, LogicalResourceId, ResourceType, ...more });
const harmless = change('Modify', 'Worker', 'AWS::Lambda::Function', { Replacement: 'False' });

/** Answers by subcommand. For describe-change-set, by the ARN asked about. */
interface Answers {
  changeSets?: Record<string, unknown>;
  status?: string;
  exit?: Record<string, number>;
  pad?: number;
}

// The stand-ins are scripts, which Windows can't start by name.
describe.skipIf(process.platform === 'win32')('deploy, with stand-ins for sam and aws', () => {
  let root: string;
  let bin: string;
  beforeEach(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-deploy-')));
    bin = path.join(root, '.bin');
    fs.mkdirSync(bin);
    const script = (body: string) => `#!${process.execPath}\nconst fs = require('fs'); const args = process.argv.slice(2); const fake = JSON.parse(process.env.FAKE);\n${body}`;
    fs.writeFileSync(path.join(bin, 'sam'), script(`fs.appendFileSync(process.env.LOG, 'sam ' + args.join(' ') + '\\n'); if (args[0] === 'deploy') console.log('Changeset created successfully. ${ARN}');`), { mode: 0o755 });
    fs.writeFileSync(
      path.join(bin, 'aws'),
      script(`fs.appendFileSync(process.env.LOG, 'aws ' + args.slice(1).join(' ') + '\\n');
const command = args[1]; const after = (n) => args[args.indexOf(n) + 1];
if (command === 'describe-change-set') { const a = fake.changeSets[after('--change-set-name')]; fs.writeSync(1, typeof a === 'string' ? a : JSON.stringify({ ...a, Description: 'x'.repeat(fake.pad ?? 0) })); }
if (command === 'describe-stacks') console.log(JSON.stringify({ Stacks: [{ StackStatus: fake.status ?? 'UPDATE_COMPLETE' }] }));
if (command === 'get-template') console.log(JSON.stringify({ TemplateBody: 'Resources: {}' }));
if (command === 'create-change-set') { fs.copyFileSync(after('--cli-input-json').replace('file://', ''), process.env.LOG + '.request'); console.log(JSON.stringify({ Id: '${LOOK}' })); }
process.exitCode = (fake.exit ?? {})[command] ?? 0;`),
      { mode: 0o755 },
    );
    fs.writeFileSync(path.join(root, 'app.drawio'), drawio({ shapes: [{ id: 'f', type: 'function', label: 'Worker' }] }));
    expect((await run(['generate', '--yes'])).code).toBe(0);
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  const run = async (args: string[], answers: Answers = {}, answer?: boolean) => {
    const log = path.join(root, 'calls.log');
    fs.rmSync(log, { force: true });
    const asked: string[] = [];
    let out = '';
    let err = '';
    const code = await main(args, {
      out: (t) => (out += t),
      err: (t) => (err += t),
      isTTY: false,
      env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env['PATH']}`, LOG: log, FAKE: JSON.stringify({ changeSets: { [ARN]: described([harmless]) }, ...answers }) },
      cwd: root,
      ...(answer === undefined ? {} : { answer: async (q) => (asked.push(q), answer) }),
    });
    const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf-8').trim().split('\n') : [];
    return { code, out, err, calls, asked, executed: calls.some((c) => c.includes('execute-change-set ')) };
  };
  const on = (...changes: Change[]): Answers => ({ changeSets: { [ARN]: described(changes) } });

  test.each<[string, Answers]>([
    ['removes a nested stack', on(change('Remove', 'OrdersStack', 'AWS::CloudFormation::Stack'))],
    ['removes a file system', on(change('Remove', 'Files', 'AWS::EFS::FileSystem'))],
    ['may replace a table', on(change('Modify', 'Items', 'AWS::DynamoDB::Table', { Replacement: 'Conditional' }))],
    ['replaces a table', on(change('Modify', 'Items', 'AWS::DynamoDB::Table', { Replacement: 'True' }))],
    ['has an action nobody knows for a table', on(change('Dynamic', 'Items', 'AWS::DynamoDB::Table'))],
    ['generates a new value for a secret', on(change('Modify', 'Key', 'AWS::SecretsManager::Secret', { Replacement: 'False', Details: [{ Target: { Name: 'GenerateSecretString' } }] }))],
    ['is not JSON', { changeSets: { [ARN]: 'not json' } }],
    ['has no list of changes', { changeSets: { [ARN]: {} } }],
    ['is described only in part', { changeSets: { [ARN]: described([harmless], { NextToken: 'more' }) } }],
    ['cannot be described', { exit: { 'describe-change-set': 254 } }],
  ])('a change set that %s is never run without --allow-data-loss, whatever the answer', async (_name, answers) => {
    for (const [args, answer] of [[['--yes'], undefined], [['--yes'], true], [[], true]] as Array<[string[], boolean | undefined]>) {
      const r = await run(['deploy', '--stack-name', 'my-app', ...args], answers, answer);
      expect(r.code).toBe(2);
      expect(r.executed).toBe(false);
      expect(r.asked).toEqual([]);
      expect(r.err).toContain('--allow-data-loss');
    }
    for (const args of [['--yes', '--allow-data-loss'], ['--allow-data-loss', '--yes']]) expect(await run(['deploy', '--stack-name', 'my-app', ...args], answers)).toMatchObject({ code: 0, executed: true });
    // The flag alone still asks.
    expect(await run(['deploy', '--stack-name', 'my-app', '--allow-data-loss'], answers, false)).toMatchObject({ code: 2, executed: false, asked: ['Deploy anyway?'] });
  });

  test('a description of several megabytes is read, not taken for harmless', async () => {
    const r = await run(['deploy', '--yes'], { ...on(change('Remove', 'Jobs', 'AWS::SQS::Queue')), pad: 3_000_000 });
    expect(r).toMatchObject({ code: 2, executed: false });
    expect(r.out).toContain('! DELETE Jobs (AWS::SQS::Queue)');
    expect(await run(['deploy', '--yes'], { ...on(harmless), pad: 3_000_000 })).toMatchObject({ code: 0, executed: true });
  });

  describe('nested stacks that change', () => {
    const parent = described([change('Modify', 'OrdersStack', 'AWS::CloudFormation::Stack', { Replacement: 'False' })], { Parameters: [{ ParameterKey: 'A', ParameterValue: 'b' }, { ParameterKey: 'Secret', ParameterValue: '****' }], Capabilities: ['CAPABILITY_AUTO_EXPAND'] });
    const look = described([change('Modify', 'OrdersStack', 'AWS::CloudFormation::Stack', { Replacement: 'False', ChangeSetId: CHILD })]);
    const nested = (child: unknown): Answers => ({ changeSets: { [ARN]: parent, [LOOK]: look, [CHILD]: child } });

    test('are looked into with a second change set, which is deleted and not executed', async () => {
      const r = await run(['deploy', '--yes'], nested(described([change('Remove', 'Table', 'AWS::DynamoDB::Table')])));
      expect(r).toMatchObject({ code: 2, executed: false });
      expect(r.out).toContain('! DELETE OrdersStack/Table (AWS::DynamoDB::Table)');
      expect(r.calls.some((c) => c.startsWith(`delete-change-set`) || c.includes(`delete-change-set --change-set-name ${LOOK}`))).toBe(true);
      expect(JSON.parse(fs.readFileSync(path.join(root, 'calls.log.request'), 'utf-8'))).toMatchObject({ StackName: STACK, IncludeNestedStacks: true, Parameters: [{ ParameterKey: 'A', ParameterValue: 'b' }, { ParameterKey: 'Secret', UsePreviousValue: true }], Capabilities: ['CAPABILITY_AUTO_EXPAND'] });
    });

    test('are deployed when nothing in them loses data', async () => {
      const r = await run(['deploy', '--yes'], nested(described([], { Status: 'FAILED', StatusReason: "The submitted information didn't contain changes." })));
      expect(r).toMatchObject({ code: 0, executed: true });
      expect(r.calls.find((c) => c.includes('execute-change-set '))).toContain(ARN);
    });

    test.each<[string, Answers]>([
      ['no second change set can be made', { ...nested(described([])), exit: { 'create-change-set': 1 } }],
      ['its own change set failed', nested(described([], { Status: 'FAILED', StatusReason: 'AccessDenied' }))],
      ['the second one does not say either', { changeSets: { [ARN]: parent, [LOOK]: parent } }],
    ])('stop the deployment when %s', async (name, answers) => {
      // A failed create-change-set prints nothing.
      if (name.startsWith('no second')) fs.writeFileSync(path.join(bin, 'aws'), fs.readFileSync(path.join(bin, 'aws'), 'utf-8').replace("console.log(JSON.stringify({ Id:", "void (JSON.stringify({ Id:"));
      const r = await run(['deploy', '--yes'], answers, true);
      expect(r).toMatchObject({ code: 2, executed: false });
      expect(r.out).toContain('could not be checked');
    });
  });

  test('waits for the right stack in the right way, in the region of the change set', async () => {
    const update = await run(['deploy', '--yes', '--', '--profile', 'work']);
    expect(update.calls.slice(-2)).toEqual([`aws execute-change-set --change-set-name ${ARN} --region us-west-2 --profile work`, `aws wait stack-update-complete --stack-name ${STACK} --region us-west-2 --profile work`]);
    expect(update).toMatchObject({ code: 0 });
    expect(update.out).toContain('Deployed.');
    const create = await run(['deploy', '--yes'], { status: 'REVIEW_IN_PROGRESS' });
    expect(create.calls.at(-1)).toBe(`aws wait stack-create-complete --stack-name ${STACK} --region us-west-2`);
  });

  test.each([['wait', 'did not succeed'], ['execute-change-set', 'could not be executed']])('fails when %s fails', async (command, message) => {
    const r = await run(['deploy', '--yes'], { exit: { [command]: 255 } });
    expect(r.code).toBe(1);
    expect(r.out).not.toContain('Deployed.');
    expect(r.err).toContain(message);
  });

  test('passes what a first deployment needs, unless it is set already', async () => {
    const sam = async (...extra: string[]) => (await run(['deploy', '--stack-name', 'my-app', '--yes', ...extra])).calls.find((c) => c.startsWith('sam deploy'));
    expect(await sam()).toBe('sam deploy --no-execute-changeset --no-fail-on-empty-changeset --stack-name my-app --resolve-s3 --capabilities CAPABILITY_IAM');
    expect(await sam('--', '--s3-bucket', 'mine', '--capabilities=CAPABILITY_NAMED_IAM')).toBe('sam deploy --no-execute-changeset --no-fail-on-empty-changeset --stack-name my-app --s3-bucket mine --capabilities=CAPABILITY_NAMED_IAM');
    fs.writeFileSync(path.join(root, 'samconfig.toml'), 'version = 0.1\n[default.deploy.parameters]\ns3_bucket = "mine" # comment\nprofile = "work"\n');
    const r = await run(['deploy', '--yes']);
    expect(r.calls.find((c) => c.startsWith('sam deploy'))).toBe('sam deploy --no-execute-changeset --no-fail-on-empty-changeset --capabilities CAPABILITY_IAM');
    expect(r.calls.at(-1)).toContain('--profile work');
  });

  test('arguments that would skip the check are refused', async () => {
    for (const extra of ['--execute-changeset', '--guided', '--allow-data-loss']) expect(await run(['deploy', '--yes', '--', extra])).toMatchObject({ code: 1, calls: [] });
  });
});

describe('reading a change set', () => {
  const stateful = statefulTypes(defaultCatalog());
  const risks = (...changes: Change[]) => readChangeSet(JSON.stringify(described(changes)), stateful).risks;

  test('the logs of a removed service go with it, other logs do not', () => {
    expect(risks(change('Remove', 'WebService', 'AWS::ECS::Service'), change('Remove', 'WebLogGroup', 'AWS::Logs::LogGroup'))).toEqual([]);
    expect(risks(change('Remove', 'AuditLogGroup', 'AWS::Logs::LogGroup'))).toEqual(['DELETE AuditLogGroup (AWS::Logs::LogGroup)']);
  });

  test('additions and changes in place are no risk', () => {
    expect(risks(change('Add', 'Items', 'AWS::DynamoDB::Table'), change('Modify', 'Jobs', 'AWS::SQS::Queue', { Replacement: 'False' }), change('Remove', 'Old', 'AWS::Lambda::Function'))).toEqual([]);
  });

  test('a template too long to send makes no request', () => {
    expect(nestedChangeSetRequest({ StackId: STACK }, 'x'.repeat(51_201), 'look')).toBeUndefined();
  });
});

describe('sam options', () => {
  test('samconfig is read as TOML and YAML, for the environment asked for', () => {
    const toml = "[default.global.parameters]\nstack_name = \"a\"\n[default.deploy.parameters]\nresolve_s3 = true\ncapabilities = 'CAPABILITY_IAM'\n[prod.deploy.parameters]\nstack_name = \"p\"\n";
    expect(samDeploySettings('samconfig.toml', toml)).toEqual({ stack_name: 'a', resolve_s3: 'true', capabilities: 'CAPABILITY_IAM' });
    expect(samDeploySettings('samconfig.toml', toml, 'prod')).toEqual({ stack_name: 'p' });
    expect(samDeploySettings('samconfig.yaml', 'default:\n  deploy:\n    parameters:\n      s3_bucket: b\n')).toEqual({ s3_bucket: 'b' });
  });

  test('nested stacks need one more capability', () => {
    expect(defaultDeployOptions([], {}, true)).toEqual(['--resolve-s3', '--capabilities', 'CAPABILITY_IAM', 'CAPABILITY_AUTO_EXPAND']);
    expect(optionValue(['--profile', 'a', '--profile=b'], '--profile')).toBe('b');
  });
});

describe('starting programs on Windows (not run there: the rules of cmd.exe are modelled here)', () => {
  /** One pass of cmd.exe over a line: a caret makes the next character ordinary, except inside quotes. */
  const cmdPass = (line: string) => {
    let out = '';
    let quoted = false;
    for (let i = 0; i < line.length; i++) {
      if (line[i] === '^' && !quoted) out += line[++i] ?? '';
      else {
        if (!quoted && /[&|<>()%!]/.test(line[i])) throw new Error(`cmd.exe would act on ${line[i]} in ${line}`);
        if (line[i] === '"') quoted = !quoted;
        out += line[i];
      }
    }
    return out;
  };
  /** How a program splits its command line into arguments. */
  const split = (line: string) => {
    const args: string[] = [];
    let current: string | undefined;
    let quoted = false;
    for (let i = 0; i < line.length; ) {
      const slashes = /^\\*/.exec(line.slice(i))![0].length;
      i += slashes;
      if (line[i] === '"') {
        current = (current ?? '') + '\\'.repeat(Math.floor(slashes / 2));
        if (slashes % 2) current += '"';
        else quoted = !quoted;
        i++;
        continue;
      }
      if (slashes) current = (current ?? '') + '\\'.repeat(slashes);
      if (i >= line.length) break;
      if (line[i] === ' ' && !quoted) {
        if (current !== undefined) args.push(current);
        current = undefined;
      } else current = (current ?? '') + line[i];
      i++;
    }
    if (current !== undefined) args.push(current);
    return args;
  };

  test.each(['plain', 'C:\\My Projects\\app\\', 'a&b', 'Key="a b"', '%PATH%', 'x|y>z', 'back\\"slash', '^caret^', '(1)!', '', '\\\\server\\share dir\\'])('%j reaches a batch file unchanged', (arg) => {
    expect(split(cmdPass(cmdPass([quoteForBatch(arg), quoteForBatch('next')].join(' '))))).toEqual([arg, 'next']);
  });

  test('a batch file goes through cmd.exe, a program is started directly', () => {
    const env = { Path: 'C:\\tools;C:\\Program Files\\SAM', PATHEXT: '.EXE;.CMD', ComSpec: 'C:\\cmd.exe' };
    const files = ['C:\\Program Files\\SAM\\sam.cmd', 'C:\\tools\\aws.exe'];
    const exists = (f: string) => files.includes(f);
    expect(findOnWindows('nothing', env, exists)).toBeUndefined();
    expect(invocation('aws', ['a&b'], env, 'win32', exists)).toEqual({ file: 'C:\\tools\\aws.exe', args: ['a&b'], verbatim: false });
    const sam = invocation('sam', ['build'], env, 'win32', exists)!;
    expect(sam).toMatchObject({ file: 'C:\\cmd.exe', verbatim: true });
    expect(sam.args).toEqual(['/d', '/s', '/c', '"C:\\Program^ Files\\SAM\\sam.cmd ^^^"build^^^""']);
    expect(invocation('sam', ['a b'], {}, 'linux')).toEqual({ file: 'sam', args: ['a b'], verbatim: false });
    expect(() => quoteForBatch('a\nb')).toThrow(/line break/);
  });
});
