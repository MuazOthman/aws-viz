// A worked example of an aws-viz plugin that adds an infrastructure-as-code framework: the Serverless Framework.
//
// A target gets the planned application and returns files. This one is short because it does little itself:
//
//   - functions, their permissions and environment come from `ctx.blueprint()`, which spells out what
//     the SAM transform would add. The Serverless Framework accepts CloudFormation as it is, so it asks
//     for `cloudFormation: true`, which covers every service, including those other plugins add
//   - queues, tables and the like are taken from the finished template, `ctx.template`
//   - what it can't express is reported with `ctx.unsupported`, never left out silently
//
// serverless.yml is yours. It reads serverless.generated.json, which aws-viz rewrites on every run.

const FUNCTION = 'aws.lambda.function';
const GENERATED = 'serverless.generated.json';

/** The Serverless Framework gives functions its own logical IDs, so references to them change. */
const lambdaId = (id) => `${id.charAt(0).toUpperCase()}${id.slice(1)}LambdaFunction`;

/** Rewrites references to functions in a CloudFormation value. */
function rename(value, functions) {
  if (Array.isArray(value)) return value.map((v) => rename(v, functions));
  if (typeof value !== 'object' || value === null) return value;
  const id = (name) => (functions.has(name) ? lambdaId(name) : name);
  if (typeof value.Ref === 'string') return { Ref: id(value.Ref) };
  if (Array.isArray(value['Fn::GetAtt'])) return { 'Fn::GetAtt': [id(value['Fn::GetAtt'][0]), ...value['Fn::GetAtt'].slice(1)] };
  if (typeof value['Fn::Sub'] === 'string') return { 'Fn::Sub': renameSub(value['Fn::Sub'], functions) };
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, rename(v, functions)]));
}
const renameSub = (text, functions) => text.replace(/\$\{([A-Za-z0-9]+)(?=[.}])/g, (all, name) => (functions.has(name) ? `\${${lambdaId(name)}` : all));

/** An Fn::Sub string as a CloudFormation value. A single reference is written as such: event sources accept nothing else. */
function simplest(text) {
  if (!text.includes('${')) return text;
  const one = /^\$\{([A-Za-z0-9:]+)(?:\.([A-Za-z0-9.]+))?\}$/.exec(text);
  if (!one) return { 'Fn::Sub': text };
  return one[2] ? { 'Fn::GetAtt': [one[1], one[2]] } : { Ref: one[1] };
}

/** @type {import('@muazothman/aws-viz').TargetDefinition} */
const target = {
  name: 'serverless-framework',
  title: 'Serverless Framework',
  deploy: 'npx serverless deploy',
  emit(ctx) {
    const bp = ctx.blueprint({ cloudFormation: true });
    const functions = new Set(bp.functions.map((f) => f.id));
    const sub = (text) => simplest(renameSub(text, functions));

    // ---- functions ------------------------------------------------------------------------------
    const out = {};
    for (const f of bp.functions) {
      const fn = f.resource;
      const { sam } = ctx.artifactOf(fn);
      out[f.id] = {
        // TypeScript is bundled by the framework from its path; other languages name their build result.
        handler: 'entry' in f.code ? f.code.entry.replace(/\.ts$/, `.${f.code.export}`) : f.code.handler === 'handler.handler' ? `${sam.codeUri}${sam.handler}` : f.code.handler,
        ...('folder' in f.code && f.code.folder !== f.dir ? { package: { artifact: f.code.folder } } : {}),
        runtime: f.runtime,
        timeout: f.timeout,
        memorySize: f.memory,
        ...(f.architecture ? { architecture: f.architecture } : {}),
        ...(f.concurrency !== undefined ? { reservedConcurrency: f.concurrency } : {}),
        ...(f.description ? { description: f.description } : {}),
        ...(f.tracing ? { tracing: 'Active' } : {}),
        ...(f.layers.length > 0 ? { layers: f.layers.map(sub) } : {}),
        ...(Object.keys(f.tags).length > 0 ? { tags: f.tags } : {}),
        environment: Object.fromEntries(f.env.map((e) => [e.name, sub(e.value)])),
        role: f.roleId,
        events: [],
      };
    }

    // ---- triggers the framework has an event for ------------------------------------------------
    const written = new Set();
    const on = (functionId, event) => out[functionId].events.push(event);
    for (const r of bp.httpApi?.routes ?? []) on(r.functionId, { httpApi: { method: r.method === 'ANY' ? '*' : r.method, path: r.path } });
    for (const m of bp.mappings) {
      const common = { arn: sub(m.sourceArn), batchSize: m.batchSize, ...(m.window !== undefined ? { [m.source === 'sqs' ? 'maximumBatchingWindow' : 'batchWindow']: m.window } : {}), ...(m.reportFailures ? { functionResponseType: 'ReportBatchItemFailures' } : {}) };
      if (m.source === 'sqs') on(m.functionId, { sqs: { ...common, ...(m.maxConcurrency ? { maximumConcurrency: m.maxConcurrency } : {}) } });
      else on(m.functionId, { stream: { type: 'dynamodb', ...common, startingPosition: m.startingPosition, bisectBatchOnFunctionError: m.bisect, ...(m.retries !== undefined ? { maximumRetryAttempts: m.retries } : {}), ...(m.onFailureArn ? { destinations: { onFailure: { arn: sub(m.onFailureArn), type: 'sqs' } } } : {}) } });
    }
    for (const r of bp.rules) if (r.scheduleExpression && !r.scheduleExpression.includes('${')) on(r.functionId, { schedule: r.scheduleExpression }), written.add(r.id);
    // The rest is a permission, and a resource that points at the function.
    const resources = {};
    const allow = (id, functionId, principal, source) => {
      resources[id] = { Type: 'AWS::Lambda::Permission', Properties: { Action: 'lambda:InvokeFunction', FunctionName: { Ref: lambdaId(functionId) }, Principal: principal, ...source } };
    };
    for (const s of bp.subscriptions) {
      resources[s.id] = { Type: 'AWS::SNS::Subscription', Properties: { TopicArn: sub(s.topicArn), Protocol: s.protocol, Endpoint: sub(s.endpoint), ...(s.filterPolicy ? { FilterPolicy: s.filterPolicy } : {}), ...(s.raw ? { RawMessageDelivery: true } : {}) } };
      if (s.permissionId) allow(s.permissionId, s.functionId, 'sns.amazonaws.com', { SourceArn: sub(s.topicArn) });
    }
    // Arrows this example leaves out. A complete target would write each of them.
    for (const c of ctx.model.connections) {
      const [from, to] = [ctx.resource(c.from), ctx.resource(c.to)];
      const socket = [from, to].some((r) => r.settings.apiType === 'websocket');
      const event = to.kind === FUNCTION && ['aws.s3.bucket', 'aws.events.bus'].includes(from.kind);
      const timer = from.kind === 'aws.events.schedule' && !bp.rules.some((r) => written.has(r.id) && r.functionId === to.logicalId);
      if (socket || event || timer) ctx.unsupported(`The arrow from '${from.label}' to '${to.label}' is not written by the Serverless Framework target yet.`, [c]);
    }

    // ---- roles: exactly the permissions the arrows give -------------------------------------------
    for (const f of bp.functions) {
      resources[f.roleId] = {
        Type: 'AWS::IAM::Role',
        Properties: {
          AssumeRolePolicyDocument: { Version: '2012-10-17', Statement: [{ Effect: 'Allow', Action: 'sts:AssumeRole', Principal: { Service: 'lambda.amazonaws.com' } }] },
          ManagedPolicyArns: f.managedPolicies.map((p) => ({ 'Fn::Sub': `arn:\${AWS::Partition}:iam::aws:policy/${p}` })),
          Policies: f.policies.map((p) => ({
            PolicyName: p.name,
            PolicyDocument: { Version: '2012-10-17', Statement: [{ Effect: 'Allow', Action: p.statement.actions, Resource: p.statement.resources.map(sub), ...(p.statement.conditions ? { Condition: p.statement.conditions } : {}) }] },
          })),
        },
      };
    }

    // ---- everything else, as the CloudFormation it is ---------------------------------------------
    for (const [id, body] of Object.entries(ctx.template.Resources ?? {})) {
      if (!String(body.Type).startsWith('AWS::Serverless::')) resources[id] ??= rename(body, functions);
    }
    for (const [id, body] of Object.entries(bp.cloudFormation)) resources[id] ??= rename(body, functions);
    // The framework writes the address of its HTTP API itself.
    const outputs = Object.fromEntries(bp.outputs.filter((o) => o.name !== 'RootUrl').map((o) => [o.name, { ...(o.description ? { Description: o.description } : {}), Value: sub(o.value) }]));
    return {
      generated: {
        [GENERATED]: JSON.stringify({ functions: out, resources: { Parameters: rename(ctx.template.Parameters ?? {}, functions), Resources: resources, Outputs: outputs } }, null, 2) + '\n',
      },
      scaffolds: {
        'serverless.yml': `# Created once by aws-viz; this file is yours.
# Functions and resources come from ${GENERATED}, which aws-viz rewrites on every run.
service: my-service
# Version 4 needs a sign-in or a licence key: https://www.serverless.com/framework/docs/guides/upgrading-v4
frameworkVersion: '^4'
provider:
  name: aws
${bp.httpApi?.cors ? '  httpApi:\n    cors: true\n' : ''}functions: \${file(./${GENERATED}):functions}
resources:
  - \${file(./${GENERATED}):resources}
`,
      },
    };
  },
};

/** @type {import('@muazothman/aws-viz').Plugin} */
export default { name: 'aws-viz-plugin-serverless-framework', targets: [target] };
