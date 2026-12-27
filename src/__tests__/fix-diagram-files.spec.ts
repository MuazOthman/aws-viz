import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { main } from '../cli/main.js';
import { defaultCatalog } from '../core/kinds/index.js';
import { AWSViz, Reader } from '../legacy.js';
import { createTools } from '../mcp/tools.js';
import { planProject } from '../node/project.js';
import { drawio } from '../testing.js';

const pair = (fn: string, topic: string) => drawio({ shapes: [{ id: 'f', type: 'function', label: fn }, { id: 't', type: 'topic', label: topic }], edges: [{ from: 'f', to: 't' }] });

let parent: string;
let root: string;
beforeEach(() => {
  parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-files-')));
  root = path.join(parent, 'project');
  fs.mkdirSync(root);
});
afterEach(() => fs.rmSync(parent, { recursive: true, force: true }));

const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), text);
};
const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf-8');
const exists = (file: string) => fs.existsSync(path.join(root, file));
async function cli(...args: string[]) {
  let out = '';
  const code = await main(args, { out: (t) => (out += t), err: (t) => (out += t), isTTY: false, env: {}, cwd: root });
  return { code, out };
}

describe('updateWorkspace with several diagrams', () => {
  const update = (file: string, viz = new AWSViz()) => viz.updateWorkspace(path.join(root, file), root);

  test('calls add up, and the callback gets the diagram of the call', () => {
    write('a.drawio', pair('Ingest', 'Alerts'));
    write('b.drawio', pair('Report', 'Reports'));
    const seen: string[][] = [];
    const viz = new AWSViz({ afterAppCompiled: (_s, app) => seen.push(app.components.map((c) => c.name)) });
    update('a.drawio', viz);
    update('b.drawio', viz);
    update('a.drawio', viz);
    for (const name of ['Ingest', 'Alerts', 'Report', 'Reports']) expect(read('template.yaml')).toContain(`  ${name}:`);
    expect(exists('src/generated/Ingest.ts')).toBe(true);
    expect(seen).toEqual([['Alerts', 'Ingest'], ['Report', 'Reports'], ['Alerts', 'Ingest']]);
    expect(viz.listFilesToBeUpdated(path.join(root, 'b.drawio'), root)).toEqual([]);
  });

  test('a diagram that was deleted no longer counts', () => {
    write('a.drawio', pair('Ingest', 'Alerts'));
    write('b.drawio', pair('Report', 'Reports'));
    update('a.drawio');
    update('b.drawio');
    fs.rmSync(path.join(root, 'a.drawio'));
    update('b.drawio');
    expect(read('template.yaml')).not.toContain('Ingest:');
  });

  test('a problem in the other diagram names its file', () => {
    write('a.drawio', pair('Ingest', 'Alerts'));
    write('b.drawio', pair('Report', 'Reports'));
    update('a.drawio');
    write('a.drawio', pair('', 'Alerts'));
    expect(() => update('b.drawio')).toThrow(/AVZ202.*\(in a\.drawio\)/);
  });

  test('diagrams may be outside the workspace', () => {
    write('../a.drawio', pair('Ingest', 'Alerts'));
    write('../b.drawio', pair('Report', 'Reports'));
    update('../a.drawio');
    update('../b.drawio');
    for (const name of ['Ingest', 'Alerts', 'Report', 'Reports']) expect(read('template.yaml')).toContain(`  ${name}:`);
    expect(new AWSViz().listFilesToBeUpdated(path.join(parent, 'a.drawio'), root)).toEqual([]);
    expect(fs.readdirSync(parent).sort()).toEqual(['a.drawio', 'b.drawio', 'project']);
  });
});

describe('Diagram.Reader', () => {
  test('finds a component by its label, as 0.0.x did, or by its name in the template', () => {
    write('a.drawio', pair('Get Items', 'Alerts'));
    const app = new Reader().read(path.join(root, 'a.drawio'));
    expect(app.getComponentByName('Get Items')).toBeDefined();
    expect(app.getComponentByName('Get Items')).toBe(app.getComponentByName('GetItems'));
    expect(app.getComponentByName('Nope')).toBeUndefined();
  });

  test.each([['text', 'hello'], ['HTML', '<html><body>hi</body></html>']])('refuses a file of %s with a clear message', (_what, text) => {
    write('notes.txt', text);
    expect(() => new Reader().read(path.join(root, 'notes.txt'))).toThrow(/AVZ101 'notes\.txt'/);
  });
});

describe('naming only some of the diagrams', () => {
  beforeEach(async () => {
    write('a.drawio', pair('Ingest', 'Alerts'));
    write('b.drawio', pair('Report', 'Reports'));
    expect((await cli('generate', '--yes')).code).toBe(0);
  });

  test('stops instead of removing what the others hold', async () => {
    const before = read('template.yaml');
    const r = await cli('generate', 'a.drawio', '--yes');
    expect(r.code).toBe(1);
    expect(r.out).toContain('AVZ230');
    expect(r.out).toContain('b.drawio');
    expect(read('template.yaml')).toBe(before);
    expect((await cli('generate', '--check', 'b.drawio', './a.drawio')).code).toBe(0);
    expect((await cli('validate', 'a.drawio')).code).toBe(0);
  });

  test('can be confirmed by name', async () => {
    expect((await cli('generate', 'a.drawio', '--yes', '--allow-remove', 'Report')).code).toBe(1);
    expect((await cli('generate', 'a.drawio', '--yes', '--allow-remove', 'Report', '--allow-remove', 'Reports')).code).toBe(0);
    expect(read('template.yaml')).not.toContain('Report');
  });

  test('a deleted or renamed diagram is not asked about', async () => {
    fs.renameSync(path.join(root, 'b.drawio'), path.join(root, 'c.drawio'));
    expect((await cli('generate', '--yes')).code).toBe(0);
    expect(read('template.yaml')).toContain('Report:');
    fs.rmSync(path.join(root, 'c.drawio'));
    expect((await cli('generate', '--yes')).code).toBe(0);
    expect(read('template.yaml')).not.toContain('Report:');
  });

  test('an arrow between shapes that both diagrams have is not dropped either', async () => {
    write('b.drawio', pair('Ingest', 'Alerts'));
    write('a.drawio', drawio({ shapes: [{ id: 'f', type: 'function', label: 'Ingest' }, { id: 't', type: 'topic', label: 'Alerts' }] }));
    expect((await cli('generate', '--yes')).code).toBe(0);
    const r = await cli('watch', 'a.drawio', '--write', '--once');
    expect(r.out).toContain('AVZ230');
    expect(read('template.yaml')).toContain('sns:Publish');
  });
});

describe('one diagram, several spellings', () => {
  beforeEach(async () => {
    write('app.drawio', pair('Worker', 'Alerts'));
    expect((await cli('generate', '--yes')).code).toBe(0);
  });
  const spellings = () => ['./app.drawio', 'docs/../app.drawio', './/app.drawio', path.join(root, 'app.drawio')];

  test('nothing is out of date, and a relabelled shape stays the same resource', async () => {
    for (const s of spellings()) expect((await cli('generate', '--check', s)).out).toContain('up to date');
    write('app.drawio', pair('Order worker', 'Alerts'));
    for (const s of spellings()) expect(planProject({ root, diagrams: [s] }).changeSet.resources.map((r) => r.op)).toEqual(['relabel']);
    const tool = createTools().find((t) => t.name === 'plan')!;
    const plan = JSON.parse(tool.run({ path: './app.drawio' }, { cwd: root, readOnly: true, catalog: defaultCatalog() }).text[1]) as { changeSet: { resources: Array<{ op: string }> } };
    expect(plan.changeSet.resources.map((r) => r.op)).toEqual(['relabel']);
  });

  test('naming it twice reads it once', () => {
    const p = planProject({ root, diagrams: ['app.drawio', ...spellings()] });
    expect(p.model.stats).toMatchObject({ files: 1, shapes: 2, arrows: 1 });
    expect(p.changeSet.files).toEqual([]);
  });

  test('a lock file from before, with the other spelling, still matches', () => {
    write('aws-viz.lock.json', read('aws-viz.lock.json').replaceAll('"app.drawio"', '"./app.drawio"'));
    write('app.drawio', pair('Order worker', 'Alerts'));
    expect(planProject({ root }).changeSet.resources.map((r) => r.op)).toEqual(['relabel']);
  });

  test('a path that leads out is still refused', () => {
    write('../other.drawio', pair('A', 'B'));
    for (const file of ['../other.drawio', 'docs/../../other.drawio', path.join(parent, 'other.drawio')]) expect(() => planProject({ root, diagrams: [file] })).toThrow(/AVZ409/);
  });
});

describe('--strict', () => {
  beforeEach(() => write('app.drawio', pair('Worker', 'Alerts')));

  test.each([
    ['AVZ411', { tarrget: 'cdk' }],
    ['AVZ412', { plugins: ['some-plugin'] }],
  ])('counts the warning %s about the config', async (code, config) => {
    write('aws-viz.config.json', JSON.stringify({ version: 1, ...config }));
    expect((await cli('validate')).code).toBe(0);
    expect((await cli('generate', '--yes')).code).toBe(0);
    for (const args of [['validate', '--strict'], ['plan', '--strict'], ['generate', '--check', '--strict']]) {
      const r = await cli(...args);
      expect(r.code).toBe(1);
      expect(r.out).toContain(code);
    }
  });

  test('counts the warning about AWS SDK v2, which a rule can turn off', async () => {
    write('template.yaml', 'Resources:\n  Worker:\n    Type: AWS::Serverless::Function\n');
    write('src/handlers/Worker/Worker.ts', "import { SNS } from 'aws-sdk';\n");
    expect((await cli('plan')).code).toBe(0);
    const strict = await cli('plan', '--strict');
    expect(strict.code).toBe(1);
    expect(strict.out).toContain('AVZ410');
    write('aws-viz.config.json', JSON.stringify({ version: 1, rules: { AVZ410: 'off' } }));
    expect((await cli('plan', '--strict')).out).not.toContain('AVZ410');
  });
});
