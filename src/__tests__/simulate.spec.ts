import * as ts from 'typescript';
import { defaultCatalog } from '../core/kinds';
import {
  checkCapacity, explainArchitecture, formatCapacity, formatFailure, formatWalk, LIMITS, matchEventPattern, matchHttpRoute, matchS3Key, matchSnsFilter,
  parseDurationMs, parseRate, scheduleRate, SimulationError, Walk, walkEvent, walkFailure, walkToTest,
} from '../core/simulate';
import { drawio, memoryProject, TestEdge, TestShape } from '../testing';

const catalog = defaultCatalog();
const modelOf = (shapes: TestShape[], edges: TestEdge[] = []) => memoryProject({ 'app.drawio': drawio({ shapes, edges }) }).plan().model;
const step = (walk: Walk, from: string, to: string) => {
  const found = walk.steps.filter((s) => s.from === from && s.to === to);
  expect(found).toHaveLength(1);
  return found[0];
};

describe('filters', () => {
  test('EventBridge patterns: exact values, any of several, and detail.x.y nesting', () => {
    const filters = { source: ['orders'], 'detail-type': ['OrderPlaced', 'OrderChanged'], 'detail.customer.tier': ['gold'] };
    expect(matchEventPattern(filters, { source: 'orders', 'detail-type': 'OrderChanged', detail: { customer: { tier: 'gold' } } }).matches).toBe(true);
    const wrongTier = matchEventPattern(filters, { source: 'orders', 'detail-type': 'OrderPlaced', detail: { customer: { tier: 'silver' } } });
    expect(wrongTier.matches).toBe(false);
    expect(wrongTier.reason).toContain('detail.customer.tier');
    expect(matchEventPattern(filters, { source: 'orders', 'detail-type': 'OrderPlaced' }).reason).toContain("no 'detail.customer.tier'");
    // An array in the event matches when one item does.
    expect(matchEventPattern({ 'detail.tags': ['urgent'] }, { detail: { tags: ['slow', 'urgent'] } }).matches).toBe(true);
    // The label writes text; EventBridge does not match the text "5" against the number 5.
    const typed = matchEventPattern({ 'detail.count': ['5'] }, { detail: { count: 5 } });
    expect(typed.matches).toBe(false);
    expect(typed.reason).toContain('compares types');
    expect(matchEventPattern({}, { source: 'x' }).matches).toBe(false);
  });

  test('SNS filter policies look at message attributes', () => {
    expect(matchSnsFilter({ type: ['order', 'refund'] }, { type: 'refund' }).matches).toBe(true);
    expect(matchSnsFilter({ type: ['order'] }, { type: 'refund' }).matches).toBe(false);
    expect(matchSnsFilter({ type: ['order'] }, {}).reason).toContain("no attribute 'type'");
    expect(matchSnsFilter({ type: ['order'], region: ['eu'] }, { type: 'order' }).matches).toBe(false);
    expect(matchSnsFilter({ tags: ['a'] }, { tags: ['b', 'a'] }).matches).toBe(true);
    expect(matchSnsFilter({}, {}).matches).toBe(true);
  });

  test('S3 keys and HTTP routes', () => {
    expect(matchS3Key('uploads/cat.jpg', 'uploads/', '.jpg').matches).toBe(true);
    expect(matchS3Key('other/cat.jpg', 'uploads/', '.jpg').matches).toBe(false);
    expect(matchS3Key('uploads/cat.png', 'uploads/', '.jpg').matches).toBe(false);
    expect(matchHttpRoute({ method: 'GET', path: '/items/{id}' }, 'get', '/items/42').matches).toBe(true);
    expect(matchHttpRoute({ method: 'GET', path: '/items/{id}' }, 'GET', '/items').matches).toBe(false);
    expect(matchHttpRoute({ method: 'GET', path: '/items/{id}' }, 'POST', '/items/42').matches).toBe(false);
    expect(matchHttpRoute({ method: 'ANY', path: '/{proxy+}' }, 'DELETE', '/a/b/c').matches).toBe(true);
    expect(matchHttpRoute({ method: 'GET', path: '/items' }, 'GET', '/items/42').matches).toBe(false);
  });
});

describe('walkEvent', () => {
  // The worked example: one bus, two rules.
  const bus = () =>
    modelOf(
      [
        { id: 'b', type: 'bus', label: 'Orders Bus' },
        { id: 'ship', type: 'function', label: 'Ship Order' },
        { id: 'refund', type: 'function', label: 'Refund Order' },
        { id: 'q', type: 'queue', label: 'Parcels' },
      ],
      [
        { from: 'b', to: 'ship', label: 'source=orders; detail-type=OrderPlaced; detail.status=paid' },
        { from: 'b', to: 'refund', label: 'source=orders; detail-type=OrderCancelled; retries=3' },
        { from: 'ship', to: 'q' },
      ],
    );

  test('a bus with two rules: one matches, one is filtered out, and the walk goes on', () => {
    const walk = walkEvent(bus(), catalog, { start: 'Orders Bus', event: { source: 'orders', 'detail-type': 'OrderPlaced', detail: { status: 'paid' } } });
    const ship = step(walk, 'OrdersBus', 'ShipOrder');
    expect(ship.outcome).toBe('delivered');
    expect(ship.delivery.mode).toBe('async');
    expect(ship.trigger).toBe('eventbridge');
    const refund = step(walk, 'OrdersBus', 'RefundOrder');
    expect(refund.outcome).toBe('filtered-out');
    expect(refund.reason).toContain('OrderCancelled');
    const send = step(walk, 'ShipOrder', 'Parcels');
    expect(send).toMatchObject({ outcome: 'delivered', depth: 1 });
    expect(send.delivery.mode).toBe('sync');
    expect(walk.assumptions.join(' ')).toContain('black box');
    expect(walk.disclaimer).toContain('does not run your code');
    const text = formatWalk(walk, catalog);
    expect(text).toContain('does not run your code');
    expect(text).toContain('[filtered-out]');
    expect(text).toContain('2 delivered, 1 filtered out');
  });

  test('the same bus with the other event, by logical ID', () => {
    const walk = walkEvent(bus(), catalog, { start: 'OrdersBus', event: { source: 'orders', 'detail-type': 'OrderCancelled', detail: {} } });
    expect(step(walk, 'OrdersBus', 'ShipOrder').outcome).toBe('filtered-out');
    const refund = step(walk, 'OrdersBus', 'RefundOrder');
    expect(refund.outcome).toBe('delivered');
    // The retry count on the arrow is reported as coming from the diagram.
    expect(refund.delivery.retries).toContain('3 retries (from the diagram)');
    expect(walk.steps).toHaveLength(2);
  });

  test('an event that matches nothing, and no event at all', () => {
    const none = walkEvent(bus(), catalog, { start: 'Orders Bus', event: { source: 'billing' } });
    expect(none.steps.map((s) => s.outcome)).toEqual(['filtered-out', 'filtered-out']);
    const unknown = walkEvent(bus(), catalog, { start: 'Orders Bus' });
    expect(unknown.steps.filter((s) => s.fromKind === 'aws.events.bus').every((s) => s.outcome === 'delivered' && s.assumed === true)).toBe(true);
  });

  test('a function is a black box unless assume says what it emits', () => {
    const model = modelOf(
      [
        { id: 'api', type: 'endpoint', label: 'POST /orders' },
        { id: 'place', type: 'function', label: 'Place Order' },
        { id: 'b', type: 'bus', label: 'Orders Bus' },
        { id: 't', type: 'table', label: 'Orders' },
        { id: 'ship', type: 'function', label: 'Ship Order' },
      ],
      [
        { from: 'api', to: 'place' },
        { from: 'place', to: 'b' },
        { from: 'place', to: 't', label: 'read' },
        { from: 'b', to: 'ship', label: 'source=orders; detail-type=OrderPlaced' },
      ],
    );
    const byDefault = walkEvent(model, catalog, { start: 'POST /orders', event: { method: 'POST', path: '/orders' } });
    expect(step(byDefault, 'POSTorders', 'PlaceOrder').delivery).toMatchObject({ mode: 'sync' });
    expect(step(byDefault, 'PlaceOrder', 'Orders').reason).toContain('nothing follows');
    // The content of the event is up to the code, so the rule is assumed to match, and marked.
    expect(step(byDefault, 'OrdersBus', 'ShipOrder')).toMatchObject({ outcome: 'delivered', assumed: true });

    const given = walkEvent(model, catalog, {
      start: 'POST /orders',
      assume: { PlaceOrder: { emits: [{ to: 'Orders Bus', event: { source: 'orders', 'detail-type': 'OrderShipped' } }] } },
    });
    expect(step(given, 'OrdersBus', 'ShipOrder').outcome).toBe('filtered-out');
    expect(step(given, 'PlaceOrder', 'Orders').outcome).toBe('not-triggered');

    const failing = walkEvent(model, catalog, { start: 'POST /orders', assume: { 'Place Order': { fails: true } } });
    expect(failing.steps.filter((s) => s.from === 'PlaceOrder').every((s) => s.outcome === 'not-triggered')).toBe(true);
    expect(failing.steps.some((s) => s.from === 'OrdersBus')).toBe(false);

    // A request for another route never reaches the function.
    const wrong = walkEvent(model, catalog, { start: 'POST /orders', event: { method: 'GET', path: '/orders' } });
    expect(wrong.steps).toHaveLength(1);
    expect(wrong.steps[0]).toMatchObject({ outcome: 'not-triggered' });
    expect(wrong.steps[0].reason).toContain('404');
  });

  test('SNS subscriptions, S3 prefixes, queues and streams', () => {
    const model = modelOf(
      [
        { id: 'bk', type: 'bucket', label: 'Uploads' },
        { id: 'resize', type: 'function', label: 'Resize' },
        { id: 'tp', type: 'topic', label: 'Images' },
        { id: 'q', type: 'queue', label: 'Thumbnails', props: { dlq: 'true', maxReceives: '3' } },
        { id: 'audit', type: 'function', label: 'Audit' },
        { id: 'worker', type: 'function', label: 'Worker' },
        { id: 't', type: 'table', label: 'Catalogue' },
        { id: 'index', type: 'function', label: 'Indexer' },
      ],
      [
        { from: 'bk', to: 'resize', label: 'prefix=uploads/; suffix=.jpg' },
        { from: 'resize', to: 'tp' },
        { from: 'tp', to: 'q', label: 'type=thumbnail' },
        { from: 'tp', to: 'audit', label: 'type=audit' },
        { from: 'q', to: 'worker', label: 'batch=5' },
        { from: 'worker', to: 't', label: 'write' },
        { from: 't', to: 'index', label: 'retries=2' },
      ],
    );
    const miss = walkEvent(model, catalog, { start: 'Uploads', event: { key: 'uploads/cat.png' } });
    expect(miss.steps).toHaveLength(1);
    expect(miss.steps[0]).toMatchObject({ outcome: 'filtered-out' });
    expect(miss.steps[0].reason).toContain('.jpg');
    const removed = walkEvent(model, catalog, { start: 'Uploads', event: { key: 'uploads/cat.jpg', eventName: 's3:ObjectRemoved:Delete' } });
    expect(removed.steps[0].outcome).toBe('filtered-out');

    const walk = walkEvent(model, catalog, {
      start: 'Uploads',
      event: { key: 'uploads/cat.jpg' },
      assume: { Resize: { emits: [{ to: 'Images', event: { message: { key: 'thumbs/cat.jpg' }, attributes: { type: 'thumbnail' } } }] } },
    });
    expect(step(walk, 'Uploads', 'Resize')).toMatchObject({ outcome: 'delivered', trigger: 's3' });
    expect(step(walk, 'Images', 'Thumbnails').outcome).toBe('delivered');
    expect(step(walk, 'Images', 'Audit').outcome).toBe('filtered-out');
    const poll = step(walk, 'Thumbnails', 'Worker');
    expect(poll.delivery).toMatchObject({ mode: 'poll', batch: 5 });
    expect(poll.delivery.retries).toContain('3 receives (from the diagram)');
    expect(poll.delivery.onFailure).toContain('ThumbnailsDLQ');
    const stream = step(walk, 'Catalogue', 'Indexer');
    expect(stream.delivery).toMatchObject({ mode: 'stream', batch: 10 });
    expect(stream.delivery.retries).toContain('2 retries (from the diagram)');
    expect(walk.steps.map((s) => s.index)).toEqual(walk.steps.map((_, i) => i + 1));
  });

  test('WebSocket route keys select one arrow, and fall back to $default', () => {
    const model = modelOf(
      [
        { id: 'ws', type: 'endpoint', label: 'Chat' },
        { id: 'c', type: 'function', label: 'On Connect' },
        { id: 'd', type: 'function', label: 'On Message' },
      ],
      [
        { from: 'ws', to: 'c', label: '$connect' },
        { from: 'ws', to: 'd', label: '$default' },
      ],
    );
    const connect = walkEvent(model, catalog, { start: 'Chat', event: { routeKey: '$connect' } });
    expect(step(connect, 'Chat', 'OnConnect')).toMatchObject({ outcome: 'delivered', trigger: 'websocket' });
    expect(step(connect, 'Chat', 'OnMessage').outcome).toBe('not-triggered');
    const other = walkEvent(model, catalog, { start: 'Chat', event: { body: { action: 'say' } } });
    expect(step(other, 'Chat', 'OnConnect').outcome).toBe('not-triggered');
    expect(step(other, 'Chat', 'OnMessage').outcome).toBe('delivered');
  });

  test('a cycle is followed once, then stopped with a note', () => {
    const model = modelOf(
      [
        { id: 'q', type: 'queue', label: 'Jobs' },
        { id: 'f', type: 'function', label: 'Worker' },
      ],
      [
        { from: 'q', to: 'f' },
        { from: 'f', to: 'q' },
      ],
    );
    const walk = walkEvent(model, catalog, { start: 'Jobs', event: { body: { n: 1 } } });
    expect(walk.steps).toHaveLength(2);
    expect(walk.steps[1]).toMatchObject({ from: 'Worker', to: 'Jobs', outcome: 'delivered', cycle: true });
    expect(walk.notes.join(' ')).toContain('Cycle: Jobs → Worker → Jobs');
    expect(formatWalk(walk)).toContain('cycle');
  });

  test('the hop limit stops a long chain', () => {
    const shapes: TestShape[] = [];
    const edges: TestEdge[] = [];
    for (let i = 0; i < 6; i++) {
      shapes.push({ id: `f${i}`, type: 'function', label: `Fn ${i}` });
      if (i > 0) edges.push({ from: `f${i - 1}`, to: `f${i}` });
    }
    const walk = walkEvent(modelOf(shapes, edges), catalog, { start: 'Fn 0', maxHops: 3 });
    expect(walk.steps).toHaveLength(3);
    expect(walk.notes.join(' ')).toContain('Stopped after 3 hops');
  });

  test('an unknown start is an error that lists what exists; the same input gives the same walk', () => {
    expect(() => walkEvent(bus(), catalog, { start: 'Nope' })).toThrow(SimulationError);
    try {
      walkEvent(bus(), catalog, { start: 'Nope' });
    } catch (e) {
      expect((e as SimulationError).hint).toContain('OrdersBus');
    }
    const input = { start: 'Orders Bus', event: { source: 'orders', 'detail-type': 'OrderPlaced', detail: { status: 'paid' } } };
    expect(JSON.stringify(walkEvent(bus(), catalog, input))).toBe(JSON.stringify(walkEvent(bus(), catalog, input)));
  });
});

describe('walkFailure', () => {
  const queueModel = (props: Record<string, string>) =>
    modelOf(
      [
        { id: 'api', type: 'endpoint', label: 'POST /jobs' },
        { id: 'in', type: 'function', label: 'Accept' },
        { id: 'q', type: 'queue', label: 'Jobs', props },
        { id: 'w', type: 'function', label: 'Worker' },
      ],
      [
        { from: 'api', to: 'in' },
        { from: 'in', to: 'q' },
        { from: 'q', to: 'w' },
      ],
    );

  test('a queue with a dead-letter queue keeps what its consumer cannot process', () => {
    const report = walkFailure(queueModel({ dlq: 'true', maxReceives: '4', visibility: '60' }), catalog, { break: 'Worker' });
    expect(report.mode).toBe('always-throws');
    expect(report.lines).toHaveLength(1);
    const line = report.lines[0];
    expect(line.path).toEqual(['Jobs', 'Worker']);
    expect(line.rule).toBe('sqs-redrive');
    expect(line.saved).toContain("'JobsDLQ'");
    expect(line.lost).toMatch(/^Nothing/);
    // Every number says where it comes from.
    expect(line.numbers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: 4, unit: 'receives', origin: 'from the diagram' }),
        expect.objectContaining({ value: 60, unit: 'seconds', origin: 'from the diagram' }),
        expect.objectContaining({ value: 1209600, origin: 'aws-viz default' }),
      ]),
    );
    expect(line.retries).toContain('4 receives (from the diagram)');
  });

  test('a queue without one retries until retention ends, then loses the message', () => {
    const report = walkFailure(queueModel({}), catalog, { break: 'Worker' });
    const line = report.lines[0];
    expect(line.rule).toBe('sqs-redrive');
    expect(line.lost).toContain('4 days (documented default)');
    expect(line.lost).toContain('no dead-letter queue');
    expect(line.numbers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: LIMITS.sqsDefaultRetention.value, origin: 'documented default', limit: 'sqsDefaultRetention' }),
        expect.objectContaining({ value: 30, origin: 'documented default' }),
      ]),
    );
    const text = formatFailure(report, catalog);
    expect(text).toContain('does not run your code');
    expect(text).toContain('Rule (sqs-redrive)');
    // Retention from the diagram is marked as such.
    const set = walkFailure(queueModel({ retention: '1d' }), catalog, { break: 'Worker' });
    expect(set.lines[0].lost).toContain('1 day (from the diagram)');
  });

  test('an unavailable queue fails the sender, and the API caller gets the error with no retry', () => {
    const report = walkFailure(queueModel({}), catalog, { break: 'Jobs' });
    expect(report.mode).toBe('unavailable');
    expect(report.lines.map((l) => [l.path.join('>'), l.rule])).toEqual([
      ['Accept>Jobs', 'sdk-call'],
      ['POSTjobs>Accept>Jobs', 'apigateway-sync'],
      ['Jobs>Worker', 'source-silent'],
    ]);
    expect(report.lines[1].retries).toContain('does not retry');
    expect(report.assumptions.join(' ')).toContain('assumed not to catch');
  });

  test('asynchronous sources: the function is retried twice, and the rule retries do not apply to a throwing function', () => {
    const model = modelOf(
      [
        { id: 'b', type: 'bus', label: 'Events' },
        { id: 'dead', type: 'queue', label: 'Dead' },
        { id: 't', type: 'topic', label: 'News' },
        { id: 'bk', type: 'bucket', label: 'Files' },
        { id: 'tb', type: 'table', label: 'Items' },
        { id: 's', type: 'schedule', label: 'Nightly', props: { expression: 'rate(1 day)' } },
        { id: 'f', type: 'function', label: 'Handler' },
      ],
      [
        { from: 'b', to: 'f', label: 'source=app; retries=7; dlq=Dead' },
        { from: 't', to: 'f' },
        { from: 'bk', to: 'f' },
        { from: 'tb', to: 'f' },
        { from: 's', to: 'f' },
      ],
    );
    const report = walkFailure(model, catalog, { break: 'Handler' });
    const by = (from: string) => report.lines.find((l) => l.path[0] === from)!;
    expect(by('Events').rule).toBe('eventbridge-lambda');
    expect(by('Events').numbers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: 2, origin: 'documented default', limit: 'lambdaAsyncRetries' }),
        expect.objectContaining({ value: 7, origin: 'from the diagram' }),
      ]),
    );
    expect(by('Events').saved).toContain('only events EventBridge could not deliver');
    expect(by('News').rule).toBe('sns-lambda');
    expect(by('Files').rule).toBe('s3-notification');
    expect(by('Items').rule).toBe('stream-retry');
    expect(by('Items').retries).toContain('1 day (documented default)');
    expect(by('Items').summary).toContain('shard is blocked');
    expect(by('Nightly').rule).toBe('lambda-async');
    expect(() => walkFailure(model, catalog, { break: 'Missing' })).toThrow(SimulationError);
  });
});

describe('checkCapacity', () => {
  test('rates and durations are parsed', () => {
    expect(parseRate('500/second')).toBe(500);
    expect(parseRate('30 per minute')).toBe(0.5);
    expect(parseRate('1.5k/s')).toBe(1500);
    expect(parseRate('1,000/second')).toBe(1000);
    // 2,592,000 per 30-day month is one per second.
    expect(parseRate('2.592M/month')).toBeCloseTo(1, 9);
    expect(parseRate('500/ms')).toBeUndefined();
    expect(parseRate('fast')).toBeUndefined();
    expect(parseDurationMs('200ms')).toBe(200);
    expect(parseDurationMs('1.5s')).toBe(1500);
    expect(parseDurationMs(250)).toBe(250);
    expect(scheduleRate('rate(5 minutes)')).toBeCloseTo(1 / 300, 12);
    expect(scheduleRate('cron(0 12 * * ? *)')).toBeUndefined();
  });

  test('the arithmetic, worked out by hand', () => {
    const model = modelOf(
      [
        { id: 'api', type: 'endpoint', label: 'POST /orders' },
        { id: 'place', type: 'function', label: 'Place', props: { 'cost.duration': '200ms' } },
        { id: 'q', type: 'queue', label: 'Work', props: { fifo: 'true' } },
        { id: 'w', type: 'function', label: 'Worker', props: { 'cost.duration': '2s', concurrency: '20' } },
        { id: 't', type: 'table', label: 'Orders', props: { billing: 'provisioned', writeCapacity: '200' } },
      ],
      [
        { from: 'api', to: 'place' },
        { from: 'place', to: 'q' },
        { from: 'q', to: 'w', label: 'batch=10' },
        { from: 'w', to: 't', label: 'write' },
      ],
    );
    const report = checkCapacity(model, catalog, { rates: { 'POST /orders': '600/second' } });
    const find = (resource: string, what: RegExp) => report.findings.find((f) => f.resource === resource && what.test(f.what))!;

    // API: 600 requests/s of the 10,000 requests/s account limit = 0.06.
    expect(find('POSTorders', /account limit/)).toMatchObject({ value: 600, limitValue: 10000, utilisation: 0.06, status: 'ok', origin: 'documented default', varies: true });
    // Place: 600 invocations/s × 0.2 s = 120 running at once, of 1,000 = 0.12.
    expect(find('Place', /account limit/)).toMatchObject({ value: 120, limitValue: 1000, utilisation: 0.12, status: 'ok' });
    // Place also answers an HTTP API: 0.2 s of the 30 s integration timeout.
    expect(find('Place', /integration timeout/)).toMatchObject({ value: 0.2, limitValue: 30, status: 'ok' });
    // Work is FIFO: 600 messages/s against 300 API calls/s = 2.
    expect(find('Work', /FIFO/)).toMatchObject({ value: 600, limitValue: 300, utilisation: 2, status: 'exceeded' });
    // Worker: 600 messages/s ÷ batches of 10 = 60 invocations/s × 2 s = 120, against reserved concurrency 20 = 6.
    expect(find('Worker', /reserved/)).toMatchObject({ value: 120, limitValue: 20, utilisation: 6, status: 'exceeded', origin: 'from the diagram' });
    // Orders: the worker writes once per message: 600 writes/s against 200 write capacity units = 3.
    expect(find('Orders', /write capacity/)).toMatchObject({ value: 600, limitValue: 200, utilisation: 3, status: 'exceeded', origin: 'from the diagram' });
    // Both functions together: 120 + 120 = 240 of 1,000 = 0.24.
    expect(find('(account)', /all functions/)).toMatchObject({ value: 240, utilisation: 0.24 });

    // The highest utilisation is the worker's (6), so it is reached first; the rates fit 1/6 times.
    expect(report.first).toMatchObject({ resource: 'Worker' });
    expect(report.headroom).toBeCloseTo(1 / 6, 5);
    expect(report.findings.map((f) => f.utilisation)).toEqual([...report.findings.map((f) => f.utilisation)].sort((a, b) => b - a));
    expect(report.loads.find((l) => l.resource === 'Worker')).toMatchObject({ perSecond: 600, invocationsPerSecond: 60, concurrency: 120, durationMs: 2000, durationOrigin: 'from the diagram' });

    const text = formatCapacity(report, catalog);
    expect(text).toContain('Limit reached first');
    expect(text).toContain('none was read from your account');
    expect(text).toContain('documented default');
  });

  test('defaults: assumed duration, on-demand tables, standard queues, and region-dependent limits', () => {
    const model = modelOf(
      [
        { id: 'f', type: 'function', label: 'Emit' },
        { id: 'b', type: 'bus', label: 'Bus' },
        { id: 'tp', type: 'topic', label: 'Topic' },
        { id: 'q', type: 'queue', label: 'Queue' },
        { id: 't', type: 'table', label: 'Table' },
      ],
      [
        { from: 'f', to: 'b' },
        { from: 'f', to: 'tp' },
        { from: 'f', to: 'q' },
        { from: 'f', to: 't' },
      ],
    );
    const report = checkCapacity(model, catalog, { rates: { Emit: '300/second' } });
    const of = (resource: string) => report.findings.filter((f) => f.resource === resource);
    // 300 invocations/s × the assumed 0.1 s = 30.
    expect(of('Emit')[0]).toMatchObject({ value: 30, limitValue: 1000 });
    expect(report.loads.find((l) => l.resource === 'Emit')).toMatchObject({ durationMs: 100, durationOrigin: 'assumption' });
    expect(report.assumptions.join(' ')).toContain('100 ms');
    // 300 of 600 PutEvents = 0.5; 300 of 300 SNS publishes = 1, which is the limit reached first.
    expect(of('Bus')[0]).toMatchObject({ utilisation: 0.5, varies: true });
    expect(of('Topic')[0]).toMatchObject({ utilisation: 1, status: 'exceeded', varies: true });
    expect(report.first).toMatchObject({ resource: 'Topic' });
    expect(report.headroom).toBe(1);
    expect(of('Queue')[0]).toMatchObject({ limitValue: null, status: 'ok' });
    // An unlabelled arrow to a table reads and writes: 300 of each against 40,000.
    expect(of('Table').map((f) => f.utilisation)).toEqual([0.0075, 0.0075]);
    expect(report.notes.join(' ')).toContain('none was read from your account');
  });

  test('bad input is reported, and the limits table can be audited', () => {
    const model = modelOf([{ id: 'f', type: 'function', label: 'Fn' }]);
    expect(() => checkCapacity(model, catalog, { rates: { Fn: 'lots' } })).toThrow(SimulationError);
    expect(() => checkCapacity(model, catalog, { rates: { Missing: '1/second' } })).toThrow(SimulationError);
    expect(() => checkCapacity(model, catalog, { rates: {} })).toThrow(SimulationError);
    for (const [key, limit] of Object.entries(LIMITS)) {
      expect(typeof limit.value).toBe('number');
      expect(typeof limit.varies).toBe('boolean');
      expect(limit.source.length).toBeGreaterThan(10);
      expect(limit.what.length).toBeGreaterThan(10);
      expect(key).toMatch(/^[a-zA-Z0-9]+$/);
    }
    expect(LIMITS.lambdaAccountConcurrency.value).toBe(1000);
    expect(LIMITS.apiGatewayAccountRps.value).toBe(10000);
    expect(LIMITS.sqsFifoPerAction.value).toBe(300);
    expect(LIMITS.sqsFifoBatched.value).toBe(3000);
    expect(LIMITS.lambdaAsyncRetries.value).toBe(2);
    expect(LIMITS.eventBridgeRetries.value).toBe(185);
  });
});

describe('walkToTest', () => {
  /** Fails on any syntax error, then lists what the file calls and imports. */
  const inspect = (source: string) => {
    const result = ts.transpileModule(source, { reportDiagnostics: true, compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
    expect((result.diagnostics ?? []).map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'))).toEqual([]);
    const file = ts.createSourceFile('walk.test.ts', source, ts.ScriptTarget.ES2022, true);
    const calls: string[] = [];
    const imports: string[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) calls.push(node.expression.getText(file));
      if (ts.isImportDeclaration(node)) imports.push((node.moduleSpecifier as ts.StringLiteral).text);
      if (ts.isTaggedTemplateExpression(node) || ts.isNewExpression(node)) calls.push(`!${node.getText(file)}`);
      ts.forEachChild(node, visit);
    };
    visit(file);
    return { calls, imports, output: result.outputText };
  };
  const ALLOWED_CALL = /^(describe|test|test\.todo|expect|expect\(result\)\.toBeDefined|[A-Za-z_][A-Za-z0-9_]*Handler)$/;

  test('one test per function on the path, with realistic events and TODOs', () => {
    const model = modelOf(
      [
        { id: 'api', type: 'endpoint', label: 'POST /orders' },
        { id: 'place', type: 'function', label: 'Place Order' },
        { id: 'b', type: 'bus', label: 'Orders Bus' },
        { id: 'ship', type: 'function', label: 'Ship Order' },
        { id: 'refund', type: 'function', label: 'Refund Order' },
      ],
      [
        { from: 'api', to: 'place' },
        { from: 'place', to: 'b' },
        { from: 'b', to: 'ship', label: 'source=orders; detail-type=OrderPlaced' },
        { from: 'b', to: 'refund', label: 'source=orders; detail-type=OrderCancelled' },
      ],
    );
    const walk = walkEvent(model, catalog, {
      start: 'POST /orders',
      event: { method: 'POST', path: '/orders', body: { sku: 'A1' } },
      assume: { PlaceOrder: { emits: [{ to: 'Orders Bus', event: { source: 'orders', 'detail-type': 'OrderPlaced', detail: { sku: 'A1' } } }] } },
    });
    const source = walkToTest(walk, { testFile: 'tests/orders.test.ts' });
    const { calls, imports } = inspect(source);
    expect(imports).toEqual(['vitest', '../src/handlers/PlaceOrder/PlaceOrder', '../src/handlers/ShipOrder/ShipOrder']);
    expect(calls.filter((c) => c.endsWith('Handler'))).toEqual(['PlaceOrderHandler', 'ShipOrderHandler']);
    for (const c of calls) expect(c).toMatch(ALLOWED_CALL);
    // The HTTP envelope carries the request of the walk; the EventBridge envelope carries the event the function was assumed to emit.
    expect(source).toContain('"routeKey": "POST /orders"');
    expect(source).toContain('"body": "{\\"sku\\":\\"A1\\"}"');
    expect(source).toContain('"detail-type": "OrderPlaced"');
    expect(source).toContain('// TODO: assert');
    expect(source).toContain('Refund Order is not invoked from Orders Bus (filtered-out)');
    expect(source).toContain('did not run your code');
    // Next to the handler, the import is relative to that folder.
    expect(inspect(walkToTest(walk, { testFile: 'src/handlers/walk.test.ts' })).imports[1]).toBe('./PlaceOrder/PlaceOrder');
    // Functions that are not TypeScript can be left out.
    const skipped = walkToTest(walk, { skip: ['ShipOrder'] });
    expect(inspect(skipped).imports).toHaveLength(2);
    expect(skipped).toContain('test.todo(');
  });

  test('hostile labels and names stay inert', () => {
    const evil = "x'); process.exit(1); //\n*/ `${globalThis.pwned = 1}` </script>\u2028require('child_process')\r\nimport 'evil';";
    const model = modelOf(
      [
        { id: 'q', type: 'queue', label: `Jobs ${evil}`, props: { logicalId: 'Jobs' } },
        { id: 'f', type: 'function', label: `Worker ${evil}`, props: { logicalId: 'Worker' } },
        { id: 't', type: 'topic', label: `Out ${evil}`, props: { logicalId: 'Out' } },
      ],
      [
        { from: 'q', to: 'f' },
        { from: 'f', to: 't' },
      ],
    );
    const walk = walkEvent(model, catalog, { start: 'Jobs', event: { body: evil, [evil]: evil } });
    expect(walk.steps.length).toBeGreaterThan(0);
    // Every text field of every step is hostile too, as if the walk came from an untrusted file.
    const forged: Walk = JSON.parse(JSON.stringify(walk));
    forged.startLabel = evil;
    forged.steps.push({ ...forged.steps[0], index: 99, to: `Bad;${evil}`, toLabel: evil, reason: evil });
    for (const s of forged.steps) {
      s.reason = `${s.reason} ${evil}`;
      s.fromLabel = `${s.fromLabel} ${evil}`;
    }
    for (const w of [walk, forged]) {
      const source = walkToTest(w, { testFile: 'tests/walk.test.ts' });
      const { calls, imports, output } = inspect(source);
      expect(imports).toEqual(['vitest', '../src/handlers/Worker/Worker']);
      for (const c of calls) expect(c).toMatch(ALLOWED_CALL);
      // Nothing from the labels became a statement: no process, require or extra import outside strings and comments.
      const file = ts.createSourceFile('x.ts', source, ts.ScriptTarget.ES2022, true);
      const identifiers = new Set<string>();
      const visit = (n: ts.Node): void => {
        if (ts.isIdentifier(n)) identifiers.add(n.text);
        ts.forEachChild(n, visit);
      };
      visit(file);
      expect([...identifiers].sort()).toEqual(['Handler', 'WorkerHandler', 'describe', 'event', 'expect', 'result', 'test', 'todo'].filter((i) => identifiers.has(i)).sort());
      expect(output).not.toMatch(/^\s*(process|require|import\s+'evil')/m);
    }
    // A handler folder that is not a plain path is refused rather than interpolated.
    const odd = walkToTest(walk, { handlersDirectory: "src/'; evil(); '" });
    expect(inspect(odd).imports).toEqual(['vitest']);
  });
});

describe('explainArchitecture', () => {
  test('describes components, triggers and permissions, the same way every time', () => {
    const shapes: TestShape[] = [
      { id: 'api', type: 'endpoint', label: 'GET /items' },
      { id: 'f', type: 'function', label: 'List Items' },
      { id: 't', type: 'table', label: 'Items' },
    ];
    const edges: TestEdge[] = [
      { from: 'api', to: 'f' },
      { from: 'f', to: 't', label: 'read' },
    ];
    const text = explainArchitecture(modelOf(shapes, edges), catalog);
    expect(text).toContain('3 components and 2 connections');
    expect(text).toContain("An HTTP request to 'GET /items' calls the function 'List Items'");
    expect(text).toContain("The function 'List Items' reads from the table 'Items'.");
    expect(text).toContain("'List Items' may dynamodb:BatchGetItem");
    expect(text).not.toContain('dynamodb:PutItem');
    expect(explainArchitecture(modelOf(shapes, edges), catalog)).toBe(text);
  });
});

describe('arrows added by later services', () => {
  const has = (from: string, to: string) => catalog.rule(from, to) !== undefined;
  const maybe = (condition: boolean) => (condition ? test : test.skip);

  maybe(has('aws.events.bus', 'aws.sqs.queue'))('a rule that cannot reach its queue: EventBridge retries, then the dead-letter queue or nothing', () => {
    const model = (label: string) =>
      modelOf(
        [
          { id: 'b', type: 'bus', label: 'Events' },
          { id: 'q', type: 'queue', label: 'Inbox' },
          { id: 'd', type: 'queue', label: 'Dead' },
        ],
        [{ from: 'b', to: 'q', label }],
      );
    const plain = walkFailure(model('source=app'), catalog, { break: 'Inbox' }).lines[0];
    expect(plain.rule).toBe('eventbridge-target');
    expect(plain.retries).toContain('185 retries (documented default)');
    expect(plain.retries).toContain('1 day (documented default)');
    expect(plain.lost).toContain('The event');
    const set = walkFailure(model('source=app; retries=5; dlq=Dead'), catalog, { break: 'Inbox' }).lines[0];
    expect(set.retries).toContain('5 retries (from the diagram)');
    expect(set.saved).toContain("'Dead'");
    expect(set.lost).toMatch(/^Nothing/);
    // The walk reports the same delivery.
    const walk = walkEvent(model('source=app; retries=5; dlq=Dead'), catalog, { start: 'Events', event: { source: 'app' } });
    expect(walk.steps[0]).toMatchObject({ outcome: 'delivered', delivery: { mode: 'async' } });
    expect(walk.steps[0].delivery.onFailure).toContain("'Dead'");
  });

  maybe(has('aws.s3.bucket', 'aws.events.bus'))('an object sent to a bus becomes an aws.s3 event its rules can match', () => {
    const model = modelOf(
      [
        { id: 'bk', type: 'bucket', label: 'Uploads' },
        { id: 'b', type: 'bus', label: 'default' },
        { id: 'f', type: 'function', label: 'On Upload' },
        { id: 'g', type: 'function', label: 'On Delete' },
      ],
      [
        { from: 'bk', to: 'b' },
        { from: 'b', to: 'f', label: 'source=aws.s3; detail-type=Object Created' },
        { from: 'b', to: 'g', label: 'source=aws.s3; detail-type=Object Deleted' },
      ],
    );
    const walk = walkEvent(model, catalog, { start: 'Uploads', event: { key: 'a.txt' } });
    expect(walk.steps.find((s) => s.to === 'OnUpload')).toMatchObject({ outcome: 'delivered' });
    expect(walk.steps.find((s) => s.to === 'OnDelete')).toMatchObject({ outcome: 'filtered-out' });
  });

  test('a kind the simulation has no rule for is followed, and marked as assumed', () => {
    const forged = modelOf(
      [
        { id: 'f', type: 'function', label: 'Fn' },
        { id: 'q', type: 'queue', label: 'Q' },
      ],
      [{ from: 'f', to: 'q' }],
    );
    // As if a plugin had defined the queue's kind.
    forged.resources.find((r) => r.logicalId === 'Q')!.kind = 'acme.thing';
    forged.connections.push({ ...forged.connections[0], id: 'c_back', from: forged.connections[0].to, to: forged.connections[0].from });
    const walk = walkEvent(forged, catalog, { start: 'Q' });
    expect(walk.steps[0]).toMatchObject({ outcome: 'delivered', assumed: true });
    expect(walk.steps[0].reason).toContain('no simulation rule');
    expect(walkFailure(forged, catalog, { break: 'Fn' }).lines[0]).toMatchObject({ rule: 'no-rule' });
    expect(() => checkCapacity(forged, catalog, { rates: { Q: '10/second' } })).not.toThrow();
  });
});
