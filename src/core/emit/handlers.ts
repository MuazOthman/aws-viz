import type { Config } from '../config';
import { createContext } from '../context';
import { Diagnostics } from '../diagnostics';
import type { Catalog, ModelContext, SdkSpec, TriggerSpec } from '../kinds/registry';
import { BUCKET, BUS, ENDPOINT, FUNCTION, QUEUE, SCHEDULE, TABLE, TOPIC, languageOf } from '../kinds/aws/helpers';
import { AppModel, Connection, Resource } from '../model';
import { toCamelCase, toSnakeCase } from '../names';
import { uniq } from '../util';

export interface HandlerOutput {
  /** Rewritten on every run; marked "do not edit". */
  generated: Record<string, string>;
  /** Created once and then yours. */
  scaffolds: Record<string, string>;
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
  scripts: Record<string, string>;
}

const SDK_VERSION = '^3.700.0';
const HEADER = '// Rewritten by aws-viz on every run. Do not edit: your code belongs in the handler file.\n';
const PY_HEADER = '# Rewritten by aws-viz on every run. Do not edit: your code belongs in handler.py.\n';

export function generatedDir(config: Config): string {
  const dir = config.handlers.directory;
  const parent = dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : '';
  return parent ? `${parent}/generated` : 'generated';
}

function relativeImport(fromDir: string, to: string): string {
  const a = fromDir.split('/').filter(Boolean);
  const b = to.split('/').filter(Boolean);
  let i = 0;
  while (i < a.length && i < b.length - 1 && a[i] === b[i]) i++;
  const up = a.length - i;
  return (up === 0 ? './' : '../'.repeat(up)) + b.slice(i).join('/');
}

interface Target {
  c: Connection;
  r: Resource;
  /** Environment variable set by the template. */
  envName: string;
  /** Property name in generated code. */
  prop: string;
  service?: Service;
}

interface Service {
  /** Variable exported from the generated file. */
  client: string;
  imports: string[];
  declaration: string;
  packages: string[];
  pyClient: string;
  hint(t: Target, verb: string): string;
  pyHint(t: Target): string;
}

const SERVICES: Record<string, { env: string; service: Service }> = {
  [TABLE]: {
    env: 'TableName',
    service: {
      client: 'dynamodb',
      imports: ["import { DynamoDBClient } from '@aws-sdk/client-dynamodb';", "import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';"],
      declaration: 'export const dynamodb = DynamoDBDocumentClient.from(new DynamoDBClient({}));',
      packages: ['@aws-sdk/client-dynamodb', '@aws-sdk/lib-dynamodb'],
      pyClient: "dynamodb = boto3.resource('dynamodb')",
      hint: (t, verb) => `${verb === 'write' ? 'Write to' : verb === 'read' ? 'Read from' : 'Read and write'} '${t.r.label}': await dynamodb.send(new GetCommand({ TableName: env.${t.prop}, Key: { ... } })) with commands from '@aws-sdk/lib-dynamodb'.`,
      pyHint: (t) => `'${t.r.label}': dynamodb.Table(env.${toSnakeCase(t.envName)}).get_item(Key={...})`,
    },
  },
  [BUCKET]: {
    env: 'BucketName',
    service: {
      client: 's3',
      imports: ["import { S3Client } from '@aws-sdk/client-s3';"],
      declaration: 'export const s3 = new S3Client({});',
      packages: ['@aws-sdk/client-s3'],
      pyClient: "s3 = boto3.client('s3')",
      hint: (t, verb) => `${verb === 'write' ? 'Write to' : verb === 'read' ? 'Read from' : 'Read and write'} '${t.r.label}': await s3.send(new GetObjectCommand({ Bucket: env.${t.prop}, Key: '...' })) with commands from '@aws-sdk/client-s3'.`,
      pyHint: (t) => `'${t.r.label}': s3.get_object(Bucket=env.${toSnakeCase(t.envName)}, Key='...')`,
    },
  },
  [QUEUE]: {
    env: 'QueueUrl',
    service: {
      client: 'sqs',
      imports: ["import { SQSClient } from '@aws-sdk/client-sqs';"],
      declaration: 'export const sqs = new SQSClient({});',
      packages: ['@aws-sdk/client-sqs'],
      pyClient: "sqs = boto3.client('sqs')",
      hint: (t) => `Send to '${t.r.label}': await sqs.send(new SendMessageCommand({ QueueUrl: env.${t.prop}, MessageBody: '...' })) from '@aws-sdk/client-sqs'.`,
      pyHint: (t) => `'${t.r.label}': sqs.send_message(QueueUrl=env.${toSnakeCase(t.envName)}, MessageBody='...')`,
    },
  },
  [TOPIC]: {
    env: 'TopicArn',
    service: {
      client: 'sns',
      imports: ["import { SNSClient } from '@aws-sdk/client-sns';"],
      declaration: 'export const sns = new SNSClient({});',
      packages: ['@aws-sdk/client-sns'],
      pyClient: "sns = boto3.client('sns')",
      hint: (t) => `Publish to '${t.r.label}': await sns.send(new PublishCommand({ TopicArn: env.${t.prop}, Message: '...' })) from '@aws-sdk/client-sns'.`,
      pyHint: (t) => `'${t.r.label}': sns.publish(TopicArn=env.${toSnakeCase(t.envName)}, Message='...')`,
    },
  },
  [BUS]: {
    env: 'BusName',
    service: {
      client: 'eventBridge',
      imports: ["import { EventBridgeClient } from '@aws-sdk/client-eventbridge';"],
      declaration: 'export const eventBridge = new EventBridgeClient({});',
      packages: ['@aws-sdk/client-eventbridge'],
      pyClient: "events = boto3.client('events')",
      hint: (t) => `Put events on '${t.r.label}': await eventBridge.send(new PutEventsCommand({ Entries: [{ EventBusName: env.${t.prop}, Source: '...', DetailType: '...', Detail: '{}' }] })) from '@aws-sdk/client-eventbridge'.`,
      pyHint: (t) => `'${t.r.label}': events.put_events(Entries=[{'EventBusName': env.${toSnakeCase(t.envName)}, 'Source': '...', 'DetailType': '...', 'Detail': '{}'}])`,
    },
  },
  [FUNCTION]: {
    env: 'FunctionName',
    service: {
      client: 'lambda',
      imports: ["import { LambdaClient } from '@aws-sdk/client-lambda';"],
      declaration: 'export const lambda = new LambdaClient({});',
      packages: ['@aws-sdk/client-lambda'],
      pyClient: "lambda_client = boto3.client('lambda')",
      hint: (t) => `Call '${t.r.label}': await lambda.send(new InvokeCommand({ FunctionName: env.${t.prop}${t.c.options['async'] === true ? ", InvocationType: 'Event'" : ''}, Payload: JSON.stringify({ ... }) })) from '@aws-sdk/client-lambda'.`,
      pyHint: (t) => `'${t.r.label}': lambda_client.invoke(FunctionName=env.${toSnakeCase(t.envName)}, Payload=b'{}')`,
    },
  },
};

interface Trigger {
  type: string;
  result?: string;
  imports: string[];
  sample: string | Record<string, unknown>;
  what: string;
  ret?: string;
  pyReturn?: string;
}

function triggerOf(c: Connection, from: Resource): Trigger | undefined {
  switch (from.kind) {
    case ENDPOINT:
      return from.settings['apiType'] === 'websocket'
        ? { type: 'APIGatewayProxyWebsocketEventV2', result: 'APIGatewayProxyStructuredResultV2', imports: ['APIGatewayProxyWebsocketEventV2', 'APIGatewayProxyStructuredResultV2'], sample: 'websocket', what: `WebSocket route ${(c.options['words'] as string[] | undefined)?.[0] ?? '$default'} of '${from.label}'`, ret: "{ statusCode: 200, body: 'OK' }", pyReturn: "{'statusCode': 200, 'body': 'OK'}" }
        : { type: 'APIGatewayProxyEventV2', result: 'APIGatewayProxyResultV2', imports: ['APIGatewayProxyEventV2', 'APIGatewayProxyResultV2'], sample: 'http', what: `HTTP ${from.label}`, ret: "{ statusCode: 501, body: JSON.stringify({ message: 'Not implemented' }) }", pyReturn: "{'statusCode': 501, 'body': json.dumps({'message': 'Not implemented'})}" };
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

const WEBSOCKET_HELPER = `${HEADER}import { ApiGatewayManagementApiClient, PostToConnectionCommand } from '@aws-sdk/client-apigatewaymanagementapi';

export interface BroadcastResult {
  sent: string[];
  /** Connections that have gone away. Delete them from wherever you keep connection IDs. */
  stale: string[];
  failed: Array<{ connectionId: string; error: unknown }>;
}

/** Returns a function that sends one message to many WebSocket connections. */
export function createBroadcaster(endpoint: () => string) {
  let client: ApiGatewayManagementApiClient | undefined;
  return async (connectionIds: string[], data: string | Uint8Array): Promise<BroadcastResult> => {
    client ??= new ApiGatewayManagementApiClient({ endpoint: endpoint() });
    const api = client;
    const result: BroadcastResult = { sent: [], stale: [], failed: [] };
    await Promise.all(
      connectionIds.map(async (connectionId) => {
        try {
          await api.send(new PostToConnectionCommand({ ConnectionId: connectionId, Data: data }));
          result.sent.push(connectionId);
        } catch (error) {
          const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
          if (status === 410) result.stale.push(connectionId);
          else result.failed.push({ connectionId, error });
        }
      }),
    );
    return result;
  };
}
`;

const RUNTIME = `${HEADER}
/** Reads an environment variable that the template sets, and fails clearly if it is missing. */
export function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') throw new Error(\`Environment variable \${name} is not set.\`);
  return value;
}

/** Detail of the event EventBridge sends for an S3 object. */
export interface S3ObjectDetail {
  bucket: { name: string };
  object: { key: string; size?: number; etag?: string; 'version-id'?: string };
  reason?: string;
}
`;

/** Service definitions can describe their own client (`sdk`); the nine original kinds are described above. */
function serviceOf(ctx: ModelContext, r: Resource): { env: string; service: Service } | undefined {
  const sdk: SdkSpec | undefined = ctx.kindOf(r).sdk;
  if (sdk) {
    return {
      env: sdk.env,
      service: {
        client: sdk.client,
        imports: sdk.imports,
        declaration: sdk.declaration,
        packages: sdk.packages,
        pyClient: sdk.pyClient,
        hint: (t) => sdk.hint(t.r.label, t.prop, t.c),
        pyHint: (t) => sdk.pyHint(t.r.label, toSnakeCase(t.envName), t.c),
      },
    };
  }
  return SERVICES[r.kind];
}

function describe(ctx: ModelContext, fn: Resource) {
  const triggers: Trigger[] = [];
  for (const c of ctx.incoming(fn)) {
    const custom: TriggerSpec | undefined = ctx.catalog.rule(ctx.resource(c.from).kind, fn.kind)?.trigger?.(c, ctx);
    const t = custom ?? triggerOf(c, ctx.resource(c.from));
    if (t && !triggers.some((x) => x.type === t.type && x.what === t.what)) triggers.push(t);
  }
  const targets: Target[] = [];
  const sockets: Target[] = [];
  for (const c of ctx.outgoing(fn)) {
    const r = ctx.resource(c.to);
    if (r.kind === ENDPOINT && r.settings['apiType'] === 'websocket') {
      const envName = `${r.logicalId}Endpoint`;
      if (!sockets.some((x) => x.envName === envName)) sockets.push({ c, r, envName, prop: toCamelCase(envName) });
      continue;
    }
    const s = serviceOf(ctx, r);
    if (!s) continue;
    const envName = `${r.logicalId}${s.env}`;
    if (!targets.some((x) => x.envName === envName)) targets.push({ c, r, envName, prop: toCamelCase(envName), service: s.service });
  }
  // An arrow into the function from something it reads, rather than is invoked by (a secret, a parameter).
  for (const c of ctx.incoming(fn)) {
    const r = ctx.resource(c.from);
    const sdk = ctx.kindOf(r).sdk;
    if (!sdk || ctx.catalog.rule(r.kind, fn.kind)?.trigger || triggerOf(c, r)) continue;
    const s = serviceOf(ctx, r)!;
    const envName = `${r.logicalId}${s.env}`;
    if (!targets.some((x) => x.envName === envName)) targets.push({ c, r, envName, prop: toCamelCase(envName), service: s.service });
  }
  return { triggers, targets, sockets };
}

function typescriptFor(ctx: ModelContext, fn: Resource, config: Config, out: HandlerOutput): void {
  const { triggers, targets, sockets } = describe(ctx, fn);
  const gen = generatedDir(config);
  const dir = `${config.handlers.directory}/${fn.logicalId}`;
  const lambdaTypes = uniq(triggers.flatMap((t) => t.imports)).sort();
  const eventTypes = uniq(triggers.map((t) => t.type));
  const resultTypes = uniq(triggers.map((t) => t.result).filter((x): x is string => x !== undefined));
  const services = targets.map((t) => t.service!).filter((s, i, all) => all.findIndex((x) => x.client === s.client) === i);
  const needsS3Detail = eventTypes.some((t) => t.includes('S3ObjectDetail'));

  let g = HEADER;
  if (lambdaTypes.length > 0) g += `import type { ${lambdaTypes.join(', ')} } from 'aws-lambda';\n`;
  for (const s of services) g += s.imports.join('\n') + '\n';
  const runtimeImports = [...(targets.length + sockets.length > 0 ? ['requireEnv'] : [])];
  if (runtimeImports.length > 0) g += `import { ${runtimeImports.join(', ')} } from './runtime';\n`;
  if (needsS3Detail) g += `import type { S3ObjectDetail } from './runtime';\n`;
  if (sockets.length > 0) g += `import { createBroadcaster } from './websocket';\n`;
  g += `\n/** What '${fn.label}' is invoked with${triggers.length ? `: ${triggers.map((t) => t.what).join('; ')}` : ''}. */\n`;
  g += `export type Event = ${eventTypes.length > 0 ? eventTypes.join(' | ') : 'unknown'};\n`;
  g += `export type Result = ${resultTypes.length > 0 ? resultTypes.join(' | ') + (resultTypes.length < triggers.length ? ' | void' : '') : 'void'};\n`;
  if (targets.length + sockets.length > 0) {
    g += `\n/** Names and addresses the template passes in. Each is read when first used. */\nexport const env = {\n`;
    for (const t of [...targets, ...sockets]) g += `  /** ${ctx.kindOf(t.r).title} '${t.r.label}'. */\n  get ${t.prop}(): string {\n    return requireEnv('${t.envName}');\n  },\n`;
    g += `};\n`;
  }
  if (services.length > 0) g += '\n' + services.map((s) => s.declaration).join('\n') + '\n';
  for (const s of sockets) {
    g += `\n/** Sends a message to connections of '${s.r.label}', and reports the ones that have gone away. */\nexport const broadcastTo${s.r.logicalId} = createBroadcaster(() => env.${s.prop});\n`;
    out.generated[`${gen}/websocket.ts`] = WEBSOCKET_HELPER;
    out.dependencies['@aws-sdk/client-apigatewaymanagementapi'] = SDK_VERSION;
  }
  out.generated[`${gen}/${fn.logicalId}.ts`] = g;
  for (const s of services) for (const p of s.packages) out.dependencies[p] = SDK_VERSION;

  const importPath = relativeImport(dir, `${gen}/${fn.logicalId}`);
  const hints = [
    ...targets.map((t) => t.service!.hint(t, t.c.intent)),
    ...sockets.map((s) => `Send to '${s.r.label}': const { stale } = await broadcastTo${s.r.logicalId}(connectionIds, JSON.stringify({ ... })); then forget the stale connection IDs.`),
  ];
  const ret = triggers.find((t) => t.ret)?.ret;
  let h = `import type { Event, Result } from '${importPath}';\n`;
  h += `\n// This file is yours: aws-viz created it once and will not change it.\n`;
  h += `// Clients, environment names and event types for this function are in ${gen}/${fn.logicalId}.ts,\n// which aws-viz keeps up to date when the diagram changes.\n`;
  h += `\nexport const Handler = async (event: Event): Promise<Result> => {\n`;
  for (const hint of hints) h += `  // ${hint}\n`;
  h += `  console.log(JSON.stringify(event));\n`;
  if (ret) h += `  return ${ret};\n`;
  h += `};\n`;
  out.scaffolds[`${dir}/${fn.logicalId}.ts`] = h;

  const sample = triggers[0]?.sample ?? 'invoke';
  out.scaffolds[`events/${fn.logicalId}.json`] = JSON.stringify(typeof sample === 'string' ? SAMPLE_EVENTS[sample] : sample, null, 2) + '\n';
  const eventPath = relativeImport(dir, `events/${fn.logicalId}.json`);
  let t = `import { expect, test } from 'vitest';\nimport event from '${eventPath}';\nimport { Handler } from './${fn.logicalId}';\n\n`;
  t += `// A starter test: it calls the handler with the sample event in events/${fn.logicalId}.json.\n`;
  t += `test('${fn.logicalId} handles a sample event', async () => {\n  const result = await Handler(event as never);\n`;
  t += ret ? `  expect(result).toBeDefined();\n` : `  expect(result).toBeUndefined();\n`;
  t += `});\n`;
  out.scaffolds[`${dir}/${fn.logicalId}.test.ts`] = t;
}

function pythonFor(ctx: ModelContext, fn: Resource, config: Config, out: HandlerOutput): void {
  const { triggers, targets, sockets } = describe(ctx, fn);
  const dir = `${config.handlers.directory}/${fn.logicalId}`;
  const services = targets.map((t) => t.service!).filter((s, i, all) => all.findIndex((x) => x.client === s.client) === i);
  let g = PY_HEADER + 'from __future__ import annotations\n\nimport os\n';
  if (services.length + sockets.length > 0) g += '\nimport boto3\n';
  g += `\n\ndef require_env(name: str) -> str:\n    """Reads an environment variable that the template sets, and fails clearly if it is missing."""\n    value = os.environ.get(name)\n    if not value:\n        raise RuntimeError(f"Environment variable {name} is not set.")\n    return value\n`;
  g += `\n\nclass _Env:\n    """Names and addresses the template passes in. Each is read when first used."""\n`;
  const all = [...targets, ...sockets];
  if (all.length === 0) g += '\n    pass\n';
  for (const t of all) g += `\n    @property\n    def ${toSnakeCase(t.envName)}(self) -> str:\n        return require_env("${t.envName}")\n`;
  g += `\n\nenv = _Env()\n`;
  if (services.length > 0) g += '\n' + services.map((s) => s.pyClient.replace(/'/g, '"')).join('\n') + '\n';
  for (const s of sockets) {
    g += `\n\ndef broadcast_to_${toSnakeCase(s.r.logicalId)}(connection_ids: list[str], data: bytes | str) -> dict[str, list[str]]:\n    """Sends a message to connections of '${s.r.label}', and reports the ones that have gone away."""\n    client = boto3.client("apigatewaymanagementapi", endpoint_url=env.${toSnakeCase(s.envName)})\n    result: dict[str, list[str]] = {"sent": [], "stale": [], "failed": []}\n    for connection_id in connection_ids:\n        try:\n            client.post_to_connection(ConnectionId=connection_id, Data=data)\n            result["sent"].append(connection_id)\n        except client.exceptions.GoneException:\n            result["stale"].append(connection_id)\n        except Exception:  # noqa: BLE001\n            result["failed"].append(connection_id)\n    return result\n`;
  }
  out.generated[`${dir}/aws_viz_generated.py`] = g;

  const ret = triggers.find((t) => t.pyReturn)?.pyReturn;
  let h = `from __future__ import annotations\n\nimport json\nfrom typing import Any\n\n`;
  h += `# This file is yours: aws-viz created it once and will not change it.\n# Clients and environment names for this function are in aws_viz_generated.py,\n# which aws-viz keeps up to date when the diagram changes.\n`;
  h += `import aws_viz_generated as generated  # noqa: F401\n\n\n`;
  h += `def handler(event: dict[str, Any], context: Any) -> ${ret ? 'dict[str, Any]' : 'None'}:\n`;
  if (triggers.length > 0) h += `    """Invoked by ${triggers.map((t) => t.what).join('; ')}."""\n`;
  for (const t of targets) h += `    # ${t.service!.pyHint(t).replace(/\benv\./g, 'generated.env.').replace(/^('[^']*': )/, '$1generated.')}\n`;
  h += `    print(json.dumps(event))\n`;
  h += ret ? `    return ${ret.replace(/'/g, '"')}\n` : `    return None\n`;
  out.scaffolds[`${dir}/handler.py`] = h;
  out.scaffolds[`${dir}/requirements.txt`] = '';
  const sample = triggers[0]?.sample ?? 'invoke';
  out.scaffolds[`events/${fn.logicalId}.json`] = JSON.stringify(typeof sample === 'string' ? SAMPLE_EVENTS[sample] : sample, null, 2) + '\n';
  out.scaffolds[`${dir}/test_handler.py`] =
    `import importlib.util\nimport json\nimport os\nimport pathlib\nimport sys\n\nHERE = pathlib.Path(__file__).parent\nEVENT = HERE.parents[${dir.split('/').length - 1}] / "events" / "${fn.logicalId}.json"\n\n\n` +
    `def load_handler():\n    """Loads this folder's handler the way Lambda does: with the folder first on the path."""\n    os.environ.setdefault("AWS_DEFAULT_REGION", "us-east-1")\n    for name in ("handler", "aws_viz_generated"):\n        sys.modules.pop(name, None)\n    sys.path.insert(0, str(HERE))\n    try:\n        spec = importlib.util.spec_from_file_location("handler", HERE / "handler.py")\n        module = importlib.util.module_from_spec(spec)\n        spec.loader.exec_module(module)\n        return module\n    finally:\n        sys.path.remove(str(HERE))\n\n\n` +
    `def test_handles_a_sample_event() -> None:\n    result = load_handler().handler(json.loads(EVENT.read_text()), None)\n    assert result is ${ret ? 'not None' : 'None'}\n`;
}

/** Works out every handler file for the model. Pure: returns contents, writes nothing. */
export function emitHandlers(model: AppModel, config: Config, catalog: Catalog): HandlerOutput {
  const ctx = createContext(model, config, catalog, new Diagnostics());
  const out: HandlerOutput = { generated: {}, scaffolds: {}, dependencies: {}, devDependencies: {}, scripts: {} };
  let hasTypescript = false;
  for (const fn of model.resources.filter((r) => r.kind === FUNCTION)) {
    const language = languageOf(fn, config);
    if (language === 'typescript') {
      hasTypescript = true;
      typescriptFor(ctx, fn, config, out);
    } else if (language === 'python') pythonFor(ctx, fn, config, out);
  }
  if (hasTypescript) {
    out.generated[`${generatedDir(config)}/runtime.ts`] = RUNTIME;
    Object.assign(out.devDependencies, { '@types/aws-lambda': '^8.10.150', '@types/node': '^22.0.0', esbuild: '^0.25.0', typescript: '^5.6.0', vitest: '^3.0.0' });
    Object.assign(out.scripts, { typecheck: 'tsc --noEmit', test: 'vitest run', build: 'sam build' });
  }
  if (Object.keys(out.scaffolds).some((p) => p.endsWith('test_handler.py'))) {
    // Every handler folder has a test_handler.py, so pytest must not import them by bare module name.
    out.scaffolds['pytest.ini'] = '[pytest]\naddopts = --import-mode=importlib\ntestpaths = src\n';
  }
  return out;
}

/** Files `init` creates when they are missing. They are yours afterwards. */
export const PROJECT_FILES: Record<string, string> = {
  'tsconfig.json':
    JSON.stringify(
      {
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', strict: true, noEmit: true, esModuleInterop: true, resolveJsonModule: true, skipLibCheck: true, types: ['node'] },
        include: ['src'],
      },
      null,
      2,
    ) + '\n',
  '.gitignore': 'node_modules/\n.aws-sam/\ndist/\nbuild/\ncoverage/\n*.log\n.env\n__pycache__/\n',
};
