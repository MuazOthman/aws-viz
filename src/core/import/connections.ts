import { BUCKET, BUS, CLIENT, ENDPOINT, FUNCTION, QUEUE, SCHEDULE, TABLE, TOPIC } from '../kinds/aws/helpers.js';
import { hookError } from '../kinds/hooks.js';
import { parseHttpRoute } from '../labels.js';
import { cleanString, toLogicalId } from '../names.js';
import { compareStrings, deepEqual, isPlainObject } from '../util.js';
import { asList, ImportState, LabelParts, labelText, labelValue, pointer, referencesIn, subText } from './state.js';
import { Evidence, ImportedConnection, ImportedResource, RawResource } from './types.js';

const LOGICAL_ID = /^[A-Za-z][A-Za-z0-9]*$/;

const functions = (s: ImportState): Array<{ shape: ImportedResource; raw: RawResource }> =>
  [...s.shapes.values()]
    .filter((x) => x.kind === FUNCTION && s.raw.has(x.logicalId))
    .sort((a, b) => compareStrings(a.logicalId, b.logicalId))
    .map((shape) => ({ shape, raw: s.raw.get(shape.logicalId)! }));

const ofType = (s: ImportState, type: string): RawResource[] => [...s.raw.values()].filter((r) => r.type === type);

/** A shape that stands for something with no resource of its own: a schedule, an HTTP route, a client. */
function virtualShape(s: ImportState, kind: string, wantedId: string, label: string, properties: Record<string, string>, at: string, same: (x: ImportedResource) => boolean): ImportedResource {
  const existing = s.shapes.get(wantedId);
  if (existing && existing.kind === kind && !s.raw.has(wantedId) && same(existing)) return existing;
  const id = existing || s.raw.has(wantedId) ? s.freeName(wantedId) : wantedId;
  const props = { ...properties };
  const derived = s.catalog.kind(kind)?.nameOf?.(label) ?? toLogicalId(label);
  if (derived !== id && LOGICAL_ID.test(id)) props['logicalId'] = id;
  return s.addShape({ logicalId: id, kind, label, properties: props, managed: true, folded: [], pointer: at });
}

/** Options of the rule between two kinds, so that a filter with the name of an option can be told apart. */
function filterPairs(s: ImportState, from: string, to: string, filters: Array<[string, string]>, what: string): Array<[string, string]> {
  const options = s.catalog.rule(from, to)?.options ?? {};
  const out: Array<[string, string]> = [];
  for (const [key, value] of filters) {
    const text = labelValue(value);
    if (text === undefined || /[\s=]/.test(key) || key === '') {
      s.notImported(`${what}: the filter ${key}=${JSON.stringify(value)} can't be written in an arrow label, so it was left out.`);
      continue;
    }
    out.push([key in options || key.startsWith('filter.') ? `filter.${key}` : key, text]);
  }
  return out;
}

/** `{ a: ['x', 'y'] }` → pairs. Values that are not text can't be written in a label. */
function simpleFilters(policy: unknown, prefix: string, nested: boolean): { pairs: Array<[string, string]>; lossy: boolean } {
  const pairs: Array<[string, string]> = [];
  let lossy = false;
  if (!isPlainObject(policy)) return { pairs, lossy: policy !== undefined };
  for (const key of Object.keys(policy).sort()) {
    const value = policy[key];
    if (nested && isPlainObject(value) && (prefix !== '' || key === 'detail')) {
      const inner = simpleFilters(value, `${prefix}${key}.`, true);
      pairs.push(...inner.pairs);
      lossy = lossy || inner.lossy;
      continue;
    }
    if (!Array.isArray(value) || value.length === 0 || !value.every((v) => typeof v === 'string')) {
      lossy = true;
      continue;
    }
    for (const v of value as string[]) pairs.push([`${prefix}${key}`, v]);
  }
  return { pairs, lossy };
}

/** Options shared by SAM stream and queue events and `AWS::Lambda::EventSourceMapping`. */
function pollingOptions(s: ImportState, props: Record<string, unknown>, stream: boolean): Array<[string, string]> {
  const pairs: Array<[string, string]> = [];
  if (typeof props['BatchSize'] === 'number' && props['BatchSize'] !== 10) pairs.push(['batch', String(props['BatchSize'])]);
  if (typeof props['MaximumBatchingWindowInSeconds'] === 'number') pairs.push(['window', String(props['MaximumBatchingWindowInSeconds'])]);
  if (asList(props['FunctionResponseTypes']).includes('ReportBatchItemFailures')) pairs.push(['partial', 'true']);
  if (stream) {
    if (typeof props['StartingPosition'] === 'string' && props['StartingPosition'] !== 'TRIM_HORIZON') pairs.push(['start', props['StartingPosition']]);
    if (typeof props['MaximumRetryAttempts'] === 'number') pairs.push(['retries', String(props['MaximumRetryAttempts'])]);
    const onFailure = isPlainObject(props['DestinationConfig']) && isPlainObject(props['DestinationConfig']['OnFailure']) ? props['DestinationConfig']['OnFailure']['Destination'] : undefined;
    const dlq = s.target(onFailure);
    if (dlq?.kind === QUEUE) pairs.push(['dlq', dlq.logicalId]);
  } else {
    const scaling = props['ScalingConfig'];
    if (isPlainObject(scaling) && typeof scaling['MaximumConcurrency'] === 'number') pairs.push(['concurrency', String(scaling['MaximumConcurrency'])]);
  }
  return pairs;
}

function busFor(s: ImportState, busName: unknown, wantedId: string, at: string): ImportedResource | undefined {
  const known = s.target(busName);
  if (known) return known.kind === BUS ? known : undefined;
  if (busName !== undefined && typeof busName !== 'string') return undefined;
  // A bus that is not in the template: the default bus, or one named by a literal.
  const name = busName === undefined ? 'default' : busName.startsWith('arn:') ? busName.slice(busName.lastIndexOf('/') + 1) : busName;
  const existing = [...s.shapes.values()].find((x) => x.kind === BUS && !s.raw.has(x.logicalId) && (x.properties['external'] ?? 'default') === name);
  if (existing) return existing;
  if (name === 'default') return virtualShape(s, BUS, wantedId || 'Default', 'default', {}, at, () => true);
  const id = wantedId || toLogicalId(name) || 'Bus';
  return virtualShape(s, BUS, id, id, { external: name }, at, () => true);
}

const S3_EVENT_OF_DETAIL: Record<string, string> = { 'Object Deleted': 's3:ObjectRemoved:*', 'Object Restore Completed': 's3:ObjectRestore:*' };

function functionEvents(s: ImportState): void {
  for (const { shape: fn, raw } of functions(s)) {
    const events = raw.properties['Events'];
    if (!isPlainObject(events)) continue;
    for (const key of Object.keys(events).sort()) {
      const event = events[key];
      const at = pointer('Resources', raw.id, 'Properties', 'Events', key);
      if (!isPlainObject(event)) continue;
      const type = String(event['Type']);
      const props = isPlainObject(event['Properties']) ? event['Properties'] : {};
      const evidence = (detail: string): Evidence => ({ kind: 'event', detail: `${detail} (event '${key}' of '${raw.id}')`, pointer: at });
      const skipped = (why: string) => s.notImported(`The ${type} event '${key}' of '${raw.id}' was not turned into an arrow: ${why}.`);
      const parts: LabelParts = { words: [], pairs: [] };
      switch (type) {
        case 'S3': {
          const bucket = s.target(props['Bucket']);
          if (bucket?.kind !== BUCKET) {
            skipped('its bucket is not in the template');
            break;
          }
          const names = asList(props['Events']).map(String);
          if (!deepEqual(names, ['s3:ObjectCreated:*'])) parts.words.push(...names);
          const rules = isPlainObject(props['Filter']) && isPlainObject(props['Filter']['S3Key']) ? asList(props['Filter']['S3Key']['Rules']) : [];
          for (const rule of rules.filter(isPlainObject)) {
            const name = String(rule['Name']).toLowerCase();
            const value = typeof rule['Value'] === 'string' ? labelValue(rule['Value']) : undefined;
            if ((name === 'prefix' || name === 'suffix') && value !== undefined) parts.pairs.push([name, value]);
          }
          s.connect(bucket, fn, labelText(parts), evidence('S3 notification'));
          break;
        }
        case 'SNS': {
          const topic = s.target(props['Topic']);
          if (topic?.kind !== TOPIC) {
            skipped('its topic is not in the template');
            break;
          }
          const filter = simpleFilters(props['FilterPolicy'], '', false);
          if (filter.lossy) s.notImported(`The filter policy of the event '${key}' of '${raw.id}' has conditions that an arrow label can't express; only the plain values were kept.`);
          parts.pairs.push(...filterPairs(s, TOPIC, FUNCTION, filter.pairs, `Event '${key}' of '${raw.id}'`));
          s.connect(topic, fn, labelText(parts), { ...evidence('SNS subscription'), kind: 'subscription' });
          break;
        }
        case 'SQS': {
          const queue = s.target(props['Queue']);
          if (queue?.kind !== QUEUE) {
            skipped('its queue is not in the template');
            break;
          }
          parts.pairs.push(...pollingOptions(s, props, false));
          s.connect(queue, fn, labelText(parts), evidence('SQS trigger'));
          break;
        }
        case 'DynamoDB': {
          const table = s.target(props['Stream']);
          if (table?.kind !== TABLE) {
            skipped('its table is not in the template');
            break;
          }
          parts.pairs.push(...pollingOptions(s, props, true));
          s.connect(table, fn, labelText(parts), evidence('DynamoDB stream'));
          break;
        }
        case 'EventBridgeRule':
        case 'CloudWatchEvent': {
          const pattern = isPlainObject(props['Pattern']) ? props['Pattern'] : {};
          const detail = isPlainObject(pattern['detail']) ? pattern['detail'] : {};
          const bucket = asList(pattern['source']).includes('aws.s3') && isPlainObject(detail['bucket']) ? s.target(detail['bucket']['name']) : undefined;
          if (bucket?.kind === BUCKET) {
            for (const t of asList(pattern['detail-type']).map(String)) if (S3_EVENT_OF_DETAIL[t]) parts.words.push(S3_EVENT_OF_DETAIL[t]);
            const keyRule = isPlainObject(detail['object']) ? asList(detail['object']['key'])[0] : undefined;
            if (isPlainObject(keyRule)) {
              const wildcard = typeof keyRule['wildcard'] === 'string' ? /^([^*]*)\*([^*]*)$/.exec(keyRule['wildcard']) : null;
              const prefix = wildcard ? wildcard[1] : keyRule['prefix'];
              const suffix = wildcard ? wildcard[2] : keyRule['suffix'];
              if (typeof prefix === 'string' && prefix !== '' && labelValue(prefix)) parts.pairs.push(['prefix', labelValue(prefix)!]);
              if (typeof suffix === 'string' && suffix !== '' && labelValue(suffix)) parts.pairs.push(['suffix', labelValue(suffix)!]);
            }
            parts.pairs.push(['via', 'eventbridge']);
            s.connect(bucket, fn, labelText(parts), evidence('S3 events through EventBridge'));
            break;
          }
          const base = /^(.*?)Rule\d*$/.exec(key)?.[1] ?? '';
          const bus = busFor(s, props['EventBusName'], LOGICAL_ID.test(base) ? base : '', at);
          if (!bus) {
            skipped('its event bus could not be worked out');
            break;
          }
          const filter = simpleFilters(pattern, '', true);
          if (filter.lossy) s.notImported(`The pattern of the event '${key}' of '${raw.id}' has conditions that an arrow label can't express; only the plain values were kept.`);
          parts.pairs.push(...filterPairs(s, BUS, FUNCTION, filter.pairs, `Event '${key}' of '${raw.id}'`));
          if (isPlainObject(props['RetryPolicy']) && typeof props['RetryPolicy']['MaximumRetryAttempts'] === 'number') parts.pairs.push(['retries', String(props['RetryPolicy']['MaximumRetryAttempts'])]);
          const dlq = isPlainObject(props['DeadLetterConfig']) ? s.target(props['DeadLetterConfig']['Arn']) : undefined;
          if (dlq?.kind === QUEUE) parts.pairs.push(['dlq', dlq.logicalId]);
          s.connect(bus, fn, labelText(parts), evidence('EventBridge rule'));
          break;
        }
        case 'Schedule':
        case 'ScheduleV2': {
          const expression = type === 'Schedule' ? props['Schedule'] : props['ScheduleExpression'];
          const settings: Record<string, string> = {};
          if (typeof expression === 'string' && /^(rate|cron|at)\(.+\)$/.test(expression)) settings['expression'] = expression;
          else if (typeof expression === 'string') s.notImported(`The schedule '${key}' of '${raw.id}' has the expression '${expression}', which aws-viz can't write; set it on the shape.`);
          if (type === 'ScheduleV2' && typeof props['ScheduleExpressionTimezone'] === 'string') settings['timezone'] = props['ScheduleExpressionTimezone'];
          const base = key.endsWith('TimerRule') && key.length > 'TimerRule'.length ? key.slice(0, -'TimerRule'.length) : key;
          const id = LOGICAL_ID.test(base) ? base : toLogicalId(base) || 'Schedule';
          const schedule = virtualShape(s, SCHEDULE, id, id, settings, at, (x) => deepEqual(x.properties, { ...x.properties, ...settings }));
          s.connect(schedule, fn, '', evidence('Schedule'));
          break;
        }
        case 'HttpApi':
        case 'Api': {
          const method = typeof props['Method'] === 'string' && props['Method'] !== '*' ? props['Method'].toUpperCase() : 'ANY';
          const path = typeof props['Path'] === 'string' ? props['Path'] : '/{proxy+}';
          const label = `${method} ${path}`;
          if (!parseHttpRoute(label)) {
            skipped(`'${label}' is not a route aws-viz can write`);
            break;
          }
          const wanted = key.endsWith('Api') && key.length > 3 && LOGICAL_ID.test(key.slice(0, -3)) ? key.slice(0, -3) : cleanString(label) || 'Route';
          const endpoint = virtualShape(s, ENDPOINT, wanted, label, {}, at, (x) => x.label === label);
          const c = s.connect(endpoint, fn, '', evidence(`${type === 'Api' ? 'REST' : 'HTTP'} API route ${label}`));
          const api = referencesIn(props[type === 'Api' ? 'RestApiId' : 'ApiId'])[0]?.id;
          const apiRaw = api !== undefined ? s.raw.get(api) : undefined;
          if (apiRaw && (apiRaw.type === 'AWS::Serverless::HttpApi' || apiRaw.type === 'AWS::Serverless::Api')) s.fold(apiRaw.id, c ?? endpoint);
          break;
        }
        default:
          skipped('aws-viz has no arrow for this kind of event');
      }
    }
  }
}

function eventSourceMappings(s: ImportState): void {
  for (const m of ofType(s, 'AWS::Lambda::EventSourceMapping')) {
    const fn = s.target(m.properties['FunctionName']);
    const ref = referencesIn(m.properties['EventSourceArn'])[0];
    const source = s.shapeFor(ref?.id);
    if (fn?.kind !== FUNCTION || !source || (source.kind !== QUEUE && source.kind !== TABLE)) continue;
    const label = labelText({ words: [], pairs: pollingOptions(s, m.properties, source.kind === TABLE) });
    const c = s.connect(source, fn, label, { kind: 'event', detail: `event source mapping '${m.id}'`, pointer: pointer('Resources', m.id) });
    s.fold(m.id, c);
  }
}

function subscriptions(s: ImportState): void {
  const subscribe = (topic: ImportedResource | undefined, props: Record<string, unknown>, at: string, what: string): ImportedConnection | undefined => {
    const target = s.target(props['Endpoint']);
    if (topic?.kind !== TOPIC || !target || (target.kind !== QUEUE && target.kind !== FUNCTION)) return undefined;
    const filter = simpleFilters(props['FilterPolicy'], '', false);
    if (filter.lossy) s.notImported(`The filter policy of ${what} has conditions that an arrow label can't express; only the plain values were kept.`);
    const parts: LabelParts = { words: [], pairs: filterPairs(s, TOPIC, target.kind, filter.pairs, what) };
    if (target.kind === QUEUE && (props['RawMessageDelivery'] === true || props['RawMessageDelivery'] === 'true')) parts.pairs.push(['raw', 'true']);
    return s.connect(topic, target, labelText(parts), { kind: 'subscription', detail: what, pointer: at });
  };
  for (const sub of ofType(s, 'AWS::SNS::Subscription')) {
    const c = subscribe(s.target(sub.properties['TopicArn']), sub.properties, pointer('Resources', sub.id), `subscription '${sub.id}'`);
    if (c) s.fold(sub.id, c);
  }
  for (const topic of ofType(s, 'AWS::SNS::Topic')) {
    asList(topic.properties['Subscription']).forEach((item, i) => {
      if (isPlainObject(item)) subscribe(s.shapeFor(topic.id), item, pointer('Resources', topic.id, 'Properties', 'Subscription', i), `subscription ${i + 1} of '${topic.id}'`);
    });
  }
}

/** A queue policy says who may deliver to a queue. The arrows into the queue already say that. */
function queuePolicies(s: ImportState): void {
  for (const policy of ofType(s, 'AWS::SQS::QueuePolicy')) {
    const queues = asList(policy.properties['Queues']).map((q) => s.target(q));
    if (queues.length > 0 && queues.every((q) => q?.kind === QUEUE)) s.fold(policy.id, queues[0]);
  }
}

function apis(s: ImportState): void {
  const childTypes = ['AWS::ApiGatewayV2::Route', 'AWS::ApiGatewayV2::Integration', 'AWS::ApiGatewayV2::Deployment', 'AWS::ApiGatewayV2::Stage'];
  for (const api of ofType(s, 'AWS::ApiGatewayV2::Api')) {
    const children = [...s.raw.values()].filter((r) => childTypes.includes(r.type) && referencesIn(r.properties['ApiId'])[0]?.id === api.id);
    const routes = children.filter((r) => r.type === 'AWS::ApiGatewayV2::Route').sort((a, b) => compareStrings(a.id, b.id));
    const webSocket = s.shapes.get(api.id);
    const drawn: Array<{ shape: ImportedResource; arrow: ImportedConnection | undefined }> = [];
    const unused: RawResource[] = [];
    for (const route of routes) {
      const integration = s.raw.get(referencesIn(route.properties['Target'])[0]?.id ?? '');
      const fn = integration ? s.target(integration.properties['IntegrationUri']) : undefined;
      const key = typeof route.properties['RouteKey'] === 'string' ? route.properties['RouteKey'] : '$default';
      const at = pointer('Resources', route.id);
      if (fn?.kind !== FUNCTION) {
        s.notImported(`The route '${key}' of '${api.id}' does not lead to a function of this template, so no arrow was drawn for it.`);
        unused.push(route, ...(integration ? [integration] : []));
        continue;
      }
      let from = webSocket;
      let label = key;
      if (!from) {
        const routeLabel = parseHttpRoute(key) ? `${parseHttpRoute(key)!.method} ${parseHttpRoute(key)!.path}` : 'ANY /{proxy+}';
        from = virtualShape(s, ENDPOINT, cleanString(routeLabel) || 'Route', routeLabel, {}, at, (x) => x.label === routeLabel);
        label = '';
      }
      const c = s.connect(from, fn, label, { kind: 'event', detail: `route '${key}' of '${api.id}'`, pointer: at });
      drawn.push({ shape: from, arrow: c });
      s.fold(route.id, c ?? from);
      if (integration) s.fold(integration.id, c ?? from);
    }
    const owner = webSocket ?? drawn[0]?.shape;
    if (!owner) continue;
    if (!webSocket) s.fold(api.id, owner);
    for (const child of [...children.filter((r) => r.type !== 'AWS::ApiGatewayV2::Route' && r.type !== 'AWS::ApiGatewayV2::Integration'), ...unused]) s.fold(child.id, owner);
    for (const child of children.filter((r) => r.type === 'AWS::ApiGatewayV2::Integration')) s.fold(child.id, owner);
  }
}

function eventRules(s: ImportState): void {
  for (const rule of ofType(s, 'AWS::Events::Rule')) {
    const at = pointer('Resources', rule.id);
    const targets = asList(rule.properties['Targets']).filter(isPlainObject);
    const fns = targets.map((t) => ({ t, fn: s.target(t['Arn']) })).filter((x) => x.fn?.kind === FUNCTION);
    if (fns.length === 0) continue;
    const expression = rule.properties['ScheduleExpression'];
    if (typeof expression === 'string') {
      const settings: Record<string, string> = /^(rate|cron|at)\(.+\)$/.test(expression) ? { expression } : {};
      const schedule = s.addShape({ logicalId: rule.id, kind: SCHEDULE, label: rule.id, cfnType: rule.type, properties: settings, managed: true, folded: [], pointer: at }, rule.id);
      for (const { fn } of fns) s.connect(schedule, fn!, '', { kind: 'event', detail: `schedule rule '${rule.id}'`, pointer: at });
      continue;
    }
    const bus = busFor(s, rule.properties['EventBusName'], '', at);
    if (!bus) continue;
    const filter = simpleFilters(rule.properties['EventPattern'], '', true);
    if (filter.lossy) s.notImported(`The pattern of the rule '${rule.id}' has conditions that an arrow label can't express; only the plain values were kept.`);
    for (const { t, fn } of fns) {
      const parts: LabelParts = { words: [], pairs: filterPairs(s, BUS, FUNCTION, filter.pairs, `Rule '${rule.id}'`) };
      if (isPlainObject(t['RetryPolicy']) && typeof t['RetryPolicy']['MaximumRetryAttempts'] === 'number') parts.pairs.push(['retries', String(t['RetryPolicy']['MaximumRetryAttempts'])]);
      const dlq = isPlainObject(t['DeadLetterConfig']) ? s.target(t['DeadLetterConfig']['Arn']) : undefined;
      if (dlq?.kind === QUEUE) parts.pairs.push(['dlq', dlq.logicalId]);
      const c = s.connect(bus, fn!, labelText(parts), { kind: 'event', detail: `rule '${rule.id}'`, pointer: at });
      s.fold(rule.id, c);
    }
  }
}

/** A permission that lets a service call a function belongs to the arrow from that service. */
function lambdaPermissions(s: ImportState): void {
  for (const p of ofType(s, 'AWS::Lambda::Permission')) {
    const fn = s.target(p.properties['FunctionName']);
    const source = s.target(p.properties['SourceArn']);
    if (fn?.kind !== FUNCTION || !source) continue;
    const arrows = s.between(source.logicalId, fn.logicalId);
    if (arrows.length > 0) s.fold(p.id, arrows[0]);
  }
}

// ---------------------------------------------------------------------------------------------
// Permissions

interface Statement {
  actions: string[];
  resources: unknown[];
  condition: unknown;
  evidence: Evidence;
}

interface Access {
  fn: ImportedResource;
  target: ImportedResource;
  prefix: string;
  read: boolean;
  write: boolean;
  remove: boolean;
  list: boolean;
  evidence: Evidence[];
}

/** SAM policy templates: the parameter that names the resource, and what the policy allows. */
const POLICY_TEMPLATES: Record<string, { parameter: string; kind: string; read?: boolean; write?: boolean; remove?: boolean; list?: boolean }> = {
  DynamoDBCrudPolicy: { parameter: 'TableName', kind: TABLE, read: true, write: true },
  DynamoDBReadPolicy: { parameter: 'TableName', kind: TABLE, read: true },
  DynamoDBWritePolicy: { parameter: 'TableName', kind: TABLE, write: true },
  S3ReadPolicy: { parameter: 'BucketName', kind: BUCKET, read: true, list: true },
  S3WritePolicy: { parameter: 'BucketName', kind: BUCKET, write: true },
  S3CrudPolicy: { parameter: 'BucketName', kind: BUCKET, read: true, write: true, remove: true, list: true },
  S3FullAccessPolicy: { parameter: 'BucketName', kind: BUCKET, read: true, write: true, remove: true, list: true },
  SQSSendMessagePolicy: { parameter: 'QueueName', kind: QUEUE, write: true },
  SNSPublishMessagePolicy: { parameter: 'TopicName', kind: TOPIC, write: true },
  EventBridgePutEventsPolicy: { parameter: 'EventBusName', kind: BUS, write: true },
  LambdaInvokePolicy: { parameter: 'FunctionName', kind: FUNCTION, write: true },
};
/** Policy templates that only let a function read its own trigger; the trigger's arrow already says that. */
const TRIGGER_TEMPLATES = new Set(['SQSPollerPolicy', 'DynamoDBStreamReadPolicy', 'KinesisStreamReadPolicy']);
const QUIET_ACTIONS = /^(logs|xray|cloudwatch):/;

const any = (actions: string[], re: RegExp): boolean => actions.some((a) => re.test(a));

function classify(kind: string, actions: string[]): { read: boolean; write: boolean; remove: boolean; list: boolean } | undefined {
  const none = { read: false, write: false, remove: false, list: false };
  const all = actions.includes('*');
  switch (kind) {
    case TABLE: {
      const read = all || any(actions, /^dynamodb:(\*|Get|BatchGet|Query|Scan|ConditionCheck|PartiQLSelect)/);
      const write = all || any(actions, /^dynamodb:(\*|Put|Update|Delete|BatchWrite|PartiQL(Insert|Update|Delete))/);
      return read || write ? { ...none, read, write } : undefined;
    }
    case BUCKET: {
      const r = { read: all || any(actions, /^s3:(\*|Get)/), write: all || any(actions, /^s3:(\*|Put)/), remove: all || any(actions, /^s3:(\*|Delete)/), list: all || any(actions, /^s3:(\*|List)/) };
      return r.read || r.write || r.remove || r.list ? r : undefined;
    }
    case QUEUE:
      return all || any(actions, /^sqs:(\*|SendMessage)/) ? { ...none, write: true } : undefined;
    case TOPIC:
      return all || any(actions, /^sns:(\*|Publish)/) ? { ...none, write: true } : undefined;
    case BUS:
      return all || any(actions, /^events:(\*|PutEvents)/) ? { ...none, write: true } : undefined;
    case FUNCTION:
      return all || any(actions, /^lambda:(\*|Invoke)/) ? { ...none, write: true } : undefined;
    case ENDPOINT:
      return all || any(actions, /^execute-api:(\*|ManageConnections|Invoke)/) ? { ...none, write: true } : undefined;
    default:
      // A generic box, or a kind from another plugin: the permission shows that the function uses it.
      return { ...none, write: true };
  }
}

function statementsOf(document: unknown, at: string, what: string): Statement[] {
  const out: Statement[] = [];
  const list = isPlainObject(document) ? asList(document['Statement']) : [];
  list.forEach((st, i) => {
    if (!isPlainObject(st) || st['Effect'] === 'Deny') return;
    out.push({
      actions: asList(st['Action']).map(String),
      resources: asList(st['Resource']),
      condition: st['Condition'],
      evidence: { kind: 'policy', detail: what, pointer: `${at}/Statement/${i}` },
    });
  });
  return out;
}

/** Roles that functions of the template run as, and the policies attached to them. They are drawn as arrows. */
function rolesInUse(s: ImportState): Map<string, { users: ImportedResource[]; attached: RawResource[] }> {
  const roles = new Map<string, { users: ImportedResource[]; attached: RawResource[] }>();
  for (const { shape: fn, raw } of functions(s)) {
    const role = referencesIn(raw.properties['Role'])[0]?.id;
    if (role === undefined || s.raw.get(role)?.type !== 'AWS::IAM::Role') continue;
    (roles.get(role) ?? roles.set(role, { users: [], attached: [] }).get(role)!).users.push(fn);
  }
  for (const extra of [...ofType(s, 'AWS::IAM::Policy'), ...ofType(s, 'AWS::IAM::ManagedPolicy')]) {
    for (const ref of referencesIn(extra.properties['Roles'])) roles.get(ref.id)?.attached.push(extra);
  }
  return roles;
}

function claimRoles(s: ImportState): void {
  for (const [roleId, role] of rolesInUse(s)) {
    s.fold(roleId, role.users[0]);
    for (const extra of role.attached) s.fold(extra.id, role.users[0]);
  }
}

function policies(s: ImportState): void {
  const groups = new Map<string, Access>();
  const access = (fn: ImportedResource, target: ImportedResource, prefix: string): Access => {
    const key = `${fn.logicalId}\u0000${target.logicalId}\u0000${prefix}`;
    return groups.get(key) ?? groups.set(key, { fn, target, prefix, read: false, write: false, remove: false, list: false, evidence: [] }).get(key)!;
  };
  const record = (a: Access, what: { read?: boolean; write?: boolean; remove?: boolean; list?: boolean }, evidence: Evidence) => {
    a.read = a.read || what.read === true;
    a.write = a.write || what.write === true;
    a.remove = a.remove || what.remove === true;
    a.list = a.list || what.list === true;
    a.evidence.push(evidence);
  };

  const apply = (fn: ImportedResource, st: Statement) => {
    const unresolved: string[] = [];
    for (const resource of st.resources) {
      const text = subText(resource) ?? JSON.stringify(resource);
      let target = s.target(resource);
      if (!target && any(st.actions, /^events:(\*|PutEvents)/)) {
        const name = /event-bus\/([A-Za-z0-9._-]+)$/.exec(text)?.[1];
        if (name !== undefined) target = busFor(s, name, '', st.evidence.pointer);
      }
      if (!target || target.logicalId === fn.logicalId) {
        unresolved.push(text);
        continue;
      }
      const what = classify(target.kind, st.actions);
      if (!what) {
        // Reading a queue or stream that triggers the function is part of the trigger's arrow.
        if (s.between(target.logicalId, fn.logicalId).length === 0) unresolved.push(text);
        continue;
      }
      // Reading what triggers the function, for a kind the function can't point at.
      if (s.catalog.rule(target.kind, fn.kind)?.import && !s.canConnect(fn, target) && s.between(target.logicalId, fn.logicalId).length > 0) continue;
      // Writing to the queue that a trigger names as dlq= is part of that trigger's arrow.
      const failureQueue = target.kind === QUEUE && any(st.actions, /^sqs:SendMessage$/) && st.actions.length === 1;
      if (failureQueue && s.connections.some((c) => c.to === fn.logicalId && new RegExp(`(^|[;\\n])\\s*dlq=${target!.logicalId}\\s*($|[;\\n])`).test(c.label))) continue;
      let prefix = '';
      if (target.kind === BUCKET) {
        const after = text.slice(text.lastIndexOf('}') + 1);
        if (after.startsWith('/')) prefix = after.slice(1).replace(/\*$/, '');
        else {
          const like = isPlainObject(st.condition) && isPlainObject(st.condition['StringLike']) ? asList(st.condition['StringLike']['s3:prefix'])[0] : undefined;
          if (typeof like === 'string') prefix = like.replace(/\*$/, '');
        }
      }
      record(access(fn, target, prefix), what, st.evidence);
    }
    if (unresolved.length > 0 && !st.actions.every((a) => QUIET_ACTIONS.test(a))) {
      s.notImported(`A permission of '${fn.logicalId}' was not turned into an arrow: ${st.actions.join(', ')} on ${unresolved.join(', ')}.`);
    }
  };

  for (const { shape: fn, raw } of functions(s)) {
    asList(raw.properties['Policies']).forEach((policy, i) => {
      const at = pointer('Resources', raw.id, 'Properties', 'Policies', i);
      if (!isPlainObject(policy)) return; // The name of a managed policy.
      if (policy['Statement'] !== undefined) {
        for (const st of statementsOf(policy, at, `policy of '${raw.id}'`)) apply(fn, st);
        return;
      }
      const name = Object.keys(policy)[0];
      const template = POLICY_TEMPLATES[name];
      if (!template) {
        if (!TRIGGER_TEMPLATES.has(name)) s.notImported(`The policy ${name} of '${raw.id}' was not turned into an arrow.`);
        return;
      }
      const parameter = isPlainObject(policy[name]) ? policy[name][template.parameter] : undefined;
      const evidence: Evidence = { kind: 'policy', detail: `${name} of '${raw.id}'`, pointer: at };
      const target = s.target(parameter) ?? (template.kind === BUS && typeof parameter === 'string' ? busFor(s, parameter, '', at) : undefined);
      if (!target || target.kind !== template.kind || target.logicalId === fn.logicalId) {
        s.notImported(`The policy ${name} of '${raw.id}' names something that is not in the template, so no arrow was drawn for it.`);
        return;
      }
      record(access(fn, target, ''), template, evidence);
    });
  }
  for (const [roleId, { users, attached }] of [...rolesInUse(s)].sort(([a], [b]) => compareStrings(a, b))) {
    const role = s.raw.get(roleId)!;
    const statements: Statement[] = [];
    asList(role.properties['Policies']).forEach((p, i) => {
      if (isPlainObject(p)) statements.push(...statementsOf(p['PolicyDocument'], pointer('Resources', roleId, 'Properties', 'Policies', i, 'PolicyDocument'), `role '${roleId}'`));
    });
    for (const extra of attached) statements.push(...statementsOf(extra.properties['PolicyDocument'], pointer('Resources', extra.id, 'Properties', 'PolicyDocument'), `policy '${extra.id}'`));
    for (const fn of users) for (const st of statements) apply(fn, st);
  }

  for (const a of [...groups.values()].sort((x, y) => compareStrings(x.fn.logicalId, y.fn.logicalId) || compareStrings(x.target.logicalId, y.target.logicalId) || compareStrings(x.prefix, y.prefix))) {
    const parts: LabelParts = { words: [], pairs: [] };
    if (a.target.kind === TABLE || a.target.kind === BUCKET) {
      const read = a.read || (a.list && !a.write);
      if (read && !a.write) parts.words.push('read');
      else if (a.write && !read) parts.words.push('write');
    }
    if (a.target.kind === BUCKET) {
      const prefix = a.prefix !== '' ? labelValue(a.prefix) : undefined;
      if (a.prefix !== '' && prefix === undefined) s.notImported(`The prefix '${a.prefix}' on the access of '${a.fn.logicalId}' to '${a.target.logicalId}' can't be written in an arrow label.`);
      if (prefix !== undefined) parts.pairs.push(['prefix', prefix]);
      if (a.remove) parts.pairs.push(['delete', 'true']);
      if (a.list) parts.pairs.push(['list', 'true']);
    }
    for (const e of a.evidence) s.connect(a.fn, a.target, labelText(parts), e);
  }
}

/** The only trace a browser upload leaves is a CORS rule on the bucket that allows PUT. */
function browserUploads(s: ImportState): void {
  for (const shape of [...s.shapes.values()].sort((a, b) => compareStrings(a.logicalId, b.logicalId))) {
    if (shape.kind !== BUCKET) continue;
    const cors = s.raw.get(shape.logicalId)?.properties['CorsConfiguration'];
    const rules = isPlainObject(cors) ? asList(cors['CorsRules']).filter(isPlainObject) : [];
    if (!rules.some((r) => asList(r['AllowedMethods']).some((m) => m === 'PUT' || m === 'POST'))) continue;
    const at = pointer('Resources', shape.logicalId, 'Properties', 'CorsConfiguration');
    const client = virtualShape(s, CLIENT, 'Client', 'Client', {}, at, () => true);
    s.connect(client, shape, '', { kind: 'policy', detail: `CORS rule of '${shape.logicalId}' allows uploads from a browser`, pointer: at });
  }
}

/** Arrows that the rules of the catalog recognise themselves. */
function arrowsFromCatalog(s: ImportState): void {
  for (const rule of s.catalog.rules) {
    if (!rule.import) continue;
    try {
      const resources = [...s.raw.values()].map((r) => ({ id: r.id, type: r.type, properties: r.properties }));
      for (const a of rule.import.arrows(resources, (value) => referencesIn(value).map((r) => r.id))) {
        const from = s.shapeFor(a.from);
        const to = s.shapeFor(a.to);
        if (!s.raw.has(a.evidence)) throw new Error(`'${a.evidence}' is not a resource of the template`);
        if (from?.kind !== rule.from || to?.kind !== rule.to) {
          s.notImported(`An arrow from '${a.from}' to '${a.to}' (${a.because}) was left out: they are not a ${s.catalog.kind(rule.from)?.title ?? rule.from} and a ${s.catalog.kind(rule.to)?.title ?? rule.to} of this template.`);
          continue;
        }
        s.fold(a.evidence, s.connect(from, to, a.label ?? '', { kind: 'event', detail: a.because, pointer: pointer('Resources', a.evidence) }));
      }
    } catch (e) {
      s.notImported(`Arrows from ${rule.from} to ${rule.to} were not looked for, because the plugin that adds them failed: ${hookError(e)}.`);
    }
  }
}

export function findStrongConnections(s: ImportState): void {
  functionEvents(s);
  eventSourceMappings(s);
  subscriptions(s);
  queuePolicies(s);
  apis(s);
  eventRules(s);
  arrowsFromCatalog(s);
  lambdaPermissions(s);
  claimRoles(s);
  browserUploads(s);
}

/** Permissions of functions. Runs once every resource has a shape, so that a permission on a plain box is an arrow too. */
export function findPolicyConnections(s: ImportState): void {
  policies(s);
}

/** Environment variables and DependsOn: enough to suggest an arrow, not enough to state it. */
export function findWeakConnections(s: ImportState): void {
  const weak = (from: ImportedResource, to: ImportedResource, evidence: Evidence, eitherWay: boolean) => {
    const existing = [...s.between(from.logicalId, to.logicalId), ...(eitherWay ? s.between(to.logicalId, from.logicalId) : [])];
    if (existing.length > 0) {
      for (const c of existing) s.addEvidence(c, evidence);
      return;
    }
    if (eitherWay && !s.canConnect(from, to) && s.canConnect(to, from)) s.connect(to, from, '', evidence);
    else if (s.canConnect(from, to)) s.connect(from, to, '', evidence);
  };
  for (const { shape: fn, raw } of functions(s)) {
    const env = raw.properties['Environment'];
    const variables = isPlainObject(env) && isPlainObject(env['Variables']) ? env['Variables'] : {};
    for (const name of Object.keys(variables).sort()) {
      const targets = new Set<ImportedResource>();
      for (const ref of referencesIn(variables[name])) {
        const t = s.shapeFor(ref.id);
        if (t && t.logicalId !== fn.logicalId) targets.add(t);
      }
      for (const t of targets) weak(fn, t, { kind: 'environment', detail: `environment variable '${name}' of '${raw.id}' refers to '${t.logicalId}'`, pointer: pointer('Resources', raw.id, 'Properties', 'Environment', 'Variables', name) }, false);
    }
  }
  for (const r of [...s.raw.values()]) {
    const from = s.shapeFor(r.id);
    if (!from) continue;
    for (const dep of asList(r.body['DependsOn'])) {
      const to = typeof dep === 'string' ? s.shapeFor(dep) : undefined;
      if (!to || to.logicalId === from.logicalId) continue;
      weak(from, to, { kind: 'dependsOn', detail: `'${r.id}' depends on '${String(dep)}'`, pointer: pointer('Resources', r.id, 'DependsOn') }, true);
    }
  }
}
