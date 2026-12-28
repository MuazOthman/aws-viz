import { costMarkdown, costOverlays, COST_USAGE, estimateCost, formatCost, loadPrices, missingPrices, parseUsage, Price, PriceData, REQUIRED_PRICES, UNVERIFIED_PRICES_WARNING } from '../core/cost/index.js';
import { defaultCatalog } from '../core/kinds/index.js';
import type { AppModel } from '../core/model.js';
import { drawio, memoryProject, TestEdge, TestShape } from '../testing.js';

/**
 * A fixed price table with round numbers, so the expected values below can be worked out by hand
 * and do not change when AWS changes a price.
 */
const price = (usd: number, unit = 'unit'): Price => ({ usd, unit, sku: 'TEST', filter: 'test' });
const TEST_PRICES: PriceData = {
  date: '2026-01-02',
  currency: 'USD',
  source: 'aws-price-list',
  verified: true,
  offers: {},
  regions: {
    'us-east-1': {
      lambda: { request: price(0.0000002), gbSecond: price(0.00001), requestArm: price(0.0000002), gbSecondArm: price(0.000008) },
      dynamodb: { readRequestUnit: price(0.00000025), writeRequestUnit: price(0.00000125), rcuHour: price(0.0001), wcuHour: price(0.0005), storageGbMonth: price(0.25) },
      s3: { storageGbMonth: price(0.02), putRequest: price(0.000005), getRequest: price(0.0000004) },
      sqs: { standardRequest: price(0.0000004), fifoRequest: price(0.0000005) },
      sns: { publish: price(0.0000005), fifoPublish: price(0.0000003), lambdaDelivery: price(0), sqsDelivery: price(0), httpDelivery: price(0.0000006) },
      eventBridge: { customEvent: price(0.000001), scheduledInvocation: price(0.000001) },
      apiGateway: { httpRequest: price(0.000001), restRequest: price(0.0000035), webSocketMessage: price(0.000001), webSocketConnectionMinute: price(0.00000025) },
    },
  },
};

const catalog = defaultCatalog();

function modelOf(shapes: TestShape[], edges: TestEdge[] = []): AppModel {
  return memoryProject({ 'app.drawio': drawio({ shapes, edges }) }).plan().model;
}
function estimateOf(shapes: TestShape[], edges: TestEdge[] = []) {
  return estimateCost(modelOf(shapes, edges), { catalog, prices: TEST_PRICES });
}
function rowOf(estimate: ReturnType<typeof estimateOf>, label: string) {
  const row = estimate.rows.find((r) => r.label === label);
  if (!row) throw new Error(`No row for ${label}: ${estimate.rows.map((r) => r.label).join(', ')}`);
  return row;
}

describe('hand-calculated examples, one per priced service', () => {
  test('Lambda: requests plus GB-seconds', () => {
    // 2,000,000 requests x $0.0000002                         = $0.40
    // 2,000,000 x 0.12 s x 0.125 GB (128 MB) = 30,000 GB-s
    //   30,000 GB-s x $0.00001                                = $0.30
    //                                                   total = $0.70
    const e = estimateOf([{ id: 'f', type: 'function', label: 'Resize', props: { 'cost.requests': '2M/month', 'cost.duration': '120ms' } }]);
    const row = rowOf(e, 'Resize');
    expect(row.medium).toBeCloseTo(0.7, 6);
    expect(row.low).toBe(row.medium);
    expect(row.high).toBe(row.medium);
    expect(row.basis).toBe('usage');
    expect(e.totals.medium).toBeCloseTo(0.7, 6);
  });

  test('Lambda: memory and architecture change the price', () => {
    // 3,000,000 requests x $0.0000002 (arm)                   = $0.60
    // 3,000,000 x 0.2 s x 0.5 GB (512 MB) = 300,000 GB-s
    //   300,000 GB-s x $0.000008 (arm)                        = $2.40
    //                                                   total = $3.00
    const e = estimateOf([{ id: 'f', type: 'function', label: 'Resize', props: { memory: '512', architecture: 'arm64', 'cost.invocations': '3M', 'cost.duration': '0.2s' } }]);
    expect(rowOf(e, 'Resize').medium).toBeCloseTo(3.0, 6);
  });

  test('DynamoDB on demand: read units, write units and storage', () => {
    // Items of 6 KB: a read takes ceil(6/4) = 2 read units, a write takes 6 write units.
    // 5,000,000 reads  x 2 = 10,000,000 units x $0.00000025   = $2.50
    // 1,000,000 writes x 6 =  6,000,000 units x $0.00000125   = $7.50
    // 50 GB x $0.25                                           = $12.50
    //                                                   total = $22.50
    const e = estimateOf([{ id: 't', type: 'table', label: 'Items', props: { 'cost.reads': '5M/month', 'cost.writes': '1M/month', 'cost.storage': '50GB', 'cost.itemSize': '6KB' } }]);
    expect(rowOf(e, 'Items').medium).toBeCloseTo(22.5, 6);
    expect(rowOf(e, 'Items').basis).toBe('usage');
  });

  test('DynamoDB provisioned: capacity for 730 hours, for the table and each index', () => {
    // (10 read units x $0.0001 + 4 write units x $0.0005) = $0.003 an hour
    // x 730 hours x 2 (the table and one index)               = $4.38
    // 10 GB x $0.25                                           = $2.50
    //                                                   total = $6.88
    const e = estimateOf([{ id: 't', type: 'table', label: 'Items', props: { billing: 'provisioned', readCapacity: '10', writeCapacity: '4', 'index.byEmail': 'email', 'cost.storage': '10' } }]);
    expect(rowOf(e, 'Items').medium).toBeCloseTo(6.88, 6);
  });

  test('S3: storage, PUT and GET requests', () => {
    // 50 GB x $0.02                                           = $1.00
    // 100,000 writes x $0.000005                              = $0.50
    // 1,000,000 reads x $0.0000004                            = $0.40
    //                                                   total = $1.90
    const e = estimateOf([{ id: 'b', type: 'bucket', label: 'Files', props: { 'cost.storage': '50GB', 'cost.writes': '100K/month', 'cost.reads': '1M/month' } }]);
    expect(rowOf(e, 'Files').medium).toBeCloseTo(1.9, 6);
  });

  test('S3: storage worked out from writes and object size', () => {
    // 10,240 writes x 1 MB = 10 GB kept for one month x $0.02 = $0.20
    // 10,240 writes x $0.000005                               = $0.0512
    //                                                   total = $0.2512
    const e = estimateOf([{ id: 'b', type: 'bucket', label: 'Files', props: { 'cost.puts': '10240', 'cost.objectSize': '1MB' } }]);
    expect(rowOf(e, 'Files').medium).toBeCloseTo(0.2512, 6);
  });

  test('SQS: three requests a message; FIFO costs more', () => {
    // 3,000,000 messages x 3 requests x $0.0000004            = $3.60
    // 3,000,000 messages x 3 requests x $0.0000005 (FIFO)     = $4.50
    const standard = estimateOf([{ id: 'q', type: 'queue', label: 'Orders', props: { 'cost.messages': '3M/month' } }]);
    expect(rowOf(standard, 'Orders').medium).toBeCloseTo(3.6, 6);
    const fifo = estimateOf([{ id: 'q', type: 'queue', label: 'Orders', props: { fifo: 'true', 'cost.messages': '3M/month' } }]);
    expect(rowOf(fifo, 'Orders').medium).toBeCloseTo(4.5, 6);
  });

  test('SNS: publishes; deliveries to functions and queues are free', () => {
    // 4,000,000 publishes x $0.0000005                        = $2.00
    // 4,000,000 deliveries to a function x $0                 = $0.00
    const e = estimateOf(
      [
        { id: 't', type: 'topic', label: 'Alerts', props: { 'cost.messages': '4M/month' } },
        { id: 'f', type: 'function', label: 'Notify', props: { 'cost.requests': '0' } },
      ],
      [{ from: 't', to: 'f' }],
    );
    expect(rowOf(e, 'Alerts').medium).toBeCloseTo(2.0, 6);
  });

  test('EventBridge: custom events', () => {
    // 2,500,000 events x $0.000001                            = $2.50
    const e = estimateOf([{ id: 'b', type: 'bus', label: 'Events', props: { 'cost.messages': '2.5M/month' } }]);
    expect(rowOf(e, 'Events').medium).toBeCloseTo(2.5, 6);
  });

  test('EventBridge schedules: rules are free, Scheduler is charged per invocation', () => {
    // rate(5 minutes) fires 730 h x 60 / 5 = 8,760 times a month.
    // With a time zone the template uses EventBridge Scheduler: 8,760 x $0.000001 = $0.00876
    const fn = { id: 'f', type: 'function', label: 'Tick', props: { 'cost.duration': '100ms' } };
    const rule = estimateOf([{ id: 's', type: 'schedule', label: 'Often', props: { expression: 'rate(5 minutes)' } }, fn], [{ from: 's', to: 'f' }]);
    expect(rowOf(rule, 'Often').medium).toBe(0);
    expect(rowOf(rule, 'Often').assumptions.join(' ')).toContain('does not charge');
    const scheduler = estimateOf([{ id: 's', type: 'schedule', label: 'Often', props: { expression: 'rate(5 minutes)', timezone: 'Asia/Dubai' } }, fn], [{ from: 's', to: 'f' }]);
    expect(rowOf(scheduler, 'Often').medium).toBeCloseTo(0.00876, 6);
    // The function runs 8,760 times: 8,760 x $0.0000002 = $0.001752
    //   8,760 x 0.1 s x 0.125 GB = 109.5 GB-s x $0.00001 = $0.001095      total = $0.002847
    expect(rowOf(scheduler, 'Tick').medium).toBeCloseTo(0.002847, 6);
    expect(rowOf(scheduler, 'Tick').basis).toBe('usage');
  });

  test('API Gateway HTTP API: requests', () => {
    // 2,000,000 requests x $0.000001                          = $2.00
    const e = estimateOf(
      [
        { id: 'e', type: 'endpoint', label: 'GET /items', props: { 'cost.requests': '2M/month' } },
        { id: 'f', type: 'function', label: 'Get Items' },
      ],
      [{ from: 'e', to: 'f' }],
    );
    expect(rowOf(e, 'GET /items').medium).toBeCloseTo(2.0, 6);
  });

  test('API Gateway WebSocket API: messages and connection minutes', () => {
    // 3,000,000 messages x $0.000001                          = $3.00
    // 2,000,000 connection minutes x $0.00000025              = $0.50
    //                                                   total = $3.50
    const e = estimateOf(
      [
        { id: 'e', type: 'endpoint', label: 'Chat', props: { 'cost.messages': '3M/month', 'cost.connectionMinutes': '2M/month' } },
        { id: 'f', type: 'function', label: 'On Message' },
      ],
      [{ from: 'e', to: 'f', label: '$default' }],
    );
    const row = rowOf(e, 'Chat');
    expect(row.assumptions.join(' ')).toContain('WebSocket');
    expect(row.medium).toBeCloseTo(3.5, 6);
  });
});

describe('usage', () => {
  test('quantities: suffixes, units and rates', () => {
    expect(parseUsage('rate', '2M/month')).toEqual({ value: 2e6 });
    expect(parseUsage('rate', '40000')).toEqual({ value: 40000 });
    expect(parseUsage('rate', '1,500')).toEqual({ value: 1500 });
    expect(parseUsage('rate', '1.5K per day')).toEqual({ value: (1500 * 730) / 24 });
    expect(parseUsage('rate', '100/second')).toEqual({ value: 100 * 730 * 3600 });
    expect(parseUsage('rate', '2/minute')).toEqual({ value: 2 * 730 * 60 });
    expect(parseUsage('rate', '10 / hour')).toEqual({ value: 7300 });
    expect(parseUsage('rate', '1B')).toEqual({ value: 1e9 });
    expect(parseUsage('rate', '2 million requests/month')).toEqual({ value: 2e6 });
    expect(parseUsage('rate', '12M/year')).toEqual({ value: 1e6 });
    expect(parseUsage('duration', '120ms')).toEqual({ value: 120 });
    expect(parseUsage('duration', '1.5s')).toEqual({ value: 1500 });
    expect(parseUsage('duration', '80')).toEqual({ value: 80 });
    expect(parseUsage('storage', '50GB')).toEqual({ value: 50 });
    expect(parseUsage('storage', '2TB')).toEqual({ value: 2048 });
    expect(parseUsage('storage', '512MB')).toEqual({ value: 0.5 });
    expect(parseUsage('size', '4KB')).toEqual({ value: 4096 });
    for (const bad of ['lots', '', '-5', '2M/fortnight', '1e9', 'M', '5 5']) expect(parseUsage('rate', bad)).toHaveProperty('error');
    expect(parseUsage('duration', '2 parsecs')).toHaveProperty('error');
    expect(parseUsage('storage', '50 furlongs')).toHaveProperty('error');
  });

  test('every usage name is documented, and names and aliases are unique within a kind', () => {
    for (const [kind, specs] of Object.entries(COST_USAGE)) {
      expect(catalog.kind(kind)).toBeDefined();
      const names = specs.flatMap((s) => [s.name, ...(s.aliases ?? [])]).map((n) => n.toLowerCase());
      expect(new Set(names).size).toBe(names.length);
      for (const s of specs) {
        expect(s.doc).not.toBe('');
        expect(s.example.startsWith('cost.')).toBe(true);
        const [key, value] = s.example.slice('cost.'.length).split('=');
        expect(key).toBe(s.name);
        expect(parseUsage(s.type, value)).toHaveProperty('value');
      }
    }
  });

  test('unparseable values and unknown names are reported, not used', () => {
    const e = estimateOf([
      { id: 'f', type: 'function', label: 'Resize', props: { 'cost.requests': 'lots', 'cost.duraton': '120ms' } },
      { id: 'c', type: 'client', label: 'Browser', props: { 'cost.requests': '5' } },
    ]);
    const unreadable = e.diagnostics.find((d) => d.code === 'AVZ701');
    expect(unreadable?.message).toContain('cost.requests=lots');
    expect(unreadable?.message).toContain("'Resize'");
    expect(unreadable?.shapes[0]?.cellId).toBe('f');
    const unknown = e.diagnostics.find((d) => d.code === 'AVZ702' && d.message.includes('duraton'));
    expect(unknown?.hint).toBe('Did you mean cost.duration?');
    expect(e.diagnostics.some((d) => d.code === 'AVZ702' && d.message.includes("'Browser'"))).toBe(true);
    // The bad value was not used: the function falls back to a range.
    expect(rowOf(e, 'Resize').basis).toBe('range');
    expect(formatCost(e)).toContain('cost.requests=lots');
  });
});

describe('ranges when nothing is known', () => {
  test('a function with no usage is shown at low, medium and high usage, not as one number', () => {
    // 100 ms (assumed) at 128 MB: each request costs $0.0000002 + 0.1 s x 0.125 GB x $0.00001 = $0.000000325
    // low    100,000 requests       = $0.0325
    // medium 10,000,000 requests    = $3.25
    // high   1,000,000,000 requests = $325.00
    const e = estimateOf([{ id: 'f', type: 'function', label: 'Resize' }]);
    const row = rowOf(e, 'Resize');
    expect(row.basis).toBe('range');
    expect(row.low).toBeCloseTo(0.0325, 6);
    expect(row.medium).toBeCloseTo(3.25, 6);
    expect(row.high).toBeCloseTo(325, 6);
    expect(row.assumptions.join(' ')).toContain('100K / 10M / 1B');
    expect(row.assumptions.join(' ')).toContain('assumed');
    expect(e.totals).toEqual({ low: row.low, medium: row.medium, high: row.high });
    expect(costOverlays(e)[row.resourceId]).toBe('$0.03–$325/mo');
    expect(formatCost(e)).toContain('range: usage not given');
  });

  test('every priced kind gives a range with low < medium < high when alone', () => {
    const e = estimateOf([
      { id: 't', type: 'table', label: 'Items' },
      { id: 'b', type: 'bucket', label: 'Files' },
      { id: 'q', type: 'queue', label: 'Orders' },
      { id: 'n', type: 'topic', label: 'Alerts' },
      { id: 'v', type: 'bus', label: 'Events' },
    ]);
    for (const row of e.rows) {
      expect(row.basis).toBe('range');
      expect(row.low).toBeLessThan(row.medium);
      expect(row.medium).toBeLessThan(row.high);
    }
  });

  test('a range upstream stays a range downstream', () => {
    const e = estimateOf(
      [
        { id: 'e', type: 'endpoint', label: 'GET /items' },
        { id: 'f', type: 'function', label: 'Get Items' },
        { id: 't', type: 'table', label: 'Items' },
      ],
      [
        { from: 'e', to: 'f' },
        { from: 'f', to: 't', label: 'read' },
      ],
    );
    expect(rowOf(e, 'GET /items').basis).toBe('range');
    expect(rowOf(e, 'Get Items').basis).toBe('range');
    // 100K / 10M / 1B reads of one unit each x $0.00000025 = $0.025 / $2.50 / $250
    const table = rowOf(e, 'Items');
    expect(table.basis).toBe('range');
    expect([table.low, table.medium, table.high]).toEqual([0.025, 2.5, 250]);
  });
});

describe('usage flows along arrows', () => {
  const shapes: TestShape[] = [
    { id: 'c', type: 'client', label: 'Browser' },
    { id: 'e', type: 'endpoint', label: 'POST /orders', props: { 'cost.requests': '2M/month' } },
    { id: 'f', type: 'function', label: 'Place Order' },
    { id: 't', type: 'table', label: 'Orders Table' },
    { id: 'q', type: 'queue', label: 'Orders' },
    { id: 'w', type: 'function', label: 'Worker' },
    { id: 'b', type: 'bucket', label: 'Receipts' },
  ];
  const edges: TestEdge[] = [
    { from: 'c', to: 'e' },
    { from: 'e', to: 'f' },
    { from: 'f', to: 't', label: 'read' },
    { from: 'f', to: 'q' },
    { from: 'q', to: 'w' },
    { from: 'w', to: 'b', label: 'write' },
  ];

  test('endpoint → function → queue → consumer → bucket', () => {
    const e = estimateOf(shapes, edges);
    for (const row of e.rows) expect(row.basis).toBe('usage');
    // Endpoint: 2,000,000 x $0.000001 = $2.00
    expect(rowOf(e, 'POST /orders').medium).toBeCloseTo(2.0, 6);
    // Function: one invocation per request. 2,000,000 x $0.0000002 = $0.40
    //   2,000,000 x 0.1 s (assumed) x 0.125 GB = 25,000 GB-s x $0.00001 = $0.25      total = $0.65
    const fn = rowOf(e, 'Place Order');
    expect(fn.medium).toBeCloseTo(0.65, 6);
    expect(fn.assumptions[0]).toContain("one per request to 'POST /orders'");
    // Table: one read per invocation. 2,000,000 x 1 unit x $0.00000025 = $0.50; no writes; storage not known.
    const table = rowOf(e, 'Orders Table');
    expect(table.medium).toBeCloseTo(0.5, 6);
    expect(table.assumptions.join(' ')).toContain("one read per invocation of 'Place Order'");
    expect(table.excluded?.join(' ')).toContain('Storage');
    // Queue: one message per invocation. 2,000,000 x 3 x $0.0000004 = $2.40
    const queue = rowOf(e, 'Orders');
    expect(queue.medium).toBeCloseTo(2.4, 6);
    expect(queue.assumptions[0]).toContain("one per invocation of 'Place Order'");
    // Consumer: messages divided by the batch size of 10 = 200,000 invocations.
    //   200,000 x $0.0000002 = $0.04;  200,000 x 0.1 s x 0.125 GB = 2,500 GB-s x $0.00001 = $0.025     total = $0.065
    const worker = rowOf(e, 'Worker');
    expect(worker.medium).toBeCloseTo(0.065, 6);
    expect(worker.assumptions[0]).toContain('batches of 10');
    // Bucket: one write per invocation of the worker. 200,000 x $0.000005 = $1.00
    expect(rowOf(e, 'Receipts').medium).toBeCloseTo(1.0, 6);
    // The client is not an AWS resource.
    expect(rowOf(e, 'Browser').medium).toBe(0);
    // Total: 2.00 + 0.65 + 0.50 + 2.40 + 0.065 + 1.00 = $6.615
    expect(e.totals.medium).toBeCloseTo(6.615, 6);
  });

  test("a target's own usage wins over what flows in", () => {
    const own = shapes.map((s) => (s.id === 'q' ? { ...s, props: { 'cost.messages': '500K/month' } } : s));
    const e = estimateOf(own, edges);
    // 500,000 x 3 x $0.0000004 = $0.60, and the consumer runs 50,000 times.
    expect(rowOf(e, 'Orders').medium).toBeCloseTo(0.6, 6);
    expect(rowOf(e, 'Worker').assumptions[0]).toContain('50K');
  });

  test('the batch size on the arrow is used', () => {
    const e = estimateOf(shapes, edges.map((x) => (x.from === 'q' ? { ...x, props: { batch: '5' } } : x)));
    expect(rowOf(e, 'Worker').assumptions[0]).toContain('400K');
  });

  test('usage written on the only function behind a route also prices the route', () => {
    const e = estimateOf(
      [
        { id: 'e', type: 'endpoint', label: 'GET /items' },
        { id: 'f', type: 'function', label: 'Get Items', props: { 'cost.requests': '1M/month' } },
      ],
      [{ from: 'e', to: 'f' }],
    );
    // 1,000,000 x $0.000001 = $1.00
    expect(rowOf(e, 'GET /items').medium).toBeCloseTo(1.0, 6);
    expect(rowOf(e, 'GET /items').basis).toBe('usage');
  });

  test('a loop of arrows ends, and says which arrow was not counted', () => {
    const e = estimateOf(
      [
        { id: 'q', type: 'queue', label: 'Retry' },
        { id: 'f', type: 'function', label: 'Worker' },
      ],
      [
        { from: 'q', to: 'f' },
        { from: 'f', to: 'q' },
      ],
    );
    expect(e.rows).toHaveLength(2);
    for (const row of e.rows) {
      expect(Number.isFinite(row.high)).toBe(true);
      expect(row.basis).toBe('range');
    }
    expect(e.rows.map((r) => r.assumptions[0]).join(' ')).toContain('closes a loop and is not counted');
  });
});

describe('the estimate as a whole', () => {
  const shapes: TestShape[] = [
    { id: 'e', type: 'endpoint', label: 'GET /items', props: { 'cost.requests': '2M/month' } },
    { id: 'f', type: 'function', label: 'Get Items', props: { 'cost.duration': '120ms' } },
    { id: 't', type: 'table', label: 'Items' },
    { id: 'q', type: 'queue', label: 'Later' },
  ];
  const edges: TestEdge[] = [
    { from: 'e', to: 'f' },
    { from: 'f', to: 't' },
  ];

  test('always lists the price date, the region and what is left out', () => {
    const e = estimateOf(shapes, edges);
    expect(e.priceDate).toBe('2026-01-02');
    expect(e.region).toBe('us-east-1');
    const excluded = e.excluded.join('\n');
    for (const word of ['Data transfer', 'Free Tier', 'discounts', 'Taxes', 'CloudWatch logs']) expect(excluded).toContain(word);
    const text = formatCost(e);
    expect(text).toContain('2026-01-02');
    expect(text).toContain('us-east-1');
    expect(text).toContain('Data transfer');
    expect(text).toContain('Total');
    const markdown = costMarkdown(e);
    expect(markdown).toContain('2026-01-02');
    expect(markdown).toContain('Data transfer');
  });

  test('same input, same output, whatever order the model lists things in', () => {
    const model = modelOf(shapes, edges);
    const a = estimateCost(model, { catalog, prices: TEST_PRICES });
    const b = estimateCost(model, { catalog, prices: TEST_PRICES });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    const reversed: AppModel = { ...model, resources: [...model.resources].reverse(), connections: [...model.connections].reverse() };
    const c = estimateCost(reversed, { catalog, prices: TEST_PRICES });
    expect(JSON.stringify(c)).toBe(JSON.stringify(a));
    expect(formatCost(c)).toBe(formatCost(a));
    expect(costMarkdown(c)).toBe(costMarkdown(a));
    // The model is not changed.
    expect(JSON.stringify(modelOf(shapes, edges))).toBe(JSON.stringify(model));
  });

  test('a kind without a price model is "not estimated", never a silent zero', () => {
    const model = modelOf(shapes, edges);
    const other: AppModel = { ...model, resources: [...model.resources, { ...model.resources[0], id: 'r_other', kind: 'aws.sagemaker.endpoint', label: 'Model', logicalId: 'Model', settings: {} }] };
    const e = estimateCost(other, { catalog, prices: TEST_PRICES });
    const row = rowOf(e, 'Model');
    expect(row.estimated).toBe(false);
    expect(row.basis).toBe('none');
    expect(row.assumptions[0]).toContain('Not estimated');
    expect(e.notEstimated).toEqual(['Model']);
    expect(e.totals).toEqual(estimateCost(model, { catalog, prices: TEST_PRICES }).totals);
    expect(formatCost(e)).toContain('not estimated');
    expect(costMarkdown(e)).toContain('not estimated');
    expect(costOverlays(e)['r_other']).toBe('not estimated');
  });

  test('a region without prices is refused rather than priced as another region', () => {
    expect(() => estimateCost(modelOf(shapes, edges), { catalog, prices: TEST_PRICES, region: 'xx-nowhere-1' })).toThrow(/no prices for the region 'xx-nowhere-1'/);
    const broken: PriceData = JSON.parse(JSON.stringify(TEST_PRICES));
    delete (broken.regions['us-east-1'].sqs as any).fifoRequest;
    expect(() => estimateCost(modelOf(shapes, edges), { catalog, prices: broken })).toThrow(/sqs\.fifoRequest/);
  });

  test('prices entered by hand are flagged in every output', () => {
    const manual: PriceData = { ...TEST_PRICES, source: 'manual', verified: false };
    const e = estimateCost(modelOf(shapes, edges), { catalog, prices: manual });
    expect(e.warnings).toEqual([UNVERIFIED_PRICES_WARNING]);
    expect(e.pricesVerified).toBe(false);
    expect(formatCost(e)).toContain('entered by hand and have not been checked');
    expect(costMarkdown(e)).toContain('entered by hand and have not been checked');
    expect(estimateOf(shapes, edges).warnings).toEqual([]);
  });

  test('overlays are short and keyed by resource ID', () => {
    const e = estimateOf(shapes, edges);
    const overlays = costOverlays(e);
    expect(overlays[rowOf(e, 'GET /items').resourceId]).toBe('$2/mo');
    // 2,000,000 x $0.0000002 + 2,000,000 x 0.12 s x 0.125 GB x $0.00001 = $0.40 + $0.30
    expect(overlays[rowOf(e, 'Get Items').resourceId]).toBe('$0.70/mo');
    // The queue has no usage: 100K / 1B messages x 3 x $0.0000004 = $0.12 to $1,200
    expect(overlays[rowOf(e, 'Later').resourceId]).toBe('$0.12–$1.2K/mo');
    expect(Object.keys(overlays).sort()).toEqual(e.rows.map((r) => r.resourceId).sort());
  });
});

describe('Markdown for pull requests', () => {
  const HOSTILE = 'x | y <script>alert(1)</script> [a](javascript:alert(1)) `c` **b** @org/team http://evil.example\n# heading';

  test('hostile labels cannot add cells, HTML, links, mentions or lines', () => {
    const model = modelOf([
      { id: 'f', type: 'function', label: 'Resize', props: { 'cost.requests': '1M' } },
      { id: 'q', type: 'queue', label: 'Orders' },
    ], [{ from: 'f', to: 'q' }]);
    model.resources.find((r) => r.label === 'Resize')!.label = HOSTILE;
    const e = estimateCost(model, { catalog, prices: TEST_PRICES });
    const markdown = costMarkdown(e, e);
    expect(markdown).not.toContain('<script');
    expect(markdown).not.toContain('](');
    expect(markdown).not.toContain('`c`');
    expect(markdown).not.toContain('**b**');
    expect(markdown).not.toContain('@org');
    expect(markdown).not.toContain('http://');
    expect(markdown).not.toMatch(/^# heading/m);
    // The table keeps its shape: every row has the same number of cells.
    const rows = markdown.split('\n').filter((l) => l.startsWith('|'));
    expect(rows.length).toBe(2 + e.rows.length + 1);
    for (const row of rows) expect(row.split('|').length).toBe(rows[0].split('|').length);
    // The label is still there to read, once the entities are decoded.
    const decoded = markdown.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    expect(decoded).toContain('x | y <script>alert(1)</script>');
    // The text form stays on one line per row too.
    expect(formatCost(e)).not.toContain('\n# heading');
  });

  test('with an earlier estimate, shows the change per resource and in total', () => {
    const before = estimateOf([
      { id: 'f', type: 'function', label: 'Resize', props: { 'cost.requests': '2M/month', 'cost.duration': '120ms' } },
      { id: 'q', type: 'queue', label: 'Old Queue', props: { 'cost.messages': '1M' } },
    ]);
    const after = estimateOf([
      { id: 'f', type: 'function', label: 'Resize', props: { 'cost.requests': '4M/month', 'cost.duration': '120ms' } },
      { id: 'b', type: 'bus', label: 'Events', props: { 'cost.messages': '2M' } },
    ]);
    const markdown = costMarkdown(after, before);
    const line = (start: string) => markdown.split('\n').find((l) => l.startsWith(`| ${start}`)) ?? '';
    // Resize: $0.70 before (see the Lambda example), $1.40 after.
    expect(line('Resize')).toContain('| $1.40 | +$0.70 |');
    // Events is new: 2,000,000 x $0.000001 = $2.00
    expect(line('Events')).toContain('new: +$2.00');
    // The old queue is gone: 1,000,000 x 3 x $0.0000004 = $1.20
    expect(line('OldQueue')).toContain('removed: −$1.20');
    // Total: 0.70 + 1.20 = $1.90 before, 1.40 + 2.00 = $3.40 after.
    expect(line('**Total**')).toContain('**$3.40** | **+$1.50** |');
    expect(costMarkdown(after, after)).toContain('no change');
    expect(costMarkdown(after)).not.toContain('Change');
  });
});

describe('the price data that ships with aws-viz', () => {
  const REGIONS = ['us-east-1', 'us-west-2', 'eu-west-1', 'eu-central-1', 'ap-southeast-1', 'ap-southeast-2', 'me-central-1'];
  const data = loadPrices();

  test('loads, is dated, and says where it came from', () => {
    expect(data.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(Number.isNaN(Date.parse(data.date))).toBe(false);
    expect(data.currency).toBe('USD');
    expect(['aws-price-list', 'manual']).toContain(data.source);
    expect(typeof data.verified).toBe('boolean');
    // Hand-entered data must say so.
    if (data.source === 'manual') expect(data.verified).toBe(false);
    else expect(Object.keys(data.offers).length).toBeGreaterThan(0);
  });

  test.each(REGIONS)('%s has every price the estimator needs, each with its source', (region) => {
    expect(Object.keys(data.regions)).toContain(region);
    expect(missingPrices(data, region)).toEqual([]);
    const prices = data.regions[region] as unknown as Record<string, Record<string, Price>>;
    for (const [section, names] of Object.entries(REQUIRED_PRICES)) {
      for (const name of names ?? []) {
        const p = prices[section][name];
        expect(typeof p.usd).toBe('number');
        expect(p.usd).toBeGreaterThanOrEqual(0);
        expect(p.usd).toBeLessThan(10);
        expect(p.sku).not.toBe('');
        expect(p.filter).not.toBe('');
        expect(p.unit).not.toBe('');
      }
    }
    // Things that are charged for must not have come out as zero.
    for (const [section, name] of [['lambda', 'request'], ['lambda', 'gbSecond'], ['dynamodb', 'readRequestUnit'], ['dynamodb', 'storageGbMonth'], ['s3', 'storageGbMonth'], ['sqs', 'standardRequest'], ['sns', 'publish'], ['eventBridge', 'customEvent'], ['apiGateway', 'httpRequest']]) {
      expect(prices[section][name].usd).toBeGreaterThan(0);
    }
  });

  test.each(REGIONS)('%s: an estimate can be made with the shipped prices', (region) => {
    const model = modelOf(
      [
        { id: 'e', type: 'endpoint', label: 'GET /items', props: { 'cost.requests': '2M/month' } },
        { id: 'f', type: 'function', label: 'Get Items' },
        { id: 't', type: 'table', label: 'Items' },
        { id: 'b', type: 'bucket', label: 'Files' },
        { id: 'q', type: 'queue', label: 'Orders' },
        { id: 'n', type: 'topic', label: 'Alerts' },
        { id: 'v', type: 'bus', label: 'Events' },
      ],
      [
        { from: 'e', to: 'f' },
        { from: 'f', to: 't' },
        { from: 'f', to: 'q' },
      ],
    );
    const e = estimateCost(model, { catalog, region });
    expect(e.region).toBe(region);
    expect(e.priceDate).toBe(data.date);
    expect(e.totals.medium).toBeGreaterThan(0);
    for (const row of e.rows) expect(row.estimated).toBe(true);
    if (!data.verified) expect(formatCost(e)).toContain(UNVERIFIED_PRICES_WARNING);
  });
});
