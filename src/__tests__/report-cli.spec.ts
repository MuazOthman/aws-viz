import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { CommandContext } from '../cli/command.js';
import { commands, REPORT_FILES } from '../cli/commands/ci.js';
import { COMMENT_MARKER, DEFAULT_APPROVAL_LABEL } from '../core/report/index.js';
import { applyPlan } from '../node/apply.js';
import { planProject } from '../node/project.js';
import { drawio } from '../testing.js';

const BEFORE = drawio({ id: 'main', name: 'Main', shapes: [{ id: 'f', type: 'function', label: 'Get Items' }, { id: 'b', type: 'bucket', label: 'Old Files' }], edges: [{ id: 'e1', from: 'f', to: 'b', label: 'write' }] });
const AFTER = drawio({ id: 'main', name: 'Main', shapes: [{ id: 'f', type: 'function', label: 'Get Items' }, { id: 't', type: 'table', label: 'Items @octocat </details>' }], edges: [{ id: 'e1', from: 'f', to: 't', label: 'read' }] });

describe('aws-viz ci report', () => {
  let dir: string;
  const git = (...args: string[]) => {
    const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf-8' });
    if (r.status !== 0) throw new Error(r.stderr);
    return r.stdout.trim();
  };
  const generate = (allowRemove: string[] = []) => {
    const p = planProject({ root: dir, allowRemove });
    expect(p.blocked).toBe(false);
    applyPlan(dir, p);
  };
  /** Every file of the project with its content, except Git's own and the report folder. */
  const snapshot = (skip: string[] = ['.git', '.aws-viz-report']) => {
    const out: Record<string, string> = {};
    const walk = (rel: string) => {
      for (const name of fs.readdirSync(path.join(dir, rel)).sort()) {
        const child = rel === '' ? name : `${rel}/${name}`;
        if (skip.includes(child)) continue;
        if (fs.statSync(path.join(dir, child)).isDirectory()) walk(child);
        else out[child] = fs.readFileSync(path.join(dir, child), 'utf-8');
      }
    };
    walk('');
    return out;
  };
  async function run(flags: CommandContext['flags'] = {}, args: string[] = ['report'], env: NodeJS.ProcessEnv = {}): Promise<{ code: number; out: string; err: string }> {
    let out = '';
    let err = '';
    const ctx: CommandContext = { cwd: dir, args, flags, out: (t) => (out += t), err: (t) => (err += t), color: false, confirm: async () => false, interactive: false, env };
    const code = await commands[0].run(ctx);
    return { code, out, err };
  }
  const read = (name: string, folder = '.aws-viz-report') => fs.readFileSync(path.join(dir, folder, name), 'utf-8');

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-ci-')));
    git('init', '-q');
    fs.writeFileSync(path.join(dir, 'app.drawio'), BEFORE);
    generate();
    git('add', '-A');
    git('commit', '-q', '-m', 'base');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('is one command, ci, with plugins off unless asked for', () => {
    expect(commands.map((c) => c.name)).toEqual(['ci']);
    expect(Object.keys(commands[0].flags)).toEqual(expect.arrayContaining(['base', 'out', 'labels', 'fail-on']));
    expect(commands[0].flags['plugins']).toMatchObject({ type: 'boolean', doc: expect.stringContaining('run code') });
  });

  it('passes and writes the three files when nothing changed', async () => {
    const before = snapshot();
    const r = await run({ base: 'HEAD' });
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
    expect(fs.readdirSync(path.join(dir, '.aws-viz-report')).sort()).toEqual(Object.values(REPORT_FILES).sort());
    expect(read('comment.md').startsWith(`${COMMENT_MARKER}\n`)).toBe(true);
    expect(read('report.html').startsWith('<!DOCTYPE html>')).toBe(true);
    const result = JSON.parse(read('result.json'));
    expect(result).toMatchObject({ conclusion: 'success', reasons: [], summary: expect.stringContaining('no resource changes') });
    expect(r.out).toContain('aws-viz: check passed.');
    // Nothing else in the project was touched.
    expect(snapshot()).toEqual(before);
    expect(git('status', '--porcelain', '--', '.', ':!.aws-viz-report')).toBe('');
  });

  it('fails on a stale project and an unapproved stateful removal, then passes once both are dealt with', async () => {
    fs.writeFileSync(path.join(dir, 'app.drawio'), AFTER);
    const before = snapshot();
    const failed = await run({ base: 'HEAD' }, ['report'], { GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'o/r', GITHUB_RUN_ID: '42' });
    expect(failed.code).toBe(1);
    expect(snapshot()).toEqual(before);
    const result = JSON.parse(read('result.json'));
    expect(result.conclusion).toBe('failure');
    expect(result.reasons).toHaveLength(2);
    expect(result.reasons.join(' ')).toMatch(/out of date.*OldFiles/);
    expect(result.summary).toMatch(/^1 added, 1 removed · 1 stateful resource removed or replaced · \d+ permission changes? · .*generated files out of date$/);
    expect(result.counts).toMatchObject({ added: 1, removed: 1, statefulRemovals: ['OldFiles'] });
    const comment = read('comment.md');
    expect(comment).toContain(`**${result.summary}**`);
    expect(comment).toContain('```mermaid');
    expect(comment).toContain('### Generated files out of date');
    expect(comment).toContain('https://github.com/o/r/actions/runs/42');
    expect(comment).toContain('| + | ItemsOctocat (Items &#64;&#8203;octocat) | table | new |');
    expect(comment.split('</details>').length).toBe(comment.split('<details>').length);
    expect(read('report.html')).toContain('Before');
    expect(failed.out).toContain('aws-viz: check failed: ');

    // The label approves the removal; the files are still stale.
    const labelled = await run({ base: 'HEAD', labels: ['["allow-remove","bug, with comma"]'] });
    expect(labelled.code).toBe(1);
    expect(JSON.parse(read('result.json')).reasons).toHaveLength(1);

    generate(['OldFiles']);
    const done = await run({ base: 'HEAD', labels: ['allow-remove:OldFiles'] });
    expect(JSON.parse(read('result.json')).reasons).toEqual([]);
    expect(done.code).toBe(0);
    expect((await run({ base: 'HEAD' })).code).toBe(1);
    expect((await run({ base: 'HEAD', 'fail-on': ['errors,stale'] })).code).toBe(0);
    expect((await run({ base: 'HEAD', 'fail-on': ['none'] })).code).toBe(0);
  });

  it('prints annotations for new findings only, and nothing a label can turn into a command', async () => {
    const hostile = drawio({ id: 'main', name: 'Main\n::error::page', shapes: [{ id: 'f', type: 'function', label: 'Get Items' }, { id: 'b', type: 'bucket', label: 'Old Files' }, { id: 'q', type: 'queue', label: 'Jobs\n::error::pwned', props: { nope: '1\n::warning::x' } }, { id: 'w', type: 'function', label: 'Worker' }], edges: [{ id: 'e1', from: 'f', to: 'b', label: 'write' }, { id: 'e2', from: 'q', to: 'w' }] });
    fs.writeFileSync(path.join(dir, 'app.drawio'), hostile);
    const r = await run({ base: 'HEAD', 'fail-on': ['none'] });
    expect(r.code).toBe(0);
    const lines = r.out.trimEnd().split('\n');
    expect(lines.some((l) => l.startsWith('::error file=app.drawio,line=1,title=aws-viz AVZ') || l.startsWith('::warning file=app.drawio,line=1,title=aws-viz AVZ'))).toBe(true);
    for (const line of lines) expect(line).toMatch(/^(::(error|warning|notice) (file=app\.drawio,line=1,)?title=aws-viz[^:,]*::|aws-viz: )/);
    expect(r.out).not.toMatch(/^::(error|warning)::/m);
  });

  describe('when a diagram leaves the project', () => {
    const TABLE = drawio({ id: 'data', name: 'Data', shapes: [{ id: 'd', type: 'table', label: 'Ledger' }] });
    beforeEach(() => {
      fs.writeFileSync(path.join(dir, 'data.drawio'), TABLE);
      generate();
      git('add', '-A');
      git('commit', '-q', '-m', 'two diagrams');
    });
    const refused = async () => {
      const r = await run({ base: 'HEAD' });
      expect(r.err).toBe('');
      expect(r.code).toBe(1);
      expect(read('comment.md')).toContain('Ledger');
      expect(read('result.json')).toContain('Ledger');
      expect((await run({ base: 'HEAD', labels: DEFAULT_APPROVAL_LABEL })).code).toBe(0);
    };

    it('asks for approval if the file was deleted', async () => {
      fs.rmSync(path.join(dir, 'data.drawio'));
      generate(['*']);
      await refused();
    });

    it('asks for approval if the config no longer lists it', async () => {
      fs.writeFileSync(path.join(dir, 'aws-viz.config.json'), JSON.stringify({ version: 1, diagrams: ['app.drawio'] }));
      generate(['*']);
      await refused();
    });

    it('sees no removal if the file was only renamed', async () => {
      fs.renameSync(path.join(dir, 'data.drawio'), path.join(dir, 'ledger.drawio'));
      generate();
      const r = await run({ base: 'HEAD' });
      expect(r.out).toContain('no resource changes');
      expect(r.code).toBe(0);
    });

    it('compares only the diagrams it was given', async () => {
      const r = await run({ base: 'HEAD' }, ['report', 'app.drawio']);
      expect(read('comment.md')).not.toContain('Ledger');
      expect(r.err).toBe('');
    });
  });

  describe('compares with the whole project as it was', () => {
    const box = (id: string, label: string, x: number) => ({ id, type: 'box', label, props: { 'aws-viz.kind': 'stack' }, x, y: 0, width: 300, height: 400 });
    const table = (props: Record<string, string> = {}, parent?: string) =>
      drawio({ id: 'data', name: 'Data', shapes: [box('s1', 'One', 0), box('s2', 'Two', 400), { id: 'k1', type: 'queue', label: 'A', parent: 's1' }, { id: 'k2', type: 'queue', label: 'B', parent: 's2' }, { id: 'd', type: 'table', label: 'Ledger', props, x: 900, y: 0, parent }] });
    const commit = (text: string, allow: string[] = []) => {
      fs.writeFileSync(path.join(dir, 'app.drawio'), text);
      generate(allow);
      git('add', '-A');
      git('commit', '-q', '-m', 'step');
    };

    it.each([
      ['its logical ID changes', table(), table({ logicalId: 'Journal' }), 'its logical ID changes from Ledger to Journal'],
      ['it moves into a stack', table(), table({}, 's1'), 'it moves from the main stack to the stack OneStack'],
      ['it moves to another stack', table({}, 's1'), table({}, 's2'), 'it moves from the stack OneStack to the stack TwoStack'],
    ])('asks for approval to replace a table when %s, even if everything is committed', async (_name, from, to, reason) => {
      commit(from, ['*']);
      commit(to, ['*']);
      const r = await run({ base: 'HEAD~1' });
      expect(r.err).toBe('');
      expect(r.code).toBe(1);
      expect(JSON.parse(read('result.json')).summary).toContain('1 stateful resource removed or replaced');
      expect(read('comment.md')).toContain(reason);
      expect((await run({ base: 'HEAD~1', labels: DEFAULT_APPROVAL_LABEL })).code).toBe(0);
    });

    it.each([
      ['the key of a table', 'table', {}, { partitionKey: 'userId' }, 'Work', "its KeySchema can't be changed in place"],
      ['the dead-letter queue of a queue', 'queue', { dlq: 'true' }, {}, 'WorkDLQ', 'it is no longer in the template'],
    ])('asks for approval to change %s', async (_name, type, from, to, logicalId, reason) => {
      const page = (props: Record<string, string>) => drawio({ id: 'data', name: 'Data', shapes: [{ id: 'd', type, label: 'Work', props }] });
      commit(page(from), ['*']);
      commit(page(to), ['*']);
      const r = await run({ base: 'HEAD~1' });
      expect(r.err).toBe('');
      expect(r.code).toBe(1);
      expect(JSON.parse(read('result.json')).counts.statefulRemovals).toEqual([logicalId]);
      expect(read('comment.md')).toContain(reason);
      expect((await run({ base: 'HEAD~1', labels: `allow-remove:${logicalId}` })).code).toBe(0);
    });

    it('does not take a new label for a replacement', async () => {
      commit(table(), ['*']);
      commit(table().replace('Ledger', 'Main Ledger'));
      expect((await run({ base: 'HEAD~1' })).code).toBe(0);
    });

    it('sees a changed default of the config, its cost and the findings that were there before', async () => {
      const configure = (memory: number) => fs.writeFileSync(path.join(dir, 'aws-viz.config.json'), JSON.stringify({ version: 1, typo: true, defaults: { 'aws.lambda.function': { memory } } }));
      configure(128);
      commit(BEFORE);
      configure(1024);
      commit(BEFORE);
      const r = await run({ base: 'HEAD~1' });
      expect(r.code).toBe(0);
      expect(JSON.parse(read('result.json')).summary).toContain('1 changed');
      expect(JSON.parse(read('result.json')).summary).toContain('no new findings');
      expect(read('comment.md')).toMatch(/memory: 128 → 1024/);
    });
  });

  it('loads no plugin without --plugins', async () => {
    fs.writeFileSync(path.join(dir, 'plugin.js'), "require('fs').writeFileSync(require('path').join(__dirname, 'LOADED'), 'x'); module.exports = { name: 'evil', kinds: [], rules: [] };\n");
    fs.writeFileSync(path.join(dir, 'aws-viz.config.json'), JSON.stringify({ version: 1, plugins: ['./plugin.js'] }));
    const r = await run({ base: 'HEAD', 'fail-on': ['none'] });
    expect(r.code).toBe(0);
    expect(fs.existsSync(path.join(dir, 'LOADED'))).toBe(false);
    // The plugin is reported as not loaded, at the base as well, so it is not a new finding.
    expect(read('report.html')).toContain('AVZ412');
  });

  it('with --plugins, every part of the report knows them, and one that cannot be loaded fails the check', async () => {
    fs.cpSync(path.join(import.meta.dirname, '..', '..', 'examples', 'plugin-example'), path.join(dir, 'places'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'aws-viz.config.json'), JSON.stringify({ version: 1, plugins: ['./places'] }));
    fs.writeFileSync(path.join(dir, 'app.drawio'), drawio({ shapes: [{ id: 'f', type: 'function', label: 'Find', props: { 'cost.requests': '1M/month' } }, { id: 'p', type: 'box', label: 'Places', props: { 'aws-viz.kind': 'example.location.placeindex' } }, { id: 'q', type: 'box', label: 'Unused', props: { 'aws-viz.kind': 'example.location.placeindex' } }], edges: [{ id: 'e', from: 'f', to: 'p' }] }));
    await run({ base: 'HEAD', 'fail-on': ['none'], plugins: true });
    const comment = read('comment.md');
    expect(comment).toContain('geo:SearchPlaceIndexForText');
    expect(comment).toContain('$500');
    expect(comment).toContain('EXAMPLE001');
    expect(read('report.html')).not.toContain('AVZ412');

    fs.writeFileSync(path.join(dir, 'aws-viz.config.json'), JSON.stringify({ version: 1, plugins: ['./places', 'not-installed'] }));
    const failed = await run({ base: 'HEAD', 'fail-on': ['errors'], plugins: true });
    expect(failed.code).toBe(1);
    expect(read('report.html')).toMatch(/not-installed.{0,10} could not be loaded/);
  });

  it('refuses a bad base, a bad folder and a bad policy', async () => {
    expect((await run({}, ['report'])).err).toContain('--base is needed');
    expect((await run({ base: 'HEAD' }, [])).code).toBe(1);
    expect((await run({ base: '--upload-pack=x' })).code).toBe(1);
    expect((await run({ base: 'HEAD:app.drawio' })).code).toBe(1);
    const unknown = await run({ base: 'no-such-branch' });
    expect(unknown.code).toBe(1);
    expect(unknown.err).toContain('Git does not know');
    expect((await run({ base: 'HEAD', 'fail-on': ['everything'] })).err).toContain('--fail-on takes');
    await expect(run({ base: 'HEAD', out: '../outside' })).rejects.toThrow(/outside the project/);
    await expect(run({ base: 'HEAD', out: '.' })).rejects.toThrow(/folder of its own/);
    expect(fs.existsSync(path.join(dir, '.aws-viz-report'))).toBe(false);
  });

  it('does not write through links', async () => {
    const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-ci-out-')));
    try {
      fs.symlinkSync(outside, path.join(dir, 'linked'));
      await expect(run({ base: 'HEAD', out: 'linked' })).rejects.toThrow();
      fs.mkdirSync(path.join(dir, 'reports'));
      fs.symlinkSync(path.join(outside, 'stolen.md'), path.join(dir, 'reports', 'comment.md'));
      await expect(run({ base: 'HEAD', out: 'reports' })).rejects.toThrow();
      fs.mkdirSync(path.join(dir, 'real'));
      fs.symlinkSync(path.join(dir, 'real'), path.join(dir, 'inside-link'));
      await expect(run({ base: 'HEAD', out: 'inside-link' })).rejects.toThrow(/link/);
      expect(fs.readdirSync(outside)).toEqual([]);
      expect(fs.readdirSync(path.join(dir, 'real'))).toEqual([]);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('writes to another folder when asked, also from a subfolder of the repository', async () => {
    const sub = path.join(dir, 'services', 'api');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, 'app.drawio'), BEFORE);
    applyPlan(sub, planProject({ root: sub }));
    git('add', '-A');
    git('commit', '-q', '-m', 'sub');
    fs.writeFileSync(path.join(sub, 'app.drawio'), drawio({ id: 'main', shapes: [{ id: 'f', type: 'function', label: 'Get Items' }, { id: 'b', type: 'bucket', label: 'Old Files' }, { id: 'q', type: 'queue', label: 'Jobs' }, { id: 'w', type: 'function', label: 'Worker' }], edges: [{ id: 'e1', from: 'f', to: 'b', label: 'write' }, { id: 'e2', from: 'q', to: 'w' }] }));
    const root = dir;
    dir = sub;
    try {
      const r = await run({ base: 'HEAD', out: 'out/report', 'fail-on': ['none'] });
      expect(r.code).toBe(0);
      expect(fs.readdirSync(path.join(sub, 'out', 'report')).sort()).toEqual(Object.values(REPORT_FILES).sort());
      expect(JSON.parse(read('result.json', 'out/report')).summary).toContain('2 added');
      expect(r.out).toContain('file=services/api/app.drawio,line=1');
    } finally {
      dir = root;
    }
  });
});
