import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { CommandContext } from '../cli/command.js';
import { commands } from '../cli/commands/review.js';
import { normaliseConfig } from '../core/config.js';
import { applyDiagramEdits } from '../core/diagram-edit.js';
import { CODES } from '../core/diagnostics.js';
import { defaultCatalog } from '../core/kinds/index.js';
import type { ReviewRule } from '../core/kinds/index.js';
import type { Diagnostic } from '../core/model.js';
import { areaOf, formatReview, groupByArea, review, REVIEW_CODES, REVIEW_RULES } from '../core/review/index.js';
import { readYaml } from '../core/yaml/cfn.js';
import { drawio, memoryProject, TestPage } from '../testing.js';

const SAMPLES = path.join(import.meta.dirname, '..', '..', 'Sample Files');

function run(page: TestPage, config: unknown = undefined, catalog = defaultCatalog()): Diagnostic[] {
  const p = memoryProject({ 'app.drawio': drawio(page) }, config, catalog).plan();
  return review({ model: p.model, config: normaliseConfig(config), catalog, template: p.template });
}
const only = (items: Diagnostic[], code: string): Diagnostic[] => items.filter((d) => d.code === code);

const table = (props?: Record<string, string>): TestPage => ({
  shapes: [{ id: 'f', type: 'function', label: 'Get Items' }, { id: 't', type: 'table', label: 'Items', ...(props ? { props } : {}) }, { id: 's', type: 'schedule', label: 'Nightly', props: { expression: 'rate(1 day)' } }],
  edges: [{ from: 'f', to: 't', label: 'read' }, { from: 's', to: 'f' }],
});

describe('the table of rules', () => {
  test('lists the 31 rules, in order, each with what documentation needs', () => {
    expect(REVIEW_RULES).toHaveLength(31);
    expect(REVIEW_RULES.map((r) => r.code)).toEqual([...REVIEW_RULES.map((r) => r.code)].sort());
    expect(new Set(REVIEW_RULES.map((r) => r.code)).size).toBe(31);
    for (const r of REVIEW_RULES) {
      expect(r.code).toMatch(/^AVZ5\d\d$/);
      expect(['error', 'warning', 'info']).toContain(r.severity);
      expect(['security', 'reliability', 'cost', 'clarity']).toContain(r.area);
      expect(r.title.length).toBeGreaterThan(5);
      expect(r.explain.length).toBeGreaterThan(20);
    }
    expect(REVIEW_RULES.filter((r) => r.status === 'not-applicable-yet').map((r) => r.code)).toEqual(['AVZ507', 'AVZ509', 'AVZ533']);
    expect(Object.keys(REVIEW_CODES)).toHaveLength(31);
  });

  test('no review code is already used for something else', () => {
    for (const r of REVIEW_RULES) {
      if (r.code in CODES) expect(CODES[r.code].severity).toBe(r.severity);
    }
  });
});

describe('accepting findings', () => {
  test('a finding has the severity of its rule, a hint, and the shape it is about', () => {
    const found = only(run(table()), 'AVZ519');
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ severity: 'warning', shapes: [{ cellId: 't', file: 'app.drawio' }] });
    expect(found[0].hint).toContain('pitr=true');
  });

  test('aws-viz.ignore with a reason on the shape suppresses that finding only', () => {
    const all = run(table());
    const ignored = run(table({ 'aws-viz.ignore': 'AVZ519: test data only' }));
    expect(only(ignored, 'AVZ519')).toEqual([]);
    expect(ignored).toEqual(all.filter((d) => d.code !== 'AVZ519'));
  });

  test("rules: { AVZ519: 'off' } in the config suppresses it everywhere", () => {
    expect(only(run(table(), { rules: { AVZ519: 'off' } }), 'AVZ519')).toEqual([]);
  });

  test('the config can change the severity of a rule', () => {
    expect(only(run(table(), { rules: { AVZ519: 'error' } }), 'AVZ519')[0].severity).toBe('error');
  });

  test('an arrow finding is accepted on the shape at either end', () => {
    const page = (props?: Record<string, string>): TestPage => ({ shapes: [{ id: 't', type: 'topic', label: 'News' }, { id: 'f', type: 'function', label: 'Read News', ...(props ? { props } : {}) }], edges: [{ from: 't', to: 'f' }] });
    expect(only(run(page()), 'AVZ512')).toHaveLength(1);
    expect(only(run(page({ 'aws-viz.ignore': 'AVZ512: news can be lost' })), 'AVZ512')).toEqual([]);
  });

  test('a fix from a finding can be applied to the diagram, and the finding goes away', () => {
    const text = drawio(table());
    const p = memoryProject({ 'app.drawio': text }).plan();
    const found = only(review({ model: p.model, config: normaliseConfig(undefined), catalog: defaultCatalog(), template: p.template }), 'AVZ519');
    const fixed = applyDiagramEdits(text, found[0].fix!.edits);
    const again = memoryProject({ 'app.drawio': fixed }).plan();
    expect(again.model.resources.find((r) => r.label === 'Items')!.settings['pitr']).toBe(true);
    expect(only(review({ model: again.model, config: normaliseConfig(undefined), catalog: defaultCatalog(), template: again.template }), 'AVZ519')).toEqual([]);
  });
});

describe('the engine', () => {
  test('the same input gives the same findings, and the model is not changed', () => {
    const p = memoryProject({ 'app.drawio': fs.readFileSync(path.join(SAMPLES, 'web-app1.drawio'), 'utf-8') }).plan();
    const input = { model: p.model, config: normaliseConfig(undefined), catalog: defaultCatalog(), template: p.template };
    const before = JSON.stringify([p.model, p.template]);
    const first = review(input);
    expect(review(input)).toEqual(first);
    expect(JSON.stringify([p.model, p.template])).toBe(before);
  });

  test('works without a template: model rules still run, template rules are skipped', () => {
    const p = memoryProject({ 'app.drawio': drawio(table()) }).plan();
    const found = review({ model: p.model, config: normaliseConfig(undefined), catalog: defaultCatalog() });
    expect(only(found, 'AVZ519')).toHaveLength(1);
    expect(only(found, 'AVZ531')).toEqual([]);
  });

  test('a template on disk that is not an object is ignored', () => {
    const p = memoryProject({ 'app.drawio': drawio(table()) }).plan();
    for (const currentTemplate of [null, 'text', 42, [], readYaml(': : :').value]) {
      expect(() => review({ model: p.model, config: normaliseConfig(undefined), catalog: defaultCatalog(), template: p.template, currentTemplate })).not.toThrow();
    }
  });

  test('rules from plugins run with their own severity and area, and can be ignored and switched off', () => {
    const rule: ReviewRule = {
      code: 'AVZ590',
      severity: 'error',
      area: 'clarity',
      title: 'Table names end in s',
      explain: 'House style.',
      check(ctx) {
        for (const r of ctx.model.resources) if (r.kind === 'aws.dynamodb.table' && !r.label.endsWith('s')) ctx.diag('AVZ590', `Table '${r.label}' should have a plural name.`, [r], 'Rename it.');
      },
    };
    const broken: ReviewRule = { ...rule, code: 'AVZ591', check: () => { throw new Error('boom'); } };
    const catalog = () => defaultCatalog([{ name: 'house-rules', reviewRules: [rule, broken] }]);
    const page = (props?: Record<string, string>): TestPage => ({ shapes: [{ id: 't', type: 'table', label: 'Item', ...(props ? { props } : {}) }] });
    const found = run(page(), undefined, catalog());
    expect(only(found, 'AVZ590')).toMatchObject([{ severity: 'error', message: "Table 'Item' should have a plural name." }]);
    expect(areaOf('AVZ590', catalog())).toBe('clarity');
    // A rule that throws is reported and does not hide the others.
    expect(only(found, 'AVZ591')[0].message).toContain('boom');
    expect(only(found, 'AVZ519')).toHaveLength(1);
    expect(only(run(page({ 'aws-viz.ignore': 'AVZ590: legacy name' }), undefined, catalog()), 'AVZ590')).toEqual([]);
    expect(only(run(page(), { rules: { AVZ590: 'off', AVZ591: 'off' } }, catalog()).filter((d) => d.code.startsWith('AVZ59')), 'AVZ590')).toEqual([]);
  });

  test('findings are grouped by area with counts', () => {
    const found = run(table());
    const groups = groupByArea(found);
    expect(groups.map((g) => g.area)).toEqual(['reliability', 'cost']);
    expect(groups[0].counts).toEqual({ error: 0, warning: 1, info: 0 });
    const text = formatReview(found);
    expect(text).toContain('Reliability (1 warning)');
    expect(text).toContain('Cost and performance (2 notes)');
    expect(text).toContain("AVZ519  Table 'Items' has no point-in-time recovery.");
    expect(text).toContain('Review: 3 findings (1 warning, 2 notes).');
    expect(formatReview([])).toBe('Review: no findings.\n');
  });
});

describe('sample diagrams', () => {
  const files = fs.readdirSync(SAMPLES).filter((f) => /\.(drawio|xml)$/.test(f)).sort();

  test('there are samples to review', () => {
    expect(files.length).toBeGreaterThanOrEqual(7);
  });

  test.each(files)('%s is reviewed without a crash, before and after generating', (file) => {
    const project = memoryProject({ 'app.drawio': fs.readFileSync(path.join(SAMPLES, file), 'utf-8') });
    const first = project.plan();
    const input = { model: first.model, config: normaliseConfig(undefined), catalog: defaultCatalog() };
    const before = review({ ...input, template: first.template });
    for (const d of before) {
      expect(d.code).toMatch(/^AVZ5\d\d$/);
      expect(d.message).not.toMatch(/undefined|\[object Object\]/);
      expect(d.hint).toBeTruthy();
    }
    project.generate();
    const second = project.plan();
    const after = review({ model: second.model, config: input.config, catalog: input.catalog, template: second.template, currentTemplate: readYaml(project.files['template.yaml'] ?? '').value });
    // The template aws-viz wrote has no hand edits, so it adds no findings.
    expect(after.map((d) => `${d.code} ${d.message}`)).toEqual(before.map((d) => `${d.code} ${d.message}`));
    expect(only(after, 'AVZ510')).toEqual([]);
  });
});

describe('aws-viz review', () => {
  const review$ = commands.find((c) => c.name === 'review')!;

  function project(page: TestPage, files: Record<string, string> = {}): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-review-'));
    fs.writeFileSync(path.join(dir, 'app.drawio'), drawio(page));
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
    return dir;
  }

  async function cli(cwd: string, flags: CommandContext['flags'] = {}, args: string[] = []): Promise<{ code: number; out: string; err: string }> {
    let out = '';
    let err = '';
    const code = await review$.run({ cwd, args, flags, out: (t) => (out += t), err: (t) => (err += t), color: false, confirm: async () => false, interactive: false, env: {} });
    return { code, out, err };
  }

  const dirs: string[] = [];
  afterAll(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
  const make = (page: TestPage, files?: Record<string, string>) => {
    const d = project(page, files);
    dirs.push(d);
    return d;
  };

  test('prints findings by area and exits 0 when there are only warnings', async () => {
    const dir = make(table());
    const r = await cli(dir);
    expect(r.code).toBe(0);
    expect(r.out).toContain('app.drawio: 3 resources, 2 connections');
    expect(r.out).toContain('Reliability (1 warning)');
    expect(r.out).toContain('AVZ519');
    // Nothing is written.
    expect(fs.readdirSync(dir)).toEqual(['app.drawio']);
  });

  test('--strict exits 1 on a warning; without findings above a note it exits 0', async () => {
    expect((await cli(make(table()), { strict: true })).code).toBe(1);
    expect((await cli(make(table({ pitr: 'true' })), { strict: true })).code).toBe(0);
  });

  test('exits 1 when a finding is an error', async () => {
    const dir = make(table(), { 'aws-viz.config.json': JSON.stringify({ rules: { AVZ519: 'error' } }) });
    expect((await cli(dir)).code).toBe(1);
  });

  test('--json prints the findings with their area', async () => {
    const r = await cli(make(table()), { json: true });
    const data = JSON.parse(r.out);
    expect(data.counts).toEqual({ error: 0, warning: 1, info: 2 });
    expect(data.findings.find((d: any) => d.code === 'AVZ519')).toMatchObject({ area: 'reliability', severity: 'warning' });
  });

  test('reads the template on disk, so a hand edit is found', async () => {
    const files = memoryProject({ 'app.drawio': drawio(table()) });
    files.generate();
    const edited = files.files['template.yaml'].replace('Policies:', "Policies:\n        - AdministratorAccess");
    expect(edited).not.toBe(files.files['template.yaml']);
    const dir = make(table(), { 'template.yaml': edited, 'aws-viz.lock.json': files.files['aws-viz.lock.json'] ?? '{}' });
    const r = await cli(dir);
    expect(r.out).toContain('AVZ510');
    expect(r.out).toContain('AdministratorAccess');
  });
});
