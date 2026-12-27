/**
 * The CDK output: a TypeScript CDK app whose synthesised template matches the SAM output of the same
 * diagram, resource for resource and permission for permission.
 *
 * aws-viz owns `lib/generated/stack.ts` and rewrites it on every run. Your code goes in the class that
 * extends it (`lib/app-stack.ts`), so nothing is ever merged.
 *
 * Every construct keeps the logical ID the SAM output uses, including the helper resources the SAM
 * transform names itself (roles, permissions, triggers), so that moving a deployed stack from SAM to
 * CDK replaces nothing that holds data. `checkSwitch` in `switch.ts` verifies that for two templates.
 */
import type { Config } from '../../config.js';
import { Diagnostics } from '../../diagnostics.js';
import type { Catalog } from '../../kinds/registry.js';
import { AppModel } from '../../model.js';
import { toCamelCase } from '../../names.js';
import { isPlainObject } from '../../util.js';
import { CDK_DEPENDENCIES, CDK_DEV_DEPENDENCIES } from '../versions.js';
import {
  Blueprint, buildBlueprint, cfnToSub, KeySpec, parseSub, RuleSpec, StatementSpec, Sub, SubRef, Unsupported,
} from './blueprint.js';
import { commentText, Raw, raw, ts, tsString, tsTemplateText } from './code.js';

export { checkSwitch } from './switch.js';
export type { SwitchReport, SwitchResource } from './switch.js';
export type { Unsupported } from './blueprint.js';

export interface CdkOutput {
  /** Rewritten on every run; marked "do not edit". */
  generated: Record<string, string>;
  /** Created once and then yours. */
  scaffolds: Record<string, string>;
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
  /** package.json scripts, added when missing. */
  scripts: Record<string, string>;
  /** Everything in the diagram this output can't express, with the reason. Each also gets a diagnostic. */
  unsupported: Unsupported[];
}

export interface CdkOptions {
  /**
   * How HTTP routes are written.
   *
   * 'routes' (the default): an `HttpApi` with one route and one Lambda integration per endpoint.
   *
   * 'openapi': the API is described by an OpenAPI document, as the SAM transform does. Use it for a
   * stack that was deployed with SAM: CloudFormation then updates the API in place and its address
   * stays the same. With 'routes' the API is created again, under a new address.
   */
  httpApi?: 'routes' | 'openapi';
}

export const CDK_GENERATED_STACK = 'lib/generated/stack.ts';
export const CDK_STACK = 'lib/app-stack.ts';
export const CDK_APP = 'bin/app.ts';
export const CDK_JSON = 'cdk.json';
export const CDK_TSCONFIG = 'tsconfig.cdk.json';

const HEADER = '// Rewritten by aws-viz on every run. Do not edit: your additions belong in lib/app-stack.ts.\n';

/** Members of `cdk.Stack` (and of every class), which a resource property must not hide. */
const RESERVED = new Set([
  'account', 'addDependency', 'addMetadata', 'addStackTag', 'addTransform', 'artifactId', 'availabilityZones', 'bundlingRequired',
  'constructor', 'dependencies', 'environment', 'environmentName', 'exportStringListValue', 'exportValue', 'formatArn', 'getLogicalId',
  'httpApi', 'nested', 'nestedStackParent', 'nestedStackResource', 'node', 'notificationArns', 'parseArn', 'partition', 'region',
  'regionalFact', 'removeStackTag', 'renameLogicalId', 'reportMissingContextKey', 'resolve', 'splitArn', 'stackId', 'stackName',
  'synthesizer', 'tags', 'templateFile', 'templateOptions', 'terminationProtection', 'toJsonString', 'toString', 'toYamlString',
  'urlSuffix', 'with',
]);
const KEYWORDS = new Set([
  'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete', 'do', 'else', 'enum', 'export', 'extends',
  'false', 'finally', 'for', 'function', 'if', 'import', 'in', 'instanceof', 'new', 'null', 'return', 'super', 'switch', 'this', 'throw',
  'true', 'try', 'typeof', 'var', 'void', 'while', 'with', 'yield', 'let', 'static', 'implements', 'interface', 'package', 'private',
  'protected', 'public', 'await', 'async', 'props', 'scope', 'id', 'path', 'cdk',
]);

type Known = { expr: string; type: 'table' | 'bucket' | 'queue' | 'topic' | 'bus' | 'function' | 'api' | 'role' | 'parameter' | 'value' };

const ATTRIBUTES: Record<Known['type'], Record<string, string>> = {
  table: { '': '.tableName', Arn: '.tableArn', StreamArn: '.tableStreamArn!' },
  bucket: { '': '.bucketName', Arn: '.bucketArn' },
  queue: { '': '.queueUrl', Arn: '.queueArn', QueueName: '.queueName', QueueUrl: '.queueUrl' },
  topic: { '': '.topicArn', TopicArn: '.topicArn', TopicName: '.topicName' },
  bus: { '': '.eventBusName', Arn: '.eventBusArn', Name: '.eventBusName' },
  function: { '': '.functionName', Arn: '.functionArn' },
  api: { '': '.apiId', ApiId: '.apiId', ApiEndpoint: '.apiEndpoint' },
  role: { '': '.roleName', Arn: '.roleArn' },
  parameter: { '': '.valueAsString' },
  value: { '': '' },
};

const PSEUDO: Record<string, string> = {
  'AWS::Partition': 'cdk.Aws.PARTITION',
  'AWS::Region': 'cdk.Aws.REGION',
  'AWS::AccountId': 'cdk.Aws.ACCOUNT_ID',
  'AWS::URLSuffix': 'cdk.Aws.URL_SUFFIX',
  'AWS::StackName': 'cdk.Aws.STACK_NAME',
  'AWS::StackId': 'cdk.Aws.STACK_ID',
  'AWS::NoValue': 'cdk.Aws.NO_VALUE',
};

const ATTRIBUTE_TYPES: Record<string, string> = { S: 'STRING', N: 'NUMBER', B: 'BINARY' };
const HTTP_METHODS = new Set(['GET', 'HEAD', 'OPTIONS', 'PATCH', 'POST', 'PUT', 'DELETE', 'ANY']);
const EVENT_PATTERN_KEYS: Record<string, string> = {
  'detail-type': 'detailType', source: 'source', account: 'account', region: 'region', resources: 'resources', detail: 'detail', id: 'id', version: 'version', time: 'time',
};

class Writer {
  private readonly taken = new Set<string>();
  readonly known = new Map<string, Known>();
  readonly fields: string[] = [];
  readonly body: string[] = [];
  readonly modules = new Set<string>();

  constructor(private readonly literals: Record<string, string>) {}

  /** A property of the stack for a logical ID. */
  field(logicalId: string, type: string, known?: Known['type'], doc?: string, wanted?: string): string {
    let name = (wanted ?? toCamelCase(logicalId)).replace(/[^A-Za-z0-9_$]/g, '');
    if (name === '' || /^[0-9]/.test(name)) name = `r${name}`;
    if (RESERVED.has(name) || KEYWORDS.has(name)) name = `${name}Resource`;
    for (let i = 2, base = name; this.taken.has(name); i++) name = `${base}${i}`;
    this.taken.add(name);
    this.use(type);
    if (doc) this.fields.push(`  /** ${commentText(doc)} */`);
    this.fields.push(`  public readonly ${name}: ${type};`);
    if (known) this.known.set(logicalId, { expr: `this.${name}`, type: known });
    return `this.${name}`;
  }

  /** A local constant of the constructor. */
  local(logicalId: string): string {
    let name = toCamelCase(logicalId).replace(/[^A-Za-z0-9_$]/g, '');
    if (name === '' || /^[0-9]/.test(name)) name = `r${name}`;
    if (RESERVED.has(name) || KEYWORDS.has(name)) name = `${name}Resource`;
    for (let i = 2, base = name; this.taken.has(name); i++) name = `${base}${i}`;
    this.taken.add(name);
    return name;
  }

  /** Records which CDK module an expression such as `sqs.Queue` needs. */
  use(code: string): void {
    for (const m of code.matchAll(/\b([a-z][a-z0-9]*)\.[A-Za-z]/g)) this.modules.add(m[1]);
  }

  add(code: string): void {
    this.use(code);
    this.body.push(code);
  }

  section(title: string): void {
    this.body.push('', `    // ---- ${title} ${'-'.repeat(Math.max(3, 88 - title.length))}`);
  }

  /** Translates a `Fn::Sub` string. Functions are read lazily where they do not exist yet. */
  sub(text: Sub, lazyFunctions = false): Raw {
    const parts = parseSub(text, this.literals).map((p): { text: string } | { code: string } => {
      if ('text' in p) return p;
      if (p.attribute === undefined && PSEUDO[p.ref]) return { code: PSEUDO[p.ref] };
      const known = this.known.get(p.ref);
      const suffix = known ? ATTRIBUTES[known.type][p.attribute ?? ''] : undefined;
      if (known && suffix !== undefined) {
        const code = `${known.expr}${suffix}`;
        return { code: known.type === 'function' && lazyFunctions ? `cdk.Lazy.string({ produce: () => ${code} })` : code };
      }
      // A resource this file does not hold as a construct: refer to it by its logical ID, as the template does.
      return { code: p.attribute === undefined ? `cdk.Fn.ref(${tsString(p.ref)})` : `cdk.Fn.getAtt(${tsString(p.ref)}, ${tsString(p.attribute)}).toString()` };
    });
    if (parts.length === 0) return raw("''");
    if (parts.length === 1) return raw('text' in parts[0] ? tsString(parts[0].text) : parts[0].code);
    return raw('`' + parts.map((p) => ('text' in p ? tsTemplateText(p.text) : `\${${p.code}}`)).join('') + '`');
  }

  /** The construct a `Fn::Sub` string points at, when it is exactly one reference to a known construct. */
  construct(text: Sub, type: Known['type']): string | undefined {
    const parts = parseSub(text);
    if (parts.length !== 1 || !('ref' in parts[0])) return undefined;
    const known = this.known.get(parts[0].ref);
    return known && known.type === type ? known.expr : undefined;
  }

  mentionsFunction(text: Sub): boolean {
    return parseSub(text).some((p) => 'ref' in p && this.known.get(p.ref)?.type === 'function');
  }

  /** Plain data in which `SubRef` values become expressions. */
  data(value: unknown): unknown {
    if (value instanceof SubRef) return this.sub(value.text);
    if (Array.isArray(value)) return value.map((v) => this.data(v));
    if (typeof value === 'object' && value !== null && !(value instanceof Raw)) {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, this.data(v)]));
    }
    return value;
  }
}

const I = '    ';
const keep = (expr: string, logicalId: string) => `${I}keepLogicalId(${expr}, ${tsString(logicalId)});`;
const seconds = (n: number) => raw(`cdk.Duration.seconds(${n})`);
const attribute = (k: KeySpec) => ({ name: k.name, type: raw(`dynamodb.AttributeType.${ATTRIBUTE_TYPES[k.type] ?? 'STRING'}`) });

function statement(w: Writer, s: StatementSpec, lazyFunctions: boolean): Raw {
  return raw(`new iam.PolicyStatement(${ts({ actions: s.actions, resources: s.resources.map((r) => w.sub(r, lazyFunctions)), conditions: s.conditions }, `${I}    `)})`);
}

function tags(w: Writer, expr: string, values: Record<string, string>): void {
  for (const [k, v] of Object.entries(values)) w.add(`${I}cdk.Tags.of(${expr}).add(${tsString(k)}, ${tsString(v)});`);
}

function eventPatternCode(w: Writer, pattern: Record<string, unknown>): { code: string; cast: boolean } {
  const out: Record<string, unknown> = {};
  let cast = false;
  for (const [k, v] of Object.entries(pattern)) {
    if (!(k in EVENT_PATTERN_KEYS)) cast = true;
    out[EVENT_PATTERN_KEYS[k] ?? k] = w.data(v);
  }
  return { code: ts(out, `${I}  `), cast };
}

function writeStack(bp: Blueprint, options: CdkOptions): string {
  const openApi = options.httpApi === 'openapi';
  const w = new Writer(bp.literals);
  w.known.set('EnvironmentName', { expr: 'this.environmentName', type: 'value' });
  const up = '../../';

  // ---- parameters -------------------------------------------------------------------------------
  if (bp.parameters.length > 0) w.section('Parameters, as in the SAM output');
  for (const p of bp.parameters) {
    const field = w.field(`${p.name}Parameter`, 'cdk.CfnParameter');
    w.known.set(p.name, { expr: field, type: 'parameter' });
    w.add(`${I}${field} = new cdk.CfnParameter(this, ${tsString(p.name)}, ${ts({ type: 'String', description: p.description, default: p.default }, I)});`);
  }

  // ---- data -------------------------------------------------------------------------------------
  if (bp.tables.length > 0) w.section('Tables');
  for (const t of bp.tables) {
    const field = w.field(t.id, 'dynamodb.Table', 'table', `'${t.resource.label}'`);
    w.add(
      `${I}${field} = new dynamodb.Table(this, ${tsString(t.id)}, ${ts(
        {
          partitionKey: attribute(t.hashKey),
          sortKey: t.rangeKey ? attribute(t.rangeKey) : undefined,
          billingMode: raw(`dynamodb.BillingMode.${t.provisioned ? 'PROVISIONED' : 'PAY_PER_REQUEST'}`),
          readCapacity: t.provisioned?.read,
          writeCapacity: t.provisioned?.write,
          encryption: raw('dynamodb.TableEncryption.AWS_MANAGED'),
          timeToLiveAttribute: t.ttl,
          pointInTimeRecoverySpecification: t.pitr ? { pointInTimeRecoveryEnabled: true } : undefined,
          stream: t.streamView ? raw(`dynamodb.StreamViewType.${t.streamView}`) : undefined,
          removalPolicy: raw('cdk.RemovalPolicy.RETAIN'),
        },
        I,
      )});`,
    );
    for (const index of t.indexes) {
      w.add(
        `${I}${field}.addGlobalSecondaryIndex(${ts(
          {
            indexName: index.name,
            partitionKey: attribute(index.hashKey),
            sortKey: index.rangeKey ? attribute(index.rangeKey) : undefined,
            projectionType: raw('dynamodb.ProjectionType.ALL'),
            readCapacity: t.provisioned?.read,
            writeCapacity: t.provisioned?.write,
          },
          I,
        )});`,
      );
    }
    // CDK leaves the billing mode out when capacity is given; the SAM output writes it.
    if (t.provisioned) w.add(`${I}(${field}.node.defaultChild as dynamodb.CfnTable).billingMode = 'PROVISIONED';`);
    w.add(keep(field, t.id));
    tags(w, field, t.tags);
  }

  if (bp.buckets.length > 0) w.section('Buckets');
  for (const b of bp.buckets) {
    const field = w.field(b.id, 's3.Bucket', 'bucket', `'${b.resource.label}'`);
    w.add(
      `${I}${field} = new s3.Bucket(this, ${tsString(b.id)}, ${ts(
        {
          versioned: b.versioning ? true : undefined,
          lifecycleRules: b.expireDays !== undefined ? [{ id: 'Expire', enabled: true, expiration: raw(`cdk.Duration.days(${b.expireDays})`) }] : undefined,
          blockPublicAccess: b.blockPublic ? raw('s3.BlockPublicAccess.BLOCK_ALL') : undefined,
          cors: b.cors ? [{ allowedHeaders: ['*'], allowedMethods: [raw('s3.HttpMethods.PUT')], allowedOrigins: [w.sub('${AllowedDomain}')] }] : undefined,
          removalPolicy: raw('cdk.RemovalPolicy.RETAIN'),
        },
        I,
      )});`,
    );
    w.add(keep(field, b.id));
    tags(w, field, b.tags);
  }

  if (bp.topics.length > 0) w.section('Topics');
  for (const t of bp.topics) {
    const field = w.field(t.id, 'sns.Topic', 'topic', `'${t.resource.label}'`);
    w.add(`${I}${field} = new sns.Topic(this, ${tsString(t.id)}${t.fifo ? ', { fifo: true, contentBasedDeduplication: true }' : ''});`);
    // CDK names a FIFO topic itself; the SAM output leaves the name to CloudFormation, and a new name would replace the topic.
    if (t.fifo) w.add(`${I}(${field}.node.defaultChild as sns.CfnTopic).addPropertyDeletionOverride('TopicName');`);
    w.add(keep(field, t.id));
    tags(w, field, t.tags);
  }

  if (bp.buses.length > 0) w.section('Event buses');
  for (const b of bp.buses) {
    const field = w.field(b.id, 'events.EventBus', 'bus', `'${b.resource.label}'`);
    w.add(`${I}${field} = new events.EventBus(this, ${tsString(b.id)}, { eventBusName: ${w.sub(b.name).code} });`);
    w.add(keep(field, b.id));
  }

  if (bp.queues.length > 0) w.section('Queues');
  // A queue that is another queue's dead-letter queue comes first.
  const queues = [...bp.queues];
  const ordered: typeof queues = [];
  while (queues.length > 0) {
    const at = queues.findIndex((q) => !q.redrive?.targetId || q.redrive.targetId === q.ownDlq?.id || !queues.some((x) => x !== q && x.id === q.redrive?.targetId));
    ordered.push(...queues.splice(at < 0 ? 0 : at, 1));
  }
  for (const q of ordered) {
    if (q.ownDlq) {
      const dlq = w.field(q.ownDlq.id, 'sqs.Queue', 'queue', `Messages '${q.resource.label}' could not deliver`);
      w.add(`${I}${dlq} = new sqs.Queue(this, ${tsString(q.ownDlq.id)}, ${ts({ retentionPeriod: seconds(q.ownDlq.retention), fifo: q.ownDlq.fifo ? true : undefined }, I)});`);
      w.add(keep(dlq, q.ownDlq.id));
    }
    const field = w.field(q.id, 'sqs.Queue', 'queue', `'${q.resource.label}'`);
    let target: Raw | undefined;
    if (q.redrive) {
      const construct = w.construct(q.redrive.targetArn, 'queue');
      target = raw(construct ?? `sqs.Queue.fromQueueArn(this, ${tsString(`${q.id}DeadLetterTarget`)}, ${w.sub(q.redrive.targetArn).code})`);
    }
    const props = {
      fifo: q.fifo ? true : undefined,
      contentBasedDeduplication: q.fifo ? true : undefined,
      visibilityTimeout: q.visibility !== undefined ? seconds(q.visibility) : undefined,
      retentionPeriod: q.retention !== undefined ? seconds(q.retention) : undefined,
      deadLetterQueue: q.redrive && target ? { queue: target, maxReceiveCount: q.redrive.maxReceives } : undefined,
    };
    const hasProps = Object.values(props).some((v) => v !== undefined);
    w.add(`${I}${field} = new sqs.Queue(this, ${tsString(q.id)}${hasProps ? `, ${ts(props, I)}` : ''});`);
    w.add(keep(field, q.id));
    tags(w, field, q.tags);
  }

  // ---- APIs (before roles, which refer to them) ---------------------------------------------------
  if (bp.httpApi || bp.webSockets.length > 0) w.section('APIs');
  if (bp.httpApi) {
    w.fields.push('  /** The HTTP API all HTTP routes of the diagram belong to. */', '  public readonly httpApi: apigwv2.HttpApi;');
    w.known.set(bp.httpApi.id, { expr: 'this.httpApi', type: 'api' });
    const cors = bp.httpApi.cors
      ? { corsPreflight: { allowHeaders: ['*'], allowMethods: ['GET', 'POST', 'DELETE', 'PUT', 'PATCH'].map((m) => raw(`apigwv2.CorsHttpMethod.${m}`)), allowOrigins: [w.sub('${AllowedDomain}')] } }
      : {};
    w.add(`${I}this.httpApi = new apigwv2.HttpApi(this, ${tsString(bp.httpApi.id)}, ${ts(openApi ? {} : cors, I)});`);
    w.add(keep('this.httpApi', bp.httpApi.id));
    w.add(keep('this.httpApi.defaultStage!', bp.httpApi.stageId));
  }
  for (const api of bp.webSockets) {
    const field = w.field(api.id, 'apigwv2.WebSocketApi', 'api', `'${api.resource.label}'`);
    w.add(`${I}${field} = new apigwv2.WebSocketApi(this, ${tsString(api.id)}, ${ts({ apiName: w.sub(api.name), routeSelectionExpression: '$request.body.action' }, I)});`);
    w.add(keep(field, api.id));
  }

  // ---- roles and functions ----------------------------------------------------------------------
  if (bp.functions.length > 0) w.section('Functions. Each role holds exactly the permissions the arrows of the diagram give');
  const later: Array<{ field: string; name: string; value: Sub }> = [];
  // Declared first: a role may name a function that is built after it.
  for (const f of bp.functions) w.field(f.roleId, 'iam.Role', 'role', `What '${f.resource.label}' may do`);
  for (const f of bp.functions) w.field(f.id, 'entry' in f.code ? 'nodejs.NodejsFunction' : 'lambda.Function', 'function', `'${f.resource.label}'`);
  for (const f of bp.functions) {
    const role = w.known.get(f.roleId)!.expr;
    w.add(
      `${I}${role} = new iam.Role(this, ${tsString(f.roleId)}, ${ts(
        {
          assumedBy: raw("new iam.ServicePrincipal('lambda.amazonaws.com')"),
          managedPolicies: f.managedPolicies.map((p) => raw(`iam.ManagedPolicy.fromAwsManagedPolicyName(${tsString(p)})`)),
          inlinePolicies:
            f.policies.length > 0
              ? Object.fromEntries(f.policies.map((p) => [p.name, raw(`new iam.PolicyDocument({ statements: [${statement(w, p.statement, true).code}] })`)]))
              : undefined,
        },
        I,
      )});`,
    );
    w.add(keep(role, f.roleId));
    tags(w, role, f.tags);
  }
  for (const f of bp.functions) {
    const field = w.known.get(f.id)!.expr;
    const role = w.known.get(f.roleId)!.expr;
    const environment: Record<string, unknown> = {};
    for (const e of f.env) {
      if (isFunctionReference(bp, e.value)) later.push({ field, name: e.name, value: e.value });
      else environment[e.name] = w.sub(e.value);
    }
    const common = {
      runtime: raw(`new lambda.Runtime(${tsString(f.runtime)}, lambda.RuntimeFamily.${f.runtimeFamily})`),
      architecture: f.architecture ? raw(`lambda.Architecture.${f.architecture === 'arm64' ? 'ARM_64' : 'X86_64'}`) : undefined,
      memorySize: f.memory,
      timeout: seconds(f.timeout),
      reservedConcurrentExecutions: f.concurrency,
      description: f.description,
      role: raw(role),
      environment,
    };
    if ('entry' in f.code) {
      w.add(
        `${I}${field} = new nodejs.NodejsFunction(this, ${tsString(f.id)}, ${ts(
          {
            entry: raw(`path.join(__dirname, ${tsString(up + f.code.entry)})`),
            handler: f.code.export,
            ...common,
            // The same build as the SAM output: esbuild, not minified, with source maps.
            bundling: { minify: false, sourceMap: true, target: 'es2022' },
            awsSdkConnectionReuse: false,
          },
          I,
        )});`,
      );
    } else {
      const folder = `path.join(__dirname, ${tsString(up + f.code.folder)})`;
      // Python packages listed in requirements.txt have to be installed; a folder is otherwise uploaded as it is.
      const code = f.runtimeFamily === 'PYTHON' ? `pythonCode(${folder}, ${tsString(f.runtime)}, ${tsString(f.architecture ?? 'x86_64')})` : `lambda.Code.fromAsset(${folder})`;
      w.add(`${I}${field} = new lambda.Function(this, ${tsString(f.id)}, ${ts({ code: raw(code), handler: f.code.handler, ...common }, I)});`);
    }
    w.add(keep(field, f.id));
    if (f.tracing || f.layers.length > 0) {
      const cfn = w.local(`${f.id}Resource`);
      w.add(`${I}const ${cfn} = ${field}.node.defaultChild as lambda.CfnFunction;`);
      if (f.tracing) w.add(`${I}${cfn}.tracingConfig = { mode: 'Active' };`);
      if (f.layers.length > 0) w.add(`${I}${cfn}.layers = ${ts(f.layers.map((l) => w.sub(l)), I)};`);
    }
    tags(w, field, f.tags);
  }
  // Environment variables that name another function are set once every function exists.
  for (const e of later) w.add(`${I}${e.field}.addEnvironment(${tsString(e.name)}, ${w.sub(e.value).code});`);

  // ---- other services ---------------------------------------------------------------------------
  const others = Object.entries(bp.cloudFormation);
  if (others.length > 0) w.section('Other services, as the CloudFormation resources they are');
  for (const [id, { Type, Properties, ...rest }] of others) {
    const label = bp.services.find((s) => s.resource.logicalId === id)?.resource.label;
    const field = w.field(id, 'cdk.CfnResource', undefined, label === undefined ? undefined : `'${label}'`);
    w.add(`${I}${field} = new cdk.CfnResource(this, ${tsString(id)}, ${ts({ type: String(Type), properties: cfnValue(w, Properties) }, I)});`);
    // DependsOn, DeletionPolicy and the like.
    for (const [key, value] of Object.entries(rest)) w.add(`${I}${field}.addOverride(${tsString(key)}, ${ts(cfnValue(w, value), I)});`);
    w.add(keep(field, id));
  }

  // ---- HTTP routes ------------------------------------------------------------------------------
  if (bp.httpApi && bp.httpApi.routes.length > 0) w.section('HTTP routes');
  if (bp.httpApi && openApi) {
    // The routes are part of an OpenAPI document, which is how the SAM transform describes an HTTP API.
    // The API is then the same resource as before, and keeps its address.
    const paths: Record<string, Record<string, unknown>> = {};
    for (const r of bp.httpApi.routes) {
      const fn = w.known.get(r.functionId)!.expr;
      const parameters = [...r.path.matchAll(/\{([^}]+)\}/g)].map((m) => ({ name: m[1], in: 'path', required: true }));
      (paths[r.path] ??= {})[r.method === 'ANY' ? 'x-amazon-apigateway-any-method' : r.method.toLowerCase()] = {
        'x-amazon-apigateway-integration': {
          httpMethod: 'POST',
          type: 'aws_proxy',
          uri: raw(`\`arn:\${cdk.Aws.PARTITION}:apigateway:\${cdk.Aws.REGION}:lambda:path/2015-03-31/functions/\${${fn}.functionArn}/invocations\``),
          payloadFormatVersion: '2.0',
        },
        // CDK leaves empty objects out, and an operation needs its responses.
        responses: { default: { description: 'Default response' } },
        parameters: parameters.length > 0 ? parameters : undefined,
      };
    }
    const body = {
      openapi: '3.0.1',
      info: { title: raw('cdk.Aws.STACK_NAME'), version: '1.0' },
      paths,
      'x-amazon-apigateway-cors': bp.httpApi.cors
        ? { allowOrigins: [w.sub('${AllowedDomain}')], allowHeaders: ['*'], allowMethods: ['GET', 'POST', 'DELETE', 'PUT', 'PATCH'] }
        : undefined,
    };
    const cfn = w.local(`${bp.httpApi.id}Cfn`);
    w.add(`${I}const ${cfn} = this.httpApi.node.defaultChild as apigwv2.CfnApi;`);
    w.add(`${I}${cfn}.addPropertyDeletionOverride('ProtocolType');`);
    w.add(`${I}${cfn}.addPropertyDeletionOverride('Name');`);
    w.add(`${I}${cfn}.addPropertyOverride('Body', ${ts(body, I)});`);
    for (const r of bp.httpApi.routes) {
      const pattern = `/*/${r.method === 'ANY' ? '*' : r.method}${r.path.replace(/\{[^}]*\}/g, '*')}`;
      permission(w, r.permissionId, r.functionId, 'apigateway.amazonaws.com', {
        sourceArn: raw(`\`arn:\${cdk.Aws.PARTITION}:execute-api:\${cdk.Aws.REGION}:\${cdk.Aws.ACCOUNT_ID}:\${this.httpApi.apiId}${tsTemplateText(pattern)}\``),
      });
    }
  }
  for (const r of openApi ? [] : (bp.httpApi?.routes ?? [])) {
    const fn = w.known.get(r.functionId)!.expr;
    const field = w.field(r.id, 'apigwv2.HttpRoute', undefined, `'${r.resource.label}'`, routeProperty(r.method, r.path));
    const method = HTTP_METHODS.has(r.method) ? r.method : 'ANY';
    w.add(
      `${I}[${field}] = this.httpApi.addRoutes(${ts(
        { path: r.path, methods: [raw(`apigwv2.HttpMethod.${method}`)], integration: raw(`new integrations.HttpLambdaIntegration(${tsString(`${r.id}Integration`)}, ${fn})`) },
        I,
      )});`,
    );
    w.add(keep(field, `${r.id}Route`));
    w.add(`${I}keepChildLogicalId(${field}, 'AWS::ApiGatewayV2::Integration', ${tsString(`${r.id}Integration`)});`);
    w.add(`${I}keepChildLogicalId(${field}, 'AWS::Lambda::Permission', ${tsString(r.permissionId)});`);
  }

  // ---- WebSocket routes -------------------------------------------------------------------------
  if (bp.webSockets.length > 0) w.section('WebSocket routes and stages');
  for (const api of bp.webSockets) {
    const field = w.known.get(api.id)!.expr;
    const routes: string[] = [];
    for (const r of api.routes) {
      const route = w.local(r.routeId);
      routes.push(route);
      const fn = w.known.get(r.functionId)!.expr;
      w.add(`${I}const ${route} = ${field}.addRoute(${tsString(r.key)}, { integration: new integrations.WebSocketLambdaIntegration(${tsString(r.integrationId)}, ${fn}) });`);
      w.add(keep(route, r.routeId));
      w.add(`${I}keepChildLogicalId(${route}, 'AWS::ApiGatewayV2::Integration', ${tsString(r.integrationId)});`);
      w.add(`${I}keepChildLogicalId(${route}, 'AWS::Lambda::Permission', ${tsString(r.permissionId)});`);
    }
    // The name of the deployment changes when the routes change, so new routes go live.
    const deployment = w.local(`${api.id}Deployment`);
    w.add(`${I}const ${deployment} = new apigwv2.CfnDeployment(this, ${tsString(api.deploymentId)}, { apiId: ${field}.apiId });`);
    for (const route of routes) w.add(`${I}${deployment}.node.addDependency(${route});`);
    const stage = w.field(api.stageId, 'apigwv2.WebSocketStage', undefined, `The stage of '${api.resource.label}'`);
    w.add(`${I}${stage} = new apigwv2.WebSocketStage(this, ${tsString(api.stageId)}, { webSocketApi: ${field}, stageName: ${tsString(api.stageName)} });`);
    w.add(`${I}(${stage}.node.defaultChild as apigwv2.CfnStage).deploymentId = ${deployment}.ref;`);
    w.add(keep(stage, api.stageId));
  }

  // ---- triggers ---------------------------------------------------------------------------------
  if (bp.mappings.length > 0) w.section('Queue and stream triggers');
  for (const m of bp.mappings) {
    const fn = w.known.get(m.functionId)!.expr;
    const name = w.local(m.id);
    w.add(
      `${I}const ${name} = new lambda.EventSourceMapping(this, ${tsString(m.id)}, ${ts(
        {
          target: raw(fn),
          eventSourceArn: w.sub(m.sourceArn),
          batchSize: m.batchSize,
          maxBatchingWindow: m.window !== undefined ? seconds(m.window) : undefined,
          startingPosition: m.startingPosition ? raw(`lambda.StartingPosition.${m.startingPosition}`) : undefined,
          bisectBatchOnError: m.bisect ? true : undefined,
          retryAttempts: m.retries,
          reportBatchItemFailures: m.reportFailures ? true : undefined,
          maxConcurrency: m.maxConcurrency,
        },
        I,
      )});`,
    );
    if (m.onFailureArn) w.add(`${I}(${name}.node.defaultChild as lambda.CfnEventSourceMapping).destinationConfig = { onFailure: { destination: ${w.sub(m.onFailureArn).code} } };`);
    w.add(keep(name, m.id));
  }

  if (bp.subscriptions.length > 0) w.section('Subscriptions');
  for (const s of bp.subscriptions) {
    const topic = w.construct(s.topicArn, 'topic') ?? `sns.Topic.fromTopicArn(this, ${tsString(`${s.id}Topic`)}, ${w.sub(s.topicArn).code})`;
    const filterPolicy = s.filterPolicy
      ? Object.fromEntries(Object.keys(s.filterPolicy).sort().map((k) => [k, raw(`sns.SubscriptionFilter.stringFilter({ allowlist: ${ts(s.filterPolicy![k])} })`)]))
      : undefined;
    w.add(
      `${I}keepLogicalId(new sns.Subscription(this, ${tsString(s.id)}, ${ts(
        { topic: raw(topic), protocol: raw(`sns.SubscriptionProtocol.${s.protocol === 'lambda' ? 'LAMBDA' : 'SQS'}`), endpoint: w.sub(s.endpoint), filterPolicy, rawMessageDelivery: s.raw ? true : undefined },
        I,
      )}), ${tsString(s.id)});`,
    );
    if (s.permissionId && s.functionId) permission(w, s.permissionId, s.functionId, 'sns.amazonaws.com', { sourceArn: w.sub(s.topicArn) });
  }

  if (bp.rules.length > 0) w.section('Event rules and schedules');
  for (const r of bp.rules) writeRule(w, r);
  for (const s of bp.schedulers) {
    const fn = w.known.get(s.functionId)!.expr;
    const role = w.local(s.roleId);
    w.add(
      `${I}const ${role} = new iam.Role(this, ${tsString(s.roleId)}, ${ts(
        {
          assumedBy: raw("new iam.ServicePrincipal('scheduler.amazonaws.com')"),
          inlinePolicies: { [s.policyName]: raw(`new iam.PolicyDocument({ statements: [new iam.PolicyStatement({ actions: ['lambda:InvokeFunction'], resources: [${fn}.functionArn] })] })`) },
        },
        I,
      )});`,
    );
    w.add(keep(role, s.roleId));
    w.add(
      `${I}keepLogicalId(new scheduler.CfnSchedule(this, ${tsString(s.id)}, ${ts(
        {
          name: s.id,
          scheduleExpression: s.expression,
          scheduleExpressionTimezone: s.timezone,
          flexibleTimeWindow: { mode: 'OFF' },
          target: { arn: raw(`${fn}.functionArn`), roleArn: raw(`${role}.roleArn`) },
        },
        I,
      )}), ${tsString(s.id)});`,
    );
  }

  // ---- bucket notifications ---------------------------------------------------------------------
  const notifying = bp.buckets.filter((b) => b.notifications.length > 0 || b.eventBridge);
  if (notifying.length > 0) w.section('Bucket notifications, set on the bucket itself as the SAM output does');
  for (const b of notifying) {
    const bucket = w.known.get(b.id)!.expr;
    const cfn = w.local(`${b.id}Resource`);
    w.add(`${I}const ${cfn} = ${bucket}.node.defaultChild as s3.CfnBucket;`);
    const lambdaConfigurations = b.notifications.flatMap((n) =>
      n.events.map((event) => ({
        event,
        function: raw(`${w.known.get(n.functionId)!.expr}.functionArn`),
        filter: n.prefix || n.suffix ? { s3Key: { rules: [...(n.prefix ? [{ name: 'prefix', value: n.prefix }] : []), ...(n.suffix ? [{ name: 'suffix', value: n.suffix }] : [])] } } : undefined,
      })),
    );
    w.add(
      `${I}${cfn}.notificationConfiguration = ${ts(
        { eventBridgeConfiguration: b.eventBridge ? { eventBridgeEnabled: true } : undefined, lambdaConfigurations: lambdaConfigurations.length > 0 ? lambdaConfigurations : undefined },
        I,
      )};`,
    );
    for (const n of b.notifications) {
      // No source ARN: the bucket would then depend on the permission and the permission on the bucket.
      const name = permission(w, n.permissionId, n.functionId, 's3.amazonaws.com', { sourceAccount: raw('cdk.Aws.ACCOUNT_ID') });
      w.add(`${I}${cfn}.node.addDependency(${name});`);
    }
  }

  // ---- queue policies ---------------------------------------------------------------------------
  const withPolicy = bp.queues.filter((q) => q.policy);
  if (withPolicy.length > 0) w.section('Who else may send to the queues');
  for (const q of withPolicy) {
    const queue = w.known.get(q.id)!.expr;
    const name = w.local(q.policy!.id);
    w.add(`${I}const ${name} = new sqs.QueuePolicy(this, ${tsString(q.policy!.id)}, { queues: [${queue}] });`);
    for (const s of q.policy!.statements) {
      w.add(
        `${I}${name}.document.addStatements(new iam.PolicyStatement(${ts(
          {
            principals: [raw(`new iam.ServicePrincipal(${tsString(s.service)})`)],
            actions: ['sqs:SendMessage'],
            resources: [raw(`${queue}.queueArn`)],
            conditions: { ArnEquals: { 'aws:SourceArn': w.sub(s.sourceArn) } },
          },
          I,
        )}));`,
      );
    }
    w.add(keep(name, q.policy!.id));
  }

  // ---- outputs ----------------------------------------------------------------------------------
  if (bp.outputs.length > 0) w.section('Outputs');
  for (const o of bp.outputs) {
    w.add(`${I}new cdk.CfnOutput(this, ${tsString(o.name)}, ${ts({ description: o.description, value: w.sub(o.value) }, I)});`);
  }

  // ---- file -------------------------------------------------------------------------------------
  const MODULES: Record<string, string> = {
    apigwv2: 'aws-cdk-lib/aws-apigatewayv2',
    integrations: 'aws-cdk-lib/aws-apigatewayv2-integrations',
    dynamodb: 'aws-cdk-lib/aws-dynamodb',
    events: 'aws-cdk-lib/aws-events',
    iam: 'aws-cdk-lib/aws-iam',
    lambda: 'aws-cdk-lib/aws-lambda',
    nodejs: 'aws-cdk-lib/aws-lambda-nodejs',
    s3: 'aws-cdk-lib/aws-s3',
    scheduler: 'aws-cdk-lib/aws-scheduler',
    sns: 'aws-cdk-lib/aws-sns',
    sqs: 'aws-cdk-lib/aws-sqs',
  };
  const text = w.body.join('\n');
  const python = /\bpythonCode\(/.test(text);
  let out = HEADER;
  if (python) out += "import { spawnSync } from 'child_process';\nimport * as fs from 'fs';\n";
  if (/\bpath\.join\(/.test(text)) out += "import * as path from 'path';\n";
  out += "import * as cdk from 'aws-cdk-lib';\n";
  for (const name of Object.keys(MODULES).sort()) if (w.modules.has(name)) out += `import * as ${name} from '${MODULES[name]}';\n`;
  out += "import { Construct, IConstruct } from 'constructs';\n";
  out += `
export interface GeneratedStackProps extends cdk.StackProps {
  /**
   * The environment name, as the EnvironmentName parameter of the SAM output. It can also be given as the
   * context value 'environmentName'. When neither is set, the stack keeps a template parameter
   * 'EnvironmentName' that defaults to '${bp.defaultEnvironment}', so a stack that was deployed with SAM keeps its value.
   */
  readonly environmentName?: string;
}

/**
 * Gives a construct the logical ID the SAM output uses for the same resource, so that moving a
 * deployed stack between the two replaces nothing.
 */
function keepLogicalId<T extends IConstruct>(construct: T, logicalId: string): T {
  ((construct.node.defaultChild ?? construct) as cdk.CfnElement).overrideLogicalId(logicalId);
  return construct;
}

/** The same for a resource that a construct creates inside itself, found by its CloudFormation type. */
function keepChildLogicalId(scope: IConstruct, type: string, logicalId: string): void {
  const found = scope.node.findAll().filter((c): c is cdk.CfnResource => cdk.CfnResource.isCfnResource(c) && c.cfnResourceType === type);
  if (found.length !== 1) throw new Error(\`Expected one \${type} under \${scope.node.path}, found \${found.length}.\`);
  found[0].overrideLogicalId(logicalId);
}
${python ? PYTHON_CODE : ''}
/**
 * Everything in the diagram. Extend this class in lib/app-stack.ts; every resource is a property.
 */
export class GeneratedStack extends cdk.Stack {
  public readonly environmentName: string;
${w.fields.join('\n')}${w.fields.length > 0 ? '\n' : ''}
  constructor(scope: Construct, id: string, props: GeneratedStackProps = {}) {
    super(scope, id, props);
    const environmentName: string | undefined = props.environmentName ?? this.node.tryGetContext('environmentName');
    this.environmentName =
      environmentName ??
      new cdk.CfnParameter(this, 'EnvironmentName', { type: 'String', description: 'The Environment Name', default: ${tsString(bp.defaultEnvironment)} }).valueAsString;
${text}
  }
}
`;
  return out;
}

/** Part of the generated stack when a function is written in Python. */
const PYTHON_CODE = `
/**
 * The code of a Python function: its folder, with the packages of its requirements.txt installed, as \`sam build\`
 * does. The packages are the ones for Lambda, not for this computer. pip installs them when it can; a package that
 * has to be compiled is installed in a container, for which Docker must be running.
 */
function pythonCode(folder: string, runtime: string, architecture: string): lambda.Code {
  const file = path.join(folder, 'requirements.txt');
  if (!fs.existsSync(file) || !/^\\s*[^\\s#]/m.test(fs.readFileSync(file, 'utf-8'))) return lambda.Code.fromAsset(folder);
  const machine = architecture === 'arm64' ? 'aarch64' : 'x86_64';
  const version = runtime.replace(/^python/, '');
  // Lambda runs Python 3.12 and later on Amazon Linux 2023, which takes packages for a newer Linux too.
  const platforms = [...(Number(version.split('.')[1]) >= 12 ? ['manylinux_2_28'] : []), 'manylinux_2_17', 'manylinux2014'].flatMap((p) => ['--platform', \`\${p}_\${machine}\`]);
  return lambda.Code.fromAsset(folder, {
    bundling: {
      image: new lambda.Runtime(runtime, lambda.RuntimeFamily.PYTHON).bundlingImage,
      platform: architecture === 'arm64' ? 'linux/arm64' : 'linux/amd64',
      command: ['bash', '-c', 'pip install -r requirements.txt -t /asset-output && cp -R . /asset-output'],
      local: {
        tryBundle(output: string): boolean {
          const pip = ['-m', 'pip', 'install', '--quiet', '--disable-pip-version-check', '--requirement', 'requirements.txt', '--target', output, '--python-version', version, '--implementation', 'cp', '--only-binary=:all:', ...platforms];
          const python = process.platform === 'win32' ? 'python' : 'python3';
          if (spawnSync(python, pip, { cwd: folder, stdio: ['ignore', 'inherit', 'inherit'] }).status !== 0) return false;
          fs.cpSync(folder, output, { recursive: true });
          return true;
        },
      },
    },
  });
}
`;

/** `GET /orders/{id}` becomes `getOrdersIdRoute`. */
function routeProperty(method: string, path: string): string {
  const words = path.split(/[^A-Za-z0-9]+/).filter((x) => x !== '');
  return `${method.toLowerCase()}${words.map((x) => x.charAt(0).toUpperCase() + x.slice(1)).join('')}Route`;
}

function isFunctionReference(bp: Blueprint, value: Sub): boolean {
  return parseSub(value).some((p) => 'ref' in p && bp.functions.some((f) => f.id === p.ref));
}

/** A CloudFormation value as TypeScript. References become CDK expressions; other functions stay as they are, which CDK allows. */
function cfnValue(w: Writer, value: unknown): unknown {
  if (Array.isArray(value)) return value.map((v) => cfnValue(w, v));
  if (!isPlainObject(value)) return value;
  const text = cfnToSub(value);
  if (text !== undefined) return w.sub(text);
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, cfnValue(w, v)]));
}

function permission(w: Writer, id: string, functionId: string, principal: string, source: Record<string, unknown>): string {
  const fn = w.known.get(functionId)!.expr;
  const name = w.local(id);
  w.add(`${I}const ${name} = new lambda.CfnPermission(this, ${tsString(id)}, ${ts({ action: 'lambda:InvokeFunction', functionName: raw(`${fn}.functionName`), principal, ...source }, I)});`);
  w.add(keep(name, id));
  return name;
}

function writeRule(w: Writer, r: RuleSpec): void {
  const fn = w.known.get(r.functionId)!.expr;
  const name = w.local(r.id);
  const props: Record<string, unknown> = {};
  if (r.busName !== undefined) props['eventBus'] = raw(w.construct(r.busName, 'bus') ?? `events.EventBus.fromEventBusName(this, ${tsString(`${r.id}Bus`)}, ${w.sub(r.busName).code})`);
  if (r.scheduleExpression !== undefined) props['schedule'] = raw(`events.Schedule.expression(${w.sub(r.scheduleExpression).code})`);
  if (r.pattern) {
    const p = eventPatternCode(w, r.pattern);
    props['eventPattern'] = raw(p.cast ? `${p.code} as events.EventPattern` : p.code);
  }
  w.add(`${I}const ${name} = new events.Rule(this, ${tsString(r.id)}, ${ts(props, I)});`);
  const target = {
    arn: raw(`${fn}.functionArn`),
    deadLetterConfig: r.dlqArn ? { arn: w.sub(r.dlqArn) } : undefined,
    retryPolicy: r.retries !== undefined ? { maximumRetryAttempts: r.retries } : undefined,
  };
  w.add(`${I}${name}.addTarget({ bind: () => (${ts(target, I)}) });`);
  w.add(`${I}(${name}.node.defaultChild as events.CfnRule).addPropertyOverride('Targets.0.Id', ${tsString(r.targetId)});`);
  w.add(keep(name, r.id));
  permission(w, r.permissionId, r.functionId, 'events.amazonaws.com', { sourceArn: raw(`${name}.ruleArn`) });
}

const STACK_SCAFFOLD = `import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { GeneratedStack, GeneratedStackProps } from './generated/stack';

/**
 * Your stack. aws-viz created this file once and never changes it again.
 *
 * Everything in the diagram is built by GeneratedStack (lib/generated/stack.ts, rewritten on every
 * run) and is available here as a property, for example \`this.orders\` for a table named 'Orders'.
 */
export class AppStack extends GeneratedStack {
  constructor(scope: Construct, id: string, props: GeneratedStackProps = {}) {
    super(scope, id, props);

    // Your additions. For example:
    //   new cdk.CfnOutput(this, 'Environment', { value: this.environmentName });
  }
}

// Keeps the import above in use until you add your own code.
export type AppStackProps = GeneratedStackProps & cdk.StackProps;
`;

const APP_SCAFFOLD = `#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { AppStack } from '../lib/app-stack';

const app = new cdk.App();

// Moving a stack that was deployed with SAM? Use its stack name here (or pass -c stackName=...),
// and check the change set before you deploy: see 'aws-viz switch'.
new AppStack(app, app.node.tryGetContext('stackName') ?? 'AppStack', {
  // cdk deploy -c environmentName=prod
  environmentName: app.node.tryGetContext('environmentName'),
});
`;

const CDK_JSON_SCAFFOLD = `${JSON.stringify(
  {
    app: 'npx tsx --tsconfig tsconfig.cdk.json bin/app.ts',
    watch: { include: ['**'], exclude: ['README.md', 'cdk*.json', '**/*.d.ts', '**/*.js', 'tsconfig.json', 'package*.json', 'yarn.lock', 'node_modules', 'test'] },
  },
  null,
  2,
)}\n`;

/**
 * The handlers' tsconfig.json is written for a bundler (ES modules, no output). The CDK app runs in
 * Node.js through tsx, so it gets a configuration of its own.
 */
const TSCONFIG_SCAFFOLD = `${JSON.stringify(
  {
    compilerOptions: { target: 'ES2022', module: 'Node16', moduleResolution: 'Node16', strict: true, noEmit: true, esModuleInterop: true, skipLibCheck: true, types: ['node'] },
    include: ['bin', 'lib'],
  },
  null,
  2,
)}\n`;

/** Builds the CDK app aws-viz wants for a model. Pure: returns file contents, writes nothing. */
export function emitCdk(model: AppModel, config: Config, catalog: Catalog, diagnostics: Diagnostics, options: CdkOptions = {}): CdkOutput {
  const bp = buildBlueprint(model, config, catalog, diagnostics, 'CDK', 'cdk');
  return {
    generated: { [CDK_GENERATED_STACK]: writeStack(bp, options) },
    scaffolds: { [CDK_STACK]: STACK_SCAFFOLD, [CDK_APP]: APP_SCAFFOLD, [CDK_JSON]: CDK_JSON_SCAFFOLD, [CDK_TSCONFIG]: TSCONFIG_SCAFFOLD },
    dependencies: { ...CDK_DEPENDENCIES },
    devDependencies: { ...CDK_DEV_DEPENDENCIES },
    scripts: { synth: 'cdk synth', deploy: 'cdk deploy', 'typecheck:cdk': 'tsc -p tsconfig.cdk.json' },
    unsupported: bp.unsupported,
  };
}
