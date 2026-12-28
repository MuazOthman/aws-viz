import * as fs from 'fs';
import * as path from 'path';
import { costMarkdown, estimateCost, formatCost, parseUsage } from '../core/cost/index.js';
import { defaultCatalog, defineConnection, defineKind, Plugin } from '../core/kinds/index.js';
import { FUNCTION } from '../core/kinds/aws/helpers.js';
import { checkCapacity } from '../core/simulate/index.js';
import { drawio, memoryProject, TestEdge, TestShape } from '../testing.js';

const catalog = defaultCatalog();
const modelOf = (shapes: TestShape[], edges: TestEdge[]) => memoryProject({ 'app.drawio': drawio({ shapes, edges }) }).plan().model;
const estimateOf = (shapes: TestShape[], edges: TestEdge[]) => estimateCost(modelOf(shapes, edges), { catalog });
type Estimate = ReturnType<typeof estimateOf>;
const row = (e: Estimate, id: string) => e.rows.find((r) => r.logicalId === id)!;
const sample = (name: string) => fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'Sample Files', 'patterns', name), 'utf-8');
const HOUR = 730;

describe('loops', () => {
  const retry = (fn: string, queue: string) =>
    estimateOf(
      [{ id: 'e', type: 'endpoint', label: 'POST /x', props: { 'cost.requests': '1M/month' } }, { id: 'f', type: 'function', label: fn }, { id: 'q', type: 'queue', label: queue }],
      [{ from: 'e', to: 'f' }, { from: 'f', to: 'q' }, { from: 'q', to: 'f' }],
    );

  test('the total does not depend on the names of the shapes', () => {
    const e = retry('Worker', 'Jobs');
    expect(retry('Process', 'Retry').totals).toEqual(e.totals);
    expect(retry('A', 'Z').totals).toEqual(e.totals);
    // Everything follows from the usage that is given, so there is one number.
    expect(e.rows.map((r) => r.basis)).toEqual(['usage', 'usage', 'usage']);
    expect(row(e, 'Worker').assumptions[0]).toContain("1M requests a month: one per request to 'POST /x' (the arrow back from 'Jobs' closes a loop and is not counted)");
    expect(row(e, 'Jobs').assumptions[0]).toContain('1M messages a month');
  });

  test('nor do those of a loop that nothing feeds, and of what comes after it', () => {
    const chain = (a: string, b: string, c: string) =>
      estimateOf([{ id: 'a', type: 'function', label: a }, { id: 'b', type: 'queue', label: b }, { id: 'c', type: 'topic', label: c }], [{ from: 'a', to: 'b' }, { from: 'b', to: 'a' }, { from: 'a', to: 'c' }]);
    const e = chain('Ping', 'Pong', 'Out');
    expect(e.totals).toEqual(chain('Z', 'A', 'M').totals);
    expect(e.totals).toEqual(chain('M', 'Z', 'A').totals);
    expect(row(e, 'Out').basis).toBe('range');
    expect(row(e, 'Out').medium).toBeGreaterThan(0);
  });

  test('the shipped WebSocket sample keeps its total when a shape is renamed', () => {
    const total = (xml: string) => estimateCost(memoryProject({ 'app.drawio': xml }).plan().model, { catalog }).totals;
    const xml = sample('websocket-chat.drawio');
    expect(xml).toContain('Broadcast');
    expect(total(xml.replaceAll('Broadcast', 'Zeta'))).toEqual(total(xml));
    expect(total(xml.replaceAll('Broadcast', 'Aa'))).toEqual(total(xml));
    // The loop starts at the API, where callers come in: its functions share its traffic.
    const e = estimateCost(memoryProject({ 'app.drawio': xml }).plan().model, { catalog });
    expect(row(e, 'SendMessage').medium).toBe(row(e, 'OnConnect').medium);
  });

  test('functions that all call each other are estimated quickly, and the same under other names', () => {
    const mesh = (label: (i: number) => string) => {
      const n = 14;
      const shapes = Array.from({ length: n }, (_, i): TestShape => ({ id: `f${i}`, type: 'function', label: label(i) }));
      const edges = shapes.flatMap((a) => shapes.filter((b) => b !== a).map((b): TestEdge => ({ id: `${a.id}-${b.id}`, from: a.id, to: b.id })));
      return estimateOf([...shapes, { id: 'e', type: 'endpoint', label: 'GET /x', props: { 'cost.requests': '1M/month' } }], [...edges, { from: 'e', to: 'f0' }]);
    };
    const started = Date.now();
    const e = mesh((i) => `Fn${i + 10}`);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(mesh((i) => `Fn${50 - i}`).totals).toEqual(e.totals);
    expect(row(e, 'Fn10').assumptions[0]).toContain('is not counted');
  });
});

describe('nothing given is a range, never $0', () => {
  test('the shipped image-resize sample', () => {
    const e = estimateCost(memoryProject({ 'app.drawio': sample('image-resize.drawio') }).plan().model, { catalog });
    expect(e.totals.low).toBeGreaterThan(0);
    expect(e.totals.low).toBeLessThan(e.totals.medium);
    expect(e.totals.medium).toBeLessThan(e.totals.high);
  });

  test.each(['bucket', 'table'])('a %s that starts the function that reads it', (type) => {
    const e = estimateOf([{ id: 's', type, label: 'Store' }, { id: 'f', type: 'function', label: 'Read' }], [{ from: 's', to: 'f' }, { from: 'f', to: 's', label: 'read' }]);
    for (const id of ['Store', 'Read']) {
      expect(row(e, id).basis).toBe('range');
      expect(row(e, id).medium).toBeGreaterThan(0);
    }
    expect(row(e, 'Store').assumptions.join(' ')).not.toContain('nothing in the diagram writes');
  });

  test('uploads from a client count as writes whose number is not known', () => {
    const shapes: TestShape[] = [{ id: 'c', type: 'client', label: 'Browser' }, { id: 'b', type: 'bucket', label: 'Uploads' }, { id: 'f', type: 'function', label: 'List', props: { 'cost.requests': '1M/month' } }];
    const read = row(estimateOf(shapes, [{ from: 'c', to: 'b' }, { from: 'f', to: 'b', label: 'read' }]), 'Uploads');
    expect(read.basis).toBe('range');
    expect(read.assumptions[0]).toContain("how much 'Browser' uploads is not given (set cost.writes)");
    const written = row(estimateOf(shapes, [{ from: 'c', to: 'b' }, { from: 'f', to: 'b', label: 'write' }]), 'Uploads');
    expect(written.basis).toBe('range');
    expect(written.assumptions[0]).toContain("uploads from 'Browser'");
  });
});

describe('buses, schedules and topics', () => {
  test('a schedule feeds a queue, and the function behind it', () => {
    const e = estimateOf(
      [{ id: 's', type: 'schedule', label: 'Tick', props: { expression: 'rate(1 minute)' } }, { id: 'q', type: 'queue', label: 'Jobs' }, { id: 'f', type: 'function', label: 'Work' }],
      [{ from: 's', to: 'q' }, { from: 'q', to: 'f' }],
    );
    expect(row(e, 'Jobs')).toMatchObject({ basis: 'usage' });
    expect(row(e, 'Jobs').assumptions[0]).toContain("43.8K messages a month: one each time 'Tick' fires");
    expect(row(e, 'Work').assumptions[0]).toContain('4.38K requests');
  });

  test('a schedule that EventBridge Scheduler runs costs money, a rule does not', () => {
    const of = (expression: string | undefined, ...types: string[]) =>
      row(
        estimateOf(
          [{ id: 's', type: 'schedule', label: 'Tick', props: { ...(expression ? { expression } : {}), 'cost.requests': '3M/month' } }, ...types.map((type, i): TestShape => ({ id: `t${i}`, type, label: `Target${i}` }))],
          types.map((_, i): TestEdge => ({ from: 's', to: `t${i}` })),
        ),
        'Tick',
      );
    for (const expression of ['rate(1 minute)', undefined]) {
      expect(of(expression, 'function').medium).toBe(0);
      for (const type of ['queue', 'topic']) expect(of(expression, type).medium).toBeCloseTo(3, 6);
      const mixed = of(expression, 'function', 'queue', 'topic');
      expect(mixed.medium).toBeCloseTo(6, 6);
      expect(mixed.assumptions.join(' ')).toMatch(/EventBridge Scheduler \(for 'Target1', 'Target2'\).*For functions: An EventBridge scheduled rule/);
    }
    // One that runs once is a job for Scheduler too, whatever it starts.
    expect(of('at(2030-01-01T00:00:00)', 'function').medium).toBeCloseTo(3, 6);
  });

  test('a bus adds its events to those of a function', () => {
    const e = estimateOf(
      [{ id: 'b', type: 'bus', label: 'Events', props: { 'cost.messages': '10M/month' } }, { id: 'f', type: 'function', label: 'Work', props: { 'cost.requests': '1000/month' } }, { id: 't', type: 'topic', label: 'News' }],
      [{ from: 'b', to: 't', label: 'source=a' }, { from: 'f', to: 't' }],
    );
    expect(row(e, 'News').assumptions[0]).toContain('10M messages a month');
    expect(row(e, 'News').assumptions[0]).toContain("one per event on 'Events', ignoring its filter");
  });

  test.each(['function', 'queue'])('two filtered arrows from a topic to one %s are one subscription, in cost and in capacity', (type) => {
    const model = modelOf(
      [{ id: 't', type: 'topic', label: 'Events', props: { 'cost.messages': '1M/month' } }, { id: 'x', type, label: 'Target' }],
      [{ from: 't', to: 'x', label: 'type=A' }, { from: 't', to: 'x', label: 'type=B' }],
    );
    const e = estimateCost(model, { catalog });
    expect(row(e, 'Target').assumptions[0]).toMatch(/: 1M (requests|messages) a month/);
    expect(row(e, 'Events').assumptions.join(' ')).toContain(type === 'function' ? 'Deliveries to 1 function ' : 'and 1 queue ');
    const load = checkCapacity(model, catalog, { rates: { Events: '100/second' } }).loads.find((l) => l.resource === 'Target')!;
    expect(load.perSecond).toBe(100);
    if (type === 'function') expect(load.invocationsPerSecond).toBe(100);
  });
});

describe('usage values', () => {
  test.each([
    ['100 rps', 100 * HOUR * 3600], ['100rps', 100 * HOUR * 3600], ['5k tps', 5000 * HOUR * 3600], ['500 rpm', 500 * HOUR * 60], ['10 hourly', 10 * HOUR], ['200 daily', (200 * HOUR) / 24],
    ['5 millions/month', 5e6], ['3 thousands', 3000], ['2 million requests/month', 2e6], ['2M messages per month', 2e6], ['40 times a day', (40 * HOUR) / 24], ['5 deliveries', 5],
  ])('%s', (text, value) => {
    expect((parseUsage('rate', text) as { value: number }).value).toBeCloseTo(value, 6);
  });

  test.each([
    ['1M req/month', 1e6], ['1M reqs', 1e6], ['100 req/s', 100 * HOUR * 3600], ['2k msgs per hour', 2000 * HOUR], ['50 ops/sec', 50 * HOUR * 3600], ['3M queries/month', 3e6], ['10 transactions/min', 10 * HOUR * 60],
    ['200 emails a day', (200 * HOUR) / 24], ['1 million page/month', 1e6],
  ])('%s, with an ordinary word for what is counted', (text, value) => {
    expect((parseUsage('rate', text) as { value: number }).value).toBeCloseTo(value, 6);
  });

  test.each(['5 dozen reqs', '2 lakh', '3 trillion req/month', '100 req/fortnight', '100 reqs fortnightly', '4 quarterly', '10 nightly', '100 rpd', '20 percent', '100 req/ms'])('%s, where a word changes the amount, is refused', (text) => {
    expect(parseUsage('rate', text)).toHaveProperty('error');
  });

  test.each(['100 rph', '100 per', '5 zillion', '5 dozens/month', '100 secondly', '20 bananas'])('%s is refused', (text) => {
    expect(parseUsage('rate', text)).toHaveProperty('error');
  });

  test('a value that is refused is reported and not used', () => {
    const e = estimateOf([{ id: 'f', type: 'function', label: 'F', props: { 'cost.requests': '100 fortnightly' } }], []);
    expect(e.diagnostics.map((d) => d.code)).toEqual(['AVZ701']);
    expect(e.rows[0].basis).toBe('range');
  });

  test('the names of the usage itself count as words', () => {
    const e = estimateOf([{ id: 'f', type: 'function', label: 'F' }, { id: 'e', type: 'endpoint', label: 'Chat', props: { apiType: 'websocket', 'cost.messages': '1M/month', 'cost.connectionMinutes': '500K minutes/month' } }], [{ from: 'e', to: 'f', label: '$default' }]);
    expect(e.diagnostics).toEqual([]);
    expect(row(e, 'Chat').assumptions.join(' ')).toContain('500K connection minutes');
  });
});

describe('what a plugin says about an arrow', () => {
  const plugin = (feed: { metric: string; from: string }): Plugin => ({
    name: 'x',
    kinds: [defineKind({
      kind: 'x.index', title: 'Index', suffix: 'Index', stateful: false, shapes: [], since: 'plugin', docs: { summary: '' }, settings: {}, emit: { sam: () => undefined },
      cost: { usage: [{ name: 'searches', aliases: ['queries'], type: 'rate', doc: '', example: '', levels: [1, 2, 3] }], priceSource: 'test', estimate: () => ({ usd: (use) => use('searches') }) },
    })],
    rules: [defineConnection({ from: FUNCTION, to: 'x.index', intent: 'read', options: {}, defaultDoc: '', creates: '', since: 'plugin', emit: { sam: () => undefined }, cost: { feeds: () => [feed] } })],
  });
  const run = (feed: { metric: string; from: string }) => {
    const c = defaultCatalog([plugin(feed)]);
    const xml = drawio({ shapes: [{ id: 'f', type: 'function', label: 'Find', props: { 'cost.requests': '40/month' } }, { id: 'i', type: 'box', label: 'Idx', props: { 'aws-viz.kind': 'x.index' } }], edges: [{ from: 'f', to: 'i' }] });
    return estimateCost(memoryProject({ 'app.drawio': xml }, undefined, c).plan().model, { catalog: c });
  };

  test('usage names may be aliases at both ends', () => {
    for (const feed of [{ metric: 'searches', from: 'requests' }, { metric: 'searches', from: 'invocations' }, { metric: 'queries', from: 'requests' }]) {
      const e = run(feed);
      expect(row(e, 'Idx')).toMatchObject({ basis: 'usage', medium: 40 });
      expect(e.diagnostics).toEqual([]);
    }
  });

  test('a usage name the target does not have is reported', () => {
    expect(run({ metric: 'nope', from: 'requests' }).diagnostics).toMatchObject([{ code: 'AVZ703', message: expect.stringContaining("'nope' is not a usage name of 'Idx'") }]);
  });
});

test('a NAT gateway is named as missing from the estimate', () => {
  const of = (props: Record<string, string>) =>
    estimateOf([{ id: 'v', type: 'box', label: 'Net', props: { 'aws-viz.kind': 'aws.vpc', ...props }, width: 400, height: 400 }, { id: 'f', type: 'function', label: 'Worker', parent: 'v' }], []);
  const e = of({ nat: 'true' });
  expect(e.warnings).toEqual([expect.stringContaining("The NAT gateway of 'Net' is not in this estimate")]);
  for (const out of [formatCost(e), costMarkdown(e)]) expect(out).toMatch(/NAT gateway of .*is not in this estimate/);
  expect(of({}).warnings).toEqual([]);
  expect(formatCost(of({}))).toContain('NAT gateways, interface endpoints');
});
