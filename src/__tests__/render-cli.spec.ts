import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { XMLValidator } from 'fast-xml-parser';
import type { CommandContext } from '../cli/command.js';
import { commands } from '../cli/commands/render.js';
import { drawio } from '../testing.js';

const BEFORE = drawio({ id: 'main', name: 'Main', shapes: [{ id: 'f', type: 'function', label: 'Get Items', x: 40, y: 40 }, { id: 'b', type: 'bucket', label: 'Old Files', x: 300, y: 40 }], edges: [{ id: 'e1', from: 'f', to: 'b', label: 'write' }] });
const AFTER = drawio([
  { id: 'main', name: 'Main', shapes: [{ id: 'f', type: 'function', label: 'Get Items', x: 40, y: 40 }, { id: 't', type: 'table', label: 'Items', x: 300, y: 40 }], edges: [{ id: 'e1', from: 'f', to: 't', label: 'read' }] },
  { id: 'jobs', name: 'Jobs page', shapes: [{ id: 'q', type: 'queue', label: 'Jobs', x: 10, y: 10 }] },
]);

describe('aws-viz render', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-render-')));
    fs.writeFileSync(path.join(dir, 'app.drawio'), AFTER);
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  async function run(flags: CommandContext['flags'] = {}, args: string[] = []): Promise<{ code: number; out: string; err: string }> {
    let out = '';
    let err = '';
    const ctx: CommandContext = { cwd: dir, args, flags, out: (t) => (out += t), err: (t) => (err += t), color: false, confirm: async () => false, interactive: false, env: {} };
    const code = await commands[0].run(ctx);
    return { code, out, err };
  }
  const git = (...args: string[]) => {
    const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf-8' });
    if (r.status !== 0) throw new Error(r.stderr);
  };

  it('is one command called render', () => {
    expect(commands.map((c) => c.name)).toEqual(['render']);
    expect(Object.keys(commands[0].flags)).toEqual(expect.arrayContaining(['format', 'page', 'out', 'diff']));
  });

  it('prints SVG by default, and the other formats when asked', async () => {
    const svg = await run();
    expect(svg.code).toBe(0);
    expect(svg.out.startsWith('<svg xmlns="http://www.w3.org/2000/svg"')).toBe(true);
    expect(XMLValidator.validate(svg.out)).toBe(true);
    expect(svg.out).toContain('data-logical-id="GetItems"');
    expect(svg.out).not.toContain('data-logical-id="Jobs"');
    expect((await run({ format: 'mermaid' })).out).toMatch(/^flowchart LR\n(.|\n)*GetItems -->\|"read"\| Items/);
    const html = await run({ format: 'html' });
    expect(html.out.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(XMLValidator.validate(html.out)).toBe(true);
    const bad = await run({ format: 'png' });
    expect(bad.code).toBe(1);
    expect(bad.err).toContain("Unknown format 'png'");
  });

  it('draws the page asked for, by ID or by name', async () => {
    const byId = await run({ page: 'jobs' });
    expect(byId.out).toContain('data-logical-id="Jobs"');
    expect(byId.out).not.toContain('data-logical-id="GetItems"');
    expect((await run({ page: 'Jobs page' })).out).toBe(byId.out);
    const missing = await run({ page: 'nope' });
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("No page 'nope'");
    expect(missing.err).toContain('Jobs page (jobs)');
  });

  it('writes to --out inside the project and refuses anything outside it', async () => {
    const r = await run({ out: 'docs/diagram.html' });
    expect(r.code).toBe(0);
    expect(r.out).toBe('Wrote docs/diagram.html.\n');
    expect(fs.readFileSync(path.join(dir, 'docs/diagram.html'), 'utf-8').startsWith('<!DOCTYPE html>')).toBe(true);
    await run({ out: 'flow.mmd' });
    expect(fs.readFileSync(path.join(dir, 'flow.mmd'), 'utf-8').startsWith('flowchart LR')).toBe(true);
    await expect(run({ out: '../escaped.svg' })).rejects.toThrow(/outside the project folder/);
    await expect(run({ out: path.join(os.tmpdir(), 'escaped.svg') })).rejects.toThrow(/outside the project folder/);
    expect(fs.existsSync(path.join(dir, '..', 'escaped.svg'))).toBe(false);
    const self = await run({ out: 'app.drawio', format: 'svg' });
    expect(self.code).toBe(1);
    expect(fs.readFileSync(path.join(dir, 'app.drawio'), 'utf-8')).toBe(AFTER);
  });

  it('marks what changed since a Git ref with --diff', async () => {
    fs.writeFileSync(path.join(dir, 'app.drawio'), BEFORE);
    git('init', '-q');
    git('add', 'app.drawio');
    git('commit', '-q', '-m', 'first');
    fs.writeFileSync(path.join(dir, 'app.drawio'), AFTER);
    const svg = await run({ diff: 'HEAD' });
    expect(svg.err).toBe('');
    expect(svg.code).toBe(0);
    expect(svg.out).toMatch(/data-logical-id="Items" data-change="add"/);
    expect(svg.out).toMatch(/data-logical-id="OldFiles" data-change="remove"/);
    expect(svg.out).toContain('class="avz-legend"');
    const mermaid = await run({ diff: 'HEAD', format: 'mermaid' });
    expect(mermaid.out).toContain('OldFiles[("\u2212 Old Files<br/>bucket")]');
    expect(mermaid.out).toContain('class OldFiles removed');
    const html = await run({ diff: 'HEAD', format: 'html' });
    expect(XMLValidator.validate(html.out)).toBe(true);
    expect(html.out).toContain('type="range"');
    expect(html.out).toContain('compared with HEAD');
    for (const ref of ['--output=x', 'no-such-branch', 'HEAD:app.drawio', '']) {
      const bad = await run({ diff: ref });
      expect(bad.code).toBe(1);
      expect(bad.out).toBe('');
    }
    expect(fs.existsSync(path.join(dir, 'x'))).toBe(false);
  });

  it('says so when --diff is used outside a Git repository', async () => {
    const r = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, encoding: 'utf-8' });
    if (r.status === 0) return; // The temporary folder is itself inside a repository on this machine.
    const out = await run({ diff: 'HEAD' });
    expect(out.code).toBe(1);
    expect(out.err).toContain('not in a Git repository');
  });
});
