import { diffModels, formatModelDiff } from '../core/diff.js';
import { defaultCatalog } from '../core/kinds/index.js';
import type { Plan } from '../core/plan.js';
import { changeSetFromModels, mermaidText, renderMermaid } from '../core/render/index.js';
import { buildPrComment, decideCheck, summarise } from '../core/report/index.js';
import { permissionDiff, permissionDiffMarkdown } from '../core/review/index.js';
import { shortenPair } from '../core/util.js';
import { drawio, memoryProject, TestPage } from '../testing.js';

const catalog = defaultCatalog();
const planOf = (page: TestPage, config?: unknown): Plan => memoryProject({ 'app.drawio': drawio(page) }, config).plan();
function compare(a: Plan, b: Plan) {
  const deployed = { before: a.deployed, after: b.deployed, catalog };
  const diff = diffModels(a.model, b.model, deployed);
  const changeSet = changeSetFromModels(a.model, b.model, catalog, deployed);
  const input = { model: b.model, before: a.model, changeSet, planText: 'x', catalog };
  return { diff, changeSet, text: formatModelDiff(diff, a.model, b.model, catalog), summary: summarise(input), comment: buildPrComment(input) };
}
const table = (external?: string): TestPage => ({
  shapes: [{ id: 'f', type: 'function', label: 'Worker' }, { id: 't', type: 'table', label: 'Orders', ...(external ? { props: { external } } : {}) }],
  edges: [{ id: 'e', from: 'f', to: 't', label: 'readwrite' }],
});
const ARN = 'arn:aws:dynamodb:us-east-1:111111111111:table/Orders';

describe('permission changes of an arrow whose target is another resource', () => {
  it.each([ARN.replace('111111111111', '999999999999'), ARN.replace('Orders', 'Payroll')])('are shown with the old and the new ARN: %s', (other) => {
    const [a, b] = [planOf(table(ARN)), planOf(table(other))];
    const d = permissionDiff(a.model, b.model);
    expect([d.added, d.removed, d.widened.length]).toEqual([[], [], 1]);
    expect(d.widened[0].addedResources).toContain(other);
    expect(d.widened[0].removedResources).toContain(ARN);
    expect(d.widened[0].addedActions).toContain('dynamodb:PutItem');
    const { summary, comment } = compare(a, b);
    expect(summary.permissionChanges).toBe(1);
    expect(comment).not.toContain('No permission changes');
    // Both ARNs differ in what is shown, also where the text is cut.
    expect(permissionDiffMarkdown(d)).toMatch(/on .*(999999999999|Payroll).* instead of .*(111111111111|Orders)/);
  });

  it('are shown when a table of the project is swapped for an existing one', () => {
    expect(permissionDiff(planOf(table()).model, planOf(table(ARN)).model).widened[0]).toMatchObject({ addedResources: expect.arrayContaining([ARN]), removedResources: expect.arrayContaining(['${Orders.Arn}']) });
  });

  it('include conditions: one that goes widens the access, one that comes takes some away', () => {
    const open = planOf(table()).model;
    const limited = planOf(table()).model;
    for (const c of limited.connections) for (const g of c.grants) g.conditions = { Bool: { 'aws:SecureTransport': 'true' } };
    const wider = permissionDiff(limited, open);
    expect([wider.added.length, wider.removed.length, wider.widened.length]).toEqual([0, 0, 1]);
    expect(wider.widened[0]).toMatchObject({ conditionsBefore: ['{"Bool":{"aws:SecureTransport":"true"}}'], conditionsAfter: ['none'] });
    expect(permissionDiffMarkdown(wider)).toContain('with the condition');
    const narrower = permissionDiff(open, limited);
    expect([narrower.added.length, narrower.removed.length, narrower.widened.length]).toEqual([0, 1, 0]);
    expect(permissionDiff(limited, limited)).toEqual({ added: [], removed: [], widened: [] });
  });

  it('say only what was lost when a resource goes and nothing comes instead', () => {
    const after = planOf(table()).model;
    const before = planOf(table()).model;
    before.connections[0].grants.push({ ...before.connections[0].grants[0], resources: ['${Orders.Arn}/index/extra'] });
    const d = permissionDiff(before, after);
    expect(d.widened).toEqual([]);
    expect(d.removed).toHaveLength(1);
    expect(d.removed[0].removedResources).toEqual(['${Orders.Arn}/index/extra']);
  });
});

describe('a comparison of two versions', () => {
  const box = (props: Record<string, string> | undefined, inside = true, label = 'Net'): TestPage => ({
    shapes: [
      ...(props ? [{ id: 'v', type: 'box', label, props: { 'aws-viz.kind': 'aws.vpc', ...props }, x: 0, y: 0, width: 600, height: 400 }] : []),
      { id: 'q', type: 'queue', label: 'Jobs', x: 900 },
      { id: 'f', type: 'function', label: 'Worker', ...(props && inside ? { parent: 'v' } : { x: 700 }) },
      { id: 't', type: 'table', label: 'Items', x: 900, y: 500 },
    ],
    edges: [{ from: 'q', to: 'f' }, { from: 'f', to: 't', label: 'read' }],
  });
  const bare = planOf(box(undefined));

  it('finds nothing between two plans of one diagram', () => {
    for (const p of [bare, planOf(box({ nat: 'true' }))]) {
      const c = compare(p, p);
      expect(c.text).toBe('  No differences.\n');
      expect(c.changeSet.other).toBeUndefined();
      expect(c.summary.text).toContain('no resource changes');
    }
  });

  it('shows a new network with its NAT gateway, and what went into it', () => {
    const c = compare(bare, planOf(box({ nat: 'true' })));
    expect(c.text).toMatch(/\+ Net {2}\(/);
    expect(c.text).toContain('(AWS::EC2::NatGateway)');
    expect(c.text).toContain('Worker  box: (none) → "Net"');
    expect(c.changeSet.resources).toMatchObject([{ op: 'update', logicalId: 'Worker' }]);
    expect(c.summary.text).toMatch(/^1 changed, \d+ other changes · /);
    expect(c.comment).toContain('NatGateway');
  });

  it('shows a NAT gateway that is switched on in a box that was there', () => {
    const c = compare(planOf(box({})), planOf(box({ nat: 'true' })));
    expect(c.text).toMatch(/~ Net {2}\(.*\) {2}nat: .* → true/);
    expect(c.text).toContain('(AWS::EC2::NatGateway)');
    expect(c.summary.text).not.toContain('no resource changes');
  });

  it('shows a function that leaves the box, a box with another name, and one that goes', () => {
    const net = planOf(box({}));
    expect(compare(net, planOf(box({}, false))).text).toContain('Worker  box: "Net" → (none)');
    const renamed = compare(net, planOf(box({}, true, 'Core')));
    expect(renamed.text).toContain('label: "Net" → "Core"');
    expect(renamed.diff.containers).toHaveLength(1);
    expect(renamed.diff.moved).toEqual([]);
    expect(compare(net, bare).text).toMatch(/- Net {2}\(/);
  });

  it('shows a plain group, but does not mark what is in it as changed', () => {
    const page = box({ 'aws-viz.kind': 'group' });
    const c = compare(bare, planOf(page));
    expect(c.text).toContain('Worker  box: (none) → "Net"');
    expect(c.changeSet.resources).toEqual([]);
    expect(c.changeSet.other).toMatchObject([{ op: 'add', name: 'Net' }]);
  });

  it('shows a value for one environment, also next to another change of the same function', () => {
    const config = (memory: number, runtime?: string) => ({ environments: { dev: {}, prod: { defaults: { 'aws.lambda.function': { memory } } } }, ...(runtime ? { defaults: { 'aws.lambda.function': { runtime } } } : {}) });
    const [a, b] = [planOf(box(undefined), config(512)), planOf(box(undefined), config(1024))];
    const c = compare(a, b);
    expect(c.text).toMatch(/MemorySize: .*"prod":512.* → .*"prod":1024/);
    expect(c.summary.text).toMatch(/^\d+ other change/);
  });

  it('shows alarms that the config switches on', () => {
    const c = compare(bare, planOf(box(undefined), { alarms: true }));
    expect(c.text).toMatch(/\+ .*WorkerErrorsAlarm.*\(AWS::CloudWatch::Alarm\)/);
    expect(c.comment).toContain('WorkerErrorsAlarm');
  });

  it('does not repeat what a shape or an arrow already says', () => {
    const page = table();
    const faster: TestPage = { ...page, shapes: [{ ...page.shapes[0], props: { memory: '512' } }, page.shapes[1]] };
    expect(compare(planOf(page), planOf(faster)).changeSet.other).toBeUndefined();
    expect(compare(planOf({ ...page, edges: [] }), planOf(page)).changeSet.other).toBeUndefined();
  });
});

describe('removing a shape for an existing resource', () => {
  const check = (a: Plan, b: Plan) => decideCheck({ changeSet: compare(a, b).changeSet, diagnostics: [], labels: [] });
  const without: TestPage = { shapes: [table().shapes[0]] };

  it('is no loss of data', () => {
    expect(check(planOf(table(ARN)), planOf(without))).toEqual({ conclusion: 'success', reasons: [] });
    expect(compare(planOf(table(ARN)), planOf(without)).comment).not.toContain('its data can be lost');
    const bucket: TestPage = { shapes: [table().shapes[0], { id: 'b', type: 'bucket', label: 'Files', props: { external: 'arn:aws:s3:::files' } }] };
    expect(check(planOf(bucket), planOf(without)).conclusion).toBe('success');
  });

  it('still is one for a table of the project, removed or handed over', () => {
    expect(check(planOf(table()), planOf(without)).reasons[0]).toContain('Orders');
    expect(check(planOf(table()), planOf(table(ARN))).reasons[0]).toContain('Orders');
  });
});

describe('what the comment shows', () => {
  it('keeps the part in which two long values differ', () => {
    const pairs: Array<[string, string]> = [
      [ARN, ARN.replace('Orders', 'Payroll')],
      [`${'x'.repeat(200)}a${'y'.repeat(200)}`, `${'x'.repeat(200)}b${'y'.repeat(200)}`],
      ['x'.repeat(300), 'x'.repeat(301)],
      ['short', `short${'z'.repeat(100)}`],
      ['a'.repeat(100), 'b'.repeat(100)],
    ];
    for (const max of [10, 40, 60]) {
      for (const [a, b] of pairs) {
        const [x, y] = shortenPair(a, b, max);
        expect(x).not.toBe(y);
        for (const t of [x, y]) expect(t.replace(/ \(\d+ characters\)$/, '').length).toBeLessThanOrEqual(max);
      }
    }
    const { comment } = compare(planOf(table(ARN)), planOf(table(ARN.replace('Orders', 'Payroll'))));
    const row = comment.split('\n').find((l) => l.startsWith('| ~ | Orders'))!;
    expect(row).toContain('Orders →');
    expect(row).toContain('Payroll');
  });

  it('has a diagram without Markdown lists, which older versions of Mermaid refuse', () => {
    const b = planOf(table());
    const text = renderMermaid(b.model, { changeSet: changeSetFromModels(planOf({ shapes: [] , edges: [] }).model, b.model, catalog), catalog });
    expect(text).toContain('"+#160;Orders<br/>');
    for (const label of ['+ x', '- x', '* x', '1. x', '2) x', '# x']) expect(mermaidText(label)).toMatch(/^\S+#160;x$/);
    expect(mermaidText('a + b')).toBe('a + b');
  });
});
