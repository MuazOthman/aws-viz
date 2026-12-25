import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { XMLValidator } from 'fast-xml-parser';
import type { CommandContext } from '../cli/command';
import { commands, parseLog } from '../cli/commands/extras';
import { buildHistory, formatHistory, renderHistoryHtml, summariseDiff } from '../core/history';
import { defaultCatalog } from '../core/kinds';
import { REPORT_CSP } from '../core/render';
import { diffModels } from '../core/diff';
import { drawio, memoryProject, TestEdge, TestShape } from '../testing';

const catalog = defaultCatalog();
const modelOf = (shapes: TestShape[], edges: TestEdge[] = []) => memoryProject({ 'app.drawio': drawio({ id: 'main', name: 'Main', shapes, edges }) }).plan().model;

const HOSTILE = '<script>alert(1)</script><img src=x onerror=alert(2)>"\'&amp;';

const V1 = drawio({ id: 'main', name: 'Main', shapes: [{ id: 'f', type: 'function', label: 'Get Items', x: 40, y: 40 }, { id: 'q', type: 'queue', label: 'Jobs', x: 300, y: 40 }], edges: [{ id: 'e1', from: 'f', to: 'q' }] });
const V2 = drawio({
  id: 'main',
  name: 'Main',
  shapes: [
    { id: 'f', type: 'function', label: 'Get Items', x: 40, y: 40 },
    { id: 'g', type: 'function', label: 'Put Item', x: 40, y: 200 },
    { id: 't', type: 'table', label: 'Items', x: 300, y: 40 },
  ],
  edges: [{ id: 'e1', from: 'f', to: 't', label: 'read' }, { id: 'e2', from: 'g', to: 't', label: 'write' }],
});
const V3 = drawio({
  id: 'main',
  name: 'Main',
  shapes: [
    { id: 'f', type: 'function', label: 'Get Items', x: 40, y: 40, props: { memory: '512' } },
    { id: 'g', type: 'function', label: 'Put Item', x: 40, y: 200 },
    { id: 't', type: 'table', label: 'Items', x: 300, y: 40 },
    { id: 'h', type: 'bucket', label: 'Uploads', x: 300, y: 200 },
  ],
  edges: [{ id: 'e1', from: 'f', to: 't', label: 'read' }, { id: 'e2', from: 'g', to: 't', label: 'write' }],
});

describe('buildHistory', () => {
  const m1 = modelOf([{ id: 'f', type: 'function', label: 'Get Items' }, { id: 'q', type: 'queue', label: 'Jobs' }], [{ from: 'f', to: 'q' }]);
  const m2 = modelOf(
    [{ id: 'f', type: 'function', label: 'Get Items' }, { id: 'g', type: 'function', label: 'Put Item' }, { id: 'h', type: 'function', label: 'Scan' }, { id: 't', type: 'table', label: 'Items' }],
    [{ from: 'f', to: 't', label: 'read' }, { from: 'g', to: 't', label: 'write' }],
  );
  const versions = [
    { ref: 'a'.repeat(40), date: '2024-01-01T10:00:00+00:00', author: 'Ada', subject: 'First', model: m1 },
    { ref: 'b'.repeat(40), date: '2024-02-01T10:00:00+00:00', subject: 'Second', model: m2 },
    { ref: 'c'.repeat(40), date: '2024-03-01T10:00:00+00:00', author: 'Cy', subject: 'Nothing new', model: m2 },
  ];
  const entries = buildHistory(versions, catalog);

  it('compares each version with the one before and says what changed in one line', () => {
    expect(entries.map((e) => e.summary)).toEqual(['+1 function, +1 queue, +1 arrow, 1 permission change', '+2 functions, +1 table, \u22121 queue, +2 arrows, \u22121 arrow, 3 permission changes', 'no change to the architecture']);
    expect(entries[1].diff).toEqual(diffModels(m1, m2));
    expect(entries[1].diff.added.map((r) => r.logicalId).sort()).toEqual(['Items', 'PutItem', 'Scan']);
    expect(entries.map((e) => e.ref)).toEqual(versions.map((v) => v.ref));
    expect(entries[0].model).toBe(m1);
  });

  it('starts from a baseline when the history does not begin at the first version', () => {
    const later = buildHistory(versions.slice(1), catalog, { baseline: m1 });
    expect(later.map((e) => e.summary)).toEqual(entries.slice(1).map((e) => e.summary));
    expect(buildHistory([], catalog)).toEqual([]);
  });

  it('counts renames and settings, and uses plain words for kinds', () => {
    const before = modelOf([{ id: 'b', type: 'bus', label: 'One' }, { id: 'c', type: 'bus', label: 'Two' }, { id: 'f', type: 'function', label: 'F' }]);
    const after = modelOf([{ id: 'f', type: 'function', label: 'F', props: { memory: '256', timeout: '10' } }, { id: 's', type: 'schedule', label: 'Daily' }]);
    expect(summariseDiff(diffModels(before, after), catalog)).toBe('+1 schedule, \u22122 event buses, 2 setting changes');
  });

  it('prints one line for the commit and one for the change, and nothing that moves the cursor', () => {
    const text = formatHistory([...entries, { ...entries[0], subject: 'red\u001b[31m\nline', author: 'x\u0007' }]);
    expect(text.split('\n').slice(0, 4)).toEqual(['aaaaaaaa  2024-01-01T10:00:00+00:00  Ada  First', '    +1 function, +1 queue, +1 arrow, 1 permission change', 'bbbbbbbb  2024-02-01T10:00:00+00:00  Second', '    +2 functions, +1 table, \u22121 queue, +2 arrows, \u22121 arrow, 3 permission changes']);
    // eslint-disable-next-line no-control-regex
    expect(/[\u0000-\u0009\u000B-\u001F]/.test(text)).toBe(false);
    expect(formatHistory([])).toBe('No versions.\n');
  });
});

describe('renderHistoryHtml', () => {
  const hostileModel = modelOf([{ id: 'f', type: 'function', label: 'Evil' }, { id: 't', type: 'table', label: 'Items' }], [{ from: 'f', to: 't', label: 'read' }]);
  // The parser removes markup from labels. The page must be safe whatever a model holds, so the text is put in directly.
  hostileModel.resources.find((r) => r.label === 'Evil')!.label = `Evil ${HOSTILE}`;
  hostileModel.connections[0].label = HOSTILE;
  const entries = buildHistory(
    [
      { ref: 'a'.repeat(40), date: '2024-01-01', author: 'Ada', subject: 'First', model: modelOf([{ id: 't', type: 'table', label: 'Items' }]) },
      { ref: HOSTILE, date: HOSTILE, author: HOSTILE, subject: HOSTILE + ']]></script><script>alert(3)</script>', model: hostileModel },
    ],
    catalog,
  );
  const html = renderHistoryHtml(entries, { title: HOSTILE, catalog, notes: [HOSTILE] });

  it('is one well-formed page with a strict policy and no reference to anything outside it', () => {
    expect(html.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(XMLValidator.validate(html)).toBe(true);
    expect(html).toContain(`<meta http-equiv="Content-Security-Policy" content="${REPORT_CSP}" />`);
    expect(REPORT_CSP).toContain("default-src 'none'");
    // Nothing is fetched: no address appears except the XML namespace of the pictures.
    expect((html.match(/https?:\/\/[^"' <)]+/g) ?? []).filter((u) => u !== 'http://www.w3.org/2000/svg')).toEqual([]);
    expect(html).not.toMatch(/<(link|iframe|object|embed|img|base|form)\b/i);
    expect(html).not.toMatch(/<[a-z][^<>]*\s(src|href|action)\s*=/i);
  });

  it('has a timeline with buttons and a range, and one step per version with its picture and summary', () => {
    expect(html).toContain('<button id="prev" type="button">Previous</button>');
    expect(html).toContain('<button id="next" type="button">Next</button>');
    expect(html).toContain('<input id="at" type="range" min="0" max="1" step="1" value="1"');
    expect(html.match(/<section class="step"/g)).toHaveLength(2);
    expect(html.match(/<svg /g)).toHaveLength(2);
    expect(html).toContain('<p class="summary">+1 table</p>');
    expect(html).toContain('<p class="summary">+1 function, +1 arrow, 1 permission change</p>');
    // The second picture marks what was added since the first.
    const second = html.slice(html.indexOf('id="step-2"'));
    expect(second).toMatch(/added/);
    // Every picture has the same frame.
    expect(new Set(html.match(/<svg [^>]*viewBox="[^"]*"/g)).size).toBe(1);
  });

  it('keeps hostile commit subjects, authors and labels as text', () => {
    expect(html).toContain(`Evil &lt;script&gt;alert(1)&lt;/script&gt;`);
    // Exactly one script: the page's own.
    expect(html.match(/<script\b/gi)).toHaveLength(1);
    expect(html.match(/<\/script>/gi)).toHaveLength(1);
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<script>alert');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;&lt;img src=x onerror=alert(2)&gt;&quot;&#39;&amp;amp;');
    // No attribute holds an event handler.
    expect(html).not.toMatch(/<[a-z][^<>]*\son[a-z]+\s*=/i);
  });

  it('says so when there is nothing to show', () => {
    const empty = renderHistoryHtml([]);
    expect(XMLValidator.validate(empty)).toBe(true);
    expect(empty).toContain('No versions.');
    expect(empty).toContain('<title>Architecture history</title>');
  });
});

describe('aws-viz history', () => {
  let dir: string;
  const history = commands.find((c) => c.name === 'history')!;
  const git = (...args: string[]) => {
    const r = spawnSync('git', ['-c', 'user.name=Test Author', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
      cwd: dir,
      encoding: 'utf-8',
      env: { ...process.env, GIT_AUTHOR_DATE: '2024-05-01T12:00:00Z', GIT_COMMITTER_DATE: '2024-05-01T12:00:00Z' },
    });
    if (r.status !== 0) throw new Error(r.stderr);
    return r.stdout;
  };
  const commit = (file: string, text: string, subject: string) => {
    fs.writeFileSync(path.join(dir, file), text);
    git('add', '-A');
    git('commit', '-q', '-m', subject);
  };
  async function run(flags: CommandContext['flags'] = {}, args: string[] = []): Promise<{ code: number; out: string; err: string }> {
    let out = '';
    let err = '';
    const ctx: CommandContext = { cwd: dir, args, flags, out: (t) => (out += t), err: (t) => (err += t), color: false, confirm: async () => false, interactive: false, env: {} };
    const code = await history.run(ctx);
    return { code, out, err };
  }

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-history-')));
    git('init', '-q');
    commit('app.drawio', V1, 'First draft');
    commit('app.drawio', V2, 'Replace the queue with a table');
    commit('app.drawio', V3, `${HOSTILE} $(touch pwned) \`touch pwned\`; touch pwned`);
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('lists the three versions, oldest first, with what changed in each', async () => {
    const r = await run();
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
    const lines = r.out.split('\n');
    expect(lines[0]).toBe('app.drawio: 3 versions, oldest first');
    expect(lines[2]).toMatch(/^[0-9a-f]{8} {2}2024-05-01T12:00:00\+00:00 {2}Test Author {2}First draft$/);
    expect(lines[3]).toBe('    +1 function, +1 queue, +1 arrow, 1 permission change');
    expect(lines[4]).toMatch(/Replace the queue with a table$/);
    expect(lines[5]).toBe('    +1 function, +1 table, \u22121 queue, +2 arrows, \u22121 arrow, 3 permission changes');
    expect(lines[7]).toBe('    +1 bucket, 1 setting change');
    expect(fs.existsSync(path.join(dir, 'pwned'))).toBe(false);
  });

  it('prints JSON without the models', async () => {
    const r = await run({ json: true });
    const data = JSON.parse(r.out);
    expect(data.diagram).toBe('app.drawio');
    expect(data.versions.map((v: any) => v.subject)).toEqual(['First draft', 'Replace the queue with a table', `${HOSTILE} $(touch pwned) \`touch pwned\`; touch pwned`]);
    expect(data.versions[1].ref).toBe(git('rev-parse', 'HEAD~1').trim());
    expect(data.versions[0].model).toBeUndefined();
    expect(data.versions[2].diff.added.map((x: any) => x.kind)).toEqual(['aws.s3.bucket']);
    expect(data.skipped).toEqual([]);
  });

  it('writes one HTML page in which the commit subject is inert', async () => {
    const r = await run({ out: 'out/history.html' });
    expect(r.code).toBe(0);
    expect(r.out).toBe('Wrote out/history.html: 3 versions of app.drawio.\n');
    const html = fs.readFileSync(path.join(dir, 'out', 'history.html'), 'utf-8');
    expect(XMLValidator.validate(html)).toBe(true);
    expect(html.match(/<section class="step"/g)).toHaveLength(3);
    expect(html.match(/<script\b/gi)).toHaveLength(1);
    expect(html).not.toContain('<img');
    expect(html).toContain('<title>History of app.drawio</title>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(fs.existsSync(path.join(dir, 'pwned'))).toBe(false);
  });

  it('shows the most recent versions with --max, each still compared with the one before it', async () => {
    const r = await run({ max: '2' });
    const lines = r.out.split('\n');
    expect(lines[0]).toBe('app.drawio: 2 versions, oldest first');
    expect(lines[3]).toBe('    +1 function, +1 table, \u22121 queue, +2 arrows, \u22121 arrow, 3 permission changes');
    for (const bad of ['0', '-1', '1.5', 'ten', '501', '1; touch pwned']) {
      const refused = await run({ max: bad });
      expect([bad, refused.code, refused.err]).toEqual([bad, 1, '--max must be a whole number from 1 to 500.\n']);
    }
    expect(fs.existsSync(path.join(dir, 'pwned'))).toBe(false);
  });

  it('leaves out a version that cannot be read, with a note', async () => {
    commit('app.drawio', '<mxfile><diagram id="x">this is not a diagram', 'Break it');
    commit('app.drawio', V3, 'Mend it');
    const r = await run();
    expect(r.code).toBe(0);
    expect(r.out.split('\n')[0]).toBe('app.drawio: 4 versions, oldest first');
    expect(r.out).not.toContain('Break it');
    expect(r.err).toMatch(/^[0-9a-f]{8} was left out: .+\n$/);
    // The version after the broken one is compared with the last one that could be read.
    expect(r.out.trimEnd().split('\n').pop()).toBe('    no change to the architecture');
    const html = (await run({ out: 'h.html' })) && fs.readFileSync(path.join(dir, 'h.html'), 'utf-8');
    expect(html).toMatch(/<ul class="notes"><li>[0-9a-f]{8} was left out: /);
  });

  it('follows the diagram through a rename', async () => {
    git('mv', 'app.drawio', 'architecture.drawio');
    git('commit', '-q', '-m', 'Rename the diagram');
    fs.writeFileSync(path.join(dir, 'architecture.drawio'), V2);
    git('commit', '-q', '-am', 'Back to two functions');
    const r = await run({}, ['architecture.drawio']);
    expect(r.err).toBe('');
    expect(r.out.split('\n')[0]).toBe('architecture.drawio: 5 versions, oldest first');
  });

  it('refuses paths outside the project, names that look like options, and folders without Git', async () => {
    await expect(run({}, ['../other.drawio'])).rejects.toThrow('AVZ409');
    await expect(run({}, ['--output=pwned'])).rejects.toThrow("can't be used as the name of a diagram");
    await expect(run({ out: '../history.html' })).rejects.toThrow('AVZ409');
    expect((await run({}, ['missing.drawio'])).err).toBe("'missing.drawio' has no commits.\n");
    expect((await run({}, ['a.drawio', 'b.drawio'])).code).toBe(1);
    fs.rmSync(path.join(dir, '.git'), { recursive: true, force: true });
    const outside = await run();
    expect([outside.code, outside.err]).toEqual([1, 'This folder is not in a Git repository.\n']);
    expect(fs.existsSync(path.join(dir, 'pwned'))).toBe(false);
  });

  it('reads only records that are what Git writes', () => {
    const sha = 'a'.repeat(40);
    const record = (s: string, file: string) => `\u001e${s}\u001f2024-01-01T00:00:00+00:00\u001fAda\u001fSubject\u001f\u0000\n${file}\u0000`;
    expect(parseLog(record(sha, 'docs/app.drawio') + record('HEAD; rm -rf /', 'x') + record('--help', 'x') + record(sha.toUpperCase(), 'x'))).toEqual([{ sha, date: '2024-01-01T00:00:00+00:00', author: 'Ada', subject: 'Subject', path: 'docs/app.drawio' }]);
    expect(parseLog('')).toEqual([]);
  });
});

describe('aws-viz patterns', () => {
  const patterns = commands.find((c) => c.name === 'patterns')!;
  async function run(flags: CommandContext['flags'] = {}, args: string[] = []): Promise<{ code: number; out: string; err: string }> {
    let out = '';
    let err = '';
    const code = await patterns.run({ cwd: os.tmpdir(), args, flags, out: (t) => (out += t), err: (t) => (err += t), color: false, confirm: async () => false, interactive: false, env: {} });
    return { code, out, err };
  }

  it('lists the patterns, prints one, and says which exist when the name is wrong', async () => {
    expect(commands.map((c) => c.name)).toEqual(['patterns', 'history']);
    const list = await run();
    expect(list.code).toBe(0);
    expect(list.out).toMatch(/^Patterns:\n {2}event-driven {2,}\S/);
    expect(list.out).toContain("aws-viz init --pattern <name>");
    expect(JSON.parse((await run({ json: true })).out).map((p: any) => p.name)).toContain('image-resize');
    expect((await run({}, ['http-api'])).out.startsWith('<mxfile ')).toBe(true);
    const wrong = await run({}, ['nope']);
    expect(wrong.code).toBe(1);
    expect(wrong.err).toContain("'nope' is not a pattern. The patterns are: event-driven, fan-out, http-api,");
  });
});
