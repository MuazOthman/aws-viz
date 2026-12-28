import { Resource } from '../../model.js';
import { ConnectionRule, defineConnection, defineKind, ModelContext, Plugin } from '../registry.js';
import { FUNCTION, grant, setEnv } from './helpers.js';
import { MODEL, WORKFLOW } from './common.js';

// ============================================================================================
// Bedrock (E-20)

/** Prefixes of cross-region inference profiles, such as `us.anthropic.claude-…`. */
const PROFILE_PREFIX = /^(us|eu|apac|au|ca|in|jp|us-gov|global)\./;

export function modelIdOf(r: Resource): string | undefined {
  const id = r.settings['model'];
  return typeof id === 'string' && id !== '' ? id : undefined;
}

/**
 * The ARNs a caller needs for a model.
 * A foundation model is one ARN. An inference profile is the profile in this account, plus the foundation
 * model in whichever region the profile routes the request to.
 */
export function modelArns(r: Resource): string[] {
  const id = modelIdOf(r);
  if (id === undefined) return [];
  if (id.startsWith('arn:')) return [id];
  if (PROFILE_PREFIX.test(id)) {
    return [
      `arn:\${AWS::Partition}:bedrock:\${AWS::Region}:\${AWS::AccountId}:inference-profile/${id}`,
      `arn:\${AWS::Partition}:bedrock:*::foundation-model/${id.replace(PROFILE_PREFIX, '')}`,
    ];
  }
  return [`arn:\${AWS::Partition}:bedrock:\${AWS::Region}::foundation-model/${id}`];
}

const model = defineKind({
  kind: MODEL,
  title: 'Bedrock model',
  suffix: 'Model',
  stateful: false,
  virtual: true,
  shapes: [{ resIcon: 'mxgraph.aws4.bedrock' }],
  settings: {
    model: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9.:/_-]*$', doc: 'Model ID, or the ID of an inference profile. Required.', example: 'us.amazon.nova-2-lite-v1:0' },
  },
  refSub: (r) => modelIdOf(r) ?? '',
  arnSub: (r) => modelArns(r)[0] ?? '',
  validate(r, ctx) {
    if (modelIdOf(r) === undefined) {
      ctx.diag('AVZ203', `Bedrock model '${r.label}' has no model ID.`, [r], 'Set the property model on the shape, for example model=us.amazon.nova-2-lite-v1:0.');
    }
  },
  sdk: {
    env: 'ModelId',
    client: 'bedrock',
    imports: ["import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';"],
    declaration: 'export const bedrock = new BedrockRuntimeClient({});',
    packages: ['@aws-sdk/client-bedrock-runtime'],
    pyClient: "bedrock = boto3.client('bedrock-runtime')",
    hint: (label, envProp, c) =>
      `Invoke '${label}': await bedrock.send(new ${c.options['stream'] === true ? 'InvokeModelWithResponseStreamCommand' : 'InvokeModelCommand'}({ modelId: env.${envProp}, contentType: 'application/json', body: JSON.stringify({ ... }) })) from '@aws-sdk/client-bedrock-runtime'.`,
    pyHint: (label, envProp, c) => `'${label}': bedrock.${c.options['stream'] === true ? 'invoke_model_with_response_stream' : 'invoke_model'}(modelId=env.${envProp}, body='{}')`,
  },
  docs: { summary: 'A foundation model that already exists in Bedrock. Creates nothing; arrows to it grant permission to invoke it.' },
  since: '0.2',
});

function invoke(stream: boolean): (c: Parameters<NonNullable<ConnectionRule['resolve']>>[0], ctx: ModelContext) => void {
  return (c, ctx) => {
    const m = ctx.resource(c.to);
    const arns = modelArns(m);
    if (arns.length === 0) return; // Reported on the shape.
    const actions = ['bedrock:InvokeModel', ...(stream && c.options['stream'] === true ? ['bedrock:InvokeModelWithResponseStream'] : [])];
    grant(c, ctx.resource(c.from), m, actions, arns);
  };
}

const rules: ConnectionRule[] = [
  defineConnection({
    from: FUNCTION, to: MODEL, intent: 'invoke', since: '0.2',
    verbs: { invoke: { intent: 'invoke', doc: 'Invoke the model.' } },
    options: { stream: { type: 'boolean', doc: 'Also allow streamed responses.' } },
    defaultDoc: 'Invoke', creates: '`bedrock:InvokeModel` on that model only, model ID variable',
    resolve: invoke(true),
    emit: {
      sam(c, ctx) {
        const id = modelIdOf(ctx.resource(c.to));
        if (id !== undefined) setEnv(ctx, ctx.resource(c.from), `${ctx.resource(c.to).logicalId}ModelId`, id);
      },
    },
  }),
  defineConnection({
    from: WORKFLOW, to: MODEL, intent: 'task', since: '0.2',
    verbs: { invoke: { intent: 'task', doc: 'Invoke the model as a task.' } },
    options: { order: { type: 'number', integer: true, min: 0, doc: 'Position of this task in the generated definition.', example: '1' } },
    defaultDoc: 'Invoke', creates: 'Task state and `bedrock:InvokeModel` on that model only',
    resolve: invoke(false),
  }),
];

/** Bedrock: permission to invoke one model. */
export const bedrock: Plugin = { name: 'aws-bedrock', kinds: [model], rules };
