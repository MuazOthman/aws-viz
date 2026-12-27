/** Generated files that come from what a diagram says: comments, file names, paths, starters. */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import { createRequire } from 'module';
import * as os from 'os';
import * as path from 'path';
import { defaultCatalog } from '../core/kinds/index.js';
import type { Plugin } from '../core/kinds/index.js';
import { commentSafe } from '../core/languages/describe.js';
import { applyPlan } from '../node/apply.js';
import { planProject } from '../node/project.js';
import { drawio, memoryProject } from '../testing.js';
import { readYaml } from '../core/yaml/cfn.js';
import { parse, typecheck } from './typescript.js';

const java = (createRequire(import.meta.url)('../../examples/plugin-java') as { default: Plugin }).default;
const NASTY = ["Jobs */ console.log('PWNED'); /*", 'C:\\Users\\data', 'say """ + boom() + """', 'a\\u002a\\u002f b \\u000a c', 'x */ /* y'];
const resources = (text: string) => (readYaml(text).value as any).Resources as Record<string, any>;

describe('labels in comments and docstrings', () => {
  const page = (runtime?: string) =>
    drawio({
      shapes: [
        { id: 'f', type: 'function', label: 'Worker */ evil() /*', props: { logicalId: 'Worker', ...(runtime ? { runtime } : {}) } },
        { id: 'c', type: 'schedule', label: 'cron(*/5 * * * ? *)' },
        { id: 'r', type: 'endpoint', label: 'GET /files/*/meta' },
        { id: 'w', type: 'endpoint', label: 'Live """ */ evil() \\N{x}', props: { logicalId: 'Live' } },
        ...NASTY.map((label, i) => ({ id: `q${i}`, type: 'queue', label, props: { logicalId: `Q${i}` } })),
        ...NASTY.map((label, i) => ({ id: `b${i}`, type: 'bucket', label: `logs ${label}`, props: { logicalId: `B${i}` } })),
      ],
      edges: [{ from: 'c', to: 'f' }, { from: 'r', to: 'f' }, { from: 'f', to: 'w' }, ...NASTY.flatMap((_, i) => [{ from: 'f', to: `q${i}` }, { from: `b${i}`, to: 'f' }])],
    });

  test('a label is always one harmless line, and doing it twice changes nothing', () => {
    for (const label of [...NASTY, 'a\nb\u2028c', '*/*/*', '"""""', '/**/', '\u202eabc']) {
      const safe = commentSafe(label);
      expect(safe).not.toMatch(/\*\/|\/\*|""|\\|[\n\r\u2028\u202e]/);
      expect(commentSafe(safe)).toBe(safe);
    }
    expect(commentSafe("GET /items/{id} 'Orders' (EU)")).toBe("GET /items/{id} 'Orders' (EU)");
  });

  test('TypeScript files parse, and no label becomes code', () => {
    const p = memoryProject({ 'app.drawio': page() });
    expect(p.generate().blocked).toBe(false);
    for (const file of ['src/generated/Worker.ts', 'src/handlers/Worker/Worker.ts']) {
      expect(parse('a.ts', p.files[file]).errors).toEqual([]);
      const code = p.files[file].replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      expect(code).not.toMatch(/PWNED|evil|boom/);
    }
  });

  test('Python files parse, and no label becomes code', () => {
    const p = memoryProject({ 'app.drawio': page('python3.13') });
    expect(p.generate().blocked).toBe(false);
    for (const file of ['handler.py', 'aws_viz_generated.py']) {
      const text = p.files[`src/handlers/Worker/${file}`];
      expect(text).not.toMatch(/[^\n]\\[UuNx]/);
      // What is left without docstrings and comments has none of it.
      expect(text.replace(/"""[\s\S]*?"""/g, '').replace(/#.*$/gm, '')).not.toMatch(/PWNED|evil|boom/);
      const python = spawnSync('python3', ['-I', '-W', 'error', '-c', 'import ast,sys; ast.parse(sys.stdin.read())'], { input: text, encoding: 'utf-8' });
      if (!python.error) expect(python.stderr).toBe('');
    }
  });

  test('a language from a plugin gets labels that are safe as well', () => {
    const p = memoryProject({ 'app.drawio': page('java25') }, undefined, defaultCatalog([java]));
    expect(p.generate().blocked).toBe(false);
    const handler = p.files['src/handlers/Worker/src/main/java/app/Handler.java'];
    // Java reads \u000a as a line break also in a comment.
    expect(handler).not.toMatch(/\\u/);
    expect(handler.split('\n').filter((l) => /evil|PWNED|boom/.test(l)).every((l) => l.trim().startsWith('//'))).toBe(true);
  });
});

describe('a template in a subfolder', () => {
  const diagram = drawio({ shapes: [{ id: 'f', type: 'function', label: 'Get Items' }, { id: 'p', type: 'function', label: 'Report', props: { runtime: 'python3.13' } }, { id: 'o', type: 'function', label: 'Other', props: { runtime: 'provided.al2023' } }] });
  test('its code paths are relative to its own folder, as SAM reads them', () => {
    const p = memoryProject({ 'app.drawio': diagram }, { version: 1, template: 'infra/sam/template.yaml' });
    p.generate();
    const r = resources(p.files['infra/sam/template.yaml']);
    expect(r['GetItems'].Properties).toMatchObject({ CodeUri: '../../', Handler: 'src/handlers/GetItems/GetItems.Handler' });
    expect(r['GetItems'].Metadata.BuildProperties.EntryPoints).toEqual(['src/handlers/GetItems/GetItems.ts']);
    expect(r['Report'].Properties.CodeUri).toBe('../../src/handlers/Report/');
    expect(r['Other'].Properties.CodeUri).toBe('../../src/handlers/Other/');
    expect(JSON.parse(p.files['package.json']).scripts.build).toBe('sam build --template infra/sam/template.yaml');
    expect(p.plan().changeSet.files).toEqual([]);
  });
  test('beside the project files nothing changes', () => {
    const p = memoryProject({ 'app.drawio': diagram }, { version: 1, template: './template.yaml' });
    p.generate();
    const r = resources(p.files['./template.yaml']);
    expect([r['GetItems'].Properties.CodeUri, r['Report'].Properties.CodeUri]).toEqual(['./', 'src/handlers/Report/']);
    expect(JSON.parse(p.files['package.json']).scripts.build).toBe('sam build');
  });
});

describe('file names that differ only in case', () => {
  const lower = (files: Record<string, string>) => Object.keys(files).map((f) => f.toLowerCase());
  test('functions called Runtime and WebSocket do not share a file with the helpers', () => {
    const p = memoryProject({
      'app.drawio': drawio({
        shapes: [{ id: 'a', type: 'function', label: 'Runtime' }, { id: 'b', type: 'function', label: 'WebSocket' }, { id: 'w', type: 'endpoint', label: 'Live' }, { id: 'q', type: 'queue', label: 'Jobs' }],
        edges: [{ from: 'b', to: 'w' }, { from: 'a', to: 'q' }],
      }),
    });
    const plan = p.generate();
    expect(plan.blocked).toBe(false);
    expect(new Set(lower(p.files)).size).toBe(Object.keys(p.files).length);
    expect(p.files['src/generated/Runtime.ts']).toContain("import { requireEnv } from './_runtime';");
    expect(p.files['src/generated/WebSocket.ts']).toContain("import { createBroadcaster } from './_websocket';");
    expect(p.files['src/generated/_runtime.ts']).toContain('export function requireEnv');
    expect(p.files['src/generated/_websocket.ts']).toContain('createBroadcaster');
  });
  test('other projects keep the names they have', () => {
    const p = memoryProject({ 'app.drawio': drawio({ shapes: [{ id: 'a', type: 'function', label: 'Run' }] }) });
    p.generate();
    expect(p.files['src/generated/runtime.ts']).toBeDefined();
  });
  test('two functions whose files would be one are an error (AVZ433)', () => {
    const p = memoryProject({ 'app.drawio': drawio({ shapes: [{ id: 'a', type: 'function', label: 'One', props: { logicalId: 'Orders' } }, { id: 'b', type: 'function', label: 'Two', props: { logicalId: 'ORDERS' } }] }) });
    const plan = p.plan();
    expect(plan.blocked).toBe(true);
    expect(plan.changeSet.diagnostics.filter((d) => d.code === 'AVZ433').map((d) => d.message)).toEqual([expect.stringContaining('src/generated/ORDERS.ts and src/generated/Orders.ts')]);
  });
  (process.platform === 'win32' ? test.skip : test)('a file that is deleted under one name and written under another is there afterwards', () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-case-')));
    try {
      fs.writeFileSync(path.join(root, 'app.drawio'), drawio({ shapes: [{ id: 'a', type: 'function', label: 'Run' }] }));
      // A link gives one file two names, as a file system that ignores case does.
      fs.mkdirSync(path.join(root, 'a'));
      fs.symlinkSync('a', path.join(root, 'b'));
      fs.writeFileSync(path.join(root, 'a', 'x.ts'), 'old');
      const plan = planProject({ root });
      plan.writes = { 'a/x.ts': 'new' };
      plan.deletes = ['b/x.ts'];
      applyPlan(root, plan);
      expect(fs.readFileSync(path.join(root, 'a', 'x.ts'), 'utf-8')).toBe('new');
      expect(fs.readdirSync(path.join(root, 'a'))).toEqual(['x.ts']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

test.each([
  ['src/handlers', ['src'], 'src'],
  ['lambda/handlers', ['lambda/handlers', 'lambda/generated'], 'lambda'],
  ['handlers', ['handlers', 'generated'], 'handlers'],
])('type checking and pytest cover handlers in %s', (directory, include, testpaths) => {
  const p = memoryProject({ 'app.drawio': drawio({ shapes: [{ id: 'a', type: 'function', label: 'Run' }, { id: 'p', type: 'function', label: 'Py', props: { runtime: 'python3.13' } }] }) }, { version: 1, handlers: { directory } });
  p.generate();
  expect(JSON.parse(p.files['tsconfig.json']).include).toEqual(include);
  expect(p.files['pytest.ini']).toContain(`testpaths = ${testpaths}\n`);
});

test('a Cognito trigger beside a queue gives a starter that type-checks', () => {
  const p = memoryProject({
    'app.drawio': drawio({
      shapes: [{ id: 'u', type: 'box', label: 'Users', props: { 'aws-viz.kind': 'aws.cognito.userpool' } }, { id: 'q', type: 'queue', label: 'Jobs' }, { id: 'f', type: 'function', label: 'Both' }, { id: 'g', type: 'function', label: 'One' }],
      edges: [{ from: 'u', to: 'f', label: 'PreSignUp' }, { from: 'q', to: 'f' }, { from: 'u', to: 'g', label: 'PostConfirmation' }],
    }),
  });
  const plan = p.generate();
  expect(plan.changeSet.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
  expect(p.files['src/handlers/Both/Both.ts']).toContain('return event as Result;');
  expect(p.files['src/handlers/One/One.ts']).toContain('return event;');
  const types = `declare module 'aws-lambda' {
    export interface PreSignUpTriggerEvent { triggerSource: 'PreSignUp_SignUp'; userName: string; response: object }
    export interface PostConfirmationTriggerEvent { triggerSource: 'PostConfirmation_ConfirmSignUp'; userName: string }
    export interface SQSEvent { Records: object[] }
  }\n`;
  for (const name of ['Both', 'One']) {
    const out = typecheck({ 'types.d.ts': types, [`src/handlers/${name}/${name}.ts`]: p.files[`src/handlers/${name}/${name}.ts`], [`src/generated/${name}.ts`]: p.files[`src/generated/${name}.ts`] });
    expect(out.filter((e) => !e.includes("'console'"))).toEqual([]);
  }
});
