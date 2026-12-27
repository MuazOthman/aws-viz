import { createRequire } from 'module';
import * as path from 'path';
import { estimateCost } from '../core/cost/index.js';
import { importTemplate } from '../core/import/index.js';
import { importTerraformState } from '../core/import/terraform-state.js';
import { ArrowOutcome, defaultCatalog, defineConnection, defineKind, Plugin } from '../core/kinds/index.js';
import { FUNCTION } from '../core/kinds/aws/helpers.js';
import { liveOverlays, metricQueries, summarise } from '../core/live/index.js';
import { checkCapacity, walkEvent, walkFailure, walkToTest } from '../core/simulate/index.js';
import { drawio, memoryProject, TestEdge, TestShape } from '../testing.js';

const require = createRequire(import.meta.url);

const places = require(path.join(import.meta.dirname, '..', '..', 'examples', 'plugin-example')) as Plugin;

/** A stream that calls functions: the other direction from the example, where a plugin's service is the source. */
const RECORD = { Records: [{ eventSource: 'aws:kinesis', kinesis: { data: 'e30=' } }] };
const stream: Plugin = {
  name: 'stream',
  kinds: [
    defineKind({
      kind: 'x.stream', title: 'Data stream', suffix: 'Stream', stateful: false, shapes: [], since: 'plugin', docs: { summary: '' }, cfnTypes: ['AWS::MSK::Cluster'],
      settings: { shards: { type: 'number', doc: 'Shards.', default: 1 } },
      emit: { sam: (r, ctx) => ctx.t.resource(r.id, r.logicalId, { Type: 'AWS::MSK::Cluster', Properties: { ShardCount: r.settings.shards } }) },
      cost: {
        usage: [
          { name: 'records', type: 'rate', doc: 'Records.', example: '1M/month', levels: [1000, 10_000, 100_000] },
          { name: 'size', type: 'size', doc: 'Size.', example: '1KB', default: 1024 },
          { name: 'kept', type: 'storage', doc: 'Kept.', example: '5GB' },
        ],
        priceSource: 'made up for this test.',
        estimate: (r, ctx) => ({ usd: (use) => Number(r.settings.shards) * ctx.hoursPerMonth * 0.01 + use('records') * use('size') * 1e-9 + use('kept') }),
      },
      simulate: { capacity: (r, load) => [{ what: 'Records for the shards', value: load.perSecond, unit: 'records/second', limit: Number(r.settings.shards) * 1000, source: 'its shards', fromDiagram: true }], whileUnavailable: () => 'Records already in the stream stay for a day.' },
      live: { metrics: (r, id) => [{ key: 'age', label: 'Iterator age', namespace: 'AWS/Kinesis', metricName: 'Age', dimensions: { StreamName: id }, stat: 'Maximum', unit: 'ms' }], judge: (v) => ({ health: v.age > 1000 ? 'error' : 'ok', reasons: v.age > 1000 ? ['Readers are behind.'] : [] }) },
      import: { settings: (r) => ({ shards: r.properties.ShardCount }), terraform: { aws_msk_cluster: { read: (r) => ({ type: 'AWS::MSK::Cluster', properties: { ShardCount: r.attributes.shard_count } }) } } },
    }),
  ],
  rules: [
    defineConnection({
      from: 'x.stream', to: FUNCTION, intent: 'invoke', options: { batch: { type: 'number', doc: 'Batch.', default: 100 } }, defaultDoc: '', creates: '', since: 'plugin', emit: { sam: () => undefined },
      trigger: () => ({ type: 'KinesisStreamEvent', imports: ['KinesisStreamEvent'], sample: RECORD, what: 'records' }),
      cost: { feeds: (c) => [{ metric: 'requests', from: 'records', times: 1 / Number(c.options.batch) }] },
      simulate: {
        follow: (_c, event): ArrowOutcome => (event?.skip ? { outcome: 'filtered-out', reason: 'The filter drops it.' } : { reason: 'Lambda reads the shard.', event: RECORD }),
        delivery: (c) => ({ mode: 'stream', batch: Number(c.options.batch), retries: 'until the record expires' }),
        load: (c) => ({ batch: Number(c.options.batch) }),
        failure: () => ({ retries: 'until the record expires', saved: 'The shard waits.', lost: 'Records older than a day.', source: 'https://docs.aws.amazon.com/lambda/latest/dg/with-kinesis.html' }),
      },
      import: {
        arrows: (resources, refs) =>
          resources.filter((r) => r.type === 'AWS::Lambda::EventSourceMapping' && refs(r.properties.EventSourceArn).length > 0).map((r) => ({ from: refs(r.properties.EventSourceArn)[0], to: refs(r.properties.FunctionName)[0], label: `batch=${r.properties.BatchSize}`, because: `mapping '${r.id}'`, evidence: r.id })),
      },
    }),
  ],
};
const boom = () => {
  throw new Error('kaboom');
};

const S: Record<string, TestShape> = {
  find: { id: 'find', type: 'function', label: 'Find', props: { 'cost.requests': '1M/month' } },
  idx: { id: 'idx', type: 'box', label: 'Places', props: { 'aws-viz.kind': 'example.location.placeindex' } },
  str: { id: 'str', type: 'box', label: 'Clicks', props: { 'aws-viz.kind': 'x.stream', shards: '2' } },
  work: { id: 'work', type: 'function', label: 'Work' },
};
const setup = (plugins: Plugin[], shapes: TestShape[], edges: TestEdge[]) => {
  const catalog = defaultCatalog(plugins);
  const p = memoryProject({ 'app.drawio': drawio({ shapes, edges }) }, undefined, catalog).plan();
  expect(p.changeSet.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
  return { catalog, model: p.model };
};
const search = () => setup([places], [S.find, S.idx], [{ id: 'a', from: 'find', to: 'idx' }]);
const clicks = (props: Record<string, string> = {}) => setup([stream], [{ ...S.str, props: { ...S.str.props, ...props } }, S.work], [{ id: 'b', from: 'str', to: 'work' }]);
/** The plugin with some hooks of its kind or its rule replaced. */
const broken = (kind: object, rule: object = {}): Plugin => ({ ...stream, kinds: [{ ...stream.kinds![0], ...kind }], rules: [{ ...stream.rules![0], ...rule }] });

describe('cost', () => {
  test('usage follows the arrow to a service from a plugin, and the row says whose price it is', () => {
    const { model, catalog } = search();
    const e = estimateCost(model, { catalog });
    const row = e.rows.find((r) => r.logicalId === 'Places')!;
    expect(row).toMatchObject({ estimated: true, basis: 'usage', medium: 500 });
    expect(row.assumptions.join(' ')).toContain('Prices from a plugin, not checked by aws-viz');
    expect(e.totals.medium).toBeGreaterThan(500);
    expect(e.warnings).toEqual(['Prices from plugins, which aws-viz has not checked, are used for: Places.']);
    expect(e.diagnostics).toEqual([]);
  });

  test('usage flows from a plugin service into a built-in one, with every kind of default', () => {
    const given = clicks({ 'cost.records': '1M/month', 'cost.kept': '3GB' });
    const e = estimateCost(given.model, { catalog: given.catalog });
    const row = (name: string) => e.rows.find((r) => r.logicalId === name)!;
    expect(row('Clicks').medium).toBeCloseTo(2 * 730 * 0.01 + 1e6 * 1024 * 1e-9 + 3, 6);
    expect(row('Work').assumptions.join(' ')).toMatch(/10K|10,000/);
    const open = clicks();
    const range = estimateCost(open.model, { catalog: open.catalog }).rows.find((r) => r.logicalId === 'Clicks')!;
    expect(range.basis).toBe('range');
    expect(range.low).toBeLessThan(range.high);
    expect(range.assumptions.join(' ')).toContain('kept');
  });

  test('a wrong usage name lists the ones of the plugin', () => {
    const { model, catalog } = clicks({ 'cost.nope': '1' });
    expect(estimateCost(model, { catalog }).diagnostics.find((d) => d.code === 'AVZ702')).toMatchObject({ message: expect.stringContaining('nope') });
  });

  test.each([
    ['throws', boom],
    ['gives no number', () => ({ usd: () => NaN })],
    ['gives a negative price', () => ({ usd: () => -1 })],
    ['reads a usage it does not have', () => ({ usd: (use: (n: string) => number) => use('other') })],
  ])('a price model that %s leaves its row out, visibly', (_what, estimate) => {
    const { model, catalog } = setup([broken({ cost: { ...stream.kinds![0].cost, estimate } })], [S.str], []);
    const e = estimateCost(model, { catalog });
    expect(e.rows[0]).toMatchObject({ estimated: false, medium: 0 });
    expect(e.diagnostics.map((d) => d.code)).toEqual(['AVZ703']);
  });

  test('a plugin can say that it has no price', () => {
    const { model, catalog } = setup([broken({ cost: { ...stream.kinds![0].cost, estimate: () => 'no price in this region.' } })], [S.str], []);
    const e = estimateCost(model, { catalog });
    expect(e.rows[0].assumptions).toEqual(['Not estimated: no price in this region. It is not in the total.']);
    expect(e.diagnostics).toEqual([]);
  });

  test('feeds that can not be used are reported', () => {
    for (const feeds of [boom, () => [{ metric: 'requests', from: 'nope' }], () => [{ metric: 'requests', from: 'records', times: 0 }]]) {
      const { model, catalog } = setup([broken({}, { cost: { feeds } })], [S.str, S.work], [{ id: 'b', from: 'str', to: 'work' }]);
      expect(estimateCost(model, { catalog }).diagnostics.map((d) => d.code)).toEqual(['AVZ703']);
    }
  });
});

describe('simulation', () => {
  test('events, delivery and generated tests follow the rule of the plugin', () => {
    const { model, catalog } = clicks();
    const walk = walkEvent(model, catalog, { start: 'Clicks', event: { a: 1 } });
    expect(walk.steps[0]).toMatchObject({ outcome: 'delivered', reason: 'Lambda reads the shard.', event: RECORD, delivery: { mode: 'stream', batch: 100 } });
    expect(walkToTest(walk)).toContain('aws:kinesis');
    // Without a known event, the sample of the trigger is used.
    expect(walkToTest(walkEvent(...([model, catalog, { start: 'Clicks' }] as const)))).toContain('aws:kinesis');
    expect(walkEvent(model, catalog, { start: 'Clicks', event: { skip: true } }).steps[0].outcome).toBe('filtered-out');
    const ends = search();
    expect(walkEvent(ends.model, ends.catalog, { start: 'Find' }).steps).toHaveLength(1);
  });

  test('capacity uses the limits and the batch of the plugin', () => {
    const { model, catalog } = clicks();
    const report = checkCapacity(model, catalog, { rates: { Clicks: '3000/second' } });
    expect(report.findings.find((f) => f.what === 'Records for the shards')).toMatchObject({ value: 3000, status: 'exceeded' });
    expect(report.loads.find((r) => r.resource === 'Work')).toMatchObject({ invocationsPerSecond: 30 });
  });

  test('failures are described by the plugin, and marked as such', () => {
    const { model, catalog } = clicks();
    expect(walkFailure(model, catalog, { break: 'Work' }).lines[0]).toMatchObject({ saved: 'The shard waits.', rule: 'plugin', ruleText: expect.stringContaining('not checked') });
    expect(JSON.stringify(walkFailure(model, catalog, { break: 'Clicks' }))).toContain('Records already in the stream stay for a day.');
  });

  test('hooks that throw are assumed around, and said', () => {
    const rule = { simulate: { follow: boom, delivery: boom, load: boom, failure: boom }, trigger: undefined };
    const { model, catalog } = setup([broken({ simulate: { capacity: boom, whileUnavailable: boom } }, rule)], [S.str, S.work], [{ id: 'b', from: 'str', to: 'work' }]);
    expect(walkEvent(model, catalog, { start: 'Clicks' }).steps[0]).toMatchObject({ outcome: 'delivered', assumed: true, reason: expect.stringContaining('kaboom') });
    expect(JSON.stringify(checkCapacity(model, catalog, { rates: { Clicks: '10/second' } }).notes).match(/kaboom/g)).toHaveLength(2);
    expect(walkFailure(model, catalog, { break: 'Work' }).notes.join()).toContain('kaboom');
    expect(walkFailure(model, catalog, { break: 'Clicks' }).notes.join()).toContain('kaboom');
  });
});

describe('live metrics', () => {
  const now = '2026-01-01T00:00:00.000Z';
  const snapshot = (s: ReturnType<typeof setup>, ids: Record<string, string>, value: (key: string) => number) => {
    const queries = metricQueries(s.model, s.catalog, ids, { minutes: 60 });
    const results = queries.map((x) => ({ id: x.id, value: value(x.key), timestamps: [now], values: [value(x.key)] }));
    return summarise(s.model, results as never, { now, minutes: 60, stack: 'app', queries, catalog: s.catalog, notes: [] });
  };

  test('are asked for with the physical ID, and failures decide the health', () => {
    const s = search();
    const queries = metricQueries(s.model, s.catalog, { Places: 'dev-Places' }, { minutes: 60 });
    expect(queries.map((x) => [x.key, x.namespace, JSON.stringify(x.dimensions).includes('dev-Places')])).toEqual([['searches', 'AWS/Location', true], ['errors', 'AWS/Location', true], ['latency', 'AWS/Location', true]]);
    expect(metricQueries(s.model, s.catalog, {}, { minutes: 60 })).toEqual([]);
    const health = (errors: number) => {
      const live = snapshot(s, { Places: 'dev-Places' }, (k) => (k === 'errors' ? errors : 100));
      expect(liveOverlays(live)).toBeDefined();
      return live.resources.find((r) => r.logicalId === 'Places')!.health;
    };
    expect([health(0), health(1), health(50)]).toEqual(['ok', 'warning', 'error']);
  });

  test('can be judged by the plugin', () => {
    const s = clicks();
    expect(snapshot(s, { Clicks: 'c' }, () => 5000).resources.find((r) => r.logicalId === 'Clicks')).toMatchObject({ health: 'error', reasons: ['Readers are behind.'] });
    const bad = setup([broken({ live: { ...stream.kinds![0].live, judge: boom } })], [S.str], []);
    expect(snapshot(bad, { Clicks: 'c' }, () => 5000).resources[0]).toMatchObject({ health: 'unknown', reasons: [expect.stringContaining('kaboom')] });
  });

  test('a plugin that fails, or names a metric badly, is reported', () => {
    const metric = stream.kinds![0].live!.metrics({} as never, 'x', () => undefined)[0];
    for (const metrics of [boom, () => [{ ...metric, key: 'Bad Key' }], () => [metric, metric]]) {
      const s = setup([broken({ live: { metrics } })], [S.str], []);
      const problems: string[] = [];
      expect(metricQueries(s.model, s.catalog, { Clicks: 'c' }, { minutes: 60, problems })).toEqual([]);
      expect(problems).toHaveLength(1);
    }
  });
});

describe('import', () => {
  const ARN = 'arn:aws:geo:eu-west-1:111122223333:place-index/shop-places';
  const state = (resources: Array<{ type: string; name: string; attributes: object; sensitive?: unknown[] }>) => ({
    version: 4, terraform_version: '1.9.0', serial: 1, lineage: 'x', outputs: {},
    resources: resources.map((r) => ({ mode: 'managed', type: r.type, name: r.name, provider: 'provider["registry.terraform.io/hashicorp/aws"]', instances: [{ schema_version: 0, attributes: r.attributes, sensitive_attributes: r.sensitive ?? [] }] })),
  });
  const role = { type: 'aws_iam_role', name: 'find', attributes: { id: 'find-role', name: 'find-role', arn: 'arn:aws:iam::111122223333:role/find-role', assume_role_policy: '{}' } };
  const fn = { type: 'aws_lambda_function', name: 'find', attributes: { id: 'find', function_name: 'find', arn: 'arn:aws:lambda:eu-west-1:111122223333:function:find', role: role.attributes.arn, runtime: 'nodejs22.x', environment: [{ variables: { INDEX: 'shop-places' } }] } };
  const policy = { type: 'aws_iam_role_policy', name: 'find', attributes: { id: 'find-role:p', name: 'p', role: 'find-role', policy: JSON.stringify({ Statement: [{ Effect: 'Allow', Action: 'geo:SearchPlaceIndexForText', Resource: ARN }] }) } };
  const index = { type: 'aws_location_place_index', name: 'places', attributes: { index_name: 'shop-places', index_arn: ARN, data_source: 'Here', tags: { team: 'maps', api_token: 'hunter2hunter2' } } };

  test('Terraform state: the service, its settings, and the arrow from the permission', () => {
    const catalog = defaultCatalog([places]);
    const result = importTerraformState(state([role, fn, policy, index]), { catalog });
    const shape = result.resources.find((r) => r.kind === 'example.location.placeindex')!;
    expect(shape).toMatchObject({ logicalId: 'Places', properties: { provider: 'Here' } });
    expect(result.connections).toEqual([expect.objectContaining({ from: 'Find', to: 'Places', confidence: 'certain' })]);
    expect(JSON.stringify(result)).not.toContain('hunter2');
    // Without the plugin it is a plain box, as before.
    expect(importTerraformState(state([index]), { catalog: defaultCatalog() }).resources.map((r) => r.kind)).not.toContain('example.location.placeindex');
  });

  test('a secret that a plugin copies is still left out, and said', () => {
    const leaky = broken({ import: { terraform: { aws_msk_cluster: { read: () => ({ type: 'AWS::MSK::Cluster', properties: { Password: 'hunter2hunter2', ShardCount: 2 } }) } }, settings: (r: { properties: object }) => r.properties } });
    const result = importTerraformState(state([{ type: 'aws_msk_cluster', name: 's', attributes: { id: 's', name: 's' } }]), { catalog: defaultCatalog([leaky]) });
    expect(JSON.stringify(result)).not.toContain('hunter2');
    expect(result.notes.map((n) => n.message).join()).toContain("'Password'");
  });

  test('a template: settings and arrows, and the mapping is part of the arrow', () => {
    const template = JSON.stringify({
      Resources: {
        Clicks: { Type: 'AWS::MSK::Cluster', Properties: { ShardCount: 4 } },
        Work: { Type: 'AWS::Serverless::Function', Properties: { Runtime: 'nodejs22.x' } },
        Map: { Type: 'AWS::Lambda::EventSourceMapping', Properties: { EventSourceArn: { 'Fn::GetAtt': ['Clicks', 'Arn'] }, FunctionName: { Ref: 'Work' }, BatchSize: 50 } },
      },
    });
    const result = importTemplate(JSON.parse(template), { catalog: defaultCatalog([stream]) });
    expect(result.resources.map((r) => [r.logicalId, r.kind, r.properties.shards])).toEqual([['Clicks', 'x.stream', '4'], ['Work', FUNCTION, undefined]]);
    expect(result.connections).toEqual([expect.objectContaining({ from: 'Clicks', to: 'Work', label: 'batch=50', folded: ['Map'], confidence: 'certain' })]);
    const failing = importTemplate(JSON.parse(template), { catalog: defaultCatalog([broken({ import: { settings: boom } }, { import: { arrows: boom } })]) });
    expect(failing.resources.map((r) => r.logicalId)).toEqual(expect.arrayContaining(['Clicks', 'Work']));
    expect(failing.notes.map((n) => n.message).join().match(/kaboom/g)).toHaveLength(2);
  });

  test('a reader that fails, or points nowhere, leaves a plain box and a note', () => {
    for (const read of [boom, () => ({ partOf: 'Nobody' })]) {
      const result = importTerraformState(state([{ type: 'aws_msk_cluster', name: 'clicks', attributes: { id: 'c', name: 'c' } }]), { catalog: defaultCatalog([broken({ import: { terraform: { aws_msk_cluster: { read } } } })]) });
      expect(result.resources).toHaveLength(1);
      expect(result.notes.map((n) => n.message).join()).toContain('is shown as a plain box');
    }
  });
});
