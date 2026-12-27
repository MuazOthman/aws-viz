import { Connection, Resource } from '../../model.js';
import { parseHttpRoute } from '../../labels.js';
import { ConnectionRule, defineConnection, defineKind, EmitContext, ModelContext, Plugin } from '../registry.js';
import { BUS, ENDPOINT, FUNCTION, QUEUE, TABLE, TOPIC, fromTemplate, grant, setEnv, tagsOf } from './helpers.js';
import { MODEL, WORKFLOW, emitServiceRole, externalOf, grantsOf, problem, statementOf } from './common.js';

// ============================================================================================
// Step Functions (E-11)

const ORDER = { order: { type: 'number' as const, integer: true, min: 0, doc: 'Position of this task in the generated definition. Tasks without one come last, by name.', example: '1' } };

/** The outgoing arrows of a workflow in the order their tasks run. */
export function tasksOf(w: Resource, ctx: ModelContext): Connection[] {
  const position = (c: Connection) => (typeof c.options['order'] === 'number' ? c.options['order'] : Number.MAX_SAFE_INTEGER);
  return [...ctx.outgoing(w)].sort((a, b) => {
    const byOrder = position(a) - position(b);
    if (byOrder !== 0) return byOrder;
    const an = ctx.resource(a.to).logicalId;
    const bn = ctx.resource(b.to).logicalId;
    return an < bn ? -1 : an > bn ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

const TABLE_TASKS: Record<string, { action: string; api: string; name: string }> = {
  put: { action: 'dynamodb:PutItem', api: 'putItem', name: 'Put' },
  get: { action: 'dynamodb:GetItem', api: 'getItem', name: 'Get' },
  update: { action: 'dynamodb:UpdateItem', api: 'updateItem', name: 'Update' },
  delete: { action: 'dynamodb:DeleteItem', api: 'deleteItem', name: 'Delete' },
};
const TABLE_VERB_ALIASES: Record<string, string> = { write: 'put', read: 'get' };

export function tableTaskOf(c: Connection): { action: string; api: string; name: string } {
  const verb = c.verb ?? 'put';
  return TABLE_TASKS[TABLE_VERB_ALIASES[verb] ?? verb] ?? TABLE_TASKS['put'];
}

/** The name a connected resource has in `DefinitionSubstitutions`, and its value. */
function substitutionOf(target: Resource, ctx: EmitContext): { name: string; value: unknown } | undefined {
  switch (target.kind) {
    case FUNCTION:
      return { name: `${target.logicalId}Arn`, value: ctx.arn(target) };
    case TABLE:
      return { name: `${target.logicalId}TableName`, value: ctx.ref(target) };
    case QUEUE:
      return { name: `${target.logicalId}QueueUrl`, value: ctx.ref(target) };
    case TOPIC:
      return { name: `${target.logicalId}TopicArn`, value: ctx.arn(target) };
    case BUS:
      return { name: `${target.logicalId}BusName`, value: ctx.ref(target) };
    case MODEL:
      return { name: `${target.logicalId}ModelId`, value: String(target.settings['model'] ?? '') };
    default:
      return undefined;
  }
}

function keyAttribute(text: unknown): { name: string; type: string } {
  const m = /^([^:]+)(?::([SNB]))?$/i.exec(String(text).trim());
  return m ? { name: m[1].trim(), type: (m[2] ?? 'S').toUpperCase() } : { name: String(text).trim(), type: 'S' };
}

/** The key of an item, read from the state input: `{ PK: { 'S.$': '$.PK' } }`. */
function keyFromInput(table: Resource): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const keys = [table.settings['partitionKey'], ...(String(table.settings['sortKey']).toLowerCase() === 'none' ? [] : [table.settings['sortKey']])].filter((k) => k !== undefined);
  for (const k of keys) {
    const { name, type } = keyAttribute(k);
    // DynamoDB wants numbers as text.
    out[name] = type === 'N' ? { 'N.$': `States.Format('{}', $.${name})` } : { 'S.$': `$.${name}` };
  }
  return out;
}

const LAMBDA_RETRY = [{ ErrorEquals: ['Lambda.ServiceException', 'Lambda.AWSLambdaException', 'Lambda.SdkClientException', 'Lambda.TooManyRequestsException'], IntervalSeconds: 1, MaxAttempts: 3, BackoffRate: 2, JitterStrategy: 'FULL' }];

function taskState(w: Resource, c: Connection, ctx: EmitContext): { name: string; state: Record<string, unknown> } | undefined {
  const target = ctx.resource(c.to);
  const s = substitutionOf(target, ctx);
  if (!s) return undefined;
  const value = `\${${s.name}}`;
  const integration = (name: string) => `arn:\${Partition}:states:::${name}`;
  switch (target.kind) {
    case FUNCTION:
      return {
        name: `Invoke${target.logicalId}`,
        state: { Type: 'Task', Resource: integration('lambda:invoke'), Parameters: { FunctionName: value, 'Payload.$': '$' }, OutputPath: '$.Payload', Retry: LAMBDA_RETRY },
      };
    case TABLE: {
      const task = tableTaskOf(c);
      const parameters: Record<string, unknown> = { TableName: value };
      if (task.api === 'putItem') parameters['Item'] = keyFromInput(target);
      else parameters['Key'] = keyFromInput(target);
      if (task.api === 'updateItem') {
        parameters['UpdateExpression'] = 'SET updatedAt = :now';
        parameters['ExpressionAttributeValues'] = { ':now': { 'S.$': '$$.State.EnteredTime' } };
      }
      return { name: `${task.name}${target.logicalId}`, state: { Type: 'Task', Resource: integration(`dynamodb:${task.api}`), Parameters: parameters, ResultPath: task.api === 'getItem' ? `$.${target.logicalId}` : null } };
    }
    case QUEUE: {
      const parameters: Record<string, unknown> = { QueueUrl: value, 'MessageBody.$': '$' };
      if (target.settings['fifo'] === true) parameters['MessageGroupId'] = w.logicalId;
      return { name: `SendTo${target.logicalId}`, state: { Type: 'Task', Resource: integration('sqs:sendMessage'), Parameters: parameters, ResultPath: null } };
    }
    case TOPIC: {
      const parameters: Record<string, unknown> = { TopicArn: value, 'Message.$': '$' };
      if (target.settings['fifo'] === true) parameters['MessageGroupId'] = w.logicalId;
      return { name: `PublishTo${target.logicalId}`, state: { Type: 'Task', Resource: integration('sns:publish'), Parameters: parameters, ResultPath: null } };
    }
    case BUS:
      return {
        name: `PutEventsOn${target.logicalId}`,
        state: {
          Type: 'Task',
          Resource: integration('events:putEvents'),
          Parameters: { Entries: [{ EventBusName: value, Source: String(c.options['source'] ?? w.logicalId), DetailType: String(c.options['detailType'] ?? `${w.logicalId}Event`), 'Detail.$': '$' }] },
          ResultPath: null,
        },
      };
    case MODEL:
      return { name: `Invoke${target.logicalId}`, state: { Type: 'Task', Resource: integration('bedrock:invokeModel'), Parameters: { ModelId: value, 'Body.$': '$' }, ResultSelector: { 'Body.$': '$.Body' }, OutputPath: '$.Body' } };
    default:
      return undefined;
  }
}

/** A definition with one task per outgoing arrow, in order. A starting point: real workflows use `definition=`. */
export function generatedDefinition(w: Resource, ctx: EmitContext): Record<string, unknown> {
  const states: Array<{ name: string; state: Record<string, unknown> }> = [];
  for (const c of tasksOf(w, ctx)) {
    const t = taskState(w, c, ctx);
    if (!t) continue;
    let name = t.name;
    for (let n = 2; states.some((x) => x.name === name); n++) name = `${t.name}${n}`;
    states.push({ name, state: t.state });
  }
  if (states.length === 0) return { Comment: `Generated by aws-viz for '${w.label}'.`, StartAt: 'Done', States: { Done: { Type: 'Pass', End: true } } };
  const out: Record<string, unknown> = {};
  states.forEach((s, i) => {
    out[s.name] = i === states.length - 1 ? { ...s.state, End: true } : { ...s.state, Next: states[i + 1].name };
  });
  return { Comment: `Generated by aws-viz for '${w.label}'. One task per arrow; set definition=<file>.asl.json on the shape to write your own.`, StartAt: states[0].name, States: out };
}

const stateMachineArn = (r: Resource): string => {
  const e = externalOf(r);
  if (e !== undefined) return e.startsWith('arn:') ? e : `arn:\${AWS::Partition}:states:\${AWS::Region}:\${AWS::AccountId}:stateMachine:${e}`;
  return `\${${r.logicalId}}`;
};

const workflow = defineKind({
  kind: WORKFLOW,
  title: 'Step Functions workflow',
  suffix: 'Workflow',
  stateful: false,
  cfnTypes: ['AWS::Serverless::StateMachine', 'AWS::StepFunctions::StateMachine'],
  shapes: [{ resIcon: 'mxgraph.aws4.step_functions' }, { resIcon: 'mxgraph.aws4.express_workflow' }],
  settings: {
    type: { type: 'string', enum: ['standard', 'express'], default: 'standard', doc: 'Standard workflows run for up to a year and keep history; express workflows are short and cheap.' },
    definition: { type: 'string', pattern: '\\.asl\\.(json|ya?ml)$', doc: 'Path of your own Amazon States Language file, relative to the project. Connected resources are passed to it as substitutions such as ${OrdersTableName}.', example: 'statemachines/orders.asl.json' },
    tracing: { type: 'boolean', doc: 'X-Ray tracing.' },
  },
  // Ref of a state machine is its ARN.
  refSub: stateMachineArn,
  arnSub: stateMachineArn,
  validate(r, ctx) {
    if (externalOf(r) !== undefined) return;
    if (ctx.outgoing(r).length === 0 && typeof r.settings['definition'] !== 'string') {
      problem(ctx, 'AVZ354', `Workflow '${r.label}' has no arrows to tasks and no definition file, so its definition is a single state that does nothing.`, [r], "Draw arrows to the functions, tables, queues, topics and buses it uses, or set definition=<file>.asl.json.");
    }
  },
  emit: {
    sam(r, ctx) {
      if (externalOf(r) !== undefined) return;
      const s = r.settings;
      const props: Record<string, unknown> = { Type: s['type'] === 'express' ? 'EXPRESS' : 'STANDARD' };
      const substitutions: Record<string, unknown> = {};
      for (const c of tasksOf(r, ctx)) {
        const sub = substitutionOf(ctx.resource(c.to), ctx);
        if (sub) substitutions[sub.name] = sub.value;
      }
      if (typeof s['definition'] === 'string') {
        props['DefinitionUri'] = fromTemplate(ctx.config.template, s['definition']);
      } else {
        props['Definition'] = generatedDefinition(r, ctx);
        if (Object.keys(substitutions).length > 0) substitutions['Partition'] = { Ref: 'AWS::Partition' };
      }
      if (Object.keys(substitutions).length > 0) props['DefinitionSubstitutions'] = substitutions;
      if (s['tracing'] === true) props['Tracing'] = { Enabled: true };
      if (typeof s['tags'] === 'object' && s['tags'] !== null) props['Tags'] = Object.fromEntries((tagsOf(r) ?? []).map((t) => [t.Key, t.Value]));
      // One policy per permission, as for functions. The role is created by SAM from these.
      props['Policies'] = grantsOf(r, ctx).map((g) => ({ Statement: [statementOf(g, ctx)] }));
      ctx.t.resource(r.id, r.logicalId, { Type: 'AWS::Serverless::StateMachine', Properties: props });
    },
  },
  sdk: {
    env: 'StateMachineArn',
    client: 'sfn',
    imports: ["import { SFNClient } from '@aws-sdk/client-sfn';"],
    declaration: 'export const sfn = new SFNClient({});',
    packages: ['@aws-sdk/client-sfn'],
    pyClient: "sfn = boto3.client('stepfunctions')",
    hint: (label, envProp, c) =>
      `Start '${label}': await sfn.send(new ${c.options['sync'] === true ? 'StartSyncExecutionCommand' : 'StartExecutionCommand'}({ stateMachineArn: env.${envProp}, input: JSON.stringify({ ... }) })) from '@aws-sdk/client-sfn'.`,
    pyHint: (label, envProp, c) => `'${label}': sfn.${c.options['sync'] === true ? 'start_sync_execution' : 'start_execution'}(stateMachineArn=env.${envProp}, input='{}')`,
  },
  docs: { summary: 'Runs a sequence of tasks. Each arrow from the workflow is a task it may run.' },
  since: '0.2',
});

/** `states:StartExecution`, or the synchronous form for express workflows. */
export function startActions(c: Connection, w: Resource, ctx: ModelContext): string[] {
  if (c.options['sync'] !== true) return ['states:StartExecution'];
  if (w.settings['type'] !== 'express') {
    ctx.diag('AVZ302', `sync=true on the arrow to '${w.label}' needs an express workflow; only those can be run synchronously.`, [c], 'Set type=express on the workflow, or remove sync=true.');
    return ['states:StartExecution'];
  }
  return ['states:StartSyncExecution'];
}

const SYNC = { sync: { type: 'boolean' as const, doc: 'Wait for the result. Express workflows only.' } };

function taskRule(to: string, extra: Partial<ConnectionRule> & Pick<ConnectionRule, 'defaultDoc' | 'creates'>, actions: (c: Connection) => string[], resources: (target: Resource, ctx: ModelContext) => string[]): ConnectionRule {
  return defineConnection({
    from: WORKFLOW,
    to,
    intent: 'task',
    options: { ...ORDER },
    since: '0.2',
    ...extra,
    resolve(c, ctx) {
      const w = ctx.resource(c.from);
      const target = ctx.resource(c.to);
      grant(c, w, target, actions(c), resources(target, ctx));
    },
  });
}

const rules: ConnectionRule[] = [
  defineConnection({
    from: FUNCTION, to: WORKFLOW, intent: 'start', options: { ...SYNC }, since: '0.2',
    verbs: { start: { intent: 'start', doc: 'Start an execution.' } },
    defaultDoc: 'Start', creates: '`states:StartExecution`, state machine ARN variable',
    resolve(c, ctx) {
      const fn = ctx.resource(c.from);
      const w = ctx.resource(c.to);
      if (ctx.outgoing(w).some((x) => x.to === fn.id)) {
        problem(ctx, 'AVZ351', `'${fn.label}' starts '${w.label}', and '${w.label}' invokes '${fn.label}'. Each would have to exist before the other, so CloudFormation can't create them.`, [c], 'Start the workflow from a different function than the ones it runs as tasks.');
        return;
      }
      grant(c, fn, w, startActions(c, w, ctx), [ctx.arnSub(w)]);
    },
    emit: {
      sam(c, ctx) {
        if (c.grants.length === 0) return; // Reported above.
        setEnv(ctx, ctx.resource(c.from), `${ctx.resource(c.to).logicalId}StateMachineArn`, ctx.arn(ctx.resource(c.to)));
      },
    },
  }),
  defineConnection({
    from: ENDPOINT, to: WORKFLOW, intent: 'start', options: { ...SYNC }, since: '0.2',
    verbs: { start: { intent: 'start', doc: 'Start an execution with the request body as input.' } },
    defaultDoc: 'Start, with the request body as input', creates: 'HTTP API integration and a role with `states:StartExecution`',
    resolve(c, ctx) {
      const api = ctx.resource(c.from);
      const w = ctx.resource(c.to);
      if (api.settings['apiType'] === 'websocket' || !parseHttpRoute(api.label)) {
        ctx.diag('AVZ301', `'${api.label}' is not an HTTP route, and only HTTP routes can start a workflow.`, [c], "Name the endpoint with a method and path, such as 'POST /orders'.");
        return;
      }
      if (ctx.outgoing(api).length > 1) {
        ctx.diag('AVZ208', `HTTP route '${api.label}' has ${ctx.outgoing(api).length} targets, but a route has one.`, [api, ...ctx.outgoing(api)]);
        return;
      }
      grant(c, api, w, startActions(c, w, ctx), [ctx.arnSub(w)]);
    },
    emit: {
      sam(c, ctx) {
        if (c.grants.length === 0) return;
        const api = ctx.resource(c.from);
        const w = ctx.resource(c.to);
        const route = parseHttpRoute(api.label);
        if (!route) return;
        const role = `${api.logicalId}To${w.logicalId}Role`;
        emitServiceRole(ctx, api.id, role, 'apigateway.amazonaws.com', c.grants.map((g) => statementOf(g, ctx)));
        const sync = c.grants[0].actions.includes('states:StartSyncExecution');
        const method = route.method === 'ANY' ? 'x-amazon-apigateway-any-method' : route.method.toLowerCase();
        // The route is part of the API definition, next to the routes SAM adds for functions.
        ctx.t.merge(['Resources', 'HttpApiResource', 'Properties', 'DefinitionBody'], {
          openapi: '3.0.1',
          info: { title: { Ref: 'AWS::StackName' }, version: '1.0' },
          paths: {
            [route.path]: {
              [method]: {
                responses: { default: { description: 'Response from Step Functions' } },
                'x-amazon-apigateway-integration': {
                  type: 'aws_proxy',
                  integrationSubtype: sync ? 'StepFunctions-StartSyncExecution' : 'StepFunctions-StartExecution',
                  credentials: { 'Fn::GetAtt': [role, 'Arn'] },
                  connectionType: 'INTERNET',
                  payloadFormatVersion: '1.0',
                  requestParameters: { StateMachineArn: ctx.arn(w), Input: '$request.body' },
                },
              },
            },
          },
        });
      },
    },
  }),
  {
    ...taskRule(FUNCTION, { defaultDoc: 'Invoke', creates: 'Task state and `lambda:InvokeFunction`', verbs: { invoke: { intent: 'task', doc: 'Run the function as a task.' } } }, () => ['lambda:InvokeFunction'], (t, ctx) => [ctx.arnSub(t)]),
    trigger: (c, ctx) => ({ type: 'unknown', result: 'unknown', imports: [], sample: {}, what: `tasks of the workflow '${ctx.resource(c.from).label}'`, ret: 'event', pyReturn: 'event' }),
  },
  taskRule(
    TABLE,
    {
      defaultDoc: 'Put an item',
      creates: 'Task state and the one item action the task uses',
      verbs: {
        put: { intent: 'task', doc: 'Put an item (`dynamodb:PutItem`).' },
        write: { intent: 'task', doc: 'Put an item (`dynamodb:PutItem`).' },
        get: { intent: 'task', doc: 'Get an item (`dynamodb:GetItem`).' },
        read: { intent: 'task', doc: 'Get an item (`dynamodb:GetItem`).' },
        update: { intent: 'task', doc: 'Update an item (`dynamodb:UpdateItem`).' },
        delete: { intent: 'task', doc: 'Delete an item (`dynamodb:DeleteItem`).' },
      },
    },
    (c) => [tableTaskOf(c).action],
    (t, ctx) => [ctx.arnSub(t)],
  ),
  taskRule(QUEUE, { defaultDoc: 'Send a message', creates: 'Task state and `sqs:SendMessage`', verbs: { send: { intent: 'task', doc: 'Send the state input as a message.' } } }, () => ['sqs:SendMessage'], (t, ctx) => [ctx.arnSub(t)]),
  taskRule(TOPIC, { defaultDoc: 'Publish a message', creates: 'Task state and `sns:Publish`', verbs: { publish: { intent: 'task', doc: 'Publish the state input.' } } }, () => ['sns:Publish'], (t, ctx) => [ctx.arnSub(t)]),
  taskRule(
    BUS,
    {
      defaultDoc: 'Put an event',
      creates: 'Task state and `events:PutEvents`',
      verbs: { publish: { intent: 'task', doc: 'Put the state input as an event.' } },
      options: {
        ...ORDER,
        source: { type: 'string', doc: 'Source of the event. Defaults to the name of the workflow.', example: 'orders' },
        detailType: { type: 'string', doc: 'Detail type of the event.', example: 'OrderPlaced' },
      },
    },
    () => ['events:PutEvents'],
    (t, ctx) => [ctx.arnSub(t)],
  ),
];

/** Step Functions: a workflow, what starts it and the tasks it runs. */
export const stepFunctions: Plugin = { name: 'aws-stepfunctions', kinds: [workflow], rules };

export type { EmitContext };
