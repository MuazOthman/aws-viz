import { Connection, Resource } from '../../model.js';
import { deepEqual } from '../../util.js';
import { ConnectionRule, defineConnection, defineKind, EmitContext, ModelContext, Plugin } from '../registry.js';
import { BUCKET, BUS, FUNCTION, QUEUE, SCHEDULE, TOPIC, eventPattern, grant, namedQueue, tagsOf, words } from './helpers.js';
import { KINESIS_READ } from './kinesis.js';
import { PIPE, STREAM, WORKFLOW, Statement, busRuleArn, busRuleId, checkS3DetailTypes, emitServiceRole, externalOf, grantsOf, isFifo, pairId, problem, pushPolicyStatement, s3DeliveryStatement, s3EventMatch, servicePrincipalStatement, statementOf } from './common.js';

// ============================================================================================
// EventBridge rules to more targets, S3 notifications to queues and topics, Scheduler and Pipes (E-17)

const DELIVERY: Record<string, { action: string; what: string }> = {
  [QUEUE]: { action: 'sqs:SendMessage', what: 'queue' },
  [TOPIC]: { action: 'sns:Publish', what: 'topic' },
  [WORKFLOW]: { action: 'states:StartExecution', what: 'workflow' },
  [BUS]: { action: 'events:PutEvents', what: 'event bus' },
  [FUNCTION]: { action: 'lambda:InvokeFunction', what: 'function' },
};

const isDefaultBus = (b: Resource): boolean => b.settings['external'] === 'default';

/** What a FIFO queue or topic needs with every message. */
function groupOf(c: Connection, fallback: string): string {
  return typeof c.options['group'] === 'string' ? c.options['group'] : fallback;
}

const GROUP = { group: { type: 'string' as const, doc: 'Message group ID, for a FIFO queue. Defaults to the name of the sender.' } };

/** Lets one service deliver to a queue or topic, in the single resource policy that queue or topic has. */
function allowDelivery(ctx: EmitContext, target: Resource, service: string, sourceArn: unknown): string | undefined {
  if (externalOf(target) !== undefined) return undefined;
  if (target.kind === QUEUE) return pushPolicyStatement(ctx, target, 'AWS::SQS::QueuePolicy', servicePrincipalStatement(service, 'sqs:SendMessage', { 'Fn::GetAtt': [target.logicalId, 'Arn'] }, sourceArn));
  if (target.kind === TOPIC) return pushPolicyStatement(ctx, target, 'AWS::SNS::TopicPolicy', servicePrincipalStatement(service, 'sns:Publish', { Ref: target.logicalId }, sourceArn));
  return undefined;
}

function warnExternalPolicy(ctx: ModelContext, c: Connection, target: Resource, service: string): void {
  if (externalOf(target) === undefined || (target.kind !== QUEUE && target.kind !== TOPIC)) return;
  problem(ctx, 'AVZ353', `'${target.label}' already exists (external=), so aws-viz can't add the policy that lets ${service} deliver to it.`, [c], `Add a statement to its policy that allows ${DELIVERY[target.kind].action} for the service ${service}.`);
}

// --------------------------------------------------------------------------------------------
// Event bus → queue, topic, workflow, event bus

function busRule(to: string): ConnectionRule {
  const d = DELIVERY[to];
  const needsRole = to === WORKFLOW || to === BUS;
  return defineConnection({
    from: BUS, to, intent: to === BUS ? 'forward' : to === WORKFLOW ? 'start' : 'subscribe', filters: 'event-pattern', since: '0.2',
    options: {
      retries: { type: 'number', integer: true, min: 0, max: 185, doc: 'Delivery attempts after the first.' },
      dlq: { type: 'string', doc: 'Name of a queue that receives events that could not be delivered.' },
      ...(to === QUEUE ? GROUP : {}),
    },
    defaultDoc: 'Error if there is no filter',
    creates: needsRole ? `Rule, target and a role with \`${d.action}\` on that ${d.what} only` : `Rule, target and a statement in the ${d.what}'s policy for that rule only`,
    resolve(c, ctx) {
      const b = ctx.resource(c.from);
      const target = ctx.resource(c.to);
      namedQueue(ctx, c, c.options['dlq']);
      if (Object.keys(c.filters).length === 0) {
        ctx.diag('AVZ305', `The rule from '${b.label}' to '${target.label}' has no filter, so it would match nothing.`, [c], "Label the arrow with what to match, for example 'source=orders; detail-type=OrderPlaced'.");
      }
      if (c.from === c.to) {
        ctx.diag('AVZ301', `'${b.label}' can't forward events to itself.`, [c]);
        return;
      }
      grant(c, b, target, [d.action], [ctx.arnSub(target)]);
      warnExternalPolicy(ctx, c, target, 'events.amazonaws.com');
    },
    emit: {
      sam(c, ctx) {
        if (c.grants.length === 0) return;
        const b = ctx.resource(c.from);
        const target = ctx.resource(c.to);
        const rule = busRuleId(ctx, c);
        const t: Record<string, unknown> = { Id: 'Target', Arn: ctx.arn(target) };
        if (needsRole) {
          emitServiceRole(ctx, b.id, `${rule}Role`, 'events.amazonaws.com', c.grants.map((g) => statementOf(g, ctx)));
          t['RoleArn'] = { 'Fn::GetAtt': [`${rule}Role`, 'Arn'] };
        } else allowDelivery(ctx, target, 'events.amazonaws.com', ctx.sub(busRuleArn(ctx, c)));
        if (target.kind === QUEUE && isFifo(target)) t['SqsParameters'] = { MessageGroupId: groupOf(c, b.logicalId) };
        if (typeof c.options['retries'] === 'number') t['RetryPolicy'] = { MaximumRetryAttempts: c.options['retries'] };
        const dlq = typeof c.options['dlq'] === 'string' ? ctx.byName(c.options['dlq'], QUEUE) : undefined;
        if (dlq) t['DeadLetterConfig'] = { Arn: ctx.arn(dlq) };
        const props: Record<string, unknown> = { EventPattern: eventPattern(c.filters), State: 'ENABLED', Targets: [t] };
        if (!isDefaultBus(b)) props['EventBusName'] = ctx.ref(b);
        ctx.t.resource(b.id, rule, { Type: 'AWS::Events::Rule', Properties: props });
      },
    },
  });
}

// --------------------------------------------------------------------------------------------
// Bucket → queue, topic, event bus

const S3_OPTIONS = {
  prefix: { type: 'string' as const, doc: 'Only keys that start with this.', example: 'uploads/' },
  suffix: { type: 'string' as const, doc: 'Only keys that end with this.', example: '.jpg' },
};

function s3Events(c: Connection): string[] {
  return words(c).length > 0 ? words(c) : ['s3:ObjectCreated:*'];
}

function refuseExternalBucket(ctx: ModelContext, c: Connection, b: Resource): boolean {
  if (externalOf(b) === undefined) return false;
  problem(ctx, 'AVZ352', `Bucket '${b.label}' already exists (external=), so its notifications can't be set from the diagram.`, [c], 'Set the notification on the bucket where it is defined, or let aws-viz create the bucket.');
  return true;
}

function bucketRule(to: typeof QUEUE | typeof TOPIC): ConnectionRule {
  const d = DELIVERY[to];
  return defineConnection({
    from: BUCKET, to, intent: 'trigger', words: 's3-events', options: { ...S3_OPTIONS }, since: '0.2',
    defaultDoc: '`s3:ObjectCreated:*`', creates: `Notification, and a statement in the ${d.what}'s policy that admits S3 from this account`,
    resolve(c, ctx) {
      const b = ctx.resource(c.from);
      const target = ctx.resource(c.to);
      if (refuseExternalBucket(ctx, c, b)) return;
      if (isFifo(target)) {
        ctx.diag('AVZ301', `S3 can't send notifications to a FIFO ${d.what}, and '${target.label}' is one ('${b.label}' → '${target.label}').`, [c], to === QUEUE ? 'Draw the bucket to an event bus and the bus to the queue, or remove fifo from the queue.' : 'Remove fifo from the topic.');
        return;
      }
      grant(c, b, target, [d.action], [ctx.arnSub(target)]);
      warnExternalPolicy(ctx, c, target, 's3.amazonaws.com');
    },
    emit: {
      sam(c, ctx) {
        if (c.grants.length === 0) return;
        const b = ctx.resource(c.from);
        const target = ctx.resource(c.to);
        const prefix = c.options['prefix'] as string | undefined;
        const suffix = c.options['suffix'] as string | undefined;
        const filterRules = [...(prefix ? [{ Name: 'prefix', Value: prefix }] : []), ...(suffix ? [{ Name: 'suffix', Value: suffix }] : [])];
        for (const Event of s3Events(c)) {
          const item: Record<string, unknown> = { Event, [to === QUEUE ? 'Queue' : 'Topic']: ctx.arn(target) };
          if (filterRules.length > 0) item['Filter'] = { S3Key: { Rules: filterRules } };
          ctx.t.push(['Resources', b.logicalId, 'Properties', 'NotificationConfiguration', to === QUEUE ? 'QueueConfigurations' : 'TopicConfigurations'], item);
        }
        if (externalOf(target) !== undefined) return;
        // S3 checks that it may deliver when the notification is set, so the policy must exist before the bucket.
        // That is only possible if the policy does not refer to the bucket: it admits S3 for this account instead.
        const resource = to === QUEUE ? { 'Fn::GetAtt': [target.logicalId, 'Arn'] } : { Ref: target.logicalId };
        const policy = pushPolicyStatement(ctx, target, to === QUEUE ? 'AWS::SQS::QueuePolicy' : 'AWS::SNS::TopicPolicy', s3DeliveryStatement(to === QUEUE ? 'sqs:SendMessage' : 'sns:Publish', resource));
        dropBucketArnStatement(ctx, policy, b);
        ctx.t.push(['Resources', b.logicalId, 'DependsOn'], policy);
      },
    },
  });
}

/**
 * The queue kind writes a statement for S3 that names the bucket's ARN. With the dependency above that would be
 * circular, so it is replaced by the account-wide statement. This does nothing once serverless.ts writes the
 * account-wide statement itself.
 */
function dropBucketArnStatement(ctx: EmitContext, policy: string, b: Resource): void {
  const path = ['Resources', policy, 'Properties', 'PolicyDocument', 'Statement'];
  const statements = ctx.t.get(path);
  if (!Array.isArray(statements)) return;
  const bucketArn = { 'Fn::GetAtt': [b.logicalId, 'Arn'] };
  const kept = (statements as Statement[]).filter((st) => {
    const condition = st['Condition'] as Record<string, Record<string, unknown>> | undefined;
    return !deepEqual(condition?.['ArnEquals']?.['aws:SourceArn'], bucketArn);
  });
  if (kept.length !== statements.length) ctx.t.merge(path, kept);
}

const bucketToBus = defineConnection({
  from: BUCKET, to: BUS, intent: 'publish', words: 's3-events', options: { ...S3_OPTIONS }, since: '0.2',
  defaultDoc: '`s3:ObjectCreated:*`', creates: 'EventBridge notifications on the bucket; for a bus other than the default one, a rule that forwards the events to it',
  resolve(c, ctx) {
    const b = ctx.resource(c.from);
    const bus = ctx.resource(c.to);
    if (refuseExternalBucket(ctx, c, b)) return;
    checkS3DetailTypes(ctx, c, s3Events(c));
    // S3 sends events to the default bus. Reaching another bus takes a rule, and a role that may put events there.
    if (!isDefaultBus(bus)) grant(c, b, bus, ['events:PutEvents'], [ctx.arnSub(bus)]);
  },
  emit: {
    sam(c, ctx) {
      const b = ctx.resource(c.from);
      const bus = ctx.resource(c.to);
      if (externalOf(b) !== undefined) return;
      ctx.t.merge(['Resources', b.logicalId, 'Properties', 'NotificationConfiguration', 'EventBridgeConfiguration'], { EventBridgeEnabled: true });
      if (isDefaultBus(bus) || c.grants.length === 0) return;
      const rule = busRuleId(ctx, c);
      const { types, narrowed } = s3EventMatch(s3Events(c));
      const detail: Record<string, unknown> = { bucket: { name: [ctx.ref(b)] }, ...narrowed };
      const prefix = c.options['prefix'] as string | undefined;
      const suffix = c.options['suffix'] as string | undefined;
      if (prefix && suffix) detail['object'] = { key: [{ wildcard: `${prefix}*${suffix}` }] };
      else if (prefix) detail['object'] = { key: [{ prefix }] };
      else if (suffix) detail['object'] = { key: [{ suffix }] };
      emitServiceRole(ctx, b.id, `${rule}Role`, 'events.amazonaws.com', c.grants.map((g) => statementOf(g, ctx)));
      ctx.t.resource(b.id, rule, {
        Type: 'AWS::Events::Rule',
        Properties: {
          EventPattern: { source: ['aws.s3'], 'detail-type': types, detail },
          State: 'ENABLED',
          Targets: [{ Id: 'Target', Arn: ctx.arn(bus), RoleArn: { 'Fn::GetAtt': [`${rule}Role`, 'Arn'] } }],
        },
      });
    },
  },
});

// --------------------------------------------------------------------------------------------
// Schedule → queue, topic, workflow

/**
 * Labels can't hold double quotes, so JSON is written with single quotes: `input={'job':'cleanup'}`.
 * Text that is JSON after that change is sent as JSON; anything else is sent as it is.
 */
export function inputText(text: string): string {
  const swapped = text.replace(/'/g, '"');
  try {
    JSON.parse(swapped);
    return swapped;
  } catch {
    return text;
  }
}

function scheduleRule(to: string): ConnectionRule {
  const d = DELIVERY[to];
  return defineConnection({
    from: SCHEDULE, to, intent: 'schedule', since: '0.2',
    options: {
      input: { type: 'string', doc: "Text sent each time. Write JSON with single quotes. Left out, EventBridge Scheduler sends its own details of the run.", example: "{'job':'cleanup'}" },
      ...(to === QUEUE ? GROUP : {}),
    },
    defaultDoc: '`rate(1 day)` parameter, with a warning',
    creates: `Scheduler schedule and a role with \`${d.action}\` on that ${d.what} only`,
    resolve: (c, ctx) => grant(c, ctx.resource(c.from), ctx.resource(c.to), [d.action], [ctx.arnSub(ctx.resource(c.to))]),
    emit: {
      sam(c, ctx) {
        const s = ctx.resource(c.from);
        const target = ctx.resource(c.to);
        const id = `${pairId(ctx, c)}Schedule`;
        const role = `${id}Role`;
        emitServiceRole(ctx, s.id, role, 'scheduler.amazonaws.com', c.grants.map((g) => statementOf(g, ctx)), { sourceAccount: true });
        const t: Record<string, unknown> = { Arn: ctx.arn(target), RoleArn: { 'Fn::GetAtt': [role, 'Arn'] } };
        if (typeof c.options['input'] === 'string') t['Input'] = inputText(c.options['input']);
        if (target.kind === QUEUE && isFifo(target)) t['SqsParameters'] = { MessageGroupId: groupOf(c, s.logicalId) };
        const props: Record<string, unknown> = { FlexibleTimeWindow: { Mode: 'OFF' }, State: 'ENABLED', Target: t };
        if (typeof s.settings['expression'] === 'string') props['ScheduleExpression'] = s.settings['expression'];
        else {
          // The same parameter the schedule's arrows to functions use.
          ctx.t.merge(['Parameters', `${s.logicalId}Expression`], { Type: 'String', Default: 'rate(1 day)' });
          props['ScheduleExpression'] = { Ref: `${s.logicalId}Expression` };
        }
        if (typeof s.settings['timezone'] === 'string') props['ScheduleExpressionTimezone'] = s.settings['timezone'];
        if (typeof s.settings['description'] === 'string') props['Description'] = s.settings['description'];
        ctx.t.resource(s.id, id, { Type: 'AWS::Scheduler::Schedule', Properties: props });
      },
    },
  });
}

// --------------------------------------------------------------------------------------------
// Pipes

const PIPE_SOURCES = [QUEUE, STREAM];
const PIPE_TARGETS = [FUNCTION, QUEUE, WORKFLOW, BUS];

function pipeEnds(p: Resource, ctx: ModelContext): { sources: Connection[]; targets: Connection[] } {
  return {
    sources: ctx.incoming(p).filter((c) => PIPE_SOURCES.includes(ctx.resource(c.from).kind)),
    targets: ctx.outgoing(p).filter((c) => PIPE_TARGETS.includes(ctx.resource(c.to).kind)),
  };
}

const pipe = defineKind({
  kind: PIPE,
  title: 'EventBridge pipe',
  suffix: 'Pipe',
  stateful: false,
  cfnTypes: ['AWS::Pipes::Pipe'],
  shapes: ['mxgraph.aws4.eventbridge_pipes'],
  settings: {},
  refSub: (r) => `\${${r.logicalId}}`,
  arnSub: (r) => `\${${r.logicalId}.Arn}`,
  validate(r, ctx) {
    const { sources, targets } = pipeEnds(r, ctx);
    if (sources.length !== 1) {
      problem(ctx, 'AVZ350', sources.length === 0 ? `Pipe '${r.label}' has no source.` : `Pipe '${r.label}' has ${sources.length} sources, but a pipe has one.`, [r, ...sources], 'Draw one arrow to the pipe from a queue or a Kinesis stream.');
    }
    if (targets.length !== 1) {
      problem(ctx, 'AVZ350', targets.length === 0 ? `Pipe '${r.label}' has no target.` : `Pipe '${r.label}' has ${targets.length} targets, but a pipe has one.`, [r, ...targets], 'Draw one arrow from the pipe to a function, queue, workflow or event bus.');
    }
  },
  emit: {
    sam(r, ctx) {
      const { sources, targets } = pipeEnds(r, ctx);
      if (sources.length !== 1 || targets.length !== 1) return; // Reported by validate.
      const from = sources[0];
      const to = targets[0];
      const source = ctx.resource(from.from);
      const target = ctx.resource(to.to);
      const role = `${r.logicalId}Role`;
      // The role can read that source and deliver to that target, and nothing else.
      emitServiceRole(ctx, r.id, role, 'pipes.amazonaws.com', grantsOf(r, ctx).map((g) => statementOf(g, ctx)), { sourceAccount: true });
      const batching: Record<string, unknown> = {};
      if (typeof from.options['batch'] === 'number') batching['BatchSize'] = from.options['batch'];
      if (typeof from.options['window'] === 'number') batching['MaximumBatchingWindowInSeconds'] = from.options['window'];
      const props: Record<string, unknown> = { RoleArn: { 'Fn::GetAtt': [role, 'Arn'] }, Source: ctx.arn(source), Target: ctx.arn(target) };
      if (source.kind === STREAM) props['SourceParameters'] = { KinesisStreamParameters: { StartingPosition: from.options['start'] ?? 'LATEST', ...batching } };
      else if (Object.keys(batching).length > 0) props['SourceParameters'] = { SqsQueueParameters: batching };
      if (target.kind === WORKFLOW) props['TargetParameters'] = { StepFunctionStateMachineParameters: { InvocationType: 'FIRE_AND_FORGET' } };
      else if (target.kind === FUNCTION) props['TargetParameters'] = { LambdaFunctionParameters: { InvocationType: 'REQUEST_RESPONSE' } };
      else if (target.kind === BUS) props['TargetParameters'] = { EventBridgeEventBusParameters: { Source: String(to.options['source'] ?? r.logicalId), DetailType: String(to.options['detailType'] ?? `${r.logicalId}Event`) } };
      else if (target.kind === QUEUE && isFifo(target)) props['TargetParameters'] = { SqsQueueParameters: { MessageGroupId: groupOf(to, r.logicalId) } };
      if (typeof r.settings['description'] === 'string') props['Description'] = r.settings['description'];
      const tags = tagsOf(r);
      if (tags) props['Tags'] = Object.fromEntries(tags.map((t) => [t.Key, t.Value]));
      ctx.t.resource(r.id, r.logicalId, { Type: 'AWS::Pipes::Pipe', Properties: props });
    },
  },
  docs: { summary: 'Moves records from one source to one target without code.' },
  since: '0.2',
});

const BATCHING = {
  batch: { type: 'number' as const, integer: true, min: 1, max: 10000, doc: 'Records in each delivery.' },
  window: { type: 'duration' as const, min: 0, max: 300, doc: 'Longest wait to fill a batch. For a batch over 10 from a queue that is not FIFO, one second is the default.' },
};

function pipeTarget(to: string, options: ConnectionRule['options'] = {}): ConnectionRule {
  const d = DELIVERY[to];
  const rule = defineConnection({
    from: PIPE, to, intent: 'deliver', options, since: '0.2',
    defaultDoc: 'Every record', creates: `Target of the pipe; its role gets \`${d.action}\` on that ${d.what} only`,
    resolve: (c, ctx) => grant(c, ctx.resource(c.from), ctx.resource(c.to), [d.action], [ctx.arnSub(ctx.resource(c.to))]),
  });
  if (to === FUNCTION) rule.trigger = (c, ctx) => ({ type: 'unknown[]', imports: [], sample: [] as unknown as Record<string, unknown>, what: `batches of records from the pipe '${ctx.resource(c.from).label}'` });
  return rule;
}

const rules: ConnectionRule[] = [
  busRule(QUEUE),
  busRule(TOPIC),
  busRule(WORKFLOW),
  busRule(BUS),
  bucketRule(QUEUE),
  bucketRule(TOPIC),
  bucketToBus,
  scheduleRule(QUEUE),
  scheduleRule(TOPIC),
  scheduleRule(WORKFLOW),
  defineConnection({
    from: QUEUE, to: PIPE, intent: 'consume', options: { ...BATCHING }, since: '0.2',
    defaultDoc: 'Every message', creates: 'Source of the pipe; its role may receive from that queue only',
    resolve(c, ctx) {
      const q = ctx.resource(c.from);
      // SQS hands over at most 10 messages at a time, so a larger batch only fills while the pipe waits.
      if (Number(c.options['batch']) > 10 && c.options['window'] === undefined && !isFifo(q)) c.options['window'] = 1;
      grant(c, ctx.resource(c.to), q, ['sqs:ReceiveMessage', 'sqs:DeleteMessage', 'sqs:GetQueueAttributes'], [ctx.arnSub(q)]);
    },
  }),
  defineConnection({
    from: STREAM, to: PIPE, intent: 'stream', since: '0.2',
    options: { ...BATCHING, start: { type: 'string', enum: ['LATEST', 'TRIM_HORIZON'], default: 'LATEST', doc: 'Where to start reading.' } },
    defaultDoc: 'New records only', creates: 'Source of the pipe; its role may read that stream only',
    resolve: (c, ctx) => grant(c, ctx.resource(c.to), ctx.resource(c.from), KINESIS_READ, [ctx.arnSub(ctx.resource(c.from))]),
  }),
  pipeTarget(FUNCTION),
  pipeTarget(QUEUE, { ...GROUP }),
  pipeTarget(WORKFLOW),
  pipeTarget(BUS, {
    source: { type: 'string', doc: 'Source of the events. Defaults to the name of the pipe.' },
    detailType: { type: 'string', doc: 'Detail type of the events.' },
  }),
];

/** EventBridge rules, S3 notifications, Scheduler and Pipes. */
export const eventing: Plugin = { name: 'aws-eventing', kinds: [pipe], rules };
