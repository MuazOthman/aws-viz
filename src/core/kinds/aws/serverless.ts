import { Connection, Resource } from '../../model.js';
import { cleanString } from '../../names.js';
import { parseHttpRoute, routeOf } from '../../labels.js';
import { clone, isPlainObject, shortHash } from '../../util.js';
import { NODE_RUNTIME } from '../../emit/versions.js';
import { FIREHOSE, USERPOOL, WORKFLOW, busRuleArn, checkS3DetailTypes, distinctNames, externalOf, isFifo, plainText, problem, s3DeliveryStatement, s3EventMatch, subText } from './common.js';
import { recordedValue } from '../../lock.js';
import { Catalog, ConnectionRule, defineConnection, defineKind, EmitContext, KindDefinition, ModelContext, Plugin } from '../registry.js';
import {
  BUCKET, BUS, CLIENT, ENDPOINT, FUNCTION, QUEUE, SCHEDULE, TABLE, TOPIC,
  deadLetterQueues, DEFAULT_MEMORY, eventKey, eventPattern, fromTemplate, grant, insightsLayer, insightsLayersDiffer, languageOf, namedQueue, runtimeOf, setEnv, setEvent, tagsOf, timeoutOf, words,
} from './helpers.js';

/** The date runtime retirement is judged against. Fixed per release so the same input gives the same output. */
export const RUNTIME_REFERENCE_DATE = '2026-12-27';

/**
 * What Lambda does with a runtime, as words that follow its name. Undefined when its support ends more
 * than a year after `today`, or when its dates are not known.
 */
export function runtimeState(runtime: string, catalog: Catalog, today = RUNTIME_REFERENCE_DATE): { state: 'blocked' | 'unsupported' | 'soon'; text: string } | undefined {
  const dates = catalog.runtimeDates(runtime);
  if (dates === undefined) return undefined;
  const { supportEnds, creationBlocked } = dates;
  if (creationBlocked !== undefined && creationBlocked <= today) {
    return { state: 'blocked', text: `which Lambda retired on ${supportEnds}. New functions can't be created on it` };
  }
  if (supportEnds <= today) {
    return { state: 'unsupported', text: `which Lambda stopped supporting on ${supportEnds}.${creationBlocked === undefined ? ' It gets no more updates' : ` From ${creationBlocked}, new functions can't be created on it`}` };
  }
  const soon = new Date(new Date(today).getTime() + 365 * 86400000).toISOString().slice(0, 10);
  return supportEnds <= soon ? { state: 'soon', text: `which Lambda retires on ${supportEnds}` } : undefined;
}

/** Variables Lambda sets itself and does not accept in a function's configuration. */
const RESERVED_VARIABLES = new Set([
  '_HANDLER', '_X_AMZN_TRACE_ID', 'AWS_DEFAULT_REGION', 'AWS_REGION', 'AWS_EXECUTION_ENV', 'AWS_LAMBDA_FUNCTION_NAME', 'AWS_LAMBDA_FUNCTION_MEMORY_SIZE',
  'AWS_LAMBDA_FUNCTION_VERSION', 'AWS_LAMBDA_INITIALIZATION_TYPE', 'AWS_LAMBDA_LOG_GROUP_NAME', 'AWS_LAMBDA_LOG_STREAM_NAME', 'AWS_ACCESS_KEY', 'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_LAMBDA_RUNTIME_API', 'LAMBDA_TASK_ROOT', 'LAMBDA_RUNTIME_DIR', 'AWS_LAMBDA_MAX_CONCURRENCY',
  'AWS_LAMBDA_METADATA_API', 'AWS_LAMBDA_METADATA_TOKEN',
]);

function checkVariables(r: Resource, ctx: ModelContext): void {
  const keysOf = (x: unknown) => (isPlainObject(x) ? Object.keys(x) : []);
  const shared = new Set([...keysOf(ctx.config.defaults[FUNCTION]?.['env']), ...keysOf(ctx.config.legacy.additionalGlobalEnvironmentVariables)]);
  // What the config gives every function is reported once.
  const first = ctx.model.resources.find((x) => x.kind === FUNCTION)?.id === r.id;
  for (const name of new Set([...(first ? shared : []), ...keysOf(r.settings['env'])])) {
    if (shared.has(name) && !first) continue;
    const reserved = RESERVED_VARIABLES.has(name);
    if (!reserved && /^[A-Za-z][A-Za-z0-9_]+$/.test(name)) continue;
    const where = shared.has(name) ? 'aws-viz.config.json' : `function '${r.label}'`;
    ctx.diag('AVZ203', `The environment variable ${name} of ${where} ${reserved ? 'is set by Lambda itself and refused in a function' : 'has a name Lambda refuses'}.`, [r], reserved ? 'Remove it: your code can read it anyway.' : 'Use at least two letters, digits and underscores, starting with a letter.');
  }
}

/** True when one key can match both filters: S3 compares only the start and the end. */
function filtersOverlap(a: Connection, b: Connection): boolean {
  const text = (c: Connection, k: string) => (typeof c.options[k] === 'string' ? (c.options[k] as string) : '');
  const [p, q, s, t] = [text(a, 'prefix'), text(b, 'prefix'), text(a, 'suffix'), text(b, 'suffix')];
  return (p.startsWith(q) || q.startsWith(p)) && (s.endsWith(t) || t.endsWith(s));
}
function eventsOverlap(a: string, b: string): boolean {
  const covers = (x: string, y: string) => x === y || (x.endsWith('*') && y.startsWith(x.slice(0, -1)));
  return covers(a, b) || covers(b, a);
}
const s3Words = (c: Connection): string[] => (words(c).length > 0 ? words(c) : ['s3:ObjectCreated:*']);

/** S3 refuses two notifications for one event and one key, whatever they deliver to. */
function checkNotifications(b: Resource, ctx: ModelContext): void {
  const direct = ctx.outgoing(b).filter((c) => [FUNCTION, QUEUE, TOPIC].includes(ctx.resource(c.to).kind) && c.options['via'] !== 'eventbridge');
  direct.forEach((c, i) => {
    for (const other of direct.slice(0, i + 1)) {
      if (!filtersOverlap(c, other)) continue;
      const [mine, theirs] = [s3Words(c), s3Words(other)];
      const event = mine.find((e, n) => theirs.some((x, m) => (other !== c || m < n) && eventsOverlap(e, x)));
      if (event === undefined) continue;
      const [x, y] = [ctx.resource(other.to).label, ctx.resource(c.to).label];
      ctx.diag(
        'AVZ362',
        other === c ? `The arrow from '${b.label}' to '${x}' names events that include each other (${mine.join(', ')}), which S3 refuses.` : `'${b.label}' would notify '${x}' and '${y}' of the same objects (${event}), and S3 refuses notifications that overlap.`,
        other === c ? [c] : [other, c],
        other === c ? 'Keep the event that covers the others.' : 'Give the arrows a prefix= or suffix= that never match the same key, deliver to one topic or event bus that passes the events on, or put via=eventbridge on an arrow to a function.',
      );
    }
  });
}

/** Function arrows that make the bucket's events come back to it: the bucket would need a function that needs the bucket. */
function leadsBackTo(b: Resource, fn: Resource, ctx: ModelContext): boolean {
  const seen = new Set<string>();
  const next = [fn];
  for (let r = next.pop(); r !== undefined; r = next.pop()) {
    if (r.id === b.id) return true;
    if (seen.has(r.id) || externalOf(r) !== undefined) continue;
    seen.add(r.id);
    // What refers to the thing its arrow points at. A bucket does so only to notify a function directly.
    if (r.kind === FUNCTION || r.kind === WORKFLOW || r.kind === FIREHOSE || r.kind === USERPOOL) next.push(...ctx.outgoing(r).map((c) => ctx.resource(c.to)));
    else if (r.kind === BUCKET) next.push(...ctx.outgoing(r).filter((c) => c.options['via'] !== 'eventbridge').map((c) => ctx.resource(c.to)).filter((x) => x.kind === FUNCTION));
  }
  return false;
}

// ============================================================================================
// Kinds

const lambdaFunction = defineKind({
  kind: FUNCTION,
  title: 'Lambda function',
  suffix: 'Function',
  stateful: false,
  legacyType: 'Function',
  cfnTypes: ['AWS::Serverless::Function', 'AWS::Lambda::Function'],
  shapes: ['mxgraph.aws4.lambda_function', { resIcon: 'mxgraph.aws4.lambda' }],
  settings: {
    runtime: { type: 'string', pattern: '^[a-z]+[a-z0-9.]*$', doc: 'Lambda runtime.', example: NODE_RUNTIME },
    memory: { type: 'number', integer: true, min: 128, max: 10240, doc: 'Memory in MB.', example: '1024' },
    timeout: { type: 'duration', min: 1, max: 900, doc: 'Longest run time.', example: '60' },
    concurrency: { type: 'number', integer: true, min: 0, doc: 'Reserved concurrency.', example: '10' },
    architecture: { type: 'string', enum: ['x86_64', 'arm64'], doc: 'Processor architecture.', example: 'arm64' },
    env: { type: 'map', doc: 'Environment variables, written as env.NAME=value.', example: 'env.LOG_LEVEL=debug' },
    alarm: { type: 'map', doc: 'Alarm thresholds, or off, when alarms are turned on in the config. Function: alarm.errors, alarm.throttles, alarm.duration (20s or 80%). Queue: alarm.age (10m), alarm.dlq (messages).', example: 'alarm.errors=5' },
  },
  validate(r, ctx) {
    if (externalOf(r) !== undefined) {
      problem(ctx, 'AVZ352', `Function '${r.label}' is marked external, but aws-viz can only create functions.`, [r], 'Remove the property external. To call a function that already exists, add the permission and the variable to the calling function in the template; aws-viz keeps them.');
    }
    checkVariables(r, ctx);
    if (ctx.config.lambdaInsightsLayerVersion !== false && insightsLayer(r, ctx.config) === undefined) {
      ctx.diag('AVZ233', `'${r.label}' runs on arm64, and the version of the Lambda Insights layer for arm64 is not in aws-viz.config.json, so the function gets no Insights layer.`, [r], 'Set lambdaInsightsArm64LayerVersion. The layer for arm64 has version numbers of its own; the CloudWatch documentation lists them.');
    }
    const runtime = runtimeOf(r, ctx);
    const state = runtimeState(runtime, ctx.catalog);
    if (!state) return;
    ctx.diag('AVZ210', `'${r.label}' uses ${runtime}, ${state.text}.`, [r], state.state === 'soon' ? undefined : "Set the property 'runtime' on the shape, or defaults in aws-viz.config.json, to a current runtime.");
  },
  emit: {
    sam(r, ctx) {
      const s = r.settings;
      const src = r.settingSources;
      // A value that differs by environment is written on the function in all of them, so that one can replace the other.
      const varies = (k: string) => r.variesBy?.includes(k) === true;
      const own = (k: string) => k in s && src[k] !== 'config' && src[k] !== 'default';
      const props: Record<string, unknown> = {};
      const body: Record<string, unknown> = { Type: 'AWS::Serverless::Function' };
      const dir = `${ctx.config.handlers.directory}/${r.logicalId}`;
      const code = languageOf(r, ctx)?.artifact(r, ctx.config).sam
        // A runtime no language knows. The folder is packaged as it is.
        ?? (ctx.config.build === 'webpack' ? { codeUri: `build/${r.logicalId}`, handler: `${r.logicalId}.Handler` } : { codeUri: `${dir}/`, handler: 'handler.handler' });
      props['CodeUri'] = fromTemplate(ctx.config.template, code.codeUri);
      props['Handler'] = code.handler;
      if (code.metadata) body['Metadata'] = code.metadata;
      if (own('runtime') || varies('runtime')) props['Runtime'] = runtimeOf(r, ctx);
      if (own('memory') || varies('memory')) props['MemorySize'] = s['memory'] ?? DEFAULT_MEMORY;
      if (own('timeout') || varies('timeout')) props['Timeout'] = timeoutOf(r);
      // Unlike memory and timeout, a default from the config has no place in Globals, so it is written here.
      if ('concurrency' in s) props['ReservedConcurrentExecutions'] = s['concurrency'];
      if (own('architecture')) props['Architectures'] = [s['architecture']];
      if (insightsLayersDiffer(ctx.model, ctx.config)) {
        const layer = insightsLayer(r, ctx.config);
        if (layer !== undefined) props['Layers'] = [ctx.sub(layer)];
      }
      if (typeof s['description'] === 'string') props['Description'] = s['description'];
      if (isPlainObject(s['tags'])) props['Tags'] = Object.fromEntries(Object.entries(s['tags']).map(([k, v]) => [k, String(v)]));
      if (isPlainObject(s['env']) && (src['env'] !== 'config' || varies('env'))) {
        props['Environment'] = { Variables: Object.fromEntries(Object.entries(s['env']).map(([k, v]) => [k, String(v)])) };
      }
      body['Properties'] = props;
      ctx.t.resource(r.id, r.logicalId, body);
      if (ctx.config.lambdaInsightsLayerVersion !== false || ctx.config.legacy.lambdaXRayTracingLayer !== undefined) {
        ctx.t.push(['Resources', r.logicalId, 'Properties', 'Policies'], 'CloudWatchLambdaInsightsExecutionRolePolicy');
      }
      // One policy per permission, so each can be added and removed on its own.
      for (const c of ctx.model.connections) {
        for (const g of c.grants) {
          if (g.principal !== r.id) continue;
          const statement: Record<string, unknown> = { Effect: 'Allow', Action: g.actions, Resource: g.resources.map((x) => ctx.sub(x)) };
          if (g.conditions) statement['Condition'] = g.conditions;
          ctx.t.push(['Resources', r.logicalId, 'Properties', 'Policies'], { Statement: [statement] });
        }
      }
    },
  },
  sdk: {
    env: 'FunctionName',
    client: 'lambda',
    imports: ["import { LambdaClient } from '@aws-sdk/client-lambda';"],
    declaration: 'export const lambda = new LambdaClient({});',
    packages: ['@aws-sdk/client-lambda'],
    pyClient: "lambda_client = boto3.client('lambda')",
    hint: (label, envProp, c) => `Call '${label}': await lambda.send(new InvokeCommand({ FunctionName: env.${envProp}${c.options['async'] === true ? ", InvocationType: 'Event'" : ''}, Payload: JSON.stringify({ ... }) })) from '@aws-sdk/client-lambda'.`,
    pyHint: (label, envProp) => `'${label}': lambda_client.invoke(FunctionName=env.${envProp}, Payload=b'{}')`,
  },
  docs: { summary: 'Runs your code in response to events.' },
  since: '0.1',
});

function keySpec(text: string): { name: string; type: string } {
  const m = /^([^:]+)(?::([SNB]))?$/i.exec(text.trim());
  return m ? { name: m[1].trim(), type: (m[2] ?? 'S').toUpperCase() } : { name: text.trim(), type: 'S' };
}

const table = defineKind({
  kind: TABLE,
  title: 'DynamoDB table',
  suffix: 'Table',
  stateful: true,
  legacyType: 'Table',
  cfnTypes: ['AWS::DynamoDB::Table', 'AWS::Serverless::SimpleTable'],
  shapes: ['mxgraph.aws4.table', { resIcon: 'mxgraph.aws4.dynamodb' }],
  settings: {
    partitionKey: { type: 'string', default: 'PK', doc: 'Partition key, optionally with a type: name:S, name:N or name:B.', example: 'userId' },
    sortKey: { type: 'string', default: 'SK', doc: "Sort key, optionally with a type. Use 'none' for a table without one.", example: 'createdAt:N' },
    ttl: { type: 'string', doc: 'Attribute that holds the expiry time.', example: 'expiresAt' },
    index: { type: 'map', doc: 'Global secondary indexes, written as index.name=partitionKey or index.name=partitionKey,sortKey.', example: 'index.byEmail=email' },
    billing: { type: 'string', enum: ['on-demand', 'provisioned'], default: 'on-demand', doc: 'Billing mode.' },
    readCapacity: { type: 'number', integer: true, min: 1, doc: 'Read capacity units, with billing=provisioned.' },
    writeCapacity: { type: 'number', integer: true, min: 1, doc: 'Write capacity units, with billing=provisioned.' },
    pitr: { type: 'boolean', doc: 'Point-in-time recovery.' },
    streamView: { type: 'string', enum: ['NEW_AND_OLD_IMAGES', 'NEW_IMAGE', 'OLD_IMAGE', 'KEYS_ONLY'], default: 'NEW_AND_OLD_IMAGES', doc: 'What the stream carries, when something consumes it.' },
  },
  emit: {
    sam(r, ctx) {
      if (r.settings['external']) return;
      const s = r.settings;
      // A new object for every table: tables never share properties.
      const legacy = ctx.config.legacy.defaultTableProperties;
      const props: Record<string, unknown> = legacy ? clone(legacy) : {};
      const keysFromShape = r.settingSources['partitionKey'] === 'shape' || r.settingSources['sortKey'] === 'shape';
      const attributes = new Map<string, string>();
      if (!legacy || keysFromShape) {
        const pk = keySpec(String(s['partitionKey']));
        const keySchema = [{ AttributeName: pk.name, KeyType: 'HASH' }];
        attributes.set(pk.name, pk.type);
        if (String(s['sortKey']).toLowerCase() !== 'none') {
          const sk = keySpec(String(s['sortKey']));
          attributes.set(sk.name, sk.type);
          keySchema.push({ AttributeName: sk.name, KeyType: 'RANGE' });
        }
        props['KeySchema'] = keySchema;
      } else {
        for (const a of (props['AttributeDefinitions'] as Array<{ AttributeName: string; AttributeType: string }> | undefined) ?? []) {
          attributes.set(a.AttributeName, a.AttributeType);
        }
      }
      if (isPlainObject(s['index'])) {
        props['GlobalSecondaryIndexes'] = Object.keys(s['index']).sort().map((name) => {
          const [hash, range] = String((s['index'] as Record<string, unknown>)[name]).split(',').map(keySpec);
          attributes.set(hash.name, attributes.get(hash.name) ?? hash.type);
          const schema = [{ AttributeName: hash.name, KeyType: 'HASH' }];
          if (range) {
            attributes.set(range.name, attributes.get(range.name) ?? range.type);
            schema.push({ AttributeName: range.name, KeyType: 'RANGE' });
          }
          const gsi: Record<string, unknown> = { IndexName: name, KeySchema: schema, Projection: { ProjectionType: 'ALL' } };
          if (s['billing'] === 'provisioned') gsi['ProvisionedThroughput'] = { ReadCapacityUnits: s['readCapacity'] ?? 5, WriteCapacityUnits: s['writeCapacity'] ?? 5 };
          return gsi;
        });
      }
      props['AttributeDefinitions'] = [...attributes].map(([AttributeName, AttributeType]) => ({ AttributeName, AttributeType }));
      if (!legacy || r.settingSources['billing'] === 'shape') {
        if (s['billing'] === 'provisioned') {
          props['BillingMode'] = 'PROVISIONED';
          props['ProvisionedThroughput'] = { ReadCapacityUnits: s['readCapacity'] ?? 5, WriteCapacityUnits: s['writeCapacity'] ?? 5 };
        } else props['BillingMode'] = 'PAY_PER_REQUEST';
      }
      if (!legacy) props['SSESpecification'] = { SSEEnabled: true };
      if (typeof s['ttl'] === 'string') props['TimeToLiveSpecification'] = { AttributeName: s['ttl'], Enabled: true };
      if (s['pitr'] === true) props['PointInTimeRecoverySpecification'] = { PointInTimeRecoveryEnabled: true };
      // A stream only where something consumes it.
      if (ctx.outgoing(r).some((c) => c.intent === 'stream')) props['StreamSpecification'] = { StreamViewType: s['streamView'] };
      const tags = tagsOf(r);
      if (tags) props['Tags'] = tags;
      ctx.t.resource(r.id, r.logicalId, { Type: 'AWS::DynamoDB::Table', DeletionPolicy: 'Retain', UpdateReplacePolicy: 'Retain', Properties: props });
    },
  },
  sdk: {
    env: 'TableName',
    client: 'dynamodb',
    imports: ["import { DynamoDBClient } from '@aws-sdk/client-dynamodb';", "import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';"],
    declaration: 'export const dynamodb = DynamoDBDocumentClient.from(new DynamoDBClient({}));',
    packages: ['@aws-sdk/client-dynamodb', '@aws-sdk/lib-dynamodb'],
    pyClient: "dynamodb = boto3.resource('dynamodb')",
    hint: (label, envProp, { intent: verb }) => `${verb === 'write' ? 'Write to' : verb === 'read' ? 'Read from' : 'Read and write'} '${label}': await dynamodb.send(new GetCommand({ TableName: env.${envProp}, Key: { ... } })) with commands from '@aws-sdk/lib-dynamodb'.`,
    pyHint: (label, envProp) => `'${label}': dynamodb.Table(env.${envProp}).get_item(Key={...})`,
  },
  externalArn: (name) => `arn:\${AWS::Partition}:dynamodb:\${AWS::Region}:\${AWS::AccountId}:table/${name}`,
  docs: { summary: 'Stores items by key.' },
  since: '0.1',
});

const bucket = defineKind({
  kind: BUCKET,
  title: 'S3 bucket',
  suffix: 'Bucket',
  stateful: true,
  legacyType: 'Bucket',
  cfnTypes: ['AWS::S3::Bucket'],
  shapes: ['mxgraph.aws4.bucket', 'mxgraph.aws4.bucket_with_objects', { resIcon: 'mxgraph.aws4.s3' }],
  settings: {
    versioning: { type: 'boolean', doc: 'Keep earlier versions of objects.' },
    expireAfter: { type: 'duration', min: 86400, doc: 'Delete objects after this long.', example: '90d' },
    public: { type: 'boolean', doc: 'false blocks all public access explicitly. true is reported by the review.' },
  },
  refSub: (r) => `\${${r.logicalId}}`,
  arnSub: (r) => `\${${r.logicalId}.Arn}`,
  externalArn: (name) => `arn:\${AWS::Partition}:s3:::${name}`,
  validate: (r, ctx) => checkNotifications(r, ctx),
  emit: {
    sam(r, ctx) {
      if (r.settings['external']) return;
      const s = r.settings;
      const props: Record<string, unknown> = {};
      if (s['versioning'] === true) props['VersioningConfiguration'] = { Status: 'Enabled' };
      if (typeof s['expireAfter'] === 'number') {
        props['LifecycleConfiguration'] = { Rules: [{ Id: 'Expire', Status: 'Enabled', ExpirationInDays: Math.ceil(s['expireAfter'] / 86400) }] };
      }
      if (s['public'] === false) {
        props['PublicAccessBlockConfiguration'] = { BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true };
      }
      if (ctx.incoming(r).some((c) => ctx.resource(c.from).kind === CLIENT)) {
        props['CorsConfiguration'] = { CorsRules: [{ AllowedHeaders: ['*'], AllowedMethods: ['PUT'], AllowedOrigins: [{ Ref: 'AllowedDomain' }] }] };
        ctx.t.merge(['Parameters', 'AllowedDomain'], { Type: 'String', Description: 'The domain to allow connections from', Default: '*' });
      }
      if (ctx.outgoing(r).some((c) => c.options['via'] === 'eventbridge')) {
        props['NotificationConfiguration'] = { EventBridgeConfiguration: { EventBridgeEnabled: true } };
      }
      const tags = tagsOf(r);
      if (tags) props['Tags'] = tags;
      const body: Record<string, unknown> = { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', UpdateReplacePolicy: 'Retain' };
      if (Object.keys(props).length > 0) body['Properties'] = props;
      ctx.t.resource(r.id, r.logicalId, body);
    },
  },
  sdk: {
    env: 'BucketName',
    client: 's3',
    imports: ["import { S3Client } from '@aws-sdk/client-s3';"],
    declaration: 'export const s3 = new S3Client({});',
    packages: ['@aws-sdk/client-s3'],
    pyClient: "s3 = boto3.client('s3')",
    hint: (label, envProp, { intent: verb }) => `${verb === 'write' ? 'Write to' : verb === 'read' ? 'Read from' : 'Read and write'} '${label}': await s3.send(new GetObjectCommand({ Bucket: env.${envProp}, Key: '...' })) with commands from '@aws-sdk/client-s3'.`,
    pyHint: (label, envProp) => `'${label}': s3.get_object(Bucket=env.${envProp}, Key='...')`,
  },
  docs: { summary: 'Stores files.' },
  since: '0.1',
});

/** Statements for a queue's policy, collected from every arrow that delivers to it. */
function queuePolicyStatements(q: Resource, ctx: ModelContext): Array<Record<string, unknown>> {
  const statements: Array<Record<string, unknown>> = [];
  const allow = (service: string, sourceArn: string) => {
    const st = {
      Effect: 'Allow',
      Principal: { Service: service },
      Action: 'sqs:SendMessage',
      Resource: { 'Fn::GetAtt': [q.logicalId, 'Arn'] },
      Condition: { ArnEquals: { 'aws:SourceArn': sourceArn.includes('${') ? subValue(sourceArn) : sourceArn } },
    };
    if (!statements.some((x) => JSON.stringify(x) === JSON.stringify(st))) statements.push(st);
  };
  for (const c of ctx.incoming(q)) {
    const from = ctx.resource(c.from);
    if (from.kind === TOPIC) allow('sns.amazonaws.com', ctx.arnSub(from));
    if (from.kind === BUCKET) {
      // Not the bucket's ARN: the bucket depends on this policy, so naming it here would be circular.
      const st = s3DeliveryStatement('sqs:SendMessage', { 'Fn::GetAtt': [q.logicalId, 'Arn'] });
      if (!statements.some((x) => JSON.stringify(x) === JSON.stringify(st))) statements.push(st);
    }
    if (from.kind === BUS) allow('events.amazonaws.com', busRuleArn(ctx, c));
  }
  // Rules that use this queue as their dead-letter queue.
  for (const c of ctx.model.connections) {
    if (typeof c.options['dlq'] !== 'string') continue;
    const target = ctx.byName(c.options['dlq'], QUEUE);
    if (target?.id !== q.id) continue;
    const from = ctx.resource(c.from);
    if (from.kind === BUS) allow('events.amazonaws.com', `arn:\${AWS::Partition}:events:\${AWS::Region}:\${AWS::AccountId}:rule/*`);
  }
  return statements;
}

function subValue(text: string): unknown {
  const ref = /^\$\{([A-Za-z0-9]+)\}$/.exec(text);
  if (ref) return { Ref: ref[1] };
  const att = /^\$\{([A-Za-z0-9]+)\.([A-Za-z0-9.]+)\}$/.exec(text);
  if (att) return { 'Fn::GetAtt': [att[1], att[2]] };
  return { 'Fn::Sub': text };
}

const queue = defineKind({
  kind: QUEUE,
  title: 'SQS queue',
  suffix: 'Queue',
  stateful: true,
  legacyType: 'Queue',
  cfnTypes: ['AWS::SQS::Queue'],
  shapes: ['mxgraph.aws4.queue', { resIcon: 'mxgraph.aws4.sqs' }],
  settings: {
    fifo: { type: 'boolean', doc: 'First-in-first-out queue.' },
    visibility: { type: 'duration', min: 0, max: 43200, doc: 'Visibility timeout.', example: '180' },
    dlq: { type: 'booleanOrName', doc: 'true creates a dead-letter queue; a name uses that queue.', example: 'true' },
    maxReceives: { type: 'number', integer: true, min: 1, max: 1000, default: 5, doc: 'Deliveries before a message goes to the dead-letter queue.' },
    retention: { type: 'duration', min: 60, max: 1209600, doc: 'How long messages are kept.', example: '14d' },
    alarm: { type: 'map', doc: 'Alarm thresholds, or off, when alarms are turned on in the config. Function: alarm.errors, alarm.throttles, alarm.duration (20s or 80%). Queue: alarm.age (10m), alarm.dlq (messages).', example: 'alarm.errors=5' },
  },
  refSub: (r) => `\${${r.logicalId}}`,
  externalRef(external) {
    // The reference to a queue is its URL, which is built from the account, region and name.
    const arn = /^arn:[^:]*:sqs:([^:]*):([^:]*):(.+)$/.exec(external);
    if (/^https?:/.test(external)) return external;
    return arn ? `https://sqs.${arn[1]}.\${AWS::URLSuffix}/${arn[2]}/${arn[3]}` : `https://sqs.\${AWS::Region}.\${AWS::URLSuffix}/\${AWS::AccountId}/${external}`;
  },
  externalArn: (external) => (external.startsWith('arn:') ? external : `arn:\${AWS::Partition}:sqs:\${AWS::Region}:\${AWS::AccountId}:${external}`),
  infer(r, ctx) {
    // A consumer's timeout must fit inside the visibility timeout, or Lambda refuses the trigger.
    if ('visibility' in r.settings) return;
    const longest = Math.max(0, ...ctx.outgoing(r).filter((c) => ctx.resource(c.to).kind === FUNCTION).map((c) => timeoutOf(ctx.resource(c.to))));
    if (longest > 30) {
      r.settings['visibility'] = Math.min(43200, longest * 6);
      r.settingSources['visibility'] = 'inferred';
    }
  },
  validate(r, ctx) {
    const consumers = ctx.outgoing(r).filter((c) => ctx.resource(c.to).kind === FUNCTION);
    const visibility = typeof r.settings['visibility'] === 'number' ? r.settings['visibility'] : 30;
    for (const c of consumers) {
      const fn = ctx.resource(c.to);
      if (timeoutOf(fn) > visibility) {
        ctx.diag('AVZ313', `Queue '${r.label}' has a visibility timeout of ${visibility}s, shorter than the ${timeoutOf(fn)}s timeout of '${fn.label}'. Lambda will refuse this trigger.`, [r, c], 'Raise visibility on the queue to at least the function timeout; six times is recommended.');
      }
    }
    const isDlq = deadLetterQueues(ctx.model).has(r.id);
    const dlq = r.settings['dlq'];
    if (consumers.length > 0 && !isDlq && (dlq === undefined || dlq === false) && !r.settings['external']) {
      ctx.diag('AVZ312', `'${r.label}' has no dead-letter queue.`, [r], "Set the property dlq=true on the queue, so messages that keep failing are kept instead of blocking or disappearing.", {
        title: `Add a dead-letter queue to '${r.label}'`,
        edits: r.shapes.slice(0, 1).map((shape) => ({ op: 'setProperty' as const, shape, key: 'dlq', value: 'true' })),
      });
    }
    if (typeof dlq === 'string' && !(ctx.byName(dlq, QUEUE)?.kind === QUEUE)) {
      ctx.diag('AVZ310', `dlq=${dlq} on '${r.label}' names a queue that is not in the diagram.`, [r]);
    }
  },
  emit: {
    sam(r, ctx) {
      if (r.settings['external']) return;
      const s = r.settings;
      const props: Record<string, unknown> = {};
      if (s['fifo'] === true) {
        props['FifoQueue'] = true;
        props['ContentBasedDeduplication'] = true;
      }
      if (typeof s['visibility'] === 'number') props['VisibilityTimeout'] = s['visibility'];
      if (typeof s['retention'] === 'number') props['MessageRetentionPeriod'] = s['retention'];
      if (s['dlq'] === true) {
        const dlqId = `${r.logicalId}DLQ`;
        const dlqProps: Record<string, unknown> = { MessageRetentionPeriod: 1209600 };
        if (s['fifo'] === true) dlqProps['FifoQueue'] = true;
        ctx.t.resource(r.id, dlqId, { Type: 'AWS::SQS::Queue', Properties: dlqProps });
        props['RedrivePolicy'] = { deadLetterTargetArn: { 'Fn::GetAtt': [dlqId, 'Arn'] }, maxReceiveCount: s['maxReceives'] };
      } else if (typeof s['dlq'] === 'string') {
        const target = ctx.byName(s['dlq'], QUEUE);
        if (target?.kind === QUEUE) props['RedrivePolicy'] = { deadLetterTargetArn: ctx.arn(target), maxReceiveCount: s['maxReceives'] };
      }
      const tags = tagsOf(r);
      if (tags) props['Tags'] = tags;
      const body: Record<string, unknown> = { Type: 'AWS::SQS::Queue' };
      if (Object.keys(props).length > 0) body['Properties'] = props;
      ctx.t.resource(r.id, r.logicalId, body);
      const statements = queuePolicyStatements(r, ctx);
      if (statements.length > 0) {
        ctx.t.resource(r.id, `${r.logicalId}Policy`, {
          Type: 'AWS::SQS::QueuePolicy',
          Properties: { Queues: [{ Ref: r.logicalId }], PolicyDocument: { Version: '2012-10-17', Statement: statements } },
        });
      }
    },
  },
  sdk: {
    env: 'QueueUrl',
    client: 'sqs',
    imports: ["import { SQSClient } from '@aws-sdk/client-sqs';"],
    declaration: 'export const sqs = new SQSClient({});',
    packages: ['@aws-sdk/client-sqs'],
    pyClient: "sqs = boto3.client('sqs')",
    hint: (label, envProp) => `Send to '${label}': await sqs.send(new SendMessageCommand({ QueueUrl: env.${envProp}, MessageBody: '...' })) from '@aws-sdk/client-sqs'.`,
    pyHint: (label, envProp) => `'${label}': sqs.send_message(QueueUrl=env.${envProp}, MessageBody='...')`,
  },
  docs: { summary: 'Buffers work between producers and consumers.' },
  since: '0.1',
});

const topicArn = (external: string) => (external.startsWith('arn:') ? external : `arn:\${AWS::Partition}:sns:\${AWS::Region}:\${AWS::AccountId}:${external}`);

const topic = defineKind({
  kind: TOPIC,
  title: 'SNS topic',
  suffix: 'Topic',
  stateful: false,
  legacyType: 'Topic',
  cfnTypes: ['AWS::SNS::Topic'],
  shapes: ['mxgraph.aws4.topic', { resIcon: 'mxgraph.aws4.sns' }],
  settings: {
    fifo: { type: 'boolean', doc: 'First-in-first-out topic.' },
  },
  refSub: (r) => `\${${r.logicalId}}`,
  arnSub: (r) => `\${${r.logicalId}}`,
  // A reference to a topic is its ARN.
  externalRef: topicArn,
  externalArn: topicArn,
  validate(r, ctx) {
    // SNS allows one subscription per topic and endpoint.
    const byTarget = new Map<string, Connection[]>();
    for (const c of ctx.outgoing(r)) (byTarget.get(c.to) ?? byTarget.set(c.to, []).get(c.to)!).push(c);
    for (const [to, list] of byTarget) {
      if (list.length > 1 && combineFilters(list) === undefined) {
        ctx.diag('AVZ307', `'${r.label}' has ${list.length} arrows to '${ctx.resource(to).label}' whose filters can't be combined into one subscription.`, list, 'SNS allows one subscription per topic and target. Filters can be combined when they use the same attributes and differ in one of them.');
      }
    }
  },
  emit: {
    sam(r, ctx) {
      if (r.settings['external']) return;
      const props: Record<string, unknown> = {};
      if (r.settings['fifo'] === true) {
        props['FifoTopic'] = true;
        props['ContentBasedDeduplication'] = true;
      }
      const tags = tagsOf(r);
      if (tags) props['Tags'] = tags;
      const body: Record<string, unknown> = { Type: 'AWS::SNS::Topic' };
      if (Object.keys(props).length > 0) body['Properties'] = props;
      ctx.t.resource(r.id, r.logicalId, body);
    },
  },
  sdk: {
    env: 'TopicArn',
    client: 'sns',
    imports: ["import { SNSClient } from '@aws-sdk/client-sns';"],
    declaration: 'export const sns = new SNSClient({});',
    packages: ['@aws-sdk/client-sns'],
    pyClient: "sns = boto3.client('sns')",
    hint: (label, envProp) => `Publish to '${label}': await sns.send(new PublishCommand({ TopicArn: env.${envProp}, Message: '...' })) from '@aws-sdk/client-sns'.`,
    pyHint: (label, envProp) => `'${label}': sns.publish(TopicArn=env.${envProp}, Message='...')`,
  },
  docs: { summary: 'Sends each message to every subscriber.' },
  since: '0.1',
});

/**
 * Combines the filters of several arrows between one topic and one target into one filter policy.
 * Possible when they use the same attributes and differ in at most one. Returns undefined otherwise.
 */
export function combineFilters(list: Connection[]): Record<string, string[]> | undefined {
  if (list.length === 1) return list[0].filters;
  const keys = Object.keys(list[0].filters).sort();
  if (keys.length === 0) return undefined;
  const differing = new Set<string>();
  for (const c of list) {
    const k = Object.keys(c.filters).sort();
    if (k.join('\u0000') !== keys.join('\u0000')) return undefined;
    for (const key of keys) {
      if ([...c.filters[key]].sort().join('\u0000') !== [...list[0].filters[key]].sort().join('\u0000')) differing.add(key);
    }
  }
  if (differing.size > 1) return undefined;
  const out: Record<string, string[]> = {};
  for (const key of keys) out[key] = [...new Set(list.flatMap((c) => c.filters[key]))].sort();
  return out;
}

/** The arrow that carries the subscription when several arrows are combined: the first by ID. */
function isPrimary(c: Connection, ctx: ModelContext): boolean {
  return ctx.model.connections.filter((x) => x.from === c.from && x.to === c.to).map((x) => x.id).sort()[0] === c.id;
}
function siblingsOf(c: Connection, ctx: ModelContext): Connection[] {
  return ctx.model.connections.filter((x) => x.from === c.from && x.to === c.to);
}

const bus = defineKind({
  kind: BUS,
  title: 'EventBridge event bus',
  suffix: 'Bus',
  stateful: false,
  legacyType: 'EventBus',
  cfnTypes: ['AWS::Events::EventBus'],
  shapes: ['mxgraph.aws4.eventbridge_custom_event_bus_resource', 'mxgraph.aws4.eventbridge_default_event_bus_resource', { resIcon: 'mxgraph.aws4.eventbridge' }],
  settings: {},
  refSub: (r) => `\${${r.logicalId}}`,
  arnSub: (r) =>
    typeof r.settings['external'] === 'string'
      ? `arn:\${AWS::Partition}:events:\${AWS::Region}:\${AWS::AccountId}:event-bus/${r.settings['external']}`
      : `\${${r.logicalId}.Arn}`,
  infer(r) {
    if (r.label.toLowerCase() === 'default' && !('external' in r.settings)) {
      r.settings['external'] = 'default';
      r.settingSources['external'] = 'inferred';
    }
  },
  emit: {
    sam(r, ctx) {
      if (r.settings['external']) return;
      ctx.t.resource(r.id, r.logicalId, { Type: 'AWS::Events::EventBus', Properties: { Name: { 'Fn::Sub': `\${EnvironmentName}-${r.logicalId}` } } });
    },
  },
  sdk: {
    env: 'BusName',
    client: 'eventBridge',
    imports: ["import { EventBridgeClient } from '@aws-sdk/client-eventbridge';"],
    declaration: 'export const eventBridge = new EventBridgeClient({});',
    packages: ['@aws-sdk/client-eventbridge'],
    pyClient: "events = boto3.client('events')",
    hint: (label, envProp) => `Put events on '${label}': await eventBridge.send(new PutEventsCommand({ Entries: [{ EventBusName: env.${envProp}, Source: '...', DetailType: '...', Detail: '{}' }] })) from '@aws-sdk/client-eventbridge'.`,
    pyHint: (label, envProp) => `'${label}': events.put_events(Entries=[{'EventBusName': env.${envProp}, 'Source': '...', 'DetailType': '...', 'Detail': '{}'}])`,
  },
  docs: { summary: 'Routes events to targets by pattern.' },
  since: '0.1',
});

const schedule = defineKind({
  kind: SCHEDULE,
  title: 'Schedule',
  suffix: 'Schedule',
  stateful: false,
  virtual: true,
  legacyType: 'Schedule',
  shapes: ['mxgraph.aws4.event_time_based', 'mxgraph.aws4.eventbridge_scheduler'],
  settings: {
    expression: { type: 'string', pattern: '^(rate|cron|at)\\(.+\\)$', doc: 'When to run.', example: 'rate(5 minutes)' },
    timezone: { type: 'string', doc: 'Time zone for cron expressions.', example: 'Asia/Dubai' },
  },
  nameOf: (label) => cleanString(label),
  validate(r, ctx) {
    if (!('expression' in r.settings) && ctx.outgoing(r).length > 0) {
      ctx.diag('AVZ308', `Schedule '${r.label}' has no expression, so the template gets a parameter '${r.logicalId}Expression' that defaults to rate(1 day).`, [r], "Set the property expression on the shape, for example expression=rate(5 minutes).");
    }
  },
  docs: { summary: 'Starts something at a fixed rate or time.' },
  since: '0.1',
});

/** Time zones and one-time schedules, `at(...)`, exist only in EventBridge Scheduler; rules know rate and cron. */
export function usesScheduler(s: Resource): boolean {
  return typeof s.settings['timezone'] === 'string' || String(s.settings['expression'] ?? '').startsWith('at(');
}

function routeHash(api: Resource, ctx: ModelContext): string {
  const routes = ctx.outgoing(api).filter((c) => ctx.resource(c.to).kind === FUNCTION).map((c) => `${routeKeyOf(c)}>${ctx.resource(c.to).logicalId}`).sort();
  return shortHash(routes.join('|'), 8).toUpperCase();
}
function routeKeyOf(c: Connection): string {
  return words(c)[0] ?? '$default';
}
/** The part of a route's resource names that comes from its key. Keys such as `send-message` and `send_message` would share one, so they are told apart. */
export function routeNames(api: Resource, ctx: ModelContext): Map<string, string> {
  return distinctNames(
    [...new Set(ctx.outgoing(api).filter((c) => ctx.resource(c.to).kind === FUNCTION).map(routeKeyOf))],
    routeName,
    (key) => `${routeName(key)}${shortHash(key, 6).toUpperCase()}`,
    (key, name) => recordedValue(ctx.model, `/Resources/${api.logicalId}${name}Route/Properties/RouteKey`) === key,
  );
}
function routeName(routeKey: string): string {
  const clean = cleanString(routeKey);
  return clean.charAt(0).toUpperCase() + clean.slice(1);
}
/**
 * The stage of every WebSocket API. Functions use the name, not a reference to the stage resource:
 * a function that handles a route and also sends to the API would otherwise depend on itself.
 */
export const WEBSOCKET_STAGE = 'Production';

export function isWebSocket(r: Resource): boolean {
  return r.settings['apiType'] === 'websocket';
}

/** The HTTP routes on the arrows from an endpoint to functions, each once. */
function arrowRoutes(api: Resource, ctx: ModelContext): Array<{ method: string; path: string }> {
  const found = ctx.outgoing(api).filter((c) => ctx.resource(c.to).kind === FUNCTION).flatMap(words).map(parseHttpRoute).filter((x) => x !== undefined);
  return found.filter((x, i) => found.findIndex((y) => y.method === x.method && y.path === x.path) === i);
}

function sameRoute(a: Resource, b: Resource): boolean {
  const [x, y] = [routeOf(a), routeOf(b)];
  return x !== undefined && y !== undefined && x.method === y.method && x.path === y.path;
}

const endpoint = defineKind({
  kind: ENDPOINT,
  title: 'API endpoint',
  suffix: 'Api',
  stateful: false,
  legacyType: 'ApiEndpoint',
  cfnTypes: ['AWS::ApiGatewayV2::Api'],
  shapes: ['mxgraph.aws4.endpoint', { resIcon: 'mxgraph.aws4.api_gateway' }],
  settings: {
    apiType: { type: 'string', enum: ['http', 'websocket'], doc: 'Worked out from the diagram; set it only to override.' },
  },
  nameOf: (label) => cleanString(label),
  refSub: (r) => (isWebSocket(r) ? `\${${r.logicalId}}` : '${HttpApiResource}'),
  infer(r, ctx) {
    const out = ctx.outgoing(r);
    if (!parseHttpRoute(r.label) && r.settings['apiType'] !== 'websocket') {
      // `Orders API` with an arrow `GET /items` says the same as an endpoint named `GET /items`.
      const route = arrowRoutes(r, ctx)[0];
      if (route) r.route = route;
    }
    if ('apiType' in r.settings) return;
    const sendsTo = ctx.incoming(r).some((c) => ctx.resource(c.from).kind === FUNCTION);
    let type: string | undefined;
    if (routeOf(r)) type = 'http';
    // Without either sign it could be a mistyped route, so nothing is guessed: `validate` reports it.
    else if (sendsTo || out.some((c) => words(c).length > 0)) type = 'websocket';
    if (type) {
      r.settings['apiType'] = type;
      r.settingSources['apiType'] = 'inferred';
    }
  },
  validate(r, ctx) {
    if (!('apiType' in r.settings)) {
      ctx.diag('AVZ208', `API endpoint '${r.label}' is neither an HTTP route nor a WebSocket API.`, [r], "Name an HTTP endpoint with its route, such as 'GET /items', or 'ANY /{proxy+}' to send every request to one function; the route can also be the label of its arrow. For a WebSocket API, label its arrows with route keys such as $connect or $default.");
      return;
    }
    const targets = ctx.outgoing(r).filter((c) => ctx.resource(c.to).kind === FUNCTION);
    if (!isWebSocket(r)) {
      const several = r.route ? arrowRoutes(r, ctx).map((x) => `${x.method} ${x.path}`) : [];
      if (several.length > 1) {
        ctx.diag('AVZ208', `The arrows of '${r.label}' have ${several.length} routes (${several.join(', ')}), but an endpoint is one route.`, [r, ...targets], 'Draw an endpoint for each route, named with its method and path.');
        return;
      }
      const same = ctx.model.resources.find((x) => x.kind === ENDPOINT && x.id !== r.id && !isWebSocket(x) && ctx.outgoing(x).length > 0 && targets.length > 0 && sameRoute(x, r));
      // Reported once, on the later of the two.
      if (same && (same.logicalId < r.logicalId || (same.logicalId === r.logicalId && same.id < r.id))) {
        ctx.diag('AVZ208', `'${same.label}' and '${r.label}' are both the route ${routeOf(r)!.method} ${routeOf(r)!.path}, but a route has one target.`, [same, r], 'Remove one of them, or give it another method or path.');
      }
      if (!routeOf(r)) {
        ctx.diag('AVZ208', `HTTP endpoint '${r.label}' is not a route.`, [r], "Name it with a method and path, such as 'GET /items' or 'ANY /{proxy+}'.");
      }
      if (targets.length > 1) {
        ctx.diag('AVZ208', `HTTP route '${r.label}' is connected to ${targets.length} functions, but a route has one target.`, [r, ...targets]);
      }
      return;
    }
    const seen = new Map<string, Connection>();
    for (const c of targets) {
      const key = routeKeyOf(c);
      if (words(c).length === 0) ctx.diag('AVZ309', `The arrow from '${r.label}' to '${ctx.resource(c.to).label}' has no route key, so it handles $default.`, [c], 'Label the arrow with $connect, $disconnect, $default or your own route key.');
      if (seen.has(key)) ctx.diag('AVZ208', `WebSocket API '${r.label}' has two arrows for the route '${key}'.`, [seen.get(key)!, c]);
      seen.set(key, c);
    }
  },
  emit: {
    sam(r, ctx) {
      if (r.settings['external']) return;
      if (!isWebSocket(r)) {
        if (ctx.outgoing(r).length === 0) return;
        const props: Record<string, unknown> = {};
        if (ctx.config.cors) {
          props['CorsConfiguration'] = { AllowHeaders: ['*'], AllowMethods: ['GET', 'POST', 'DELETE', 'PUT', 'PATCH'], AllowOrigins: [{ Ref: 'AllowedDomain' }] };
          ctx.t.merge(['Parameters', 'AllowedDomain'], { Type: 'String', Description: 'The domain to allow connections from', Default: '*' });
        }
        ctx.t.merge(['Resources', 'HttpApiResource'], { Type: 'AWS::Serverless::HttpApi', Properties: props });
        ctx.t.merge(['Outputs', 'RootUrl'], { Description: 'Root URL for API', Value: { 'Fn::Sub': 'https://${HttpApiResource}.execute-api.${AWS::Region}.amazonaws.com' } });
        return;
      }
      const api = r.logicalId;
      const targets = ctx.outgoing(r).filter((c) => ctx.resource(c.to).kind === FUNCTION);
      // The hash changes when routes change, so CloudFormation creates a new deployment and new routes go live.
      const deployment = `${api}Deployment${routeHash(r, ctx)}`;
      const names = routeNames(r, ctx);
      ctx.t.resource(r.id, api, {
        Type: 'AWS::ApiGatewayV2::Api',
        Properties: { ProtocolType: 'WEBSOCKET', Name: { 'Fn::Sub': `\${EnvironmentName}-${api}` }, RouteSelectionExpression: '$request.body.action' },
      });
      ctx.t.resource(r.id, deployment, {
        Type: 'AWS::ApiGatewayV2::Deployment',
        DependsOn: [...new Set(targets.map((c) => `${api}${names.get(routeKeyOf(c))}Route`))].sort(),
        Properties: { ApiId: { Ref: api } },
      });
      ctx.t.resource(r.id, `${api}Stage`, {
        Type: 'AWS::ApiGatewayV2::Stage',
        Properties: { StageName: WEBSOCKET_STAGE, DeploymentId: { Ref: deployment }, ApiId: { Ref: api } },
      });
      ctx.t.merge(['Outputs', `${api}URL`], { Value: { 'Fn::Sub': `wss://\${${api}}.execute-api.\${AWS::Region}.amazonaws.com/\${${api}Stage}` } });
      for (const c of targets) {
        const fn = ctx.resource(c.to);
        const key = routeKeyOf(c);
        const name = names.get(key)!;
        if (ctx.t.has(`${api}${name}Route`)) continue; // Two arrows for one route are reported by validate.
        ctx.t.resource(r.id, `${api}${name}Route`, {
          Type: 'AWS::ApiGatewayV2::Route',
          Properties: { ApiId: { Ref: api }, RouteKey: key, AuthorizationType: 'NONE', OperationName: `${name}Route`, Target: { 'Fn::Join': ['/', ['integrations', { Ref: `${api}${name}Integration` }]] } },
        });
        ctx.t.resource(r.id, `${api}${name}Integration`, {
          Type: 'AWS::ApiGatewayV2::Integration',
          Properties: { ApiId: { Ref: api }, IntegrationType: 'AWS_PROXY', IntegrationUri: { 'Fn::Sub': `arn:\${AWS::Partition}:apigateway:\${AWS::Region}:lambda:path/2015-03-31/functions/\${${fn.logicalId}.Arn}/invocations` } },
        });
        // Only this API may invoke the function.
        ctx.t.resource(r.id, `${api}${name}Permission`, {
          Type: 'AWS::Lambda::Permission',
          Properties: {
            Action: 'lambda:InvokeFunction',
            FunctionName: { Ref: fn.logicalId },
            Principal: 'apigateway.amazonaws.com',
            SourceArn: { 'Fn::Sub': `arn:\${AWS::Partition}:execute-api:\${AWS::Region}:\${AWS::AccountId}:\${${api}}/*` },
          },
        });
      }
    },
  },
  docs: { summary: 'An HTTP route, or a WebSocket API whose arrows are its routes.' },
  since: '0.1',
});

const client = defineKind({
  kind: CLIENT,
  title: 'Client',
  suffix: 'Client',
  stateful: false,
  virtual: true,
  nameOptional: true,
  legacyType: 'Browser',
  shapes: ['mxgraph.aws4.client', 'mxgraph.aws4.user', 'mxgraph.aws4.users', 'mxgraph.aws4.mobile_client', 'mxgraph.aws4.traditional_server', 'mxgraph.aws4.generic_application', 'mxgraph.aws4.internet', 'mxgraph.aws4.internet_alt1', 'mxgraph.aws4.internet_alt2'],
  settings: {},
  docs: { summary: 'Someone or something outside the system. Documentation only.' },
  since: '0.1',
});

// ============================================================================================
// Connection rules

const DYNAMO_READ = ['dynamodb:GetItem', 'dynamodb:BatchGetItem', 'dynamodb:Query', 'dynamodb:Scan', 'dynamodb:ConditionCheckItem'];
const DYNAMO_WRITE = ['dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem', 'dynamodb:BatchWriteItem'];

const ACCESS_VERBS = {
  read: { intent: 'read' as const, doc: 'Read only.' },
  write: { intent: 'write' as const, doc: 'Write only.' },
  readwrite: { intent: 'readwrite' as const, doc: 'Read and write.' },
};

const rules: ConnectionRule[] = [
  defineConnection({
    from: CLIENT, to: ENDPOINT, intent: 'document', options: {}, words: 'any', since: '0.1',
    defaultDoc: '–', creates: 'Nothing; documentation only',
  }),
  defineConnection({
    from: CLIENT, to: BUCKET, intent: 'upload', options: {}, words: 'any', since: '0.1',
    verbs: { upload: { intent: 'upload', doc: 'Browser uploads.' } },
    defaultDoc: 'Upload', creates: 'CORS rule for browser uploads',
  }),
  defineConnection({
    from: ENDPOINT, to: FUNCTION, intent: 'route', options: {}, words: 'http-route', since: '0.1',
    defaultDoc: "Route from the endpoint's name", creates: 'HTTP route, or WebSocket route from the label',
    emit: {
      sam(c, ctx) {
        const api = ctx.resource(c.from);
        if (isWebSocket(api)) return; // Routes are created with the API.
        const route = routeOf(api);
        if (!route) return;
        setEvent(ctx, ctx.resource(c.to), c.eventName ?? `${api.logicalId}Api`, { Type: 'HttpApi', Properties: { Path: route.path, Method: route.method, ApiId: { Ref: 'HttpApiResource' } } });
      },
    },
  }),
  defineConnection({
    from: FUNCTION, to: ENDPOINT, intent: 'send', options: {}, since: '0.1',
    verbs: { send: { intent: 'send', doc: 'Send messages to connected clients.' } },
    defaultDoc: 'Send messages', creates: '`execute-api:ManageConnections`',
    resolve(c, ctx) {
      const api = ctx.resource(c.to);
      const fn = ctx.resource(c.from);
      if (!isWebSocket(api)) {
        ctx.diag('AVZ301', `'${fn.label}' points at the HTTP endpoint '${api.label}', but a function can only send to a WebSocket API.`, [c], `If the endpoint calls the function, draw the arrow from '${api.label}' to '${fn.label}'.`);
        return;
      }
      grant(c, fn, api, ['execute-api:ManageConnections'], [`arn:\${AWS::Partition}:execute-api:\${AWS::Region}:\${AWS::AccountId}:\${${api.logicalId}}/${WEBSOCKET_STAGE}/*/@connections/*`]);
    },
    emit: {
      sam(c, ctx) {
        const api = ctx.resource(c.to);
        if (!isWebSocket(api)) return;
        setEnv(ctx, ctx.resource(c.from), `${api.logicalId}Endpoint`, { 'Fn::Sub': `https://\${${api.logicalId}}.execute-api.\${AWS::Region}.\${AWS::URLSuffix}/${WEBSOCKET_STAGE}` });
      },
    },
  }),
  defineConnection({
    from: FUNCTION, to: TABLE, intent: 'readwrite', verbs: ACCESS_VERBS, options: {}, since: '0.1',
    defaultDoc: 'Read and write', creates: 'Exact item actions, table name variable',
    resolve(c, ctx) {
      const fn = ctx.resource(c.from);
      const t = ctx.resource(c.to);
      if (c.verb === undefined) {
        ctx.diag('AVZ306', `'${fn.label}' gets read and write access to '${t.label}' because the arrow has no label.`, [c], "Label the arrow 'read' or 'write' to grant less.", {
          title: 'Make this arrow read-only',
          edits: c.shapes.slice(0, 1).map((shape) => ({ op: 'setLabel' as const, shape, value: 'read' })),
        });
      }
      const actions = [...(c.intent !== 'write' ? DYNAMO_READ : []), ...(c.intent !== 'read' ? DYNAMO_WRITE : [])];
      grant(c, fn, t, actions, [ctx.arnSub(t), `${ctx.arnSub(t)}/index/*`]);
    },
    emit: { sam: (c, ctx) => setEnv(ctx, ctx.resource(c.from), `${ctx.resource(c.to).logicalId}TableName`, ctx.ref(ctx.resource(c.to))) },
  }),
  defineConnection({
    from: FUNCTION, to: BUCKET, intent: 'readwrite', verbs: ACCESS_VERBS, since: '0.1',
    options: {
      prefix: { type: 'string', doc: 'Limit access to keys that start with this.', example: 'out/' },
      delete: { type: 'boolean', doc: 'Also allow deleting objects.' },
      list: { type: 'boolean', doc: 'Also allow listing the bucket.' },
    },
    defaultDoc: 'Read and write', creates: '`s3:GetObject`, `s3:PutObject`; delete and list only if labelled',
    resolve(c, ctx) {
      const fn = ctx.resource(c.from);
      const b = ctx.resource(c.to);
      const prefix = typeof c.options['prefix'] === 'string' ? c.options['prefix'] : '';
      const actions = [...(c.intent !== 'write' ? ['s3:GetObject'] : []), ...(c.intent !== 'read' ? ['s3:PutObject'] : []), ...(c.options['delete'] === true ? ['s3:DeleteObject'] : [])];
      grant(c, fn, b, actions, [`${ctx.arnSub(b)}/${subText(prefix)}*`], prefix ? { scope: `${prefix}*` } : {});
      if (c.options['list'] === true) {
        grant(c, fn, b, ['s3:ListBucket'], [ctx.arnSub(b)], prefix ? { conditions: { StringLike: { 's3:prefix': [`${plainText(prefix)}*`] } }, scope: `${prefix}*` } : {});
      }
    },
    emit: { sam: (c, ctx) => setEnv(ctx, ctx.resource(c.from), `${ctx.resource(c.to).logicalId}BucketName`, ctx.ref(ctx.resource(c.to))) },
  }),
  defineConnection({
    from: FUNCTION, to: QUEUE, intent: 'send', options: {}, since: '0.1',
    verbs: { send: { intent: 'send', doc: 'Send messages.' }, write: { intent: 'send', doc: 'Send messages.' } },
    defaultDoc: 'Send', creates: '`sqs:SendMessage`, queue URL variable',
    resolve: (c, ctx) => grant(c, ctx.resource(c.from), ctx.resource(c.to), ['sqs:SendMessage'], [ctx.arnSub(ctx.resource(c.to))]),
    emit: { sam: (c, ctx) => setEnv(ctx, ctx.resource(c.from), `${ctx.resource(c.to).logicalId}QueueUrl`, ctx.ref(ctx.resource(c.to))) },
  }),
  defineConnection({
    from: FUNCTION, to: TOPIC, intent: 'publish', options: {}, since: '0.1',
    verbs: { publish: { intent: 'publish', doc: 'Publish messages.' }, write: { intent: 'publish', doc: 'Publish messages.' } },
    defaultDoc: 'Publish', creates: '`sns:Publish`, topic ARN variable',
    resolve: (c, ctx) => grant(c, ctx.resource(c.from), ctx.resource(c.to), ['sns:Publish'], [ctx.arnSub(ctx.resource(c.to))]),
    emit: { sam: (c, ctx) => setEnv(ctx, ctx.resource(c.from), `${ctx.resource(c.to).logicalId}TopicArn`, ctx.arn(ctx.resource(c.to))) },
  }),
  defineConnection({
    from: FUNCTION, to: BUS, intent: 'publish', options: {}, since: '0.1',
    verbs: { publish: { intent: 'publish', doc: 'Put events.' }, write: { intent: 'publish', doc: 'Put events.' } },
    defaultDoc: 'Publish', creates: '`events:PutEvents`, bus name variable',
    resolve: (c, ctx) => grant(c, ctx.resource(c.from), ctx.resource(c.to), ['events:PutEvents'], [ctx.arnSub(ctx.resource(c.to))]),
    emit: { sam: (c, ctx) => setEnv(ctx, ctx.resource(c.from), `${ctx.resource(c.to).logicalId}BusName`, ctx.ref(ctx.resource(c.to))) },
  }),
  defineConnection({
    from: FUNCTION, to: FUNCTION, intent: 'invoke', since: '0.1',
    verbs: { invoke: { intent: 'invoke', doc: 'Call the function.' } },
    options: { async: { type: 'boolean', doc: 'Call without waiting for the result.' } },
    defaultDoc: 'Invoke, synchronous', creates: '`lambda:InvokeFunction`, function name variable',
    resolve: (c, ctx) => grant(c, ctx.resource(c.from), ctx.resource(c.to), ['lambda:InvokeFunction'], [ctx.arnSub(ctx.resource(c.to))]),
    emit: { sam: (c, ctx) => setEnv(ctx, ctx.resource(c.from), `${ctx.resource(c.to).logicalId}FunctionName`, ctx.ref(ctx.resource(c.to))) },
  }),
  defineConnection({
    from: BUCKET, to: FUNCTION, intent: 'trigger', words: 's3-events', since: '0.1',
    options: {
      prefix: { type: 'string', doc: 'Only keys that start with this.', example: 'uploads/' },
      suffix: { type: 'string', doc: 'Only keys that end with this.', example: '.jpg' },
      via: { type: 'string', enum: ['notification', 'eventbridge'], doc: 'How events are delivered. Worked out from the diagram; set it only to override.' },
    },
    defaultDoc: '`s3:ObjectCreated:*`', creates: 'Notification, or EventBridge rule if there would be a cycle',
    resolve(c, ctx) {
      const b = ctx.resource(c.from);
      const fn = ctx.resource(c.to);
      const back = ctx.outgoing(fn).filter((x) => x.to === b.id);
      if (back.length > 0 && c.options['via'] === undefined) {
        // The function refers to the bucket and a notification would make the bucket refer to the function.
        c.options['via'] = 'eventbridge';
        ctx.diag('AVZ303', `Events from '${b.label}' go through EventBridge, because '${fn.label}' also uses the bucket.`, [c], `The function receives an EventBridge event, not an S3 notification, and EventBridge may add cost.${externalOf(b) !== undefined ? ' The bucket already exists, so turn on its EventBridge notifications yourself.' : ''}`);
      } else if (externalOf(b) !== undefined && c.options['via'] !== 'eventbridge') {
        problem(ctx, 'AVZ352', `Bucket '${b.label}' already exists (external=), so its notifications can't be set from the diagram.`, [c], 'If the bucket sends its events to EventBridge, add via=eventbridge to the arrow. Otherwise set the notification where the bucket is defined, or let aws-viz create the bucket.');
      } else if (c.options['via'] === undefined && ctx.config.target !== 'terraform' && leadsBackTo(b, fn, ctx)) {
        // Terraform sets notifications apart from the bucket, so only a direct arrow back changes the delivery there.
        c.options['via'] = 'eventbridge';
        ctx.diag('AVZ303', `Events from '${b.label}' go through EventBridge, because what '${fn.label}' starts also uses the bucket.`, [c], 'The function receives an EventBridge event, not an S3 notification, and EventBridge may add cost.');
      }
      if (c.options['via'] === 'eventbridge') checkS3DetailTypes(ctx, c, s3Words(c));
      const triggerPrefix = typeof c.options['prefix'] === 'string' ? c.options['prefix'] : '';
      for (const w of back.filter((x) => x.intent !== 'read')) {
        const writePrefix = typeof w.options['prefix'] === 'string' ? w.options['prefix'] : '';
        if (triggerPrefix === '' || writePrefix === '' || writePrefix.startsWith(triggerPrefix) || triggerPrefix.startsWith(writePrefix)) {
          ctx.diag('AVZ304', `'${fn.label}' writes to '${b.label}', the bucket that triggers it, without separate prefixes. That can loop forever.`, [c, w], "Give the trigger and the write different prefixes, such as prefix=in/ and prefix=out/.");
        }
      }
    },
    emit: {
      sam(c, ctx) {
        const b = ctx.resource(c.from);
        const fn = ctx.resource(c.to);
        const events = s3Words(c);
        const prefix = c.options['prefix'] as string | undefined;
        const suffix = c.options['suffix'] as string | undefined;
        if (c.options['via'] === 'eventbridge') {
          const { types, narrowed } = s3EventMatch(events);
          const detail: Record<string, unknown> = { bucket: { name: [ctx.ref(b)] }, ...narrowed };
          if (prefix && suffix) detail['object'] = { key: [{ wildcard: `${prefix}*${suffix}` }] };
          else if (prefix) detail['object'] = { key: [{ prefix }] };
          else if (suffix) detail['object'] = { key: [{ suffix }] };
          setEvent(ctx, fn, eventKey(ctx, c, `${b.logicalId}Bucket`), { Type: 'EventBridgeRule', Properties: { Pattern: { source: ['aws.s3'], 'detail-type': types, detail } } });
          return;
        }
        if (externalOf(b) !== undefined) return; // Reported above.
        const props: Record<string, unknown> = { Bucket: { Ref: b.logicalId }, Events: events };
        const filterRules = [...(prefix ? [{ Name: 'prefix', Value: prefix }] : []), ...(suffix ? [{ Name: 'suffix', Value: suffix }] : [])];
        if (filterRules.length > 0) props['Filter'] = { S3Key: { Rules: filterRules } };
        setEvent(ctx, fn, eventKey(ctx, c, `${b.logicalId}Bucket`), { Type: 'S3', Properties: props });
      },
    },
  }),
  defineConnection({
    from: TABLE, to: FUNCTION, intent: 'stream', since: '0.1',
    verbs: { stream: { intent: 'stream', doc: 'Receive changes from the table stream.' } },
    options: {
      batch: { type: 'number', integer: true, min: 1, max: 10000, default: 10, doc: 'Records per invocation.' },
      window: { type: 'duration', min: 0, max: 300, doc: 'Longest wait to fill a batch.' },
      start: { type: 'string', enum: ['TRIM_HORIZON', 'LATEST'], default: 'TRIM_HORIZON', doc: 'Where to start reading.' },
      retries: { type: 'number', integer: true, min: 0, max: 10000, doc: 'Attempts before a batch is given up.' },
      dlq: { type: 'string', doc: 'Name of a queue that receives details of failed batches.' },
      partial: { type: 'boolean', doc: 'The function reports which records failed.' },
    },
    defaultDoc: 'Stream', creates: 'Stream and trigger with failure handling',
    resolve(c, ctx) {
      const t = ctx.resource(c.from);
      if (externalOf(t) !== undefined) {
        problem(ctx, 'AVZ352', `Table '${t.label}' already exists (external=), so its stream can't be read from the diagram.`, [c], 'Add the trigger to the function in the template, with the ARN of the stream; aws-viz keeps it. Or let aws-viz create the table.');
        return;
      }
      // Lambda writes details of failed batches with the function's own role.
      const dlq = namedQueue(ctx, c, c.options['dlq']);
      if (dlq) grant(c, ctx.resource(c.to), dlq, ['sqs:SendMessage'], [ctx.arnSub(dlq)]);
    },
    emit: {
      sam(c, ctx) {
        const t = ctx.resource(c.from);
        if (externalOf(t) !== undefined) return; // Reported above.
        const props: Record<string, unknown> = { Stream: { 'Fn::GetAtt': [t.logicalId, 'StreamArn'] }, BatchSize: c.options['batch'], StartingPosition: c.options['start'], BisectBatchOnFunctionError: true };
        if (typeof c.options['window'] === 'number') props['MaximumBatchingWindowInSeconds'] = c.options['window'];
        if (typeof c.options['retries'] === 'number') props['MaximumRetryAttempts'] = c.options['retries'];
        if (c.options['partial'] === true) props['FunctionResponseTypes'] = ['ReportBatchItemFailures'];
        const dlq = typeof c.options['dlq'] === 'string' ? ctx.byName(c.options['dlq'], QUEUE) : undefined;
        if (dlq) props['DestinationConfig'] = { OnFailure: { Destination: ctx.arn(dlq) } };
        setEvent(ctx, ctx.resource(c.to), eventKey(ctx, c, `${t.logicalId}Stream`), { Type: 'DynamoDB', Properties: props });
      },
    },
  }),
  defineConnection({
    from: QUEUE, to: FUNCTION, intent: 'consume', since: '0.1',
    verbs: { consume: { intent: 'consume', doc: 'Receive messages.' } },
    options: {
      batch: { type: 'number', integer: true, min: 1, max: 10000, default: 10, doc: 'Messages per invocation.' },
      window: { type: 'duration', min: 0, max: 300, doc: 'Longest wait to fill a batch. For a batch over 10 it is at least one second, which is then the default. Not for a FIFO queue, whose batch is at most 10.' },
      partial: { type: 'boolean', doc: 'The function reports which messages failed.' },
      concurrency: { type: 'number', integer: true, min: 2, max: 1000, doc: 'Most functions running at once for this queue.' },
    },
    defaultDoc: 'Batch of 10', creates: 'Trigger; checks visibility timeout against function timeout',
    resolve(c, ctx) {
      const q = ctx.resource(c.from);
      const where = `The arrow from '${q.label}' to '${ctx.resource(c.to).label}'`;
      const batch = Number(c.options['batch']);
      const window = c.options['window'];
      if (isFifo(q)) {
        // Longer ones need provisioned mode, which aws-viz does not write.
        if (batch > 10) ctx.diag('AVZ364', `${where} has batch=${batch}, but Lambda takes at most 10 messages at a time from a FIFO queue.`, [c], 'Set batch to 10 or less.');
        if (typeof window === 'number' && window > 0) ctx.diag('AVZ364', `${where} has a window, which Lambda does not allow for a FIFO queue.`, [c], 'Remove window from the arrow.');
      } else if (batch > 10 && window === undefined) c.options['window'] = 1;
      else if (batch > 10 && Number(window) < 1) ctx.diag('AVZ364', `${where} has batch=${batch} and window=0, but Lambda needs a window of at least one second for more than 10 messages.`, [c], 'Set window to 1 or more, or batch to 10 or less.');
    },
    emit: {
      sam(c, ctx) {
        const q = ctx.resource(c.from);
        const props: Record<string, unknown> = { Queue: ctx.arn(q), BatchSize: c.options['batch'] };
        if (typeof c.options['window'] === 'number') props['MaximumBatchingWindowInSeconds'] = c.options['window'];
        if (c.options['partial'] === true) props['FunctionResponseTypes'] = ['ReportBatchItemFailures'];
        if (typeof c.options['concurrency'] === 'number') props['ScalingConfig'] = { MaximumConcurrency: c.options['concurrency'] };
        setEvent(ctx, ctx.resource(c.to), eventKey(ctx, c, `${q.logicalId}Queue`), { Type: 'SQS', Properties: props });
      },
    },
  }),
  defineConnection({
    from: TOPIC, to: FUNCTION, intent: 'subscribe', options: {}, filters: 'sns-filter', since: '0.1',
    verbs: { subscribe: { intent: 'subscribe', doc: 'Receive messages.' } },
    defaultDoc: 'All messages', creates: 'Subscription',
    emit: {
      sam(c, ctx) {
        if (!isPrimary(c, ctx)) return;
        const t = ctx.resource(c.from);
        const props: Record<string, unknown> = { Topic: ctx.arn(t) };
        const filter = combineFilters(siblingsOf(c, ctx)) ?? c.filters;
        if (Object.keys(filter).length > 0) props['FilterPolicy'] = filter;
        setEvent(ctx, ctx.resource(c.to), c.eventName ?? `${t.logicalId}Topic`, { Type: 'SNS', Properties: props });
      },
    },
  }),
  defineConnection({
    from: TOPIC, to: QUEUE, intent: 'subscribe', filters: 'sns-filter', since: '0.1',
    verbs: { subscribe: { intent: 'subscribe', doc: 'Receive messages.' } },
    options: { raw: { type: 'boolean', doc: 'Deliver the message body without the SNS envelope.' } },
    defaultDoc: 'All messages', creates: 'Subscription and queue policy',
    resolve(c, ctx) {
      const q = ctx.resource(c.to);
      if (externalOf(q) === undefined) return;
      problem(ctx, 'AVZ353', `'${q.label}' already exists (external=), so aws-viz can't add the policy that lets sns.amazonaws.com deliver to it.`, [c], `Add a statement to its policy that allows sqs:SendMessage for the service sns.amazonaws.com, with the ARN of the topic '${ctx.resource(c.from).label}' as aws:SourceArn.`);
    },
    emit: {
      sam(c, ctx) {
        if (!isPrimary(c, ctx)) return;
        const t = ctx.resource(c.from);
        const q = ctx.resource(c.to);
        const props: Record<string, unknown> = { TopicArn: ctx.arn(t), Protocol: 'sqs', Endpoint: ctx.arn(q) };
        const filter = combineFilters(siblingsOf(c, ctx)) ?? c.filters;
        if (Object.keys(filter).length > 0) props['FilterPolicy'] = filter;
        if (siblingsOf(c, ctx).some((x) => x.options['raw'] === true)) props['RawMessageDelivery'] = true;
        ctx.t.resource(q.id, `${t.logicalId}To${q.logicalId}Subscription`, { Type: 'AWS::SNS::Subscription', Properties: props });
      },
    },
  }),
  defineConnection({
    from: BUS, to: FUNCTION, intent: 'subscribe', filters: 'event-pattern', since: '0.1',
    options: {
      retries: { type: 'number', integer: true, min: 0, max: 185, doc: 'Delivery attempts after the first.' },
      dlq: { type: 'string', doc: 'Name of a queue that receives events that could not be delivered.' },
    },
    defaultDoc: 'Error if there is no filter', creates: 'Rule and target',
    resolve(c, ctx) {
      namedQueue(ctx, c, c.options['dlq']);
      if (Object.keys(c.filters).length === 0) {
        ctx.diag('AVZ305', `The rule from '${ctx.resource(c.from).label}' to '${ctx.resource(c.to).label}' has no filter, so it would match nothing.`, [c], "Label the arrow with what to match, for example 'source=orders; detail-type=OrderPlaced'.");
      }
    },
    emit: {
      sam(c, ctx) {
        const b = ctx.resource(c.from);
        const props: Record<string, unknown> = { Pattern: eventPattern(c.filters) };
        if (b.settings['external'] !== 'default') props['EventBusName'] = ctx.ref(b);
        if (typeof c.options['retries'] === 'number') props['RetryPolicy'] = { MaximumRetryAttempts: c.options['retries'] };
        const dlq = typeof c.options['dlq'] === 'string' ? ctx.byName(c.options['dlq'], QUEUE) : undefined;
        if (dlq) props['DeadLetterConfig'] = { Arn: ctx.arn(dlq) };
        setEvent(ctx, ctx.resource(c.to), eventKey(ctx, c, `${b.logicalId}Rule`), { Type: 'EventBridgeRule', Properties: props });
      },
    },
  }),
  defineConnection({
    from: SCHEDULE, to: FUNCTION, intent: 'schedule', options: {}, since: '0.1',
    defaultDoc: '`rate(1 day)` parameter, with a warning', creates: 'Schedule',
    emit: {
      sam(c, ctx) {
        const s = ctx.resource(c.from);
        const fn = ctx.resource(c.to);
        const expression = s.settings['expression'];
        const key = c.eventName ?? `${s.logicalId}TimerRule`;
        if (typeof expression !== 'string') {
          ctx.t.merge(['Parameters', `${s.logicalId}Expression`], { Type: 'String', Default: 'rate(1 day)' });
          setEvent(ctx, fn, key, { Type: 'Schedule', Properties: { Schedule: { Ref: `${s.logicalId}Expression` } } });
        } else if (usesScheduler(s)) {
          const timezone = s.settings['timezone'];
          setEvent(ctx, fn, key, { Type: 'ScheduleV2', // SAM would name the schedule after the function and the event only, the same in every environment.
            Properties: { ScheduleExpression: expression, OmitName: true, ...(typeof timezone === 'string' ? { ScheduleExpressionTimezone: timezone } : {}) } });
        } else {
          setEvent(ctx, fn, key, { Type: 'Schedule', Properties: { Schedule: expression } });
        }
      },
    },
  }),
];

export const serverlessKinds: KindDefinition[] = [lambdaFunction, table, bucket, queue, topic, bus, schedule, endpoint, client];

/** The nine kinds aws-viz has always had, and the arrows between them. */
export const serverless: Plugin = { name: 'aws-serverless', kinds: serverlessKinds, rules };

export type { EmitContext };
