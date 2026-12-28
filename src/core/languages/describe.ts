/** Describes a function for the languages: what invokes it, what it uses, and a sample event. */
import type { Config } from '../config.js';
import { BUCKET, BUS, ENDPOINT, FUNCTION, QUEUE, SCHEDULE, TABLE, TOPIC } from '../kinds/aws/helpers.js';
import type { ModelContext, TriggerSpec } from '../kinds/registry.js';
import type { Connection, Resource } from '../model.js';
import { toCamelCase } from '../names.js';
import type { FunctionDescription, FunctionTarget, FunctionTrigger } from './types.js';

export function generatedDir(config: Config): string {
  const dir = config.handlers.directory;
  const parent = dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : '';
  return parent ? `${parent}/generated` : 'generated';
}

/**
 * The file of a helper that all functions share, without its ending. It has the plain name (`runtime`) unless a
 * function has that name too, in any case: on macOS and Windows both would be the same file.
 */
export function helperFile(ctx: ModelContext, name: string): string {
  const taken = ctx.model.resources.some((r) => r.kind === FUNCTION && r.logicalId.toLowerCase() === name);
  return `${generatedDir(ctx.config)}/${taken ? `_${name}` : name}`;
}

/**
 * Text from a diagram as it can stand in a comment or a docstring of any language: on one line, unable to end or
 * open a comment (`*\/`), or a docstring (`"""`), and without backslashes, which mean something in a docstring and,
 * as `\u000a`, anywhere in a Java file. Doing it twice changes nothing.
 */
export function commentSafe(text: string): string {
  return text
    // Line breaks and other control characters, and the marks that make text read in another order than it is.
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g, ' ')
    .replace(/\\/g, '/')
    .replace(/\*(?=\/)/g, '* ')
    .replace(/\/(?=\*)/g, '/ ')
    .replace(/"(?=")/g, '" ');
}

export function relativeImport(fromDir: string, to: string): string {
  const a = fromDir.split('/').filter(Boolean);
  const b = to.split('/').filter(Boolean);
  let i = 0;
  while (i < a.length && i < b.length - 1 && a[i] === b[i]) i++;
  const up = a.length - i;
  return (up === 0 ? './' : '../'.repeat(up)) + b.slice(i).join('/');
}

/** What the nine original kinds send to a function. Other kinds say so with `trigger` on the rule. */
function triggerOf(c: Connection, from: Resource): TriggerSpec | undefined {
  switch (from.kind) {
    case ENDPOINT:
      return from.settings['apiType'] === 'websocket'
        ? { type: 'APIGatewayProxyWebsocketEventV2', result: 'APIGatewayProxyStructuredResultV2', imports: ['APIGatewayProxyWebsocketEventV2', 'APIGatewayProxyStructuredResultV2'], sample: 'websocket', what: `WebSocket route ${(c.options['words'] as string[] | undefined)?.[0] ?? '$default'} of '${from.label}'`, ret: "{ statusCode: 200, body: 'OK' }", pyReturn: "{'statusCode': 200, 'body': 'OK'}" }
        : { type: 'APIGatewayProxyEventV2', result: 'APIGatewayProxyResultV2', imports: ['APIGatewayProxyEventV2', 'APIGatewayProxyResultV2'], sample: 'http', what: `HTTP ${from.route ? `${from.route.method} ${from.route.path}` : from.label}`, ret: "{ statusCode: 501, body: JSON.stringify({ message: 'Not implemented' }) }", pyReturn: "{'statusCode': 501, 'body': json.dumps({'message': 'Not implemented'})}" };
    case BUCKET:
      return c.options['via'] === 'eventbridge'
        ? { type: 'EventBridgeEvent<string, S3ObjectDetail>', imports: ['EventBridgeEvent'], sample: 's3-eventbridge', what: `objects in '${from.label}' (delivered by EventBridge)` }
        : { type: 'S3Event', imports: ['S3Event'], sample: 's3', what: `objects in '${from.label}'` };
    case BUS:
      return { type: 'EventBridgeEvent<string, unknown>', imports: ['EventBridgeEvent'], sample: 'eventbridge', what: `events from '${from.label}'` };
    case QUEUE:
      return c.options['partial'] === true
        ? { type: 'SQSEvent', result: 'SQSBatchResponse', imports: ['SQSEvent', 'SQSBatchResponse'], sample: 'sqs', what: `messages from '${from.label}'`, ret: '{ batchItemFailures: [] }', pyReturn: "{'batchItemFailures': []}" }
        : { type: 'SQSEvent', imports: ['SQSEvent'], sample: 'sqs', what: `messages from '${from.label}'` };
    case SCHEDULE:
      return { type: 'ScheduledEvent', imports: ['ScheduledEvent'], sample: 'schedule', what: `the schedule '${from.label}'` };
    case TABLE:
      return c.options['partial'] === true
        ? { type: 'DynamoDBStreamEvent', result: 'DynamoDBBatchResponse', imports: ['DynamoDBStreamEvent', 'DynamoDBBatchResponse'], sample: 'dynamodb', what: `changes to '${from.label}'`, ret: '{ batchItemFailures: [] }', pyReturn: "{'batchItemFailures': []}" }
        : { type: 'DynamoDBStreamEvent', imports: ['DynamoDBStreamEvent'], sample: 'dynamodb', what: `changes to '${from.label}'` };
    case TOPIC:
      return { type: 'SNSEvent', imports: ['SNSEvent'], sample: 'sns', what: `messages from '${from.label}'` };
    case FUNCTION:
      return { type: 'unknown', imports: [], sample: 'invoke', what: `calls from '${from.label}'` };
    default:
      return undefined;
  }
}

export const SAMPLE_EVENTS: Record<string, unknown> = {
  http: { version: '2.0', routeKey: 'GET /', rawPath: '/', rawQueryString: '', headers: { 'content-type': 'application/json' }, requestContext: { accountId: '123456789012', apiId: 'api-id', domainName: 'id.execute-api.us-east-1.amazonaws.com', domainPrefix: 'id', http: { method: 'GET', path: '/', protocol: 'HTTP/1.1', sourceIp: '192.0.2.1', userAgent: 'agent' }, requestId: 'id', routeKey: 'GET /', stage: '$default', time: '12/Mar/2020:19:03:58 +0000', timeEpoch: 1583348638390 }, isBase64Encoded: false },
  websocket: { requestContext: { routeKey: '$default', messageId: 'm1', eventType: 'MESSAGE', extendedRequestId: 'x', requestTime: '12/Mar/2020:19:03:58 +0000', messageDirection: 'IN', stage: 'Production', connectedAt: 1583348638390, requestTimeEpoch: 1583348638390, requestId: 'r1', domainName: 'id.execute-api.us-east-1.amazonaws.com', connectionId: 'abc123=', apiId: 'api-id' }, body: '{"action":"message"}', isBase64Encoded: false },
  s3: { Records: [{ eventVersion: '2.1', eventSource: 'aws:s3', awsRegion: 'us-east-1', eventTime: '2020-01-01T00:00:00.000Z', eventName: 'ObjectCreated:Put', s3: { s3SchemaVersion: '1.0', configurationId: 'c', bucket: { name: 'example-bucket', ownerIdentity: { principalId: 'p' }, arn: 'arn:aws:s3:::example-bucket' }, object: { key: 'example.txt', size: 1024, eTag: 'e', sequencer: 's' } } }] },
  's3-eventbridge': { version: '0', id: 'id', 'detail-type': 'Object Created', source: 'aws.s3', account: '123456789012', time: '2020-01-01T00:00:00Z', region: 'us-east-1', resources: ['arn:aws:s3:::example-bucket'], detail: { version: '0', bucket: { name: 'example-bucket' }, object: { key: 'example.txt', size: 1024, etag: 'e', sequencer: 's' }, 'request-id': 'r', requester: '123456789012', reason: 'PutObject' } },
  eventbridge: { version: '0', id: 'id', 'detail-type': 'ExampleEvent', source: 'example', account: '123456789012', time: '2020-01-01T00:00:00Z', region: 'us-east-1', resources: [], detail: {} },
  sqs: { Records: [{ messageId: 'm1', receiptHandle: 'h', body: '{}', attributes: { ApproximateReceiveCount: '1', SentTimestamp: '1583348638390', SenderId: 's', ApproximateFirstReceiveTimestamp: '1583348638391' }, messageAttributes: {}, md5OfBody: 'm', eventSource: 'aws:sqs', eventSourceARN: 'arn:aws:sqs:us-east-1:123456789012:example', awsRegion: 'us-east-1' }] },
  schedule: { version: '0', id: 'id', 'detail-type': 'Scheduled Event', source: 'aws.events', account: '123456789012', time: '2020-01-01T00:00:00Z', region: 'us-east-1', resources: ['arn:aws:events:us-east-1:123456789012:rule/example'], detail: {} },
  dynamodb: { Records: [{ eventID: '1', eventName: 'INSERT', eventVersion: '1.1', eventSource: 'aws:dynamodb', awsRegion: 'us-east-1', dynamodb: { Keys: { PK: { S: 'a' }, SK: { S: 'b' } }, NewImage: { PK: { S: 'a' }, SK: { S: 'b' } }, SequenceNumber: '1', SizeBytes: 26, StreamViewType: 'NEW_AND_OLD_IMAGES' }, eventSourceARN: 'arn:aws:dynamodb:us-east-1:123456789012:table/example/stream/2020-01-01T00:00:00.000' }] },
  sns: { Records: [{ EventSource: 'aws:sns', EventVersion: '1.0', EventSubscriptionArn: 'arn:aws:sns:us-east-1:123456789012:example:sub', Sns: { Type: 'Notification', MessageId: 'm1', TopicArn: 'arn:aws:sns:us-east-1:123456789012:example', Subject: null, Message: '{}', Timestamp: '2020-01-01T00:00:00.000Z', SignatureVersion: '1', Signature: 's', SigningCertUrl: 'https://example.com/cert', UnsubscribeUrl: 'https://example.com/unsub', MessageAttributes: {} } }] },
  invoke: {},
};

/**
 * Describes one function. Its labels, and every other text that is written into comments, are safe there, so a
 * language can paste them, also one that a plugin adds.
 */
export function describeFunction(ctx: ModelContext, fn: Resource): FunctionDescription {
  const labelled = (r: Resource): Resource => ({ ...r, label: commentSafe(r.label) });
  const triggers: FunctionTrigger[] = [];
  for (const c of ctx.incoming(fn)) {
    const from = ctx.resource(c.from);
    const t = ctx.catalog.rule(from.kind, fn.kind)?.trigger?.(c, ctx) ?? triggerOf(c, from);
    if (t && !triggers.some((x) => x.type === t.type && x.what === commentSafe(t.what))) triggers.push({ ...t, what: commentSafe(t.what), connection: c, from: labelled(from) });
  }
  const targets: FunctionTarget[] = [];
  const sockets: FunctionTarget[] = [];
  const use = (list: FunctionTarget[], c: Connection, r: Resource, envName: string) => {
    const sdk = ctx.kindOf(r).sdk;
    if (!list.some((x) => x.envName === envName)) list.push({ c, r: labelled(r), envName, prop: toCamelCase(envName), ...(sdk ? { sdk } : {}) });
  };
  for (const c of ctx.outgoing(fn)) {
    const r = ctx.resource(c.to);
    const sdk = ctx.kindOf(r).sdk;
    if (r.kind === ENDPOINT && r.settings['apiType'] === 'websocket') use(sockets, c, r, `${r.logicalId}Endpoint`);
    else if (sdk) use(targets, c, r, `${r.logicalId}${sdk.env}`);
  }
  // An arrow into the function from something it reads, rather than is invoked by (a secret, a parameter).
  for (const c of ctx.incoming(fn)) {
    const r = ctx.resource(c.from);
    const sdk = ctx.kindOf(r).sdk;
    if (!sdk || ctx.catalog.rule(r.kind, fn.kind)?.trigger || triggerOf(c, r)) continue;
    use(targets, c, r, `${r.logicalId}${sdk.env}`);
  }
  const sample = triggers[0]?.sample ?? 'invoke';
  return { fn: labelled(fn), dir: `${ctx.config.handlers.directory}/${fn.logicalId}`, triggers, targets, sockets, sampleEvent: typeof sample === 'string' ? SAMPLE_EVENTS[sample] : sample };
}
