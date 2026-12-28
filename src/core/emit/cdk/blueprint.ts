/**
 * What the nine built-in kinds and their arrows mean, worked out once for the outputs that are not SAM.
 *
 * The SAM output lets the SAM transform invent the helper resources (roles, permissions, triggers).
 * CDK and Terraform have to spell them out, so this file lists them with the names the transform
 * gives them. References are kept in the `Fn::Sub` form the model uses (`${Orders.Arn}`); each
 * output translates them into its own syntax.
 *
 * Only reads the model. Permissions come from `Connection.grants`, as in every output.
 */
import type { Config } from '../../config.js';
import { createContext, createEmitContext } from '../../context.js';
import { Diagnostics } from '../../diagnostics.js';
import type { Catalog, KindDefinition, ModelContext } from '../../kinds/registry.js';
import type { CodeArtifact } from '../../languages/types.js';
import { TemplateBuilder } from '../template.js';
import {
  BUCKET, BUS, CLIENT, DEFAULT_MEMORY, ENDPOINT, FUNCTION, QUEUE, SCHEDULE, TABLE, TOPIC,
  eventKey, eventPattern, insightsLayer, languageOf, runtimeOf, timeoutOf, words,
} from '../../kinds/aws/helpers.js';
import { s3EventMatch } from '../../kinds/aws/common.js';
import { combineFilters, isWebSocket, routeNames, usesScheduler } from '../../kinds/aws/serverless.js';
import { routeOf } from '../../labels.js';
import { managedModel } from '../../managed.js';
import { BLUEPRINT_KINDS } from '../../targets/writes.js';
import { AppModel, Connection, Resource } from '../../model.js';
import { configuredAlarms } from '../../ops/alarms.js';
import { isPlainObject, shortHash, stableStringify } from '../../util.js';

/** A string in `Fn::Sub` form: `${Orders.Arn}/index/*`. */
export type Sub = string;

/** A `Fn::Sub` string inside plain data such as an event pattern. */
export class SubRef {
  constructor(readonly text: Sub) {}
}

export interface Unsupported {
  /** Resource.id, or 'config' for a setting of aws-viz.config.json. For an arrow: the resource it starts at. */
  resourceId: string;
  connectionId?: string;
  reason: string;
}

export interface StatementSpec {
  actions: string[];
  resources: Sub[];
  conditions?: Record<string, unknown>;
}

export interface FunctionSpec {
  resource: Resource;
  id: string;
  roleId: string;
  /** Name of the language, or 'other' when no registered language runs on the runtime. */
  language: string;
  /** `lambda.RuntimeFamily` in CDK. */
  runtimeFamily: string;
  runtime: string;
  /** Folder of the handler, relative to the project. */
  dir: string;
  /** How the code is found: a TypeScript entry point, or a folder or archive that is packaged as it is. */
  code: CodeArtifact['code'];
  timeout: number;
  memory: number;
  architecture?: string;
  concurrency?: number;
  description?: string;
  tags: Record<string, string>;
  env: Array<{ name: string; value: Sub }>;
  /** AWS managed policy names, with their path: `service-role/AWSLambdaBasicExecutionRole`. */
  managedPolicies: string[];
  /** Inline policies of the role, named as the SAM transform names them. One per permission. */
  policies: Array<{ name: string; statement: StatementSpec }>;
  tracing: boolean;
  layers: Sub[];
}

export interface KeySpec {
  name: string;
  type: string;
}

export interface TableSpec {
  resource: Resource;
  id: string;
  hashKey: KeySpec;
  rangeKey?: KeySpec;
  attributes: KeySpec[];
  indexes: Array<{ name: string; hashKey: KeySpec; rangeKey?: KeySpec }>;
  provisioned?: { read: number; write: number };
  ttl?: string;
  pitr: boolean;
  streamView?: string;
  tags: Record<string, string>;
}

export interface BucketNotification {
  functionId: string;
  permissionId: string;
  events: string[];
  prefix?: string;
  suffix?: string;
}

export interface BucketSpec {
  resource: Resource;
  id: string;
  versioning: boolean;
  expireDays?: number;
  blockPublic: boolean;
  /** Browser uploads: PUT from the `AllowedDomain` parameter. */
  cors: boolean;
  eventBridge: boolean;
  notifications: BucketNotification[];
  tags: Record<string, string>;
}

export interface QueueSpec {
  resource: Resource;
  id: string;
  fifo: boolean;
  visibility?: number;
  retention?: number;
  /** A dead-letter queue created with this queue. */
  ownDlq?: { id: string; fifo: boolean; retention: number };
  redrive?: { targetArn: Sub; targetId?: string; maxReceives: number };
  /** Who may send to the queue besides functions: `sqs:SendMessage` for a service, from one source. */
  policy?: { id: string; statements: Array<{ service: string; sourceArn: Sub }> };
  tags: Record<string, string>;
}

export interface TopicSpec {
  resource: Resource;
  id: string;
  fifo: boolean;
  tags: Record<string, string>;
}

export interface BusSpec {
  resource: Resource;
  id: string;
  name: Sub;
}

export interface MappingSpec {
  id: string;
  functionId: string;
  source: 'sqs' | 'dynamodb';
  sourceArn: Sub;
  batchSize: number;
  window?: number;
  startingPosition?: string;
  bisect: boolean;
  retries?: number;
  reportFailures: boolean;
  maxConcurrency?: number;
  onFailureArn?: Sub;
}

export interface SubscriptionSpec {
  id: string;
  topicArn: Sub;
  protocol: 'lambda' | 'sqs';
  endpoint: Sub;
  filterPolicy?: Record<string, string[]>;
  raw: boolean;
  /** Protocol lambda: the function and the permission that lets the topic invoke it. */
  functionId?: string;
  permissionId?: string;
}

export interface RuleSpec {
  id: string;
  functionId: string;
  permissionId: string;
  /** Target ID inside the rule, as the SAM transform names it. */
  targetId: string;
  /** Absent for the default bus. */
  busName?: Sub;
  /** Event pattern as data; values may be `SubRef`. */
  pattern?: Record<string, unknown>;
  scheduleExpression?: Sub;
  retries?: number;
  dlqArn?: Sub;
}

/** An EventBridge Scheduler schedule, used when a schedule has a time zone or runs once. */
export interface SchedulerSpec {
  id: string;
  roleId: string;
  policyName: string;
  functionId: string;
  expression: string;
  timezone?: string;
}

export interface HttpRouteSpec {
  /** Logical ID of the endpoint shape. */
  id: string;
  resource: Resource;
  method: string;
  path: string;
  functionId: string;
  permissionId: string;
}

export interface HttpApiSpec {
  id: string;
  stageId: string;
  cors: boolean;
  routes: HttpRouteSpec[];
}

export interface WebSocketRouteSpec {
  key: string;
  routeId: string;
  integrationId: string;
  permissionId: string;
  functionId: string;
  operationName: string;
}

export interface WebSocketSpec {
  resource: Resource;
  id: string;
  name: Sub;
  stageId: string;
  stageName: string;
  deploymentId: string;
  routes: WebSocketRouteSpec[];
}

export interface ServiceSpec {
  resource: Resource;
  kind: KindDefinition;
}

export interface Blueprint {
  /** Template parameters besides `EnvironmentName`, which every output has. */
  parameters: Array<{ name: string; description?: string; default: string }>;
  tables: TableSpec[];
  buckets: BucketSpec[];
  queues: QueueSpec[];
  topics: TopicSpec[];
  buses: BusSpec[];
  functions: FunctionSpec[];
  httpApi?: HttpApiSpec;
  webSockets: WebSocketSpec[];
  mappings: MappingSpec[];
  subscriptions: SubscriptionSpec[];
  rules: RuleSpec[];
  schedulers: SchedulerSpec[];
  outputs: Array<{ name: string; description?: string; value: Sub }>;
  /** Services outside the nine kinds that say how this output writes them. Empty unless `emit` has an entry for it. */
  services: ServiceSpec[];
  /** Arrows of those services, for outputs that write something for them. */
  serviceArrows: Connection[];
  /** CloudFormation resources those services describe, by logical ID. */
  cloudFormation: Record<string, Record<string, unknown>>;
  unsupported: Unsupported[];
  /** The environment a deployment that names none is for: the first in the config, as in the SAM output. */
  defaultEnvironment: string;
  /**
   * Logical IDs whose reference is a fixed text: the stage of a WebSocket API is always 'Production'.
   * Writing the text instead of the reference keeps a function that both serves and sends to an API
   * out of a dependency cycle (function → role → stage → deployment → route → function).
   */
  literals: Record<string, string>;
}

export const ENVIRONMENT_DEFAULT = 'dev';
/** EventBridge accepts at most 64 characters. Cut as the SAM transform does, so a stack deployed with SAM keeps its targets. */
const targetIdOf = (ruleId: string) => `${ruleId.slice(0, 64 - 'LambdaTarget'.length)}LambdaTarget`;
/** Text in which `${Name}` means those characters and not a reference, as a `Fn::Sub` string. */
export const literalSub = (text: string): Sub => text.replace(/\$\{([^}]*)\}/g, '${!$1}');
export const HTTP_API_ID = 'HttpApiResource';
/** The diagnostic for anything an output can't express. Never silent. */
export const UNSUPPORTED_CODE = 'AVZ413';

/** The arrows of the nine kinds, as `from->to`. */
const SUPPORTED_ARROWS = new Set([
  `${CLIENT}->${ENDPOINT}`, `${CLIENT}->${BUCKET}`, `${ENDPOINT}->${FUNCTION}`, `${FUNCTION}->${ENDPOINT}`,
  `${FUNCTION}->${TABLE}`, `${FUNCTION}->${BUCKET}`, `${FUNCTION}->${QUEUE}`, `${FUNCTION}->${TOPIC}`,
  `${FUNCTION}->${BUS}`, `${FUNCTION}->${FUNCTION}`, `${BUCKET}->${FUNCTION}`, `${TABLE}->${FUNCTION}`,
  `${QUEUE}->${FUNCTION}`, `${TOPIC}->${FUNCTION}`, `${TOPIC}->${QUEUE}`, `${BUS}->${FUNCTION}`, `${SCHEDULE}->${FUNCTION}`,
]);

function keySpec(text: string): KeySpec {
  const m = /^([^:]+)(?::([SNB]))?$/i.exec(text.trim());
  return m ? { name: m[1].trim(), type: (m[2] ?? 'S').toUpperCase() } : { name: text.trim(), type: 'S' };
}

function tagMap(r: Resource): Record<string, string> {
  const tags = r.settings['tags'];
  if (!isPlainObject(tags)) return {};
  return Object.fromEntries(Object.keys(tags).sort().map((k) => [k, String(tags[k])]));
}

const isExternal = (r: Resource) => typeof r.settings['external'] === 'string' && r.settings['external'] !== '';

/**
 * Lists everything the model needs from an output that has no SAM transform.
 * `target` is only used in messages. `carry` is the name of the output in `emit`: services and arrows
 * with that entry are included although they are not among the nine kinds. With `cloudFormation`, those
 * without the entry are included too, as the CloudFormation resources their `sam` entry describes.
 */
export function buildBlueprint(whole: AppModel, config: Config, catalog: Catalog, diagnostics: Diagnostics, target: string, carry = '', cloudFormation = false): Blueprint {
  const model = managedModel(whole);
  const ctx = createContext(model, config, catalog, diagnostics);
  const bp: Blueprint = {
    parameters: [], tables: [], buckets: [], queues: [], topics: [], buses: [], functions: [], webSockets: [],
    mappings: [], subscriptions: [], rules: [], schedulers: [], outputs: [], services: [], serviceArrows: [], cloudFormation: {}, unsupported: [], literals: {},
    defaultEnvironment: Object.keys(config.environments)[0] ?? ENVIRONMENT_DEFAULT,
  };
  const parameter = (name: string, value: string, description?: string) => {
    if (!bp.parameters.some((p) => p.name === name)) bp.parameters.push({ name, default: value, ...(description ? { description } : {}) });
  };
  const allowedDomain = () => parameter('AllowedDomain', '*', 'The domain to allow connections from');

  // ---- what this output can't express ---------------------------------------------------------
  const carries = (emit: Record<string, unknown> | undefined) => cloudFormation || (carry !== '' && carry !== 'sam' && emit?.[carry] !== undefined);
  const skippedResources = new Set<string>();
  for (const r of model.resources) {
    if (BLUEPRINT_KINDS.has(r.kind)) continue;
    if (carries(catalog.kind(r.kind)?.emit)) {
      bp.services.push({ resource: r, kind: catalog.kind(r.kind)! });
      continue;
    }
    skippedResources.add(r.id);
    const title = catalog.kind(r.kind)?.title ?? r.kind;
    const reason = `'${r.label}' (${title}) is not part of the ${target} output yet, so it is left out.`;
    bp.unsupported.push({ resourceId: r.id, reason });
    diagnostics.add({ code: UNSUPPORTED_CODE, severity: 'warning', message: reason, hint: `Use target 'sam' for this diagram, or add the resource to your own ${target} code.`, shapes: r.shapes }, r.ignored);
  }
  for (const c of model.containers) {
    const kind = catalog.kind(c.kind);
    if (!kind?.emitContainer) continue;
    const reason = `The box '${c.label}' (${kind.title}) is not part of the ${target} output, so what is inside is created outside it.`;
    bp.unsupported.push({ resourceId: c.id, reason });
    diagnostics.add({ code: UNSUPPORTED_CODE, severity: 'warning', message: reason, shapes: c.shapes });
  }
  const connections: Connection[] = [];
  /** Routes whose authoriser this output can't write. Without it they would be open to everyone, so they are left out. */
  const unprotected = new Set<string>();
  for (const c of model.connections) {
    const from = ctx.resource(c.from);
    const to = ctx.resource(c.to);
    if (!skippedResources.has(from.id) && !skippedResources.has(to.id) && SUPPORTED_ARROWS.has(`${from.kind}->${to.kind}`)) {
      connections.push(c);
      continue;
    }
    if (!skippedResources.has(from.id) && !skippedResources.has(to.id) && carries(catalog.rule(from.kind, to.kind)?.emit)) {
      connections.push(c);
      bp.serviceArrows.push(c);
      continue;
    }
    if (c.intent === 'authorize' && to.kind === ENDPOINT) {
      unprotected.add(to.id);
      const reason = `'${from.label}' authorises '${to.label}', which is not part of the ${target} output yet. Without it, anyone could call this route, so the route is left out.`;
      bp.unsupported.push({ resourceId: to.id, connectionId: c.id, reason });
      diagnostics.add({ code: UNSUPPORTED_CODE, severity: 'error', message: reason, hint: `Use target 'sam' for this diagram. To write the route in your own ${target} code instead, take the endpoint out of the diagram.`, shapes: c.shapes });
      continue;
    }
    const reason = `The arrow from '${from.label}' to '${to.label}' is not part of the ${target} output yet, so its permissions and triggers are left out.`;
    bp.unsupported.push({ resourceId: from.id, connectionId: c.id, reason });
    diagnostics.add({ code: UNSUPPORTED_CODE, severity: 'warning', message: reason, shapes: c.shapes });
  }
  const configGap = (setting: string, what: string) => {
    const reason = `${setting} in aws-viz.config.json ${what} and is not carried over to the ${target} output.`;
    bp.unsupported.push({ resourceId: 'config', reason });
    diagnostics.add({ code: UNSUPPORTED_CODE, severity: 'warning', message: reason, file: 'aws-viz.config.json' });
  };
  const resources = model.resources.filter((r) => !skippedResources.has(r.id));
  const outgoing = (r: Resource) => connections.filter((c) => c.from === r.id);
  const incoming = (r: Resource) => connections.filter((c) => c.to === r.id);
  const hasFunctions = resources.some((r) => r.kind === FUNCTION);
  const hasTables = resources.some((r) => r.kind === TABLE && !isExternal(r));
  if (config.legacy.defaultTableProperties !== undefined && hasTables) configGap('legacy.defaultTableProperties', 'holds raw CloudFormation properties');
  if (config.legacy.globals !== undefined && hasFunctions) configGap('legacy.globals', 'holds raw SAM globals');
  if (configuredAlarms(model, catalog, config).length > 0 && !cloudFormation && carry !== 'cdk') configGap('alarms', 'asks for CloudWatch alarms and a dashboard');

  // ---- tables ---------------------------------------------------------------------------------
  for (const r of resources.filter((x) => x.kind === TABLE && !isExternal(x))) {
    const s = r.settings;
    const attributes = new Map<string, string>();
    const typed = (k: KeySpec): KeySpec => {
      if (!attributes.has(k.name)) attributes.set(k.name, k.type);
      return { name: k.name, type: attributes.get(k.name)! };
    };
    const spec: TableSpec = { resource: r, id: r.logicalId, hashKey: typed(keySpec(String(s['partitionKey']))), attributes: [], indexes: [], pitr: s['pitr'] === true, tags: tagMap(r) };
    if (String(s['sortKey']).toLowerCase() !== 'none') spec.rangeKey = typed(keySpec(String(s['sortKey'])));
    if (isPlainObject(s['index'])) {
      for (const name of Object.keys(s['index']).sort()) {
        const [hash, range] = String(s['index'][name]).split(',').map(keySpec);
        const index: TableSpec['indexes'][number] = { name, hashKey: typed(hash) };
        if (range) index.rangeKey = typed(range);
        spec.indexes.push(index);
      }
    }
    spec.attributes = [...attributes].map(([name, type]) => ({ name, type }));
    if (s['billing'] === 'provisioned') {
      spec.provisioned = { read: typeof s['readCapacity'] === 'number' ? s['readCapacity'] : 5, write: typeof s['writeCapacity'] === 'number' ? s['writeCapacity'] : 5 };
    }
    if (typeof s['ttl'] === 'string') spec.ttl = s['ttl'];
    if (outgoing(r).some((c) => c.intent === 'stream')) spec.streamView = String(s['streamView']);
    bp.tables.push(spec);
  }

  // ---- buckets --------------------------------------------------------------------------------
  for (const r of resources.filter((x) => x.kind === BUCKET && !isExternal(x))) {
    const s = r.settings;
    const spec: BucketSpec = {
      resource: r, id: r.logicalId, versioning: s['versioning'] === true, blockPublic: s['public'] === false,
      cors: incoming(r).some((c) => ctx.resource(c.from).kind === CLIENT),
      eventBridge: outgoing(r).some((c) => c.options['via'] === 'eventbridge'),
      notifications: [], tags: tagMap(r),
    };
    if (typeof s['expireAfter'] === 'number') spec.expireDays = Math.ceil(s['expireAfter'] / 86400);
    if (spec.cors) allowedDomain();
    bp.buckets.push(spec);
  }

  // ---- queues ---------------------------------------------------------------------------------
  for (const r of resources.filter((x) => x.kind === QUEUE && !isExternal(x))) {
    const s = r.settings;
    const spec: QueueSpec = { resource: r, id: r.logicalId, fifo: s['fifo'] === true, tags: tagMap(r) };
    if (typeof s['visibility'] === 'number') spec.visibility = s['visibility'];
    if (typeof s['retention'] === 'number') spec.retention = s['retention'];
    const maxReceives = typeof s['maxReceives'] === 'number' ? s['maxReceives'] : 5;
    if (s['dlq'] === true) {
      spec.ownDlq = { id: `${r.logicalId}DLQ`, fifo: spec.fifo, retention: 1209600 };
      spec.redrive = { targetArn: `\${${r.logicalId}DLQ.Arn}`, targetId: `${r.logicalId}DLQ`, maxReceives };
    } else if (typeof s['dlq'] === 'string') {
      const dlq = ctx.byName(s['dlq'], QUEUE);
      if (dlq?.kind === QUEUE) spec.redrive = { targetArn: ctx.arnSub(dlq), ...(isExternal(dlq) ? {} : { targetId: dlq.logicalId }), maxReceives };
    }
    const statements: Array<{ service: string; sourceArn: Sub }> = [];
    const allow = (service: string, sourceArn: Sub) => {
      if (!statements.some((x) => x.service === service && x.sourceArn === sourceArn)) statements.push({ service, sourceArn });
    };
    for (const c of incoming(r)) {
      const from = ctx.resource(c.from);
      if (from.kind === TOPIC) allow('sns.amazonaws.com', ctx.arnSub(from));
      if (from.kind === BUCKET) allow('s3.amazonaws.com', ctx.arnSub(from));
    }
    for (const c of connections) {
      if (typeof c.options['dlq'] !== 'string' || ctx.byName(c.options['dlq'], QUEUE)?.id !== r.id) continue;
      if (ctx.resource(c.from).kind === BUS) allow('events.amazonaws.com', 'arn:${AWS::Partition}:events:${AWS::Region}:${AWS::AccountId}:rule/*');
    }
    if (statements.length > 0) spec.policy = { id: `${r.logicalId}Policy`, statements };
    bp.queues.push(spec);
  }

  // ---- topics and buses -----------------------------------------------------------------------
  for (const r of resources.filter((x) => x.kind === TOPIC && !isExternal(x))) {
    bp.topics.push({ resource: r, id: r.logicalId, fifo: r.settings['fifo'] === true, tags: tagMap(r) });
  }
  for (const r of resources.filter((x) => x.kind === BUS && !isExternal(x))) {
    bp.buses.push({ resource: r, id: r.logicalId, name: `\${EnvironmentName}-${r.logicalId}` });
  }

  // ---- functions ------------------------------------------------------------------------------
  const insights = config.lambdaInsightsLayerVersion;
  const xrayLayer = config.legacy.lambdaXRayTracingLayer;
  if (insights === false && xrayLayer !== undefined && typeof xrayLayer !== 'string' && hasFunctions) configGap('legacy.lambdaXRayTracingLayer', 'is a CloudFormation expression');
  const defaults = config.defaults[FUNCTION] ?? {};
  const globalEnv: Array<{ name: string; value: Sub }> = [{ name: 'EnvironmentName', value: '${EnvironmentName}' }];
  const setIn = (list: Array<{ name: string; value: Sub }>, name: string, value: Sub) => {
    const found = list.find((e) => e.name === name);
    if (found) found.value = value;
    else list.push({ name, value });
  };
  if (isPlainObject(defaults['env'])) for (const [k, v] of Object.entries(defaults['env'])) setIn(globalEnv, k, literalSub(String(v)));
  for (const [k, v] of Object.entries(config.legacy.additionalGlobalEnvironmentVariables ?? {})) {
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') setIn(globalEnv, k, literalSub(String(v)));
    else if (isPlainObject(v) && typeof v['Ref'] === 'string') setIn(globalEnv, k, `\${${v['Ref']}}`);
    else if (isPlainObject(v) && typeof v['Fn::Sub'] === 'string') setIn(globalEnv, k, v['Fn::Sub']);
    else if (hasFunctions) configGap(`legacy.additionalGlobalEnvironmentVariables.${k}`, 'is a CloudFormation expression');
  }
  const specOf = new Map<string, FunctionSpec>();
  for (const r of resources.filter((x) => x.kind === FUNCTION)) {
    const s = r.settings;
    const language = languageOf(r, ctx);
    const dir = `${config.handlers.directory}/${r.logicalId}`;
    const code: FunctionSpec['code'] = language?.artifact(r, config).code ?? { folder: dir, handler: 'handler.handler' };
    const spec: FunctionSpec = {
      resource: r, id: r.logicalId, roleId: `${r.logicalId}Role`, language: language?.name ?? 'other', runtimeFamily: language?.cdkRuntimeFamily ?? 'OTHER', runtime: runtimeOf(r, ctx), dir, code,
      timeout: timeoutOf(r), memory: typeof s['memory'] === 'number' ? s['memory'] : DEFAULT_MEMORY,
      tags: tagMap(r), env: globalEnv.map((e) => ({ ...e })), managedPolicies: ['service-role/AWSLambdaBasicExecutionRole'], policies: [],
      tracing: insights !== false || xrayLayer !== undefined, layers: [],
    };
    if (typeof s['architecture'] === 'string') spec.architecture = s['architecture'];
    if (typeof s['concurrency'] === 'number') spec.concurrency = s['concurrency'];
    if (typeof s['description'] === 'string') spec.description = s['description'];
    if (isPlainObject(s['env'])) for (const [k, v] of Object.entries(s['env'])) setIn(spec.env, k, literalSub(String(v)));
    const layer = insightsLayer(r, config);
    if (layer !== undefined) spec.layers.push(layer);
    else if (insights === false && typeof xrayLayer === 'string') spec.layers.push(literalSub(xrayLayer));
    // The SAM transform numbers inline policies by their place in the list, managed policies included.
    let index = 0;
    if (spec.tracing) {
      spec.managedPolicies.push('AWSXrayWriteOnlyAccess', 'CloudWatchLambdaInsightsExecutionRolePolicy');
      index = 1;
    }
    const seen = new Set<string>();
    for (const c of connections) {
      for (const g of c.grants) {
        if (g.principal !== r.id) continue;
        const statement: StatementSpec = { actions: [...g.actions], resources: [...g.resources], ...(g.conditions ? { conditions: g.conditions } : {}) };
        const key = stableStringify(statement);
        if (seen.has(key)) continue;
        seen.add(key);
        spec.policies.push({ name: `${spec.roleId}Policy${index++}`, statement });
      }
    }
    specOf.set(r.id, spec);
    bp.functions.push(spec);
  }
  const managed = (fn: Resource, policy: string) => {
    const spec = specOf.get(fn.id)!;
    if (!spec.managedPolicies.includes(policy)) spec.managedPolicies.push(policy);
  };
  const env = (fn: Resource, name: string, value: Sub) => setIn(specOf.get(fn.id)!.env, name, value);

  // ---- APIs -----------------------------------------------------------------------------------
  const httpEndpoints = resources.filter((r) => r.kind === ENDPOINT && !isWebSocket(r) && !isExternal(r) && outgoing(r).length > 0 && 'apiType' in r.settings);
  if (httpEndpoints.length > 0) {
    bp.httpApi = { id: HTTP_API_ID, stageId: `${HTTP_API_ID}ApiGatewayDefaultStage`, cors: config.cors, routes: [] };
    if (config.cors) allowedDomain();
    bp.outputs.push({ name: 'RootUrl', description: 'Root URL for API', value: `https://\${${HTTP_API_ID}}.execute-api.\${AWS::Region}.amazonaws.com` });
  }
  for (const r of resources.filter((x) => x.kind === ENDPOINT && isWebSocket(x) && !isExternal(x))) {
    const targets = outgoing(r).filter((c) => ctx.resource(c.to).kind === FUNCTION);
    const routeKey = (c: Connection) => words(c)[0] ?? '$default';
    const hash = shortHash(targets.map((c) => `${routeKey(c)}>${ctx.resource(c.to).logicalId}`).sort().join('|'), 8).toUpperCase();
    const api = r.logicalId;
    const names = routeNames(r, ctx);
    bp.literals[`${api}Stage`] = 'Production';
    bp.webSockets.push({
      resource: r, id: api, name: `\${EnvironmentName}-${api}`, stageId: `${api}Stage`, stageName: 'Production', deploymentId: `${api}Deployment${hash}`,
      routes: targets.map((c) => {
        const name = names.get(routeKey(c))!;
        return { key: routeKey(c), routeId: `${api}${name}Route`, integrationId: `${api}${name}Integration`, permissionId: `${api}${name}Permission`, functionId: ctx.resource(c.to).logicalId, operationName: `${name}Route` };
      }),
    });
    bp.outputs.push({ name: `${api}URL`, value: `wss://\${${api}}.execute-api.\${AWS::Region}.amazonaws.com/\${${api}Stage}` });
  }

  // ---- arrows ---------------------------------------------------------------------------------
  const siblings = (c: Connection) => connections.filter((x) => x.from === c.from && x.to === c.to);
  const isPrimary = (c: Connection) => siblings(c).map((x) => x.id).sort()[0] === c.id;
  const named = (name: unknown): Resource | undefined => {
    const r = typeof name === 'string' ? ctx.byName(name, QUEUE) : undefined;
    return r && !skippedResources.has(r.id) ? r : undefined;
  };
  const leftOut = (c: Connection, why: string) => {
    const reason = `The arrow from '${ctx.resource(c.from).label}' to '${ctx.resource(c.to).label}' is left out of the ${target} output: ${why}.`;
    bp.unsupported.push({ resourceId: c.from, connectionId: c.id, reason });
    diagnostics.add({ code: UNSUPPORTED_CODE, severity: 'warning', message: reason, shapes: c.shapes });
  };
  for (const c of connections) {
    if (bp.serviceArrows.includes(c)) continue; // Below.
    const from = ctx.resource(c.from);
    const to = ctx.resource(c.to);
    const pair = `${from.kind}->${to.kind}`;
    if (from.kind === FUNCTION) {
      if (to.kind === ENDPOINT) {
        if (isWebSocket(to)) env(from, `${to.logicalId}Endpoint`, `https://\${${to.logicalId}}.execute-api.\${AWS::Region}.\${AWS::URLSuffix}/\${${to.logicalId}Stage}`);
      } else if (to.kind === TABLE) env(from, `${to.logicalId}TableName`, ctx.refSub(to));
      else if (to.kind === BUCKET) env(from, `${to.logicalId}BucketName`, ctx.refSub(to));
      else if (to.kind === QUEUE) env(from, `${to.logicalId}QueueUrl`, ctx.refSub(to));
      else if (to.kind === TOPIC) env(from, `${to.logicalId}TopicArn`, ctx.arnSub(to));
      else if (to.kind === BUS) env(from, `${to.logicalId}BusName`, ctx.refSub(to));
      else if (to.kind === FUNCTION) env(from, `${to.logicalId}FunctionName`, ctx.refSub(to));
      continue;
    }
    if (pair === `${TOPIC}->${QUEUE}`) {
      if (!isPrimary(c)) continue;
      const filter = combineFilters(siblings(c)) ?? c.filters;
      bp.subscriptions.push({
        id: `${from.logicalId}To${to.logicalId}Subscription`, topicArn: ctx.arnSub(from), protocol: 'sqs', endpoint: ctx.arnSub(to),
        ...(Object.keys(filter).length > 0 ? { filterPolicy: filter } : {}), raw: siblings(c).some((x) => x.options['raw'] === true),
      });
      continue;
    }
    if (to.kind !== FUNCTION) continue;
    const fn = to.logicalId;
    if (from.kind === ENDPOINT) {
      if (isWebSocket(from)) continue; // Routes are listed with the API.
      const route = routeOf(from);
      if (!route || unprotected.has(from.id)) continue;
      if (!bp.httpApi || !httpEndpoints.includes(from)) {
        leftOut(c, 'the endpoint already exists outside this application');
        continue;
      }
      bp.httpApi.routes.push({ id: from.logicalId, resource: from, method: route.method, path: route.path, functionId: fn, permissionId: `${fn}${from.logicalId}ApiPermission` });
    } else if (from.kind === BUCKET) {
      const events = words(c).length > 0 ? words(c) : ['s3:ObjectCreated:*'];
      const prefix = typeof c.options['prefix'] === 'string' && c.options['prefix'] !== '' ? c.options['prefix'] : undefined;
      const suffix = typeof c.options['suffix'] === 'string' && c.options['suffix'] !== '' ? c.options['suffix'] : undefined;
      const id = `${fn}${eventKey(ctx, c, `${from.logicalId}Bucket`)}`;
      if (c.options['via'] === 'eventbridge') {
        const { types, narrowed } = s3EventMatch(events);
        const detail: Record<string, unknown> = { bucket: { name: [new SubRef(ctx.refSub(from))] }, ...narrowed };
        if (prefix && suffix) detail['object'] = { key: [{ wildcard: `${prefix}*${suffix}` }] };
        else if (prefix) detail['object'] = { key: [{ prefix }] };
        else if (suffix) detail['object'] = { key: [{ suffix }] };
        bp.rules.push({ id, functionId: fn, permissionId: `${id}Permission`, targetId: targetIdOf(id), pattern: { source: ['aws.s3'], 'detail-type': types, detail } });
        continue;
      }
      const bucket = bp.buckets.find((b) => b.resource.id === from.id);
      if (!bucket) {
        leftOut(c, 'a bucket that already exists outside this application can only send events through EventBridge (via=eventbridge)');
        continue;
      }
      bucket.notifications.push({ functionId: fn, permissionId: `${id}Permission`, events, ...(prefix ? { prefix } : {}), ...(suffix ? { suffix } : {}) });
    } else if (from.kind === TABLE) {
      const dlq = named(c.options['dlq']);
      managed(to, 'service-role/AWSLambdaDynamoDBExecutionRole');
      bp.mappings.push({
        id: `${fn}${eventKey(ctx, c, `${from.logicalId}Stream`)}`, functionId: fn, source: 'dynamodb', sourceArn: `\${${from.logicalId}.StreamArn}`,
        batchSize: Number(c.options['batch'] ?? 10), startingPosition: String(c.options['start'] ?? 'TRIM_HORIZON'), bisect: true,
        ...(typeof c.options['window'] === 'number' ? { window: c.options['window'] } : {}),
        ...(typeof c.options['retries'] === 'number' ? { retries: c.options['retries'] } : {}),
        reportFailures: c.options['partial'] === true,
        ...(dlq ? { onFailureArn: ctx.arnSub(dlq) } : {}),
      });
    } else if (from.kind === QUEUE) {
      managed(to, 'service-role/AWSLambdaSQSQueueExecutionRole');
      bp.mappings.push({
        id: `${fn}${eventKey(ctx, c, `${from.logicalId}Queue`)}`, functionId: fn, source: 'sqs', sourceArn: ctx.arnSub(from),
        batchSize: Number(c.options['batch'] ?? 10), bisect: false,
        ...(typeof c.options['window'] === 'number' ? { window: c.options['window'] } : {}),
        reportFailures: c.options['partial'] === true,
        ...(typeof c.options['concurrency'] === 'number' ? { maxConcurrency: c.options['concurrency'] } : {}),
      });
    } else if (from.kind === TOPIC) {
      if (!isPrimary(c)) continue;
      const filter = combineFilters(siblings(c)) ?? c.filters;
      const id = `${fn}${from.logicalId}Topic`;
      bp.subscriptions.push({
        id, topicArn: ctx.arnSub(from), protocol: 'lambda', endpoint: `\${${fn}.Arn}`, raw: false, functionId: fn, permissionId: `${id}Permission`,
        ...(Object.keys(filter).length > 0 ? { filterPolicy: filter } : {}),
      });
    } else if (from.kind === BUS) {
      const id = `${fn}${eventKey(ctx, c, `${from.logicalId}Rule`)}`;
      const dlq = named(c.options['dlq']);
      bp.rules.push({
        id, functionId: fn, permissionId: `${id}Permission`, targetId: targetIdOf(id), pattern: eventPattern(c.filters),
        ...(from.settings['external'] !== 'default' ? { busName: ctx.refSub(from) } : {}),
        ...(typeof c.options['retries'] === 'number' ? { retries: c.options['retries'] } : {}),
        ...(dlq ? { dlqArn: ctx.arnSub(dlq) } : {}),
      });
    } else if (from.kind === SCHEDULE) {
      const id = `${fn}${from.logicalId}TimerRule`;
      const expression = from.settings['expression'];
      if (typeof expression !== 'string') {
        parameter(`${from.logicalId}Expression`, 'rate(1 day)');
        bp.rules.push({ id, functionId: fn, permissionId: `${id}Permission`, targetId: targetIdOf(id), scheduleExpression: `\${${from.logicalId}Expression}` });
      } else if (usesScheduler(from)) {
        const timezone = from.settings['timezone'];
        bp.schedulers.push({ id, roleId: `${id}Role`, policyName: `${id}LambdaPolicy`, functionId: fn, expression, ...(typeof timezone === 'string' ? { timezone } : {}) });
      } else {
        bp.rules.push({ id, functionId: fn, permissionId: `${id}Permission`, targetId: targetIdOf(id), scheduleExpression: literalSub(expression) });
      }
    }
  }
  carryServices(bp, ctx, (emit) => (emit?.[carry] ?? (cloudFormation ? 'cloudformation' : undefined)) === 'cloudformation', (fn, name, value) => env(fn, name, value), parameter, leftOut, target);
  // Alarms are plain CloudFormation, which an output that can hold it takes as it is.
  if (cloudFormation || carry === 'cdk') for (const a of configuredAlarms(model, catalog, config)) bp.cloudFormation[a.logicalId] ??= a.body;
  return bp;
}

/** `{ Ref: X }`, `{ 'Fn::GetAtt': [X, 'Arn'] }` or `{ 'Fn::Sub': text }` as an `Fn::Sub` string; undefined for anything else. */
export function cfnToSub(value: unknown): Sub | undefined {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return literalSub(String(value));
  if (!isPlainObject(value) || Object.keys(value).length !== 1) return undefined;
  if (typeof value['Ref'] === 'string') return `\${${value['Ref']}}`;
  if (typeof value['Fn::Sub'] === 'string') return value['Fn::Sub'];
  const att = value['Fn::GetAtt'];
  if (typeof att === 'string') return `\${${att}}`;
  if (Array.isArray(att) && att.every((x) => typeof x === 'string')) return `\${${att.join('.')}}`;
  return undefined;
}

/**
 * Services outside the nine kinds describe themselves with `emit.sam`. What that writes is carried over
 * where it does not need the SAM transform: environment variables of functions, and plain CloudFormation.
 */
function carryServices(
  bp: Blueprint,
  ctx: ModelContext,
  asCloudFormation: (emit: Record<string, unknown> | undefined) => boolean,
  setEnv: (fn: Resource, name: string, value: Sub) => void,
  parameter: (name: string, value: string, description?: string) => void,
  leftOut: (c: Connection, why: string) => void,
  target: string,
): void {
  const functions = new Map(bp.functions.map((f) => [f.id, f.resource]));
  /**
   * Applies what one emitter wrote, or says what in it has no meaning outside SAM. An output that writes
   * the service itself (`emit` is a function there) takes only the environment variables.
   */
  const carry = (t: TemplateBuilder, others: Set<string>, cloudFormation: boolean): string[] => {
    const problems: string[] = [];
    const variables: Array<[Resource, string, Sub]> = [];
    const parameters: Array<[string, string, string | undefined]> = [];
    const resources: Array<[string, Record<string, unknown>]> = [];
    const outputs: Blueprint['outputs'] = [];
    for (const [section, content] of Object.entries(cloudFormation ? t.template : {})) {
      if (section === 'Parameters' && isPlainObject(content)) {
        for (const [name, p] of Object.entries(content)) {
          if (isPlainObject(p) && p['Type'] === 'String' && p['Default'] !== undefined) parameters.push([name, String(p['Default']), typeof p['Description'] === 'string' ? p['Description'] : undefined]);
          else problems.push(`the parameter ${name} is not a text with a default`);
        }
      } else if (section === 'Outputs' && isPlainObject(content)) {
        for (const [name, o] of Object.entries(content)) {
          const value = isPlainObject(o) ? cfnToSub(o['Value']) : undefined;
          if (!isPlainObject(o) || value === undefined || Object.keys(o).some((k) => k !== 'Value' && k !== 'Description')) problems.push(`the output ${name} is more than a reference or a text`);
          else outputs.push({ name, value, ...(typeof o['Description'] === 'string' ? { description: o['Description'] } : {}) });
        }
      } else if (section !== 'Resources') problems.push(`it writes ${section}, which only a template has`);
    }
    for (const [id, body] of Object.entries(isPlainObject(t.template['Resources']) ? t.template['Resources'] : {})) {
      if (!isPlainObject(body)) continue;
      const fn = functions.get(id);
      if (fn) {
        const properties = isPlainObject(body['Properties']) ? body['Properties'] : {};
        const environment = isPlainObject(properties['Environment']) ? properties['Environment'] : {};
        const extra = [...Object.keys(body).filter((k) => k !== 'Properties'), ...Object.keys(properties).filter((k) => k !== 'Environment')];
        if (cloudFormation && extra.length > 0) problems.push(`it sets ${extra.join(' and ')} of the function ${id} through SAM`);
        for (const [name, value] of Object.entries(isPlainObject(environment['Variables']) ? environment['Variables'] : {})) {
          const text = cfnToSub(value);
          if (text === undefined) problems.push(`the value of the variable ${name} is a CloudFormation expression`);
          else variables.push([fn, name, text]);
        }
      } else if (!cloudFormation) continue;
      else if (others.has(id)) problems.push(`it changes ${id}, which this output writes itself`);
      else if (String(body['Type'] ?? '').startsWith('AWS::Serverless::')) problems.push(`${id} is a SAM resource`);
      else resources.push([id, body]);
    }
    if (problems.length > 0) return problems;
    for (const [fn, name, value] of variables) setEnv(fn, name, value);
    for (const p of parameters) parameter(...p);
    for (const o of outputs) if (!bp.outputs.some((x) => x.name === o.name)) bp.outputs.push(o);
    // Emitted parts of one resource add up, as they do in a template.
    const all = new TemplateBuilder();
    all.merge(['Resources'], bp.cloudFormation);
    for (const [id, body] of resources) all.merge(['Resources', id], body);
    bp.cloudFormation = (all.template['Resources'] ?? {}) as Blueprint['cloudFormation'];
    return [];
  };
  const services = new Set(bp.services.map((s) => s.resource.id));
  const others = new Set(ctx.model.resources.filter((r) => !services.has(r.id)).map((r) => r.logicalId));
  for (const { resource, kind } of bp.services) {
    if (!asCloudFormation(kind.emit)) continue;
    const t = new TemplateBuilder();
    kind.emit?.sam?.(resource, createEmitContext(ctx, t));
    const problems = carry(t, others, true);
    if (problems.length === 0) continue;
    const reason = `'${resource.label}' (${kind.title}) is only partly in the ${target} output: ${problems.join('; ')}.`;
    bp.unsupported.push({ resourceId: resource.id, reason });
    ctx.diag(UNSUPPORTED_CODE, reason, [resource]);
  }
  for (const c of bp.serviceArrows) {
    const t = new TemplateBuilder();
    const emit = ctx.catalog.rule(ctx.resource(c.from).kind, ctx.resource(c.to).kind)?.emit;
    emit?.sam?.(c, createEmitContext(ctx, t));
    const problems = carry(t, others, asCloudFormation(emit));
    if (problems.length > 0) leftOut(c, problems.join('; '));
  }
}

/** One piece of a `Fn::Sub` string. */
export type SubPart = { text: string } | { ref: string; attribute?: string };

/** Splits `${Orders.Arn}/index/*` into its references and literal text. `${!x}` is the literal `${x}`. */
export function parseSub(text: Sub, literals: Record<string, string> = {}): SubPart[] {
  const parts: SubPart[] = [];
  const push = (t: string) => {
    if (t === '') return;
    const last = parts[parts.length - 1];
    if (last && 'text' in last) last.text += t;
    else parts.push({ text: t });
  };
  const re = /\$\{(!?)([^}]*)\}/g;
  let at = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    push(text.slice(at, m.index));
    at = m.index + m[0].length;
    if (m[1] === '!') push(`\${${m[2]}}`);
    else if (/^[A-Za-z0-9]+(::[A-Za-z0-9]+)?(\.[A-Za-z0-9.]+)?$/.test(m[2])) {
      const dot = m[2].indexOf('.');
      if (dot < 0 && Object.prototype.hasOwnProperty.call(literals, m[2])) push(literals[m[2]]);
      else parts.push(dot < 0 ? { ref: m[2] } : { ref: m[2].slice(0, dot), attribute: m[2].slice(dot + 1) });
    } else push(m[0]);
  }
  push(text.slice(at));
  return parts;
}
