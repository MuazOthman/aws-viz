import { SAMPLE_EVENTS } from '../languages/describe.js';
import { clone, isPlainObject } from '../util.js';

/** What AWS puts around a message on its way, and the events functions receive. Sample values fill what a walk can't know. */

type Data = Record<string, unknown>;

const text = (v: unknown): string => (typeof v === 'string' ? v : JSON.stringify(v === undefined ? {} : v));
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

/** The object key as S3 writes it in a notification: URL-encoded, with `+` for a space. */
const notificationKey = (key: string): string => key.split('/').map((part) => encodeURIComponent(part).replace(/%20/g, '+')).join('/');

/** The content of a message to a topic, which may be written as the message alone. */
function messageOf(data: Data): unknown {
  const { attributes: _a, messageAttributes: _b, MessageAttributes: _c, subject: _d, ...rest } = data;
  return data['message'] ?? data['body'] ?? (Object.keys(rest).length > 0 ? rest : undefined);
}

function snsAttributes(data: Data): Data | undefined {
  const attributes = isPlainObject(data['attributes']) ? data['attributes'] : undefined;
  if (!attributes) return undefined;
  return Object.fromEntries(
    Object.keys(attributes).sort().map((name) => {
      const v = attributes[name];
      return [name, typeof v === 'number' ? { Type: 'Number', Value: String(v) } : Array.isArray(v) ? { Type: 'String.Array', Value: JSON.stringify(v) } : { Type: 'String', Value: String(v) }];
    }),
  );
}

/** What S3 sends to a queue or topic when an object changes: `{ Records: [...] }`. */
export function s3Notification(bucket: string, data: Data): Data {
  const out = clone(SAMPLE_EVENTS['s3']) as { Records: Array<Data & { s3: Record<string, Data> }> };
  const record = out.Records[0];
  record.s3['bucket']['name'] = bucket;
  record.s3['bucket']['arn'] = `arn:aws:s3:::${bucket}`;
  if (str(data['key'])) record.s3['object']['key'] = notificationKey(String(data['key']));
  if (str(data['eventName'])) record['eventName'] = String(data['eventName']).replace(/^s3:/, '');
  return out;
}

/** What a queue receives from a topic, unless the subscription has raw delivery. */
export function snsEnvelope(topic: string, data: Data): Data {
  const attributes = snsAttributes(data);
  return {
    Type: 'Notification',
    MessageId: 'm1',
    TopicArn: `arn:aws:sns:us-east-1:123456789012:${topic}`,
    ...(str(data['subject']) ? { Subject: data['subject'] } : {}),
    Message: text(messageOf(data)),
    Timestamp: '2020-01-01T00:00:00.000Z',
    SignatureVersion: '1',
    Signature: 's',
    SigningCertURL: 'https://example.com/cert',
    UnsubscribeURL: 'https://example.com/unsub',
    ...(attributes && Object.keys(attributes).length > 0 ? { MessageAttributes: attributes } : {}),
  };
}

/** An event as EventBridge delivers it, with the fields it adds. */
export function onBus(data: Data): Data {
  const out = clone(SAMPLE_EVENTS['eventbridge']) as Data;
  for (const k of ['source', 'detail-type', 'detail', 'account', 'region', 'resources', 'time', 'id']) if (data[k] !== undefined) out[k] = data[k];
  return out;
}

/** The event a function receives from a trigger (a key of SAMPLE_EVENTS): the sample, with the parts that are known filled in. */
export function eventOf(key: string, known: Data, fromLabel: string): unknown {
  const sample = clone(SAMPLE_EVENTS[key] ?? {}) as Record<string, unknown>;
  const record = (): Record<string, unknown> => ((sample['Records'] as Array<Record<string, unknown>> | undefined) ?? [{}])[0];
  switch (key) {
    case 'http': {
      const route = /^\s*([A-Za-z]+)\s+(\/\S*)\s*$/.exec(fromLabel);
      const method = (str(known['method']) ?? (route && route[1].toUpperCase() !== 'ANY' ? route[1] : 'GET')).toUpperCase();
      const path = str(known['path']) ?? (route ? route[2] : '/');
      const ctx = sample['requestContext'] as Record<string, unknown>;
      const http = ctx['http'] as Record<string, unknown>;
      sample['routeKey'] = route ? `${route[1].toUpperCase()} ${route[2]}` : `${method} ${path}`;
      ctx['routeKey'] = sample['routeKey'];
      sample['rawPath'] = path.split('?')[0];
      http['method'] = method;
      http['path'] = path.split('?')[0];
      if (known['body'] !== undefined) sample['body'] = text(known['body']);
      if (isPlainObject(known['headers'])) sample['headers'] = known['headers'];
      if (isPlainObject(known['queryStringParameters'])) sample['queryStringParameters'] = known['queryStringParameters'];
      if (isPlainObject(known['pathParameters'])) sample['pathParameters'] = known['pathParameters'];
      return sample;
    }
    case 'websocket': {
      const ctx = sample['requestContext'] as Record<string, unknown>;
      const body = known['body'];
      const routeKey = str(known['routeKey']) ?? (isPlainObject(body) ? str(body['action']) : undefined) ?? str(known['action']);
      if (routeKey) {
        ctx['routeKey'] = routeKey;
        if (routeKey === '$connect' || routeKey === '$disconnect') ctx['eventType'] = routeKey === '$connect' ? 'CONNECT' : 'DISCONNECT';
      }
      if (body !== undefined) sample['body'] = text(body);
      return sample;
    }
    case 's3': {
      const s3 = record()['s3'] as Record<string, Record<string, unknown>>;
      if (str(known['key'])) s3['object']['key'] = notificationKey(String(known['key']));
      if (str(known['eventName'])) record()['eventName'] = String(known['eventName']).replace(/^s3:/, '');
      return sample;
    }
    case 's3-eventbridge': {
      const detail = sample['detail'] as Record<string, Record<string, unknown>>;
      if (str(known['key'])) detail['object']['key'] = known['key'];
      return sample;
    }
    case 'eventbridge':
      return onBus(known);
    case 'sqs': {
      const body = known['body'] ?? known['message'] ?? (Object.keys(known).length > 0 ? known : undefined);
      if (body !== undefined) record()['body'] = text(body);
      return sample;
    }
    case 'sns': {
      const sns = record()['Sns'] as Record<string, unknown>;
      const message = messageOf(known);
      if (message !== undefined) sns['Message'] = text(message);
      if (str(known['subject'])) sns['Subject'] = known['subject'];
      const attributes = snsAttributes(known);
      if (attributes) sns['MessageAttributes'] = attributes;
      return sample;
    }
    case 'dynamodb': {
      const r = record();
      const d = r['dynamodb'] as Record<string, unknown>;
      if (str(known['eventName'])) r['eventName'] = known['eventName'];
      if (isPlainObject(known['keys'])) d['Keys'] = known['keys'];
      if (isPlainObject(known['newImage'])) d['NewImage'] = known['newImage'];
      if (isPlainObject(known['oldImage'])) d['OldImage'] = known['oldImage'];
      return sample;
    }
    case 'schedule':
      return sample;
    default:
      return Object.keys(known).length > 0 ? clone(known) : sample;
  }
}
