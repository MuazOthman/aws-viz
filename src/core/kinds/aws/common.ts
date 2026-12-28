import { stackOf } from '../../emit/stacks.js';
import { recordedValue } from '../../lock.js';
import { Connection, Grant, Resource, Severity } from '../../model.js';
import { shortHash } from '../../util.js';
import type { EmitContext, ModelContext } from '../registry.js';
import { BUCKET, BUS, FUNCTION, SCHEDULE } from './helpers.js';

/** Kinds added in 0.2. The nine original kinds are named in helpers.ts. */
export const WORKFLOW = 'aws.stepfunctions.workflow';
export const USERPOOL = 'aws.cognito.userpool';
export const DISTRIBUTION = 'aws.cloudfront.distribution';
export const STREAM = 'aws.kinesis.stream';
export const FIREHOSE = 'aws.firehose.stream';
export const GRAPHQL = 'aws.appsync.api';
export const SECRET = 'aws.secretsmanager.secret';
export const PARAMETER = 'aws.ssm.parameter';
export const PIPE = 'aws.pipes.pipe';
export const MODEL = 'aws.bedrock.model';

/**
 * Diagnostic codes used by the 0.2 services. The severity is passed with each diagnostic, so they behave
 * the same whether or not `CODES` in diagnostics.ts lists them yet.
 */
export const SERVICE_CODES: Record<string, { severity: Severity; meaning: string }> = {
  AVZ350: { severity: 'error', meaning: 'A shape needs an arrow it does not have, or has too many of one sort' },
  AVZ351: { severity: 'error', meaning: 'Arrows would create a circular dependency' },
  AVZ352: { severity: 'error', meaning: 'A resource that already exists cannot be configured from the diagram' },
  AVZ353: { severity: 'warning', meaning: 'A policy on a resource that already exists must be added by hand' },
  AVZ354: { severity: 'warning', meaning: 'Workflow has no tasks, so a placeholder definition is generated' },
  AVZ363: { severity: 'warning', meaning: 'Something in a VPC cannot reach a service it uses without a NAT gateway' },
};

function isResource(x: Resource | Connection): x is Resource {
  return 'logicalId' in x;
}

/** Reports a problem with a code from `SERVICE_CODES`, honouring `aws-viz.ignore` on the shapes involved. */
export function problem(ctx: ModelContext, code: keyof typeof SERVICE_CODES & string, message: string, on: Array<Resource | Connection>, hint?: string): void {
  const ignored: Record<string, string> = {};
  for (const x of on) {
    if (isResource(x)) Object.assign(ignored, x.ignored);
    else Object.assign(ignored, ctx.resource(x.from).ignored, ctx.resource(x.to).ignored);
  }
  ctx.diagnostics.add({ code, severity: SERVICE_CODES[code].severity, message, shapes: on.flatMap((x) => x.shapes), ...(hint ? { hint } : {}) }, ignored);
}

export function externalOf(r: Resource): string | undefined {
  const e = r.settings['external'];
  return typeof e === 'string' && e !== '' ? e : undefined;
}

export type Statement = Record<string, unknown>;

/** One IAM statement for one grant. Every output builds statements this way, so they agree. */
export function statementOf(g: Grant, ctx: EmitContext): Statement {
  const statement: Statement = { Effect: 'Allow', Action: g.actions, Resource: g.resources.map((x) => ctx.sub(x)) };
  if (g.conditions) statement['Condition'] = g.conditions;
  return statement;
}

/** Every grant in the model whose principal is this resource, in model order. */
export function grantsOf(principal: Resource, ctx: ModelContext): Grant[] {
  return ctx.model.connections.flatMap((c) => c.grants.filter((g) => g.principal === principal.id));
}

/**
 * A role that one AWS service assumes, with exactly the given statements.
 * `sourceAccount` limits who can make the service assume it to this account (the confused-deputy guard).
 */
export function emitServiceRole(ctx: EmitContext, ownerId: string, logicalId: string, service: string, statements: Statement[], options: { sourceAccount?: boolean; externalId?: boolean } = {}): void {
  const assume: Statement = { Effect: 'Allow', Principal: { Service: service }, Action: 'sts:AssumeRole' };
  if (options.sourceAccount) assume['Condition'] = { StringEquals: { 'aws:SourceAccount': { Ref: 'AWS::AccountId' } } };
  if (options.externalId) assume['Condition'] = { StringEquals: { 'sts:ExternalId': { Ref: 'AWS::AccountId' } } };
  const props: Record<string, unknown> = { AssumeRolePolicyDocument: { Version: '2012-10-17', Statement: [assume] } };
  if (statements.length > 0) props['Policies'] = [{ PolicyName: 'Access', PolicyDocument: { Version: '2012-10-17', Statement: statements } }];
  ctx.t.resource(ownerId, logicalId, { Type: 'AWS::IAM::Role', Properties: props });
}

/** Adds a statement to the one resource policy of a queue, topic or bucket, creating the policy if needed. */
export function pushPolicyStatement(ctx: EmitContext, target: Resource, type: 'AWS::SQS::QueuePolicy' | 'AWS::SNS::TopicPolicy' | 'AWS::S3::BucketPolicy', statement: Statement): string {
  const id = `${target.logicalId}Policy`;
  if (!ctx.t.has(id)) {
    const attach = type === 'AWS::SQS::QueuePolicy' ? { Queues: [{ Ref: target.logicalId }] } : type === 'AWS::SNS::TopicPolicy' ? { Topics: [{ Ref: target.logicalId }] } : { Bucket: { Ref: target.logicalId } };
    ctx.t.resource(target.id, id, { Type: type, Properties: { ...attach, PolicyDocument: { Version: '2012-10-17', Statement: [] } } });
  }
  ctx.t.push(['Resources', id, 'Properties', 'PolicyDocument', 'Statement'], statement);
  return id;
}

/** All that naming an arrow needs, so that it also works where there is no full context. */
type Naming = Pick<ModelContext, 'model' | 'resource'>;

/**
 * Gives every item a name of its own. One that was recorded under a name keeps it. Otherwise the first to ask gets
 * the plain name, and one that finds it taken gets a name with a hash, so nothing else is ever renamed.
 */
export function distinctNames<T>(items: T[], plain: (item: T) => string, hashed: (item: T) => string, recordedAs: (item: T, name: string) => boolean): Map<T, string> {
  const names = new Map<T, string>();
  const taken = new Set<string>();
  const take = (item: T, name: string) => {
    if (names.has(item) || taken.has(name)) return;
    names.set(item, name);
    taken.add(name);
  };
  for (const x of items) if (recordedAs(x, hashed(x))) take(x, hashed(x));
  for (const x of items) if (recordedAs(x, plain(x))) take(x, plain(x));
  for (const x of items) take(x, plain(x));
  for (const x of items) if (!names.has(x)) names.set(x, hashed(x));
  return names;
}

/** What the names from `pairId` are used for. Only arrows with the same use can take each other's name. */
function pairFamily(ctx: Naming, c: Connection): string {
  const [from, to] = [ctx.resource(c.from).kind, ctx.resource(c.to).kind];
  if (to !== FUNCTION && (from === BUS || (from === BUCKET && to === BUS))) return 'Rule';
  if (to !== FUNCTION && from === SCHEDULE) return 'Schedule';
  return `${from}>${to}`;
}

/**
 * `OrdersToJobs`, with a number after the first arrow between the same two shapes. The second arrow to `Jobs` and the
 * first one to `Jobs2` would both be `OrdersToJobs2`: then one of them gets a name with a hash.
 */
export function pairId(ctx: Naming, c: Connection): string {
  const family = pairFamily(ctx, c);
  const base = (x: Connection) => `${ctx.resource(x.from).logicalId}To${ctx.resource(x.to).logicalId}`;
  const members = ctx.model.connections.filter((x) => pairFamily(ctx, x) === family);
  const siblings = new Map<string, Connection[]>();
  for (const x of members) (siblings.get(`${x.from}>${x.to}`) ?? siblings.set(`${x.from}>${x.to}`, []).get(`${x.from}>${x.to}`)!).push(x);
  const index = new Map<Connection, number>();
  for (const list of siblings.values()) [...list].sort((a, b) => (a.id < b.id ? -1 : 1)).forEach((x, i) => index.set(x, i));
  const plain = (x: Connection) => `${base(x)}${index.get(x) === 0 ? '' : index.get(x)! + 1}`;
  return distinctNames(
    // An arrow that is alone between its shapes comes before the numbered ones.
    [...members].sort((a, b) => index.get(a)! - index.get(b)!),
    plain,
    (x) => `${base(x)}Arrow${shortHash(`${ctx.resource(x.from).logicalId}>${ctx.resource(x.to).logicalId}>${index.get(x)}`, 6).toUpperCase()}`,
    (x, name) => {
      const at = `/Resources/${name}${family}/Properties`;
      const target = JSON.stringify([recordedValue(ctx.model, `${at}/Targets`), recordedValue(ctx.model, `${at}/Target/Arn`)]);
      return new RegExp(`["'.]${ctx.resource(x.to).logicalId}(Arn)?"`).test(target);
    },
  ).get(c)!;
}

/** Logical ID of the `AWS::Events::Rule` created for an arrow that leaves an event bus (or a bucket, for S3 events). */
export function busRuleId(ctx: Naming, c: Connection): string {
  return `${pairId(ctx, c)}Rule`;
}

/**
 * The ARN of the rule that delivers from an event bus to a queue or topic, for the policy of that target.
 * When the two are in different stacks, the rule's stack already needs the target's, so the policy can't name the
 * rule: it admits every rule on that bus instead.
 */
export function busRuleArn(ctx: ModelContext, c: Connection): string {
  const bus = ctx.resource(c.from);
  const target = ctx.catalog.target(ctx.config.target);
  const [from, to] = [stackOf(bus, ctx.model), stackOf(ctx.resource(c.to), ctx.model)];
  if (from?.id === to?.id || (target !== undefined && target.stacks !== true)) return `\${${busRuleId(ctx, c)}.Arn}`;
  // Between two nested stacks even the name of the bus would be a loop, but it is known: the bus kind sets it.
  const name = bus.settings['external'] === 'default' ? '' : from && to && externalOf(bus) === undefined ? `\${EnvironmentName}-${bus.logicalId}/` : `${ctx.refSub(bus)}/`;
  return `arn:\${AWS::Partition}:events:\${AWS::Region}:\${AWS::AccountId}:rule/${name}*`;
}

const S3_DETAIL_TYPES: Record<string, string[]> = {
  ObjectCreated: ['Object Created'],
  ObjectRemoved: ['Object Deleted'],
  LifecycleExpiration: ['Object Deleted'],
  'ObjectRestore:Post': ['Object Restore Initiated'],
  'ObjectRestore:Completed': ['Object Restore Completed'],
  'ObjectRestore:Delete': ['Object Restore Expired'],
  'ObjectTagging:Put': ['Object Tags Added'],
  'ObjectTagging:Delete': ['Object Tags Deleted'],
  'ObjectAcl:Put': ['Object ACL Updated'],
  LifecycleTransition: ['Object Storage Class Changed'],
  IntelligentTiering: ['Object Access Tier Changed'],
  'ObjectAnnotation:Put': ['Object Annotation Created'],
  'ObjectAnnotation:Delete': ['Object Annotation Removed'],
  'ObjectRetention:Put': ['Object Retention Updated'],
  'MultipartUpload:PartUploaded': ['Object Multipart Upload Part Created'],
  'MultipartUpload:PartCopied': ['Object Multipart Upload Part Created'],
  'MultipartUpload:Aborted': ['Object Multipart Upload Aborted'],
};

/** What EventBridge calls an S3 event such as `s3:ObjectTagging:Put`. Empty for one S3 does not send there. */
export function s3DetailTypes(event: string): string[] {
  const [group, action = '*'] = event.replace(/^s3:/, '').split(':');
  const exact = S3_DETAIL_TYPES[`${group}:${action}`] ?? S3_DETAIL_TYPES[group];
  if (exact) return exact;
  return action === '*' ? [...new Set(Object.keys(S3_DETAIL_TYPES).filter((k) => k.startsWith(`${group}:`)).flatMap((k) => S3_DETAIL_TYPES[k]))] : [];
}

/** `detail.reason` of 'Object Created', by the last part of the S3 event. */
const CREATED_REASONS: Record<string, string> = { Put: 'PutObject', Post: 'POST Object', Copy: 'CopyObject', CompleteMultipartUpload: 'CompleteMultipartUpload' };
/** `detail.reason` of 'Object Deleted', by the group of the S3 event. */
const DELETED_REASONS: Record<string, string> = { ObjectRemoved: 'DeleteObject', LifecycleExpiration: 'Lifecycle Expiration' };
/** `detail.deletion-type` of 'Object Deleted', by the last part of the S3 event. */
const DELETION_TYPES: Record<string, string> = { Delete: 'Permanently Deleted', DeleteMarkerCreated: 'Delete Marker Created' };

/**
 * What an EventBridge rule matches for S3 events. EventBridge has one detail type for every way to create an object,
 * and one for every way to delete it; `narrowed` holds the fields of the detail that tell them apart.
 * `exact` is false when the events can't be told apart from others in one pattern, which then matches more.
 */
export function s3EventMatch(events: string[]): { types: string[]; narrowed: Record<string, string[]>; exact: boolean } {
  const types = [...new Set(events.flatMap(s3DetailTypes))];
  const all = { types, narrowed: {}, exact: true };
  const created = new Set<string>();
  const deleted = new Map<string, Set<string>>();
  for (const event of events) {
    const [group, action = '*'] = event.replace(/^s3:/, '').split(':');
    const chosen = (values: Record<string, string>) => (Object.hasOwn(values, action) ? [values[action]] : Object.values(values));
    if (group === 'ObjectCreated') for (const reason of chosen(CREATED_REASONS)) created.add(reason);
    if (Object.hasOwn(DELETED_REASONS, group)) {
      const kinds = deleted.get(DELETED_REASONS[group]) ?? new Set<string>();
      for (const kind of chosen(DELETION_TYPES)) kinds.add(kind);
      deleted.set(DELETED_REASONS[group], kinds);
    }
  }
  const everyCreated = created.size === 0 || created.size === Object.keys(CREATED_REASONS).length;
  const everyReason = deleted.size === 0 || deleted.size === Object.keys(DELETED_REASONS).length;
  const kinds = [...new Set([...deleted.values()].flatMap((x) => [...x]))];
  const everyKind = [...deleted.values()].every((x) => x.size === Object.keys(DELETION_TYPES).length);
  if (everyCreated && everyReason && everyKind) return all;
  // Other detail types have other reasons, or none, so a condition on the reason would leave them out.
  if (types.some((t) => t !== 'Object Created' && t !== 'Object Deleted')) return { ...all, exact: false };
  const narrowed: Record<string, string[]> = {};
  if (!everyCreated || !everyReason) narrowed['reason'] = [...created, ...deleted.keys()];
  if (everyKind) return { types, narrowed, exact: true };
  // Only deletions have a deletion type, and one pattern can't ask for another type with each reason.
  const single = created.size === 0 && kinds.length === 1;
  if (single) narrowed['deletion-type'] = kinds;
  return { types, narrowed, exact: single };
}

/** Reports the events of an arrow from a bucket that S3 does not send to EventBridge. */
export function checkS3DetailTypes(ctx: ModelContext, c: Connection, events: string[]): void {
  for (const e of events.filter((x) => s3DetailTypes(x).length === 0)) {
    ctx.diag('AVZ302', `The event ${e} on the arrow '${ctx.resource(c.from).label}' → '${ctx.resource(c.to).label}' does not reach EventBridge, which carries the events of this arrow.`, [c], 'Use an event that S3 sends to EventBridge, such as s3:ObjectCreated:*, or a separate function for this event.');
  }
  if (!s3EventMatch(events).exact) {
    ctx.diag('AVZ303', `The events on the arrow '${ctx.resource(c.from).label}' → '${ctx.resource(c.to).label}' can't be told apart from similar ones in one EventBridge rule, so more events arrive than the label asks for.`, [c], "Draw a separate arrow for each group of events, or check 'detail.reason' and 'detail.deletion-type' of the event in your code.");
  }
}

/** True for a FIFO queue or topic. One that already exists shows it by its name. */
export function isFifo(r: Resource): boolean {
  return r.settings['fifo'] === true || (externalOf(r) ?? '').endsWith('.fifo');
}

/** Text from the diagram inside an `Fn::Sub` string: `${` is written as `${!`, or CloudFormation looks for a variable. */
export function subText(text: string): string {
  return text.replace(/\$\{(?!!)/g, '${!');
}
/** The same text where no `Fn::Sub` reads it. `${!x}` was the way to write `${x}` before aws-viz did it itself. */
export function plainText(text: string): string {
  return text.replace(/\$\{!/g, '${');
}

/**
 * The statement that lets S3 deliver notifications to a queue or topic.
 * It is limited by account, not by bucket ARN: the bucket must be created after the policy (S3 checks the
 * destination when the notification is set), so a policy that refers to the bucket would be a circular dependency.
 */
export function s3DeliveryStatement(action: 'sqs:SendMessage' | 'sns:Publish', resource: unknown): Statement {
  return {
    Effect: 'Allow',
    Principal: { Service: 's3.amazonaws.com' },
    Action: action,
    Resource: resource,
    Condition: { StringEquals: { 'aws:SourceAccount': { Ref: 'AWS::AccountId' } } },
  };
}

export function servicePrincipalStatement(service: string, action: string, resource: unknown, sourceArn: unknown): Statement {
  return { Effect: 'Allow', Principal: { Service: service }, Action: action, Resource: resource, Condition: { ArnEquals: { 'aws:SourceArn': sourceArn } } };
}

/** Sorted, de-duplicated copy. */
export function sortedUnique(items: string[]): string[] {
  return [...new Set(items)].sort();
}
