import { defaultCatalog, defineConnection, defineKind, Plugin } from '../core/kinds/index.js';
import { FUNCTION } from '../core/kinds/aws/helpers.js';
import type { RuleSimulation } from '../core/kinds/hooks.js';
import { eventForStep, formatFailure, formatWalk, matchEventPattern, walkEvent, walkFailure, walkToTest } from '../core/simulate/index.js';
import { drawio, memoryProject, TestEdge, TestShape } from '../testing.js';

const catalog = defaultCatalog();
const modelOf = (shapes: TestShape[], edges: TestEdge[], c = catalog) => memoryProject({ 'app.drawio': drawio({ shapes, edges }) }, undefined, c).plan().model;

describe('the events in a generated test', () => {
  const S: Record<string, TestShape> = {
    b: { id: 'b', type: 'bucket', label: 'Uploads' }, t: { id: 't', type: 'topic', label: 'News' }, q: { id: 'q', type: 'queue', label: 'Jobs' }, f: { id: 'f', type: 'function', label: 'Work' },
    e: { id: 'e', type: 'bus', label: 'Events' }, s: { id: 's', type: 'function', label: 'Send' },
  };
  /** The record the function Work receives. */
  const received = (path: string, event: Record<string, unknown> | undefined, label: Record<string, string> = {}) => {
    const model = modelOf([...path].map((k) => S[k]), [...path].slice(1).map((to, i) => ({ from: path[i], to, label: label[path[i]] ?? '' })));
    const walk = walkEvent(model, catalog, { start: S[path[0]].label!, ...(event ? { event } : {}) });
    const step = walk.steps.find((x) => x.to === 'Work')!;
    expect(walkToTest(walk)).toContain('const event = ');
    return (eventForStep(step) as { Records: Array<Record<string, any>> }).Records[0];
  };

  test('topic → queue: the message is in the SNS envelope', () => {
    const body = JSON.parse(received('tqf', { message: { id: 7 }, attributes: { type: 'A' } })['body']);
    expect(body).toMatchObject({ Type: 'Notification', TopicArn: expect.stringMatching(/:News$/), Message: '{"id":7}', MessageAttributes: { type: { Type: 'String', Value: 'A' } } });
  });

  test('topic → queue with raw=true: the message as it is', () => {
    expect(received('tqf', { message: { id: 7 } }, { t: 'raw=true' })['body']).toBe('{"id":7}');
  });

  test('bucket → queue: an S3 notification, with the key encoded as S3 does', () => {
    const body = JSON.parse(received('bqf', { key: 'in/a b.jpg', eventName: 's3:ObjectCreated:Copy' })['body']);
    expect(body.Records[0]).toMatchObject({ eventSource: 'aws:s3', eventName: 'ObjectCreated:Copy', s3: { bucket: { name: 'Uploads' }, object: { key: 'in/a+b.jpg' } } });
  });

  test('bucket → topic → function: the notification is the message', () => {
    const sns = received('btf', { key: 'in/a.jpg' })['Sns'];
    expect(sns.Subject).toBe('Amazon S3 Notification');
    expect(JSON.parse(sns.Message).Records[0].s3).toMatchObject({ bucket: { name: 'Uploads' }, object: { key: 'in/a.jpg' } });
  });

  test('bucket → topic → queue: both, one in the other', () => {
    const body = JSON.parse(received('btqf', { key: 'in/a.jpg' })['body']);
    expect(JSON.parse(body.Message).Records[0].s3.object.key).toBe('in/a.jpg');
  });

  test('bus → queue: the whole event, with the fields EventBridge adds', () => {
    const body = JSON.parse(received('eqf', { source: 'shop', 'detail-type': 'Paid', detail: { n: 1 } }, { e: 'source=shop' })['body']);
    expect(body).toMatchObject({ version: '0', account: '123456789012', source: 'shop', 'detail-type': 'Paid', detail: { n: 1 } });
  });

  test('a message whose content your code decides still has the envelope around it', () => {
    expect(JSON.parse(received('stqf', undefined)['body'])).toMatchObject({ Type: 'Notification', Message: '{}' });
    expect(JSON.parse(received('sbqf', undefined, { s: 'write' })['body']).Records[0].eventSource).toBe('aws:s3');
  });

  test('a message given to a topic without a message field is not dropped', () => {
    expect(received('tf', { id: 7 })['Sns'].Message).toBe('{"id":7}');
  });
});

describe('event patterns and lists of objects', () => {
  const event = { source: 'aws.securityhub', detail: { findings: [{ Severity: { Label: 'LOW' }, State: 'NEW' }, { Severity: { Label: 'CRITICAL' }, State: 'OLD' }], tags: ['a', 'b'] } };

  test('a key reaches into every object of a list', () => {
    expect(matchEventPattern({ 'detail.findings.Severity.Label': ['CRITICAL'], 'detail.tags': ['b'] }, event).matches).toBe(true);
    const none = matchEventPattern({ 'detail.findings.Severity.Label': ['HIGH'] }, event);
    expect(none.matches).toBe(false);
    expect(none.reason).toContain('["LOW","CRITICAL"]');
    expect(matchEventPattern({ 'detail.findings.Nope': ['x'] }, event).reason).toContain("no 'detail.findings.Nope'");
  });

  test('keys of one list must match in the same object', () => {
    expect(matchEventPattern({ 'detail.findings.Severity.Label': ['CRITICAL'], 'detail.findings.State': ['OLD'] }, event).matches).toBe(true);
    const apart = matchEventPattern({ 'detail.findings.Severity.Label': ['CRITICAL'], 'detail.findings.State': ['NEW'] }, event);
    expect(apart).toMatchObject({ matches: false, reason: expect.stringContaining('not in one item') });
  });

  test('two lists are matched independently', () => {
    const two = { detail: { a: [{ x: 'n' }, { x: 'y' }], b: [{ x: 'y' }, { x: 'n' }] } };
    expect(matchEventPattern({ 'detail.a.x': ['y'], 'detail.b.x': ['y'] }, two).matches).toBe(true);
  });
});

describe('simulation hooks of a plugin', () => {
  const plugin = (simulate: RuleSimulation): Plugin => ({
    name: 'x',
    kinds: [defineKind({ kind: 'x.index', title: 'Index', suffix: 'Index', stateful: false, shapes: [], since: 'plugin', docs: { summary: '' }, settings: {}, emit: { sam: () => undefined } })],
    rules: [defineConnection({ from: FUNCTION, to: 'x.index', intent: 'read', options: {}, defaultDoc: '', creates: '', since: 'plugin', emit: { sam: () => undefined }, simulate })],
  });
  const setup = (simulate: RuleSimulation) => {
    const c = defaultCatalog([plugin(simulate)]);
    const model = modelOf([{ id: 'e', type: 'endpoint', label: 'GET /x' }, { id: 'f', type: 'function', label: 'Find' }, { id: 'i', type: 'box', label: 'Idx', props: { 'aws-viz.kind': 'x.index' } }], [{ from: 'e', to: 'f' }, { from: 'f', to: 'i' }], c);
    return { c, model };
  };

  test('failure is asked for arrows that start at a function, and the function still fails', () => {
    const { c, model } = setup({ failure: () => ({ retries: 'The client tries 7 times.', saved: 'Nothing.', lost: 'The search.', source: 'https://example.com/index' }) });
    const report = walkFailure(model, c, { break: 'Idx' });
    expect(report.lines[0]).toMatchObject({ path: ['Find', 'Idx'], rule: 'plugin', retries: 'The client tries 7 times.' });
    expect(report.lines[1]).toMatchObject({ path: ['GETx', 'Find', 'Idx'], rule: 'apigateway-sync' });
    expect(formatFailure(report, c)).toContain('https://example.com/index');
  });

  test.each([
    ['delivery returns nothing', { delivery: () => undefined }],
    ['delivery returns no mode', { delivery: () => ({ retries: 'x' }) }],
    ['follow returns nothing', { follow: () => undefined }],
    ['follow gives no reason', { follow: () => ({ outcome: 'delivered' }) }],
  ])('%s: the walk goes on and says that the plugin failed', (_what, hooks) => {
    const { c, model } = setup(hooks as unknown as RuleSimulation);
    const text = formatWalk(walkEvent(model, c, { start: 'GET /x' }), c);
    expect(text).toMatch(/plugin.* failed/);
    expect(text).toContain('2 steps: 2 delivered');
  });
});
