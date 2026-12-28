import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PassThrough } from 'stream';
import * as zlib from 'zlib';
import { askYesNo, main } from '../cli/main.js';
import { watchFiles } from '../cli/watch.js';
import { applyDiagramEdits } from '../core/diagram-edit.js';
import { embedDrawioInPng, extractDrawioFromPng } from '../core/parser/drawio.js';
import { planProject } from '../node/project.js';
import { drawio, memoryProject } from '../testing.js';

const REPO = path.resolve(import.meta.dirname, '../..');
let root: string;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-fix-')));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const file = (name: string) => path.join(root, name);
const read = (name: string) => fs.readFileSync(file(name), 'utf-8');
const write = (name: string, text: string | Uint8Array) => {
  fs.mkdirSync(path.dirname(file(name)), { recursive: true });
  fs.writeFileSync(file(name), text);
};
async function cli(args: string[], answer?: () => boolean) {
  let out = '';
  let err = '';
  const code = await main(args, { out: (t) => (out += t), err: (t) => (err += t), isTTY: false, env: {}, cwd: root, ...(answer ? { answer: async () => answer() } : {}) });
  return { code, out, err };
}
const queueToFunction = drawio({ shapes: [{ id: 'q', type: 'queue', label: 'Jobs' }, { id: 'f', type: 'function', label: 'Worker', props: { memory: '512' } }], edges: [{ from: 'q', to: 'f' }] });
const topicOnly = drawio({ shapes: [{ id: 't', type: 'topic', label: 'Placed' }] });

describe('init', () => {
  test('lists every diagram of the folder, so none of their resources are removed', async () => {
    write('billing.drawio', queueToFunction);
    write('orders.drawio', topicOnly);
    expect((await cli(['generate', '--yes'])).code).toBe(0);
    const before = read('template.yaml');
    const r = await cli(['init', '--yes']);
    expect(r.code).toBe(0);
    expect(r.out).not.toContain('removed');
    expect(JSON.parse(read('aws-viz.config.json')).diagrams).toEqual(['billing.drawio', 'orders.drawio']);
    expect(read('template.yaml')).toBe(before);
  });

  test('says which diagrams an existing config leaves out', async () => {
    write('billing.drawio', queueToFunction);
    write('orders.drawio', topicOnly);
    write('aws-viz.config.json', JSON.stringify({ version: 1, diagrams: ['billing.drawio'] }));
    expect((await cli(['init', '--yes'])).out).toMatch(/Not used.*orders\.drawio/);
  });

  test('writes nothing without a terminal and without --yes, or when the answer is no', async () => {
    const r = await cli(['init']);
    expect(r).toMatchObject({ code: 2, err: expect.stringContaining('--yes') });
    expect((await cli(['init'], () => false)).code).toBe(2);
    expect(fs.readdirSync(root)).toEqual([]);
    expect((await cli(['init'], () => true)).code).toBe(0);
    expect(fs.existsSync(file('template.yaml'))).toBe(true);
  });

  test('leaves no config behind when the diagram is not valid', async () => {
    write('app.drawio', '<mxfile><diagram');
    expect((await cli(['init', '--yes'])).code).toBe(1);
    expect(fs.readdirSync(root)).toEqual(['app.drawio']);
  });
});

describe('rename', () => {
  beforeEach(async () => {
    write('app.drawio', queueToFunction);
    expect((await cli(['generate', '--yes'])).code).toBe(0);
  });

  test.each(['src/handlers/Fetcher/Fetcher.ts', 'events/Fetcher.json'])('stops before writing when %s is already there', async (name) => {
    write(name, 'old');
    const before = read('app.drawio');
    const r = await cli(['rename', 'Worker', 'Fetcher', '--yes']);
    expect(r).toMatchObject({ code: 1, err: expect.stringContaining(name.startsWith('src') ? 'src/handlers/Fetcher' : name) });
    expect(read('app.drawio')).toBe(before);
    expect(read(name)).toBe('old');
    expect(fs.existsSync(file('src/handlers/Worker/Worker.ts'))).toBe(true);
  });

  test('updates imports in either kind of quotes, in subfolders too', async () => {
    write('src/handlers/Worker/Worker.ts', 'import { env } from "../../generated/Worker";\nimport x from \'./Worker.js\';\nimport y from "./WorkerPool";\n');
    write('src/handlers/Worker/lib/a.ts', 'import { env } from "../../../generated/Worker";\n');
    expect((await cli(['rename', 'Worker', 'Fetcher', '--yes'])).code).toBe(0);
    expect(read('src/handlers/Fetcher/Fetcher.ts')).toBe('import { env } from "../../generated/Fetcher";\nimport x from \'./Fetcher.js\';\nimport y from "./WorkerPool";\n');
    expect(read('src/handlers/Fetcher/lib/a.ts')).toContain('generated/Fetcher"');
  });

  test('keeps a diagram that was saved while the question was open', async () => {
    const saved = drawio({ shapes: [{ id: 'q', type: 'queue', label: 'Jobs' }, { id: 'f', type: 'function', label: 'Worker' }, { id: 'n', type: 'queue', label: 'New' }], edges: [{ from: 'q', to: 'f' }] });
    const r = await cli(['rename', 'Worker', 'Fetcher'], () => (write('app.drawio', saved), true));
    expect(r).toMatchObject({ code: 1, err: expect.stringContaining('changed since') });
    expect(read('app.drawio')).toBe(saved);
    expect(fs.existsSync(file('src/handlers/Worker'))).toBe(true);
    expect((await cli(['rename', 'Worker', 'Fetcher'], () => true)).code).toBe(0);
  });

  test('a Python starter test finds its event afterwards', async () => {
    fs.rmSync(root, { recursive: true });
    write('app.drawio', queueToFunction);
    write('aws-viz.config.json', JSON.stringify({ version: 1, handlers: { language: 'python' } }));
    await cli(['generate', '--yes']);
    expect(read('src/handlers/Worker/test_handler.py')).toContain('"Worker.json"');
    expect((await cli(['rename', 'Worker', 'Fetcher', '--yes'])).code).toBe(0);
    expect(read('src/handlers/Fetcher/test_handler.py')).toContain('"Fetcher.json"');
    expect(fs.existsSync(file('events/Fetcher.json'))).toBe(true);
  });
});

describe('plugins', () => {
  beforeEach(async () => {
    fs.cpSync(path.join(REPO, 'examples/plugin-java'), file('plugin'), { recursive: true, filter: (f) => !f.includes('node_modules') });
    write('aws-viz.config.json', JSON.stringify({ version: 1, plugins: ['./plugin/index.js'] }));
    write('app.drawio', drawio({ shapes: [{ id: 'f', type: 'function', label: 'Worker', props: { runtime: 'java21' } }, { id: 't', type: 'table', label: 'Orders' }], edges: [{ from: 'f', to: 't', label: 'read' }] }));
    expect((await cli(['generate', '--yes', '--plugins'])).code).toBe(0);
  });

  test('rename loads them, and without them stops instead of rewriting their functions', async () => {
    const before = read('template.yaml');
    const without = await cli(['rename', 'Orders', 'Purchases', '--yes']);
    expect(without).toMatchObject({ code: 1, err: expect.stringContaining('--plugins') });
    expect(read('template.yaml')).toBe(before);
    expect((await cli(['rename', 'Orders', 'Purchases', '--yes', '--plugins'])).code).toBe(0);
    expect(read('template.yaml')).toContain('Handler: app.Handler::handleRequest');
    expect((await cli(['generate', '--check', '--plugins'])).code).toBe(0);
  });

  test('deploy accepts them, and says so when they are off', async () => {
    const without = await cli(['deploy', '--yes']);
    expect(without).toMatchObject({ code: 2, err: expect.stringContaining('pass --plugins') });
    // With an empty PATH it gets as far as looking for sam.
    expect((await cli(['deploy', '--yes', '--plugins'])).err).toContain('SAM CLI was not found');
  });

  test('diff and history warn when they are off', async () => {
    const git = (...args: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: root });
    git('init', '-q');
    git('add', '-A');
    git('commit', '-qm', 'one');
    for (const args of [['diff', 'HEAD'], ['history']]) {
      expect((await cli(args)).err).toContain('AVZ412');
      expect(await cli([...args, '--plugins'])).toMatchObject({ code: 0, err: '' });
    }
  });
});

describe('questions', () => {
  test.each([['y\n', true], ['n\n', false], ['', false]])('the input %j means %s, also when it is closed without an answer', async (typed, expected) => {
    const input = new PassThrough();
    input.end(typed);
    expect(await askYesNo('Write?', input, new PassThrough())).toBe(expected);
  });

  test('Ctrl+C means no', async () => {
    const input = new PassThrough();
    const answer = askYesNo('Write?', input, Object.assign(new PassThrough(), { isTTY: true, columns: 80 }));
    input.write('\u0003');
    expect(await answer).toBe(false);
  });
});

describe('watch', () => {
  test('notices a diagram in a subfolder, also after the folder was replaced', async () => {
    write('diagrams/app.drawio', '1');
    let changes = 0;
    const until = async (n: number) => {
      for (let i = 0; i < 200 && changes < n; i++) await new Promise((r) => setTimeout(r, 25));
      expect(changes).toBeGreaterThanOrEqual(n);
    };
    const watching = watchFiles(root, () => ['diagrams/app.drawio'], () => {
      changes++;
      watching.refresh();
    });
    try {
      write('diagrams/other.txt', 'x');
      write('notes.txt', 'x');
      await new Promise((r) => setTimeout(r, 150));
      if (process.platform === 'linux') expect(changes).toBe(0);
      write('diagrams/app.drawio', '2');
      await until(1);
      // Many editors save by replacing the file.
      write('diagrams/app.drawio.tmp', '3');
      await new Promise((r) => setTimeout(r, 150));
      changes = 0;
      fs.renameSync(file('diagrams/app.drawio.tmp'), file('diagrams/app.drawio'));
      await until(1);
      if (process.platform !== 'linux') return;
      fs.rmSync(file('diagrams'), { recursive: true });
      await new Promise((r) => setTimeout(r, 150));
      fs.mkdirSync(file('diagrams'));
      await new Promise((r) => setTimeout(r, 150));
      changes = 0;
      write('diagrams/app.drawio', '4');
      await until(1);
    } finally {
      watching.close();
    }
  });

  test('--write keeps a topic that is newly marked external, says so, and lets a later run remove it', async () => {
    write('app.drawio', drawio({ shapes: [{ id: 'f', type: 'function', label: 'Worker' }, { id: 't', type: 'topic', label: 'Placed' }], edges: [{ from: 'f', to: 't' }] }));
    await cli(['generate', '--yes']);
    write('app.drawio', drawio({ shapes: [{ id: 'f', type: 'function', label: 'Worker' }, { id: 't', type: 'topic', label: 'Placed', props: { external: 'arn:aws:sns:eu-west-1:111122223333:placed' } }], edges: [{ from: 'f', to: 't' }] }));
    for (let i = 0; i < 2; i++) {
      const w = await cli(['watch', '--write', '--once']);
      expect(w.out).toMatch(/- Placed .*kept for now/);
      expect(read('template.yaml')).toMatch(/^ {2}Placed:/m);
      expect(read('template.yaml')).toContain('111122223333:placed');
    }
    const g = await cli(['generate', '--yes']);
    expect(g.out).toMatch(/- Placed .*removed from the template/);
    expect(read('template.yaml')).not.toMatch(/^ {2}Placed:/m);
    expect((await cli(['generate', '--check'])).code).toBe(0);
  });

  test('a run that never removes keeps what an arrow created, and a nested stack too', () => {
    const page = (arrow: boolean, props: Record<string, string> = {}) =>
      drawio({
        shapes: [
          { id: 's', type: 'box', label: 'Work', props: { 'aws-viz.kind': 'stack' }, x: 0, y: 0, width: 600, height: 400 },
          { id: 't', type: 'topic', label: 'Placed', parent: 's', props },
          { id: 'q', type: 'queue', label: 'Jobs', parent: 's' },
          { id: 'f', type: 'function', label: 'Worker', parent: 's' },
        ],
        edges: [...(arrow ? [{ id: 'a', from: 't', to: 'q' }] : []), { id: 'b', from: 'q', to: 'f' }],
      });
    const project = memoryProject({ 'app.drawio': page(true) });
    project.generate();
    const names = () => [...project.files['template.Work.yaml'].matchAll(/^ {2}(\w+):\n {4}Type: /gm)].map((m) => m[1]).sort();
    const before = names();
    expect(before.length).toBeGreaterThan(3);
    project.files['app.drawio'] = page(false);
    expect(project.generate({ noRemove: true }).blocked).toBe(false);
    expect(names()).toEqual(before);
    expect(project.generate({ noRemove: true }).changeSet.files).toEqual([]);
    expect(project.generate().blocked).toBe(false);
    expect(names().length).toBeLessThan(before.length);
    expect(project.plan().changeSet.files).toEqual([]);
  });
});

test('generate --json prints JSON and nothing else on standard output', async () => {
  write('app.drawio', queueToFunction);
  for (const args of [['--check'], ['--yes'], ['--yes'], ['--check'], []]) {
    const r = await cli(['generate', '--json', ...args]);
    expect(JSON.parse(r.out)).toHaveProperty('files');
  }
  expect((await cli(['generate', '--check', '--json'])).err).toContain('up to date');
});

describe('diagrams inside a picture', () => {
  const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const svg = `<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="10px" content="${escape(queueToFunction)}" viewBox="0 0 1 1"><rect/></svg>`;
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(zlib.crc32(body), body.length + 4);
    return out;
  };
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', Buffer.alloc(13)),
    chunk('zTXt', Buffer.concat([Buffer.from('mxfile\0\0', 'latin1'), zlib.deflateSync(encodeURIComponent(queueToFunction))])),
    chunk('IDAT', Buffer.from('picture')),
    chunk('IEND', Buffer.alloc(0)),
  ]);

  test.each<[string, string | Buffer]>([['app.drawio.svg', svg], ['app.drawio.png', png]])('rename and drift --apply edit %s', async (name, content) => {
    write(name, content);
    expect((await cli(['generate', '--yes'])).code).toBe(0);
    const r = await cli(['rename', 'Worker', 'Fetcher', '--yes']);
    expect(r).toMatchObject({ code: 0, out: expect.stringContaining('still shows the old name') });
    expect(planProject({ root }).model.resources.map((x) => x.logicalId)).toEqual(['Fetcher', 'Jobs']);
    write('template.yaml', read('template.yaml').replace('MemorySize: 512', 'MemorySize: 256'));
    const drift = JSON.parse((await cli(['drift', '--json'])).out) as { differences: Array<{ id: string; choices: Array<{ edits?: unknown[] }> }> };
    const id = drift.differences.find((d) => d.choices.some((c) => c.edits?.length))!.id;
    expect((await cli(['drift', '--apply', id])).out).toContain('Set memory=256');
    expect(planProject({ root }).model.resources.find((x) => x.logicalId === 'Fetcher')!.settings['memory']).toBe(256);
  });

  test('only the diagram changes, not the picture around it', () => {
    const text = 'Ordnung & <"Größe">\n\u2028 $& $1';
    const out = applyDiagramEdits(svg, [{ op: 'setLabel', shape: { file: 'a.svg', pageId: 'page1', cellId: 'f' }, value: text }]);
    expect(out.replace(/content="[^"]*"/, '')).toBe(svg.replace(/content="[^"]*"/, ''));
    expect(memoryProject({ 'app.drawio': out }).plan().model.resources.map((r) => r.label)).toContain(applyLabel(text));
    const edited = Buffer.from(embedDrawioInPng(png, topicOnly));
    expect(extractDrawioFromPng(edited)).toBe(topicOnly);
    expect(edited.subarray(0, 33)).toEqual(png.subarray(0, 33));
    expect(edited.subarray(-31)).toEqual(png.subarray(-31));
    const length = edited.readUInt32BE(33);
    expect(edited.readUInt32BE(41 + length)).toBe(zlib.crc32(edited.subarray(37, 41 + length)));
    expect(() => embedDrawioInPng(png.subarray(0, 33), topicOnly)).toThrow(/no embedded/);
  });
  /** The label as a plain `.drawio` file gives it. */
  const applyLabel = (value: string) => {
    const plain = applyDiagramEdits(queueToFunction, [{ op: 'setLabel', shape: { file: 'a', pageId: 'page1', cellId: 'f' }, value }]);
    return memoryProject({ 'app.drawio': plain }).plan().model.resources.find((r) => r.kind === 'aws.lambda.function')!.label;
  };
});

test('no page tells people to run the unscoped npm package, which is not ours', () => {
  const pages = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.name === 'node_modules' || e.name === 'dist' ? [] : e.isDirectory() ? pages(path.join(dir, e.name)) : /\.(md|html|ts|js|ya?ml|json)$/.test(e.name) ? [path.join(dir, e.name)] : []));
  const files = [path.join(REPO, 'README.md'), ...['docs', 'examples', 'assistant-plugin', 'action', 'site', 'src/cli', 'src/core', 'src/mcp', 'src/node'].flatMap((d) => pages(path.join(REPO, d)))];
  expect(files.filter((f) => /\bnpx (?:-\S+ )*aws-viz\b/.test(fs.readFileSync(f, 'utf-8')))).toEqual([]);
});
