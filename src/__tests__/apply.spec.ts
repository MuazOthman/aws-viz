import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { drawio } from '../testing.js';
import { applyPlan, ApplyError } from '../node/apply.js';
import { planProject, resolveInside } from '../node/project.js';
import { main } from '../cli/main.js';
import { AWSViz } from '../legacy.js';

const diagram = drawio({
  shapes: [{ id: 'f', type: 'function', label: 'Get Items' }, { id: 't', type: 'table', label: 'Items' }],
  edges: [{ from: 'f', to: 't', label: 'read' }],
});

let root: string;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-test-')));
  fs.writeFileSync(path.join(root, 'app.drawio'), diagram);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const listFiles = (dir: string, base = dir): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? listFiles(path.join(dir, e.name), base) : [path.relative(base, path.join(dir, e.name)).split(path.sep).join('/')])).sort();

async function cli(args: string[], answer?: boolean) {
  let out = '';
  let err = '';
  const code = await main(args, { out: (t) => (out += t), err: (t) => (err += t), isTTY: false, env: {}, cwd: root, ...(answer === undefined ? {} : { answer: async () => answer }) });
  return { code, out, err };
}

describe('safe apply (F-17)', () => {
  test('writes the plan, and leaves no temporary files', () => {
    const plan = planProject({ root });
    applyPlan(root, plan);
    const files = listFiles(root);
    expect(files).toEqual(expect.arrayContaining(['template.yaml', 'aws-viz.lock.json', 'src/handlers/GetItems/GetItems.ts', 'src/generated/GetItems.ts', 'package.json']));
    expect(files.filter((f) => /\.aws-viz-|\.tmp$|\.bak$/.test(f))).toEqual([]);
    expect(planProject({ root }).changeSet.files).toEqual([]);
  });

  // Windows has no executable bit.
  (process.platform === 'win32' ? test.skip : test)('a new script can be run, and an edited file keeps its mode', () => {
    fs.writeFileSync(path.join(root, 'aws-viz.config.json'), JSON.stringify({ version: 1, target: 'terraform' }));
    applyPlan(root, planProject({ root }));
    const mode = (file: string) => fs.statSync(path.join(root, file)).mode & 0o777;
    expect(mode('infra/build.sh') & 0o100).toBe(0o100);
    expect(mode('infra/main.tf') & 0o111).toBe(0);
    fs.writeFileSync(path.join(root, 'app.drawio'), diagram.replace('read', 'write'));
    const plan = planProject({ root });
    expect(Object.keys(plan.writes)).toContain('infra/generated/iam.tf');
    fs.chmodSync(path.join(root, 'infra/generated/iam.tf'), 0o640);
    applyPlan(root, plan);
    expect(mode('infra/generated/iam.tf')).toBe(0o640);
  });

  test('refuses if a file changed since the plan', () => {
    const plan = planProject({ root });
    fs.writeFileSync(path.join(root, 'template.yaml'), 'Resources: {}\n');
    expect(() => applyPlan(root, plan)).toThrow(/changed since the plan/);
    expect(listFiles(root)).toEqual(['app.drawio', 'template.yaml']);
  });

  test('refuses a blocked plan', () => {
    fs.writeFileSync(path.join(root, 'app.drawio'), drawio({ shapes: [{ id: 'f', type: 'function', label: '' }] }));
    const plan = planProject({ root });
    expect(plan.blocked).toBe(true);
    expect(() => applyPlan(root, plan)).toThrow(ApplyError);
    expect(listFiles(root)).toEqual(['app.drawio']);
  });

  test('restores everything if one step fails', () => {
    applyPlan(root, planProject({ root }));
    const before = Object.fromEntries(listFiles(root).map((f) => [f, fs.readFileSync(path.join(root, f), 'utf-8')]));
    fs.writeFileSync(path.join(root, 'app.drawio'), drawio({ shapes: [{ id: 'f', type: 'function', label: 'Get Items' }, { id: 't', type: 'table', label: 'Items' }, { id: 'q', type: 'queue', label: 'Jobs' }], edges: [{ from: 'f', to: 't', label: 'read' }, { from: 'f', to: 'q' }] }));
    before['app.drawio'] = fs.readFileSync(path.join(root, 'app.drawio'), 'utf-8');
    const plan = planProject({ root });
    expect(Object.keys(plan.writes).length).toBeGreaterThan(2);
    // Make the last write fail: a path whose parent is a file.
    plan.writes['zzz/blocked.txt'] = 'x';
    fs.writeFileSync(path.join(root, 'zzz'), 'a file, not a folder');
    before['zzz'] = 'a file, not a folder';
    expect(() => applyPlan(root, plan)).toThrow();
    const after = Object.fromEntries(listFiles(root).map((f) => [f, fs.readFileSync(path.join(root, f), 'utf-8')]));
    expect(after).toEqual(before);
  });

  test('never writes outside the project folder', () => {
    expect(() => resolveInside(root, '../outside.txt')).toThrow(/outside/);
    expect(() => resolveInside(root, '/etc/passwd')).toThrow(/outside/);
    expect(() => resolveInside(root, 'a/../../b')).toThrow(/outside/);
    const plan = planProject({ root });
    plan.writes['../escaped.txt'] = 'x';
    expect(() => applyPlan(root, plan)).toThrow(/outside/);
    expect(fs.existsSync(path.join(root, '..', 'escaped.txt'))).toBe(false);
    expect(listFiles(root)).toEqual(['app.drawio']);
  });

  test('never writes through a symbolic link that leaves the project', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-outside-'));
    try {
      fs.symlinkSync(outside, path.join(root, 'src'), 'dir');
      const plan = planProject({ root });
      expect(() => applyPlan(root, plan)).toThrow(/outside/);
      expect(fs.readdirSync(outside)).toEqual([]);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe('command line (F-20 to F-22)', () => {
  test('validate, plan, generate --check and generate --yes use the documented exit codes', async () => {
    expect((await cli(['validate'])).code).toBe(0);
    const plan = await cli(['plan']);
    expect(plan.code).toBe(0);
    expect(plan.out).toContain('+ GetItems');
    expect(plan.out).toContain('dynamodb:GetItem');
    expect(listFiles(root)).toEqual(['app.drawio']);
    expect((await cli(['generate', '--check'])).code).toBe(2);
    const refused = await cli(['generate']);
    expect(refused.code).toBe(2);
    expect(refused.err).toContain('--yes');
    expect((await cli(['generate', '--yes'])).code).toBe(0);
    expect((await cli(['generate', '--check'])).code).toBe(0);
    expect((await cli(['generate', '--yes'])).out).toContain('up to date');
  });

  test('errors in the diagram exit with 1 and conflicts with 3', async () => {
    await cli(['generate', '--yes']);
    fs.writeFileSync(path.join(root, 'app.drawio'), drawio({ shapes: [{ id: 'f', type: 'function', label: 'Get Items', props: { memory: '512' } }, { id: 't', type: 'table', label: 'Items' }], edges: [{ from: 'f', to: 't', label: 'read' }] }));
    await cli(['generate', '--yes']);
    const template = path.join(root, 'template.yaml');
    fs.writeFileSync(template, fs.readFileSync(template, 'utf-8').replace('MemorySize: 512', 'MemorySize: 600'));
    fs.writeFileSync(path.join(root, 'app.drawio'), fs.readFileSync(path.join(root, 'app.drawio'), 'utf-8').replace('memory="512"', 'memory="1024"'));
    const conflict = await cli(['plan']);
    expect(conflict.code).toBe(3);
    expect(conflict.out).toContain('--keep-mine /Resources/GetItems/Properties/MemorySize');
    expect((await cli(['generate', '--yes', '--accept-diagram', '/Resources/GetItems/Properties/MemorySize'])).code).toBe(0);
    expect(fs.readFileSync(template, 'utf-8')).toContain('MemorySize: 1024');
    fs.writeFileSync(path.join(root, 'app.drawio'), drawio({ shapes: [{ id: 'f', type: 'function', label: '' }] }));
    expect((await cli(['validate'])).code).toBe(1);
    expect((await cli(['plan', '--json'])).code).toBe(1);
  });

  test('plan --json prints the change set', async () => {
    const { out } = await cli(['plan', '--json']);
    const cs = JSON.parse(out);
    expect(cs.resources.map((r: { logicalId: string }) => r.logicalId)).toEqual(['GetItems', 'Items']);
    expect(cs.inputHash).toMatch(/^[0-9a-f]{64}$/);
  });

  test('init creates a starter project that validates, and never replaces files', async () => {
    fs.rmSync(path.join(root, 'app.drawio'));
    expect((await cli(['init', '--yes'])).code).toBe(0);
    expect(listFiles(root)).toEqual(expect.arrayContaining(['architecture.drawio', 'aws-viz.config.json', 'template.yaml', 'tsconfig.json', '.gitignore']));
    const config = fs.readFileSync(path.join(root, 'aws-viz.config.json'), 'utf-8');
    expect((await cli(['init', '--yes'])).code).toBe(0);
    expect(fs.readFileSync(path.join(root, 'aws-viz.config.json'), 'utf-8')).toBe(config);
    expect((await cli(['generate', '--check'])).code).toBe(0);
  });

  test('rename changes the deployed name, moves the handler and asks about stateful resources', async () => {
    await cli(['generate', '--yes']);
    fs.appendFileSync(path.join(root, 'src/handlers/GetItems/GetItems.ts'), '// mine\n');
    const r = await cli(['rename', 'Get Items', 'Fetch Items', '--yes']);
    expect(r.code).toBe(0);
    const template = fs.readFileSync(path.join(root, 'template.yaml'), 'utf-8');
    expect(template).toContain('FetchItems:');
    expect(template).not.toContain('GetItems');
    const handler = fs.readFileSync(path.join(root, 'src/handlers/FetchItems/FetchItems.ts'), 'utf-8');
    expect(handler).toContain('// mine');
    expect(handler).toContain("generated/FetchItems'");
    expect(fs.existsSync(path.join(root, 'src/handlers/GetItems'))).toBe(false);
    expect((await cli(['generate', '--check'])).code).toBe(0);
    const table = await cli(['rename', 'Items', 'Products', '--yes']);
    expect(table.out).toContain('Move the data yourself');
    expect(fs.readFileSync(path.join(root, 'template.yaml'), 'utf-8')).toContain('Products:');
  });

  test('watch --write never removes resources', async () => {
    await cli(['generate', '--yes']);
    fs.writeFileSync(path.join(root, 'app.drawio'), drawio({ shapes: [{ id: 'f', type: 'function', label: 'Get Items' }] }));
    const w = await cli(['watch', '--write', '--once']);
    expect(w.code).toBe(0);
    expect(fs.readFileSync(path.join(root, 'template.yaml'), 'utf-8')).toMatch(/^  Items:/m);
    expect((await cli(['plan'])).code).toBe(1); // The removal still needs --allow-remove.
    expect((await cli(['generate', '--yes', '--allow-remove', 'Items'])).code).toBe(0);
    expect(fs.readFileSync(path.join(root, 'template.yaml'), 'utf-8')).not.toMatch(/^  Items:/m);
  });

  test('config upgrade rewrites a 0.0.x config', async () => {
    fs.writeFileSync(path.join(root, 'aws-viz.config.json'), JSON.stringify({ readerOptions: { runtimeColorMapping: { '76608A': 'nodejs22.x' } }, codeGeneratorOptions: { isCorsDisabled: true, defaultRuntime: 'nodejs22.x', ignoreBusNamePattern: '^shared' } }));
    expect((await cli(['plan'])).out).toContain('GetItems');
    expect((await cli(['config', 'upgrade'])).code).toBe(0);
    const upgraded = JSON.parse(fs.readFileSync(path.join(root, 'aws-viz.config.json'), 'utf-8'));
    expect(upgraded).toMatchObject({ version: 1, cors: false, defaults: { 'aws.lambda.function': { runtime: 'nodejs22.x' } }, legacy: { runtimeColorMapping: { '76608A': 'nodejs22.x' }, ignoreBusNamePattern: '^shared' } });
    expect((await cli(['config', 'upgrade'])).out).toContain('already');
  });

  test('unknown commands and flags explain themselves', async () => {
    expect((await cli(['nope'])).code).toBe(1);
    expect((await cli(['plan', '--nope'])).err).toContain('Usage: aws-viz plan');
    expect((await cli(['help'])).out).toContain('generate');
    expect((await cli(['plan', '--help'])).out).toContain('--allow-remove');
  });
});

describe('the 0.0.x API (F-24)', () => {
  test('listFilesToBeUpdated and updateWorkspace keep their signatures and run the new engine', () => {
    const seen: string[] = [];
    const viz = new AWSViz({ readerOptions: { runtimeColorMapping: {} }, afterAppCompiled: (scenario, app) => seen.push(`${scenario}:${app.components.map((c) => `${c.name}:${c.type}`).join(',')}`) });
    const file = path.join(root, 'app.drawio');
    const files = viz.listFilesToBeUpdated(file, root);
    expect(files[0]).toBe('template.yaml');
    expect(files).toContain('src/handlers/GetItems/GetItems.ts');
    expect(listFiles(root)).toEqual(['app.drawio']);
    viz.updateWorkspace(file, root);
    for (const f of files) expect(fs.existsSync(path.join(root, f))).toBe(true);
    expect(new AWSViz().listFilesToBeUpdated(file, root)).toEqual([]);
    expect(seen).toEqual(['listFilesToBeUpdated:GetItems:Function,Items:Table', 'updateWorkspace:GetItems:Function,Items:Table']);
  });

  test('without a lock file the first run adopts the project and removes nothing', () => {
    fs.writeFileSync(path.join(root, 'template.yaml'), "Resources:\n  Stale:\n    Type: 'AWS::Serverless::Function'\n    Properties:\n      CodeUri: build/Stale\n      Handler: Stale.Handler\n");
    new AWSViz().updateWorkspace(path.join(root, 'app.drawio'), root);
    const template = fs.readFileSync(path.join(root, 'template.yaml'), 'utf-8');
    expect(template).toContain('Stale:');
    expect(template).toContain('GetItems:');
  });

  test('problems are thrown as an error with the messages', () => {
    fs.writeFileSync(path.join(root, 'app.drawio'), drawio({ shapes: [{ id: 'f', type: 'function', label: '' }] }));
    expect(() => new AWSViz().updateWorkspace(path.join(root, 'app.drawio'), root)).toThrow(/AVZ202/);
  });
});
