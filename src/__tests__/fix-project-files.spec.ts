import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { drawio } from '../testing.js';
import { applyPlan } from '../node/apply.js';
import { planProject, readForEdit, readProjectFile } from '../node/project.js';
import { main } from '../cli/main.js';

const diagram = (memory: string) => drawio({ shapes: [{ id: 'f', type: 'function', label: 'Worker', props: { memory } }] });
let root: string;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-test-')));
  fs.writeFileSync(path.join(root, 'app.drawio'), diagram('128'));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
const at = (file: string) => path.join(root, file);
async function generate() {
  let text = '';
  const code = await main(['generate', '--yes'], { out: (t) => (text += t), err: (t) => (text += t), isTTY: false, env: {}, cwd: root });
  return { code, text };
}
const backups = () => fs.readdirSync(root, { recursive: true }).map(String).filter((f) => /\.aws-viz-/.test(f));

// Windows needs extra rights for links.
(process.platform === 'win32' ? test.skip : test)('a file that exists but cannot be read stops the run', async () => {
  // A link to itself fails with ELOOP, for root too.
  fs.symlinkSync('template.yaml', at('template.yaml'));
  expect(() => readProjectFile(root, 'template.yaml')).toThrow(/AVZ423.*template\.yaml/);
  const { code, text } = await generate();
  expect(code).toBe(1);
  expect(text).toMatch(/AVZ423/);
  expect(fs.readdirSync(root).sort()).toEqual(['app.drawio', 'template.yaml']);
});

(process.platform === 'win32' || process.getuid?.() === 0 ? test.skip : test)('nor is a file without read permission replaced', async () => {
  await generate();
  fs.chmodSync(at('src/handlers/Worker/Worker.ts'), 0);
  const { code, text } = await generate();
  expect(code).toBe(1);
  expect(text).toMatch(/AVZ423.*Worker\.ts/);
});

test('a missing file is still a missing file', () => {
  expect(readProjectFile(root, 'template.yaml')).toBeUndefined();
  expect(readProjectFile(root, 'app.drawio/x')).toBeUndefined();
});

test('a template that is not UTF-8 is not edited', async () => {
  await generate();
  const latin1 = Buffer.concat([Buffer.from('# Caf\xe9\n', 'latin1'), fs.readFileSync(at('template.yaml'))]);
  fs.writeFileSync(at('template.yaml'), latin1);
  expect((await generate()).code).toBe(0);
  fs.writeFileSync(at('app.drawio'), diagram('512'));
  const { code, text } = await generate();
  expect(code).toBe(1);
  expect(text).toMatch(/AVZ422.*template\.yaml/);
  expect(fs.readFileSync(at('template.yaml')).equals(latin1)).toBe(true);
  expect(() => readForEdit(root, 'template.yaml')).toThrow(/AVZ422/);
  // The replacement character itself is ordinary text.
  fs.writeFileSync(at('template.yaml'), latin1.toString('utf-8'));
  expect((await generate()).code).toBe(0);
});

test.each([
  ['a folder in the place of a file', 'src/generated/Worker.ts', () => fs.mkdirSync(at('src/generated/Worker.ts'), { recursive: true }), /src\/generated\/Worker\.ts' is a folder/],
  ['a file in the place of a folder', 'src', () => fs.writeFileSync(at('src'), 'x'), /'src' is not a folder/],
])('%s is refused before anything is written', async (_name, _file, make, message) => {
  make();
  const before = fs.readdirSync(root, { recursive: true }).map(String).sort();
  expect(() => applyPlan(root, planProject({ root }))).toThrow(message);
  const { code, text } = await generate();
  expect(code).toBe(1);
  expect(text).toMatch(message);
  expect(fs.readdirSync(root, { recursive: true }).map(String).sort()).toEqual(before);
  expect(backups()).toEqual([]);
});
