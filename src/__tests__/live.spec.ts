import { defaultCatalog } from '../core/kinds/index.js';
import {
  batchQueries,
  estimateMetricCount,
  formatTrace,
  LIVE_CSP,
  LIVE_THRESHOLDS,
  liveOverlays,
  metricDataQueries,
  metricQueries,
  MetricResult,
  NO_LIVE_METRICS,
  NO_TAGGED_SPEND,
  readSpend,
  renderLiveHtml,
  spendArguments,
  spendPeriod,
  summarise,
  traceOverlays,
  tracePath,
} from '../core/live/index.js';
import type { AppModel } from '../core/model.js';
import { renderSvg } from '../core/render/index.js';
import { drawio, memoryProject, TestPage } from '../testing.js';

const catalog = defaultCatalog();
const NOW = '2026-03-14T12:00:30.000Z';

const page = (): TestPage => ({
  shapes: [
    { id: 'e', type: 'endpoint', label: 'GET /items' },
    { id: 'f', type: 'function', label: 'Get Items' },
    { id: 'w', type: 'function', label: 'Worker' },
    { id: 't', type: 'table', label: 'Items' },
    { id: 'q', type: 'queue', label: 'Jobs', props: { dlq: 'true', visibility: '60' } },
    { id: 'a', type: 'topic', label: 'Alerts' },
    { id: 'b', type: 'bus', label: 'Shop' },
    { id: 'u', type: 'bucket', label: 'Uploads' },
  ],
  edges: [
    { from: 'e', to: 'f' },
    { from: 'f', to: 't', label: 'read' },
    { from: 'f', to: 'q' },
    { from: 'q', to: 'w' },
    { from: 'a', to: 'w' },
    { from: 'b', to: 'w', label: 'detail-type=OrderPlaced' },
    { from: 'w', to: 'u', label: 'write' },
  ],
});
const modelOf = (p: TestPage = page()): AppModel => memoryProject({ 'app.drawio': drawio(p) }).plan().model;

/** Physical IDs as `aws cloudformation describe-stack-resources` gives them, per type. */
const PHYSICAL: Record<string, string> = {
  GetItems: 'shop-GetItems-1A2B3C',
  Worker: 'shop-Worker-4D5E6F',
  Items: 'shop-Items-7G8H9I',
  Jobs: 'https://sqs.eu-west-1.amazonaws.com/111122223333/shop-Jobs-AAAA',
  JobsDLQ: 'https://sqs.eu-west-1.amazonaws.com/111122223333/shop-JobsDLQ-BBBB',
  Alerts: 'arn:aws:sns:eu-west-1:111122223333:shop-Alerts-CCCC',
  Shop: 'dev-Shop',
  WorkerShopRule: 'dev-Shop|shop-WorkerShopRule-DDDD',
  HttpApiResource: 'a1b2c3d4e5',
  Uploads: 'shop-uploads-eeee',
};

const model = modelOf();
const idOf = (logicalId: string) => model.resources.find((r) => r.logicalId === logicalId)!.id;
const indexOf = (logicalId: string) => model.resources.findIndex((r) => r.logicalId === logicalId);
/** Results for one resource: `{ errors: 12 }` becomes the result of the query `q<index>_errors`. */
const results = (logicalId: string, values: Record<string, number | number[] | undefined>, fetchedAt?: string): MetricResult[] =>
  Object.entries(values).map(([key, v]) => ({ id: `q${indexOf(logicalId)}_${key}`, values: v === undefined ? [] : Array.isArray(v) ? v : [v], status: 'Complete', ...(fetchedAt ? { fetchedAt } : {}) }));
const one = (logicalId: string, values: Record<string, number | number[] | undefined>, m: AppModel = model) => summarise(m, results(logicalId, values), { now: NOW }).resources.find((r) => r.logicalId === logicalId)!;

describe('metric queries (X-07)', () => {
  const queries = metricQueries(model, catalog, PHYSICAL, { minutes: 15 });
  const of = (logicalId: string) => queries.filter((q) => q.logicalId === logicalId).map((q) => `${q.namespace} ${q.metricName} ${q.stat} ${q.dimensions.map((d) => `${d.Name}=${d.Value}`).join(',')}`);

  test('per kind: the metrics, the statistic and the dimension CloudWatch wants', () => {
    expect(of('GetItems')).toEqual([
      'AWS/Lambda Invocations Sum FunctionName=shop-GetItems-1A2B3C',
      'AWS/Lambda Errors Sum FunctionName=shop-GetItems-1A2B3C',
      'AWS/Lambda Throttles Sum FunctionName=shop-GetItems-1A2B3C',
      'AWS/Lambda Duration p99 FunctionName=shop-GetItems-1A2B3C',
    ]);
    // A queue is known to CloudFormation by its URL and to CloudWatch by its name. dlq=true adds the depth of the dead-letter queue.
    expect(of('Jobs')).toEqual([
      'AWS/SQS ApproximateNumberOfMessagesVisible Maximum QueueName=shop-Jobs-AAAA',
      'AWS/SQS ApproximateAgeOfOldestMessage Maximum QueueName=shop-Jobs-AAAA',
      'AWS/SQS ApproximateNumberOfMessagesVisible Maximum QueueName=shop-JobsDLQ-BBBB',
    ]);
    expect(of('Items')).toEqual([
      'AWS/DynamoDB ConsumedReadCapacityUnits Sum TableName=shop-Items-7G8H9I',
      'AWS/DynamoDB ConsumedWriteCapacityUnits Sum TableName=shop-Items-7G8H9I',
      'AWS/DynamoDB ReadThrottleEvents Sum TableName=shop-Items-7G8H9I',
      'AWS/DynamoDB WriteThrottleEvents Sum TableName=shop-Items-7G8H9I',
    ]);
    // An HTTP route is part of the one API of the stack.
    expect(of('GETitems')).toEqual(['AWS/ApiGateway Count Sum ApiId=a1b2c3d4e5', 'AWS/ApiGateway 4xx Sum ApiId=a1b2c3d4e5', 'AWS/ApiGateway 5xx Sum ApiId=a1b2c3d4e5', 'AWS/ApiGateway Latency p99 ApiId=a1b2c3d4e5']);
    // A topic is known to CloudFormation by its ARN.
    expect(of('Alerts')).toEqual(['AWS/SNS NumberOfMessagesPublished Sum TopicName=shop-Alerts-CCCC', 'AWS/SNS NumberOfNotificationsFailed Sum TopicName=shop-Alerts-CCCC']);
    // The rule the arrow Shop → Worker became; on a custom bus its physical ID is "<bus>|<rule>".
    expect(of('Shop')).toEqual(['AWS/Events Invocations Sum EventBusName=dev-Shop,RuleName=shop-WorkerShopRule-DDDD', 'AWS/Events FailedInvocations Sum EventBusName=dev-Shop,RuleName=shop-WorkerShopRule-DDDD']);
  });

  test('a bucket gets no query, and the reason is stated', () => {
    expect(of('Uploads')).toEqual([]);
    expect(NO_LIVE_METRICS['aws.s3.bucket']).toContain('request metrics are opt-in');
    const bucket = summarise(model, [], { now: NOW }).resources.find((r) => r.logicalId === 'Uploads')!;
    expect(bucket).toMatchObject({ health: 'unknown', headline: 'no metrics', reasons: [NO_LIVE_METRICS['aws.s3.bucket']] });
  });

  test('IDs are valid for GetMetricData, unique, and lead back to the resource', () => {
    expect(queries).toHaveLength(23);
    for (const q of queries) expect(q.id).toMatch(/^[a-z][a-zA-Z0-9_]*$/);
    expect(new Set(queries.map((q) => q.id)).size).toBe(queries.length);
    for (const q of queries) {
      expect(model.resources[Number(/^q(\d+)_/.exec(q.id)![1])].id).toBe(q.resourceId);
      expect(q.period).toBe(900);
    }
    expect(metricDataQueries(queries.slice(0, 1))).toEqual([{ Id: `q${indexOf('Alerts')}_published`, MetricStat: { Metric: { Namespace: 'AWS/SNS', MetricName: 'NumberOfMessagesPublished', Dimensions: [{ Name: 'TopicName', Value: 'shop-Alerts-CCCC' }] }, Period: 900, Stat: 'Sum' }, ReturnData: true }]);
  });

  test('only what is deployed is asked for; the estimate before any call is the most that can be asked', () => {
    expect(metricQueries(model, catalog, {}, { minutes: 15 })).toEqual([]);
    expect(metricQueries(model, catalog, { GetItems: 'fn' }, { minutes: 5 }).map((q) => [q.id, q.period])).toEqual([`q${indexOf('GetItems')}_invocations`, `q${indexOf('GetItems')}_errors`, `q${indexOf('GetItems')}_throttles`, `q${indexOf('GetItems')}_p99`].map((id) => [id, 300]));
    expect(estimateMetricCount(model, catalog)).toBe(23);
    // Hostile keys in the map of physical IDs are not picked up through the prototype.
    expect(metricQueries(model, catalog, JSON.parse('{"__proto__":{"GetItems":"x"}}') as Record<string, string>, { minutes: 15 })).toEqual([]);
  });

  test('batches respect the limit of the API', () => {
    const many = Array.from({ length: 1201 }, (_, i) => i);
    expect(batchQueries(many).map((b) => b.length)).toEqual([500, 500, 201]);
    expect(batchQueries(many, 5000).map((b) => b.length)).toEqual([500, 500, 201]);
    expect(batchQueries(many.slice(0, 120), 50).map((b) => b.length)).toEqual([50, 50, 20]);
  });
});

describe('health, by the thresholds of LIVE_THRESHOLDS', () => {
  test('the thresholds are the documented ones', () => {
    expect(LIVE_THRESHOLDS).toEqual({ errorRate: 0.05, queueAgeVisibilityMultiple: 4, defaultVisibilitySeconds: 30, anyAbove: 0 });
  });

  test('function: no errors is ok; any error or throttle is a warning; more than 5% errors is an error', () => {
    expect(one('GetItems', { invocations: 340, errors: 0, throttles: 0, p99: 120 })).toMatchObject({ health: 'ok', headline: '340 calls · p99 120 ms', reasons: [] });
    // 12 errors in 340 calls = 3.53%, not above 5%: a warning.
    expect(one('GetItems', { invocations: 340, errors: 12, throttles: 0, p99: 840 })).toMatchObject({ health: 'warning', headline: '12 errors · p99 840 ms', reasons: ['12 errors in the window.'] });
    // 17 errors in 340 calls = exactly 5%: not above, still a warning.
    expect(one('GetItems', { invocations: 340, errors: 17 }).health).toBe('warning');
    // 18 errors in 340 calls = 5.29%, above 5%: an error.
    expect(one('GetItems', { invocations: 340, errors: 18, p99: 2500 })).toMatchObject({ health: 'error', headline: '18 errors · p99 2.5 s', reasons: ['18 errors out of 340 calls: 5.3%, above 5%.'] });
    expect(one('GetItems', { invocations: 100, errors: 0, throttles: 3 })).toMatchObject({ health: 'warning', headline: '100 calls · 3 throttles', reasons: ['3 throttles in the window.'] });
  });

  test('several numbers in the window: totals add up, and the worst p99 counts', () => {
    // 200 + 140 = 340 calls, 10 + 8 = 18 errors: 5.29%, an error. The p99 shown is the larger one.
    expect(one('GetItems', { invocations: [200, 140], errors: [10, 8], p99: [300, 910] })).toMatchObject({ health: 'error', headline: '18 errors · p99 910 ms' });
  });

  test('missing metrics are unknown, never ok', () => {
    expect(one('GetItems', { invocations: undefined, errors: undefined, throttles: undefined, p99: undefined })).toMatchObject({ health: 'unknown', headline: 'no data' });
    expect(one('GetItems', { invocations: undefined }).reasons[0]).toContain('That is not the same as healthy');
    // Nothing asked at all (not in the stack): unknown as well.
    expect(summarise(model, [], { now: NOW }).resources.every((r) => r.health === 'unknown')).toBe(true);
    // A result CloudWatch could not compute is not a zero.
    const failed = summarise(model, [{ id: `q${indexOf('GetItems')}_errors`, values: [0], status: 'InternalError' }], { now: NOW }).resources.find((r) => r.logicalId === 'GetItems')!;
    expect(failed.health).toBe('unknown');
    expect(failed.metrics[0].value).toBeUndefined();
  });

  test('queue: a message older than 4 × the visibility timeout is a warning; anything in the dead-letter queue is an error', () => {
    // Jobs has visibility=60, so the limit is 4 × 60 = 240 s.
    expect(one('Jobs', { depth: 3, age: 240, dlqdepth: 0 })).toMatchObject({ health: 'ok', headline: '3 waiting · oldest 4 min' });
    expect(one('Jobs', { depth: 3, age: 241, dlqdepth: 0 })).toMatchObject({ health: 'warning', reasons: ['The oldest message has waited 4 min, more than 4 × the visibility timeout of 60 s.'] });
    expect(one('Jobs', { depth: 0, age: 0, dlqdepth: 2 })).toMatchObject({ health: 'error', headline: '0 waiting · 2 in DLQ', reasons: ['2 messages in the dead-letter queue.'] });
    // Without a visibility setting, the default of SQS (30 s) is used: the limit is 120 s.
    const plain = modelOf({ shapes: [{ id: 'q', type: 'queue', label: 'Plain' }] });
    const at = (age: number) => summarise(plain, [{ id: 'q0_depth', values: [1] }, { id: 'q0_age', values: [age] }], { now: NOW }).resources[0].health;
    expect([at(120), at(121)]).toEqual(['ok', 'warning']);
  });

  test('a queue that another queue names as its dead-letter queue: anything in it is an error', () => {
    const m = modelOf({ shapes: [{ id: 'q', type: 'queue', label: 'Jobs', props: { dlq: 'Failed' } }, { id: 'd', type: 'queue', label: 'Failed' }] });
    const i = m.resources.findIndex((r) => r.logicalId === 'Failed');
    const failed = (depth: number) => summarise(m, [{ id: `q${i}_depth`, values: [depth] }], { now: NOW }).resources[i];
    expect(failed(0).health).toBe('ok');
    expect(failed(1)).toMatchObject({ health: 'error', reasons: ['1 message in this dead-letter queue.'] });
  });

  test('table, API, topic and bus', () => {
    expect(one('Items', { read: 1200, write: 30, readthrottles: 0, writethrottles: 0 })).toMatchObject({ health: 'ok', headline: '1.2k RCU · 30 WCU' });
    // 2 + 3 = 5 throttled requests: a warning.
    expect(one('Items', { read: 10, write: 5, readthrottles: 2, writethrottles: 3 })).toMatchObject({ health: 'warning', reasons: ['5 throttled requests in the window.'] });
    expect(one('GETitems', { count: 1000, clienterrors: 400, servererrors: 0, p99: 85 })).toMatchObject({ health: 'ok', headline: '1k req · p99 85 ms' });
    // 50 of 1000 requests = 5%: a warning. 51 of 1000 = 5.1%: an error.
    expect(one('GETitems', { count: 1000, servererrors: 50 }).health).toBe('warning');
    expect(one('GETitems', { count: 1000, servererrors: 51, p99: 85 })).toMatchObject({ health: 'error', headline: '51 5xx · p99 85 ms' });
    // 1 of 40 deliveries failed = 2.5%: a warning. 3 of 40 = 7.5%: an error.
    expect(one('Alerts', { published: 40, failed: 1 })).toMatchObject({ health: 'warning', headline: '1 failed · 40 published' });
    expect(one('Alerts', { published: 40, failed: 3 }).health).toBe('error');
    // Rules add up: the bus has one here. 1 of 12 = 8.3%: an error.
    expect(one('Shop', { invocations_0: 12, failed_0: 0 })).toMatchObject({ health: 'ok', headline: '12 delivered' });
    expect(one('Shop', { invocations_0: 12, failed_0: 1 })).toMatchObject({ health: 'error', headline: '1 failed · 12 delivered' });
  });

  test('every number carries when it was read and how old it is', () => {
    const snapshot = summarise(model, [...results('GetItems', { invocations: 5, errors: 0 }, '2026-03-14T11:59:45.000Z'), ...results('Worker', { invocations: 1 })], { now: NOW, minutes: 30, stack: 'shop' });
    expect(snapshot).toMatchObject({ stack: 'shop', now: NOW, minutes: 30 });
    const fn = snapshot.resources.find((r) => r.logicalId === 'GetItems')!;
    // 12:00:30 − 11:59:45 = 45 s.
    expect(fn).toMatchObject({ asOf: '2026-03-14T11:59:45.000Z', ageSeconds: 45 });
    expect(fn.metrics.map((m) => [m.key, m.value, m.ageSeconds])).toEqual([['errors', 0, 45], ['invocations', 5, 45]]);
    expect(snapshot.resources.find((r) => r.logicalId === 'Worker')).toMatchObject({ asOf: NOW, ageSeconds: 0 });
    // Results for something that is not in the model are ignored.
    expect(summarise(model, [{ id: 'q999_errors', values: [1] }, { id: 'DROP TABLE', values: [1] }], { now: NOW }).resources.every((r) => r.metrics.length === 0)).toBe(true);
  });
});

describe('overlays', () => {
  const snapshot = summarise(model, [...results('GetItems', { invocations: 340, errors: 12, p99: 840 }), ...results('Worker', { invocations: 340, errors: 18 }), ...results('Items', { read: 5, write: 1 })], { now: NOW });

  test('one short label per shape with numbers; ! marks a warning and !! an error', () => {
    expect(liveOverlays(snapshot)).toEqual({ [idOf('GetItems')]: '! 12 errors · p99 840 ms', [idOf('Worker')]: '!! 18 errors', [idOf('Items')]: '5 RCU · 1 WCU' });
  });

  test('renderSvg draws them', () => {
    const svg = renderSvg(model, { overlays: liveOverlays(snapshot) });
    expect(svg).toContain(`data-overlay-for="${idOf('GetItems')}"`);
    expect(svg).toContain('! 12 errors · p99 840 ms');
  });
});

describe('the page', () => {
  const HOSTILE = '</td></table><script>alert(1)</script><img src=https://evil.example/x.png onerror="alert(2)">';
  // draw.io labels are HTML and the parser removes tags, so the hostile text is put where a plugin or a later change could put it.
  const hostileModel = modelOf({ shapes: [{ id: 'f', type: 'function', label: 'Fn' }, { id: 'q', type: 'queue', label: 'Jobs' }], edges: [{ from: 'f', to: 'q' }] });
  hostileModel.resources[0].label = HOSTILE;
  hostileModel.resources[0].logicalId = HOSTILE;
  hostileModel.resources[1].kind = HOSTILE;
  const snapshot = summarise(hostileModel, [{ id: 'q0_errors', values: [3], fetchedAt: '2026-03-14T11:59:00.000Z' }, { id: 'q0_invocations', values: [10] }, { id: 'q1_depth', values: [7] }, { id: 'q1_errors', values: [3] }], {
    now: NOW,
    stack: HOSTILE,
    notes: [HOSTILE],
    queries: [{ id: 'q0_errors', resourceId: 'x', logicalId: 'x', key: 'errors', label: HOSTILE, namespace: 'AWS/Lambda', metricName: 'Errors', dimensions: [], stat: 'Sum', period: 900, unit: 'count' }],
  });
  const trace = { traceId: HOSTILE, found: true, durationMs: 12, steps: [{ order: 1, name: HOSTILE, logicalId: HOSTILE, resourceId: hostileModel.resources[0].id, operation: HOSTILE, startMs: 0, durationMs: 12 }], notInDiagram: [{ order: 1, name: HOSTILE, startMs: 1, durationMs: 2 }] };
  const html = renderLiveHtml(hostileModel, snapshot, { title: HOSTILE, trace, catalog });

  test('is inert: hostile labels are text, and there is no script at all', () => {
    expect(html).not.toMatch(/<script|<img|<iframe|<object|<embed|<link|<form|javascript:/i);
    expect(html).not.toMatch(/\son[a-z]+\s*=\s*["']?alert/i);
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain(`<meta http-equiv="Content-Security-Policy" content="${LIVE_CSP}" />`);
    expect(LIVE_CSP).toBe("default-src 'none'; style-src 'unsafe-inline'; img-src data:");
  });

  test('makes no external reference', () => {
    // The only addresses in the page are XML namespaces, and the hostile one, which is text.
    const urls = (html.match(/https?:\/\/[^\s"'<>&]+/g) ?? []).filter((u) => !u.startsWith('http://www.w3.org/'));
    expect(urls.every((u) => u.startsWith('https://evil.example/'))).toBe(true);
    // No element can load anything: none has an attribute that takes an address.
    const tags = html.match(/<[a-zA-Z][^>]*>/g) ?? [];
    expect(tags.length).toBeGreaterThan(20);
    // Attribute values are taken out first: escaped text inside one is not an attribute.
    for (const tag of tags) expect(tag.replace(/"[^"]*"/g, '""')).not.toMatch(/\s(?:src|href|xlink:href|action|data|poster|srcset|background|formaction)\s*=/i);
    const names = new Set(tags.map((t) => /^<([a-zA-Z0-9]+)/.exec(t)![1]));
    for (const name of names) expect(['html', 'head', 'meta', 'title', 'style', 'body', 'h1', 'h2', 'p', 'section', 'div', 'span', 'br', 'strong', 'ul', 'li', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'svg', 'g', 'rect', 'path', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'text', 'tspan', 'defs', 'marker']).toContain(name);
    expect(html).not.toMatch(/@import|url\(/i);
  });

  test('shows the diagram with overlays, a table, and the age of every number', () => {
    const plain = renderLiveHtml(model, summarise(model, [...results('GetItems', { invocations: 340, errors: 12, p99: 840 }, '2026-03-14T11:59:45.000Z'), ...results('Jobs', { depth: 3, age: 30 })], { now: NOW, stack: 'shop', queries: metricQueries(model, catalog, PHYSICAL, { minutes: 15 }) }), { catalog });
    expect(plain).toContain('<title>aws-viz live: shop</title>');
    expect(plain).toContain(`data-overlay-for="${idOf('GetItems')}"`);
    expect(plain).toContain('<th scope="col">Last 15 min</th><th scope="col">Age</th>');
    expect(plain).toMatch(/<td>Errors <span class="muted">\(Sum\)<\/span><\/td><td class="num">12<\/td><td class="num muted">45 s old<\/td>/);
    expect(plain).toContain('The oldest number is 45 s old.');
    expect(plain).toContain('<span class="health health-warning">Warning</span>');
    expect(plain).toContain('request metrics are opt-in');
    expect(plain).not.toContain('http-equiv="refresh"');
    expect(renderLiveHtml(model, summarise(model, [], { now: NOW }), { refreshSeconds: 30 })).toContain('<meta http-equiv="refresh" content="30" />');
    // The same input gives the same page.
    expect(renderLiveHtml(hostileModel, snapshot, { title: HOSTILE, trace, catalog })).toBe(html);
  });
});

describe('spend per resource (X-08)', () => {
  test('asks for this month so far, for one stack, grouped by logical ID', () => {
    expect(spendPeriod('2026-03-14T12:00:30.000Z')).toEqual({ start: '2026-03-01', end: '2026-03-15' });
    expect(spendPeriod('2026-12-31T23:59:59.000Z')).toEqual({ start: '2026-12-01', end: '2027-01-01' });
    expect(spendPeriod('2026-03-01T00:00:00.000Z')).toEqual({ start: '2026-03-01', end: '2026-03-02' });
    expect(spendArguments('shop', NOW)).toEqual(['get-cost-and-usage', '--time-period', 'Start=2026-03-01,End=2026-03-15', '--granularity', 'MONTHLY', '--metrics', 'UnblendedCost', '--group-by', 'Type=TAG,Key=aws:cloudformation:logical-id', '--filter', '{"Tags":{"Key":"aws:cloudformation:stack-name","Values":["shop"]}}']);
  });

  const group = (id: string, amount: string) => ({ Keys: [`aws:cloudformation:logical-id$${id}`], Metrics: { UnblendedCost: { Amount: amount, Unit: 'USD' } } });
  const answer = (groups: unknown[]) => ({ ResultsByTime: [{ TimePeriod: { Start: '2026-03-01', End: '2026-03-15' }, Total: {}, Groups: groups, Estimated: true }], DimensionValueAttributes: [] });

  test('amounts land on their shapes; the dead-letter queue counts with its queue; the rest is listed', () => {
    const spend = readSpend(answer([group('GetItems', '1.2345'), group('Jobs', '0.40'), group('JobsDLQ', '0.02'), group('GetItemsLogGroup', '0.07'), group('', '55.00')]), { now: NOW, fetchedAt: '2026-03-14T12:00:00.000Z' });
    expect(spend.status).toBe('ok');
    // 1.2345 + 0.40 + 0.02 + 0.07 = 1.7245. Spend without the tag is not this stack's, and is left out.
    expect(spend.total).toBeCloseTo(1.7245, 6);
    const snapshot = summarise(model, [], { now: NOW, spend });
    expect(snapshot.resources.find((r) => r.logicalId === 'GetItems')!.spend).toEqual({ amount: 1.2345, currency: 'USD' });
    expect(snapshot.resources.find((r) => r.logicalId === 'Jobs')!.spend!.amount).toBeCloseTo(0.42, 6);
    expect(snapshot.resources.find((r) => r.logicalId === 'Worker')!.spend).toBeUndefined();
    expect(snapshot.spend).toMatchObject({ status: 'ok', notInDiagram: { GetItemsLogGroup: 0.07 }, ageSeconds: 30, start: '2026-03-01' });
    expect(liveOverlays(snapshot)[idOf('GetItems')]).toBe('$1.23 this month');
    const html = renderLiveHtml(model, snapshot);
    expect(html).toContain('<h2>Spend this month</h2>');
    expect(html).toContain('GetItemsLogGroup <span class="muted">(not a shape)</span>');
    expect(html).toContain('about a day behind');
  });

  test('when the tags are not active it says so, and shows no zeros', () => {
    for (const empty of [answer([]), answer([group('', '55.00')]), {}, null]) {
      const spend = readSpend(empty, { now: NOW });
      expect(spend).toMatchObject({ status: 'no-tagged-spend', message: NO_TAGGED_SPEND, byLogicalId: {} });
      const snapshot = summarise(model, [], { now: NOW, spend });
      expect(snapshot.resources.every((r) => r.spend === undefined)).toBe(true);
      expect(liveOverlays(snapshot)).toEqual({});
      const html = renderLiveHtml(model, snapshot);
      expect(html).toContain('are not activated in the Billing console');
      expect(html).not.toContain('$0');
    }
  });
});

describe('one request followed (X-09)', () => {
  const T0 = 1773489600;
  const segment = (doc: Record<string, unknown>) => ({ Id: String(doc['id']), Document: JSON.stringify(doc) });
  /** Shaped like `aws xray batch-get-traces`: each segment is a JSON document in a string. */
  const TRACES = {
    Traces: [
      {
        Id: '1-69b55040-0123456789abcdef01234567',
        Duration: 0.42,
        LimitExceeded: false,
        Segments: [
          segment({ id: 's3', name: 'shop-GetItems-1A2B3C', origin: 'AWS::Lambda::Function', start_time: T0 + 0.02, end_time: T0 + 0.4, trace_id: 'x', aws: { function_arn: 'arn:aws:lambda:eu-west-1:111122223333:function:shop-GetItems-1A2B3C' }, subsegments: [
            { id: 'a', name: 'Initialization', start_time: T0 + 0.02, end_time: T0 + 0.1 },
            { id: 'b', name: 'Invocation', start_time: T0 + 0.1, end_time: T0 + 0.39, subsegments: [
              { id: 'c', name: 'DynamoDB', namespace: 'aws', start_time: T0 + 0.12, end_time: T0 + 0.2, aws: { operation: 'Query', table_name: 'shop-Items-7G8H9I', region: 'eu-west-1' } },
              { id: 'd', name: 'SQS', namespace: 'aws', start_time: T0 + 0.21, end_time: T0 + 0.26, aws: { operation: 'SendMessage', queue_url: 'https://sqs.eu-west-1.amazonaws.com/111122223333/shop-Jobs-AAAA' } },
              { id: 'e', name: 'api.stripe.com', namespace: 'remote', start_time: T0 + 0.27, end_time: T0 + 0.37, fault: true, http: { response: { status: 502 } } },
            ] },
          ] }),
          segment({ id: 's1', name: 'a1b2c3d4e5/$default', origin: 'AWS::ApiGateway::Stage', start_time: T0, end_time: T0 + 0.42, aws: { api_gateway: { api_id: 'a1b2c3d4e5', stage: '$default' } } }),
          segment({ id: 's2', name: 'shop-GetItems-1A2B3C', origin: 'AWS::Lambda', start_time: T0 + 0.01, end_time: T0 + 0.41, resource_arn: 'arn:aws:lambda:eu-west-1:111122223333:function:shop-GetItems-1A2B3C' }),
        ],
      },
    ],
    UnprocessedTraceIds: [],
  };
  const path = tracePath(model, PHYSICAL, TRACES, '1-69b55040-0123456789abcdef01234567');

  test('segments and calls are mapped to shapes, in the order they started, with timings', () => {
    expect(path.found).toBe(true);
    expect(path.durationMs).toBe(420);
    // Lambda reports the function twice (service and function): one stop, from +10 ms to +410 ms.
    expect(path.steps.map((s) => [s.order, s.logicalId, s.operation, s.startMs, s.durationMs])).toEqual([
      [1, 'GETitems', undefined, 0, 420],
      [2, 'GetItems', undefined, 10, 400],
      [3, 'Items', 'Query', 120, 80],
      [4, 'Jobs', 'SendMessage', 210, 50],
    ]);
  });

  test('what matches no shape is listed as not in the diagram', () => {
    expect(path.notInDiagram).toEqual([{ order: 1, name: 'api.stripe.com', startMs: 270, durationMs: 100, problem: 'fault' }]);
    expect(formatTrace(path)).toBe(
      'Trace 1-69b55040-0123456789abcdef01234567, 420 ms in all:\n  1. GETitems  +0 ms, took 420 ms\n  2. GetItems  +10 ms, took 400 ms\n  3. Items (Query)  +120 ms, took 80 ms\n  4. Jobs (SendMessage)  +210 ms, took 50 ms\nNot in the diagram:\n  - api.stripe.com  +270 ms, took 100 ms  [fault]\n',
    );
  });

  test('numbered badges for the diagram, and a list in the page', () => {
    expect(traceOverlays(path)).toEqual({ [idOf('GETitems')]: '#1 · 420 ms', [idOf('GetItems')]: '#2 · 400 ms', [idOf('Items')]: '#3 · 80 ms', [idOf('Jobs')]: '#4 · 50 ms' });
    const html = renderLiveHtml(model, summarise(model, [], { now: NOW }), { trace: path });
    expect(html).toContain('#3 · 80 ms');
    expect(html).toContain('<h2>Not in the diagram</h2>');
    expect(html).toContain('<td>api.stripe.com</td>');
  });

  test('a trace without segments says that tracing must be on', () => {
    for (const nothing of [{ Traces: [], UnprocessedTraceIds: [] }, { Traces: [{ Id: '1-69b55040-0123456789abcdef01234567', Segments: [] }] }, {}, undefined]) {
      const none = tracePath(model, PHYSICAL, nothing, '1-69b55040-0123456789abcdef01234567');
      expect(none).toMatchObject({ found: false, steps: [], notInDiagram: [] });
      expect(none.message).toContain('Tracing must be on');
      expect(formatTrace(none)).toContain('X-Ray has no segments for this trace.');
    }
  });
});
