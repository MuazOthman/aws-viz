import { Connection, Grant, Resource, Severity } from '../../model.js';
import type { EmitContext, ModelContext } from '../registry.js';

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

/** Arrows between the same two shapes, in a stable order. */
export function siblingIndex(ctx: Naming, c: Connection): number {
  return ctx.model.connections.filter((x) => x.from === c.from && x.to === c.to).map((x) => x.id).sort().indexOf(c.id);
}

/** `OrdersToJobs`, with a number after the first arrow between the same two shapes. */
export function pairId(ctx: Naming, c: Connection): string {
  const index = siblingIndex(ctx, c);
  return `${ctx.resource(c.from).logicalId}To${ctx.resource(c.to).logicalId}${index <= 0 ? '' : index + 1}`;
}

/** Logical ID of the `AWS::Events::Rule` created for an arrow that leaves an event bus (or a bucket, for S3 events). */
export function busRuleId(ctx: Naming, c: Connection): string {
  return `${pairId(ctx, c)}Rule`;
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
