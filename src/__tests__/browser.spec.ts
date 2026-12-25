/**
 * The browser build of the engine (playground/build.mjs) and the playground's ZIP writer.
 *
 * The build itself fails when anything reachable from src/browser.ts needs Node.js; these tests run it,
 * then run the bundle in a context that has no Node.js at all.
 */
import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import * as vm from 'vm';
import * as esbuild from 'esbuild';
import * as pako from 'pako';
import { defaultCatalog, normaliseConfig, plan } from '../index';

const ROOT = path.resolve(__dirname, '..', '..');
const BUILD = path.join(ROOT, 'playground', 'build.mjs');
/** Budget for aws-viz.js, minified, not compressed. The same number as ENGINE_BUDGET_BYTES in playground/build.mjs. */
const ENGINE_BUDGET_BYTES = 800 * 1024;
const NODE_BUILTINS = ['fs', 'path', 'child_process', 'os', 'crypto', 'http', 'https', 'net', 'url', 'util', 'stream', 'zlib', 'buffer', 'events', 'module', 'process'];

// A computed path: playground/ is outside the TypeScript project of src/.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const zip = require(path.join(ROOT, 'playground', 'src', 'zip.ts')) as {
  createZip(files: Record<string, string | Uint8Array>, options?: { deflateRaw?: (d: Uint8Array) => Uint8Array }): Uint8Array;
  crc32(data: Uint8Array): number;
  safeZipName(name: string): string | undefined;
};

let work: string;
let out: string;
let buildOutput: string;

beforeAll(() => {
  work = fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-browser-'));
  out = path.join(work, 'site');
  buildOutput = execFileSync(process.execPath, [BUILD, '--out', out, '--no-docs'], { cwd: ROOT, encoding: 'utf8' });
}, 120_000);

afterAll(() => {
  fs.rmSync(work, { recursive: true, force: true });
});

/** Loads the built engine with nothing from Node.js in reach: no process, no Buffer, no require. */
function loadInBareContext(file: string): { exports: Record<string, any>; required: string[] } {
  const cjs = esbuild.transformSync(fs.readFileSync(file, 'utf8'), { format: 'cjs', loader: 'js' }).code;
  const required: string[] = [];
  const module = { exports: {} as Record<string, any> };
  const context = vm.createContext({
    module,
    exports: module.exports,
    require: (name: string) => {
      required.push(name);
      throw new Error(`The bundle asked for the module "${name}".`);
    },
    // What a browser provides and the engine uses.
    TextEncoder,
    TextDecoder,
    atob,
    btoa,
    console,
  });
  vm.runInContext(cjs, context, { filename: 'aws-viz.js' });
  return { exports: module.exports, required };
}

describe('browser build of the engine', () => {
  it('builds, and says that nothing from Node.js is needed', () => {
    expect(buildOutput).toContain('No Node.js built-in module or global is needed by either script.');
    for (const file of ['aws-viz.js', 'app.js', 'index.html', 'style.css', 'examples/index.js', 'examples/index.json']) {
      expect(fs.existsSync(path.join(out, file))).toBe(true);
    }
  });

  it(`stays under the size budget of ${ENGINE_BUDGET_BYTES / 1024} KB`, () => {
    const bytes = fs.statSync(path.join(out, 'aws-viz.js')).size;
    expect(bytes).toBeGreaterThan(100 * 1024);
    expect(bytes).toBeLessThan(ENGINE_BUDGET_BYTES);
    expect(fs.readFileSync(BUILD, 'utf8')).toContain('export const ENGINE_BUDGET_BYTES = 800 * 1024;');
  });

  it('imports no module at all, so no Node.js built-in', async () => {
    for (const file of ['aws-viz.js', 'app.js']) {
      // Bundling the built file again with every import left external lists what it would load at run time.
      const result = await esbuild.build({ entryPoints: [path.join(out, file)], bundle: true, write: false, metafile: true, format: 'esm', external: ['*'], logLevel: 'silent' });
      const imports = Object.values(result.metafile.outputs).flatMap((o) => o.imports.map((i) => i.path));
      expect(imports.filter((i) => NODE_BUILTINS.includes(i.replace(/^node:/, '')))).toEqual([]);
      expect([...new Set(imports)].sort()).toEqual(file === 'aws-viz.js' ? [] : ['./aws-viz.js', './examples/index.js']);
    }
  });

  it('runs without process, Buffer or require and plans the same files as the engine in Node.js', () => {
    const { exports: engine, required } = loadInBareContext(path.join(out, 'aws-viz.js'));
    expect(required).toEqual([]);
    for (const sample of ['s3-lambda.drawio', 'web-app1.drawio', 'web-app1-compressed.xml']) {
      const text = fs.readFileSync(path.join(ROOT, 'Sample Files', sample), 'utf8');
      const inBrowser = engine.plan({ diagrams: [{ file: sample, text }], config: engine.normaliseConfig(undefined), catalog: engine.defaultCatalog(), read: () => undefined });
      const inNode = plan({ diagrams: [{ file: sample, text }], config: normaliseConfig(undefined), catalog: defaultCatalog(), read: () => undefined });
      expect(Object.keys(inBrowser.writes).length).toBeGreaterThan(3);
      // Through JSON: objects made in the other context have other prototypes.
      expect(JSON.parse(JSON.stringify(inBrowser.writes))).toEqual(inNode.writes);
      expect(engine.renderSvg(inBrowser.model, { showDiagnostics: true })).toMatch(/^<svg /);
    }
    expect(required).toEqual([]);
  });

  it('exports only the pure engine', () => {
    const { exports: engine } = loadInBareContext(path.join(out, 'aws-viz.js'));
    for (const name of ['plan', 'parseDrawio', 'defaultCatalog', 'normaliseConfig', 'formatChangeSet', 'renderSvg', 'renderMermaid', 'review', 'formatReview']) {
      expect(typeof engine[name]).toBe('function');
    }
    for (const name of ['planProject', 'applyPlan', 'loadConfig', 'AWSViz', 'Diagram']) expect(engine[name]).toBeUndefined();
    const source = fs.readFileSync(path.join(ROOT, 'src', 'browser.ts'), 'utf8');
    const from = [...source.matchAll(/from '([^']+)'/g)].map((m) => m[1]);
    expect(from.length).toBeGreaterThan(10);
    expect(from.filter((f) => !f.startsWith('./core/'))).toEqual([]);
  });

  it('is the same on every build', () => {
    const again = path.join(work, 'again');
    execFileSync(process.execPath, [BUILD, '--out', again, '--no-docs', '--quiet'], { cwd: ROOT });
    const list = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? list(path.join(dir, e.name)).map((f) => `${e.name}/${f}`) : [e.name])).sort();
    expect(list(again)).toEqual(list(out));
    for (const file of list(out)) expect(fs.readFileSync(path.join(again, file)).equals(fs.readFileSync(path.join(out, file)))).toBe(true);
  }, 120_000);

  it('fails when the code needs a Node.js module or global', () => {
    const run = (name: string, code: string) => {
      const entry = path.join(work, name);
      fs.writeFileSync(entry, code);
      const script = `import(${JSON.stringify(pathToFileURL(BUILD).href)}).then((m) => m.bundle({ entry: ${JSON.stringify(entry)}, outfile: ${JSON.stringify(path.join(work, `${name}.js`))} })).then(() => process.exit(0), (e) => { console.error(e.message); process.exit(e instanceof Error && e.constructor.name === 'PurityError' ? 3 : 1); });`;
      return spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: ROOT, encoding: 'utf8' });
    };
    const withModule = run('uses-fs.ts', "import { readFileSync } from 'fs';\nexport const text = (p: string) => readFileSync(p, 'utf8');\n");
    expect(withModule.status).toBe(3);
    expect(withModule.stderr).toContain('Node.js built-in "fs" is imported by');
    expect(fs.existsSync(path.join(work, 'uses-fs.ts.js'))).toBe(false);

    const withNodePrefix = run('uses-node-path.ts', "import * as p from 'node:path';\nexport const join = p.join;\n");
    expect(withNodePrefix.status).toBe(3);

    const withGlobal = run('uses-process.ts', 'export const home = () => process.env.HOME;\nexport const bytes = (s: string) => Buffer.from(s);\n');
    expect(withGlobal.status).toBe(3);
    expect(withGlobal.stderr).toContain('Node.js global "process" is used in');
    expect(withGlobal.stderr).toContain('Node.js global "Buffer" is used in');

    const withRequire = run('uses-require.ts', 'export const load = (name: string) => require(name);\n');
    expect(withRequire.status).toBe(3);
    expect(withRequire.stderr).toContain('require()');

    // Text that only mentions Node.js, as generated handler code does, is fine.
    const mentions = run('mentions.ts', "export const code = 'const x = process.env.X; Buffer.from(x); require(\"fs\")';\n");
    expect(mentions.stderr).toBe('');
    expect(mentions.status).toBe(0);
  }, 120_000);

  it('builds a page with the strict policy and no inline script or style', () => {
    const html = fs.readFileSync(path.join(out, 'index.html'), 'utf8');
    expect(html).toContain(`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self' blob:; style-src 'self'; img-src 'self' data: blob:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'" />`);
    expect(html.match(/<script\b[^>]*>/g)).toEqual(['<script type="module" src="app.js">']);
    expect(html).not.toMatch(/<style\b|\sstyle=|\son[a-z]+=|<iframe\b/i);
    // Nothing is loaded from another site: the only absolute addresses are plain links.
    expect([...html.matchAll(/(?:src|href)="(https?:[^"]+)"/g)].map((m) => m[1])).toEqual(['https://github.com/MuazOthman/aws-viz']);
    expect(html.indexOf('Content-Security-Policy')).toBeLessThan(html.indexOf('<script'));
  });

  it('can be built with plugins, which must run in a browser too', () => {
    const build = (...args: string[]) => spawnSync(process.execPath, [BUILD, '--out', path.join(work, 'with-plugins'), '--clean', '--no-docs', ...args], { cwd: ROOT, encoding: 'utf8' });
    const uses = path.join(work, 'uses-engine.js');
    fs.writeFileSync(uses, "const { definePlugin } = require('@muazothman/aws-viz'); module.exports = definePlugin({ name: 'uses-engine' });");
    const good = build('--plugin', 'examples/plugin-example', '--plugin', uses);
    expect(good.stderr).toBe('');
    const app = fs.readFileSync(path.join(work, 'with-plugins', 'app.js'), 'utf8');
    expect(app).toContain('example.location.placeindex');
    expect(app).toContain('uses-engine');
    expect(fs.readFileSync(path.join(out, 'app.js'), 'utf8')).not.toContain('example.location.placeindex');
    const impure = path.join(work, 'impure.js');
    fs.writeFileSync(impure, "require('fs'); module.exports = { name: 'impure' };");
    expect(build('--plugin', impure)).toMatchObject({ status: 1, stderr: expect.stringContaining('Node.js built-in "fs"') });
    expect(build('--plugin', 'no-such-plugin')).toMatchObject({ status: 1, stderr: expect.stringContaining("'no-such-plugin' was not found") });
  }, 120_000);

  it('copies every sample diagram and describes it from its model', () => {
    const index = JSON.parse(fs.readFileSync(path.join(out, 'examples', 'index.json'), 'utf8')) as Array<{ file: string; title: string; description: string; module: string }>;
    const samples = fs.readdirSync(path.join(ROOT, 'Sample Files')).filter((f) => /\.(drawio|xml)$/.test(f));
    expect(samples.length).toBeGreaterThanOrEqual(9);
    for (const sample of samples) {
      const entry = index.find((e) => e.file === sample)!;
      expect(entry).toBeDefined();
      expect(fs.readFileSync(path.join(out, 'examples', sample), 'utf8')).toBe(fs.readFileSync(path.join(ROOT, 'Sample Files', sample), 'utf8'));
      expect(entry.module).toBe(`./examples/${sample}.js`);
      expect(fs.existsSync(path.join(out, 'examples', `${sample}.js`))).toBe(true);
    }
    expect(index.find((e) => e.file === 's3-lambda.drawio')).toMatchObject({ title: 'S3 lambda', description: '2 resources (1 × Lambda function, 1 × S3 bucket), 1 connection.' });
    expect(index.map((e) => e.file)).toEqual([...index.map((e) => e.file)].sort((a, b) => Number(a.startsWith('services-')) - Number(b.startsWith('services-')) || (a < b ? -1 : 1)));
  });
});

describe('ZIP writer of the playground', () => {
  const files: Record<string, string> = {
    'template.yaml': 'Resources:\n  A:\n    Type: AWS::SQS::Queue\n'.repeat(40),
    'src/handlers/Über/naïve – ハンドラ.ts': 'export const handler = async () => "héllo ✓";\n',
    'empty.txt': '',
    '.gitignore': 'node_modules\n',
    'a/b/c/deep.json': JSON.stringify({ deep: true }),
  };

  /** Unpacks with Python's zipfile, which also checks every CRC-32. */
  const unzip = (bytes: Uint8Array): { bad: string | null; files: Record<string, string>; methods: Record<string, number> } => {
    const file = path.join(work, `test-${Math.random().toString(36).slice(2)}.zip`);
    fs.writeFileSync(file, bytes);
    const script = 'import sys, zipfile, json\nz = zipfile.ZipFile(sys.argv[1])\nprint(json.dumps({"bad": z.testzip(), "files": {i.filename: z.read(i).decode("utf-8") for i in z.infolist()}, "methods": {i.filename: i.compress_type for i in z.infolist()}}))';
    return JSON.parse(execFileSync('python3', ['-I', '-c', script, file], { encoding: 'utf8' }));
  };

  it('computes CRC-32 as the format defines it', () => {
    expect(zip.crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
    expect(zip.crc32(new Uint8Array(0))).toBe(0);
    expect(zip.crc32(new TextEncoder().encode('The quick brown fox jumps over the lazy dog'))).toBe(0x414fa339);
  });

  it('writes stored entries that Python unpacks to the same content', () => {
    const result = unzip(zip.createZip(files));
    expect(result.bad).toBeNull();
    expect(result.files).toEqual(files);
    expect(new Set(Object.values(result.methods))).toEqual(new Set([0]));
  });

  it('writes deflated entries that Python unpacks to the same content', () => {
    const bytes = zip.createZip(files, { deflateRaw: (d) => pako.deflateRaw(d) });
    const result = unzip(bytes);
    expect(result.bad).toBeNull();
    expect(result.files).toEqual(files);
    expect(result.methods['template.yaml']).toBe(8);
    // Stored when compressing would not make it smaller.
    expect(result.methods['empty.txt']).toBe(0);
    expect(bytes.length).toBeLessThan(zip.createZip(files).length);
  });

  it('is accepted by the unzip program, when there is one', () => {
    const file = path.join(work, 'for-unzip.zip');
    fs.writeFileSync(file, zip.createZip({ 'a.txt': 'a\n', 'dir/b.txt': 'b\n' }, { deflateRaw: (d) => pako.deflateRaw(d) }));
    const result = spawnSync('unzip', ['-t', file], { encoding: 'utf8' });
    if (result.error) return; // unzip is not installed here
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('No errors detected');
  });

  it('gives the same bytes whatever the order of the input', () => {
    const reversed = Object.fromEntries(Object.entries(files).reverse());
    expect(Buffer.from(zip.createZip(files)).equals(Buffer.from(zip.createZip(reversed)))).toBe(true);
  });

  it('holds the files of a plan', () => {
    const text = fs.readFileSync(path.join(ROOT, 'Sample Files', 'sns-sqs-lambda.drawio'), 'utf8');
    const { writes } = plan({ diagrams: [{ file: 'sns-sqs-lambda.drawio', text }], config: normaliseConfig(undefined), catalog: defaultCatalog(), read: () => undefined });
    const result = unzip(zip.createZip(writes, { deflateRaw: (d) => pako.deflateRaw(d) }));
    expect(result.bad).toBeNull();
    expect(result.files).toEqual(writes);
  });

  it('refuses names that would be written outside the folder', () => {
    for (const name of ['../evil.txt', 'a/../../evil.txt', '/etc/passwd', 'C:\\windows\\x', 'a//b', 'a/./b', '', 'a\u0000b', '..\\evil']) {
      expect(zip.safeZipName(name)).toBeUndefined();
      expect(() => zip.createZip({ [name]: 'x' })).toThrow(/cannot be put in a ZIP archive/);
    }
    expect(zip.safeZipName('./src\\handlers\\a.ts')).toBe('src/handlers/a.ts');
    expect(() => zip.createZip({ 'a/b.txt': '1', 'a\\b.txt': '2' })).toThrow(/Two files have the name/);
  });
});
