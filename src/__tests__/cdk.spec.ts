import type { Node } from 'typescript/ast';
import { isIdentifier } from 'typescript/ast/is';
import { parse as parseTypeScript } from './typescript.js';
import { normaliseConfig } from '../core/config.js';
import { Diagnostics } from '../core/diagnostics.js';
import { emitCdk, CDK_GENERATED_STACK, CdkOptions } from '../core/emit/cdk/index.js';
import { parseSub } from '../core/emit/cdk/blueprint.js';
import { ts as print, tsString, tsTemplateText, raw } from '../core/emit/cdk/code.js';
import { defaultCatalog, defineKind, defineConnection } from '../core/kinds/index.js';
import type { Catalog } from '../core/kinds/index.js';
import { drawio, memoryProject, TestPage } from '../testing.js';

function cdk(page: TestPage, config?: unknown, catalog: Catalog = defaultCatalog(), options: CdkOptions = {}) {
  const plan = memoryProject({ 'app.drawio': drawio(page) }, config, catalog).plan();
  const diagnostics = new Diagnostics();
  const out = emitCdk(plan.model, { ...normaliseConfig(config), build: 'esbuild' }, catalog, diagnostics, options);
  return { plan, out, diagnostics, stack: out.generated[CDK_GENERATED_STACK] };
}

/** The text of one statement of the generated constructor: from `start` to the line that closes it. */
function statementAt(stack: string, start: string): string {
  const at = stack.indexOf(start);
  expect(at).toBeGreaterThanOrEqual(0);
  const end = stack.indexOf('\n    });', at);
  return stack.slice(at, end < 0 ? undefined : end);
}

const actionsIn = (text: string) => [...text.matchAll(/'([a-z0-9-]+:[A-Za-z*]+)'/g)].map((m) => m[1]);

/** Parses generated TypeScript and returns its syntax errors and every identifier in it. */
function parse(code: string) {
  const { file, errors } = parseTypeScript('stack.ts', code);
  const identifiers = new Set<string>();
  const visit = (node: Node) => {
    if (isIdentifier(node)) identifiers.add(node.text);
    node.forEachChild(visit);
  };
  visit(file);
  return { errors, identifiers };
}

const readTable: TestPage = {
  shapes: [
    { id: 'f', type: 'function', label: 'Get Items' },
    { id: 't', type: 'table', label: 'Items' },
  ],
  edges: [{ from: 'f', to: 't', label: 'read' }],
};

test('a function that reads a table gets exactly the read actions of the grant, on the table and its indexes', () => {
  const { plan, stack } = cdk(readTable);
  const grant = plan.model.connections[0].grants[0];
  const role = statementAt(stack, "this.getItemsRole = new iam.Role(this, 'GetItemsRole'");
  expect(actionsIn(role)).toEqual(grant.actions);
  expect(role).not.toContain('dynamodb:PutItem');
  expect(role).toContain('resources: [this.items.tableArn, `${this.items.tableArn}/index/*`]');
  expect(role).toContain('GetItemsRolePolicy0: new iam.PolicyDocument');
  expect(role).toContain("iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole')");
  // Permissions are written out, never left to grantRead and friends.
  expect(stack).not.toMatch(/\.grant[A-Z]/);
});

test('the function is a NodejsFunction on the handler file, with the settings and variables of the SAM output', () => {
  const { stack } = cdk(readTable);
  const fn = statementAt(stack, "this.getItems = new nodejs.NodejsFunction(this, 'GetItems'");
  expect(fn).toContain("entry: path.join(__dirname, '../../src/handlers/GetItems/GetItems.ts')");
  expect(fn).toContain("handler: 'Handler'");
  expect(fn).toContain("new lambda.Runtime('nodejs26.x', lambda.RuntimeFamily.NODEJS)");
  expect(fn).toContain('memorySize: 128');
  expect(fn).toContain('timeout: cdk.Duration.seconds(29)');
  expect(fn).toContain('role: this.getItemsRole');
  expect(fn).toContain('environment: { EnvironmentName: this.environmentName, ItemsTableName: this.items.tableName }');
});

test('every resource of the SAM template keeps its logical ID in the CDK stack', () => {
  const { plan, stack } = cdk({
    shapes: [
      { id: 'f', type: 'function', label: 'Worker' },
      { id: 't', type: 'table', label: 'Orders' },
      { id: 'b', type: 'bucket', label: 'Files' },
      { id: 'q', type: 'queue', label: 'Jobs', props: { dlq: 'true' } },
      { id: 'n', type: 'topic', label: 'Events' },
      { id: 'e', type: 'bus', label: 'Shop' },
      { id: 'w', type: 'endpoint', label: 'Live' },
    ],
    edges: [
      { from: 'q', to: 'f' },
      { from: 'n', to: 'q' },
      { from: 'f', to: 't', label: 'write' },
      { from: 'f', to: 'b', label: 'read' },
      { from: 'e', to: 'f', label: 'source=shop' },
      { from: 'w', to: 'f', label: '$connect' },
    ],
  });
  const sam = Object.keys(plan.template['Resources'] as Record<string, unknown>);
  expect(sam).toEqual(expect.arrayContaining(['Worker', 'Orders', 'Files', 'Jobs', 'JobsDLQ', 'JobsPolicy', 'Events', 'Shop', 'Live', 'LiveStage', 'EventsToJobsSubscription']));
  for (const id of sam) expect(stack).toMatch(new RegExp(`(keepLogicalId|keepChildLogicalId)\\([^\\n]*'${id}'\\)|new [a-z0-9]+\\.Cfn[A-Za-z]+\\(this, '${id}'`));
  // And the ones the SAM transform names itself.
  for (const id of ['WorkerRole', 'WorkerJobsQueue', 'WorkerShopRule', 'WorkerShopRulePermission']) expect(stack).toContain(`'${id}')`);
});

test('tables and buckets are kept when the stack is deleted, as in the SAM output', () => {
  const { stack } = cdk({ shapes: [{ id: 't', type: 'table', label: 'Orders', props: { partitionKey: 'orderId', sortKey: 'none', ttl: 'expiresAt', 'index.byCustomer': 'customerId,createdAt:N' } }, { id: 'b', type: 'bucket', label: 'Files', props: { versioning: 'true', public: 'false' } }] });
  const table = statementAt(stack, "this.orders = new dynamodb.Table(this, 'Orders'");
  expect(table).toContain("partitionKey: { name: 'orderId', type: dynamodb.AttributeType.STRING }");
  expect(table).not.toContain('sortKey');
  expect(table).toContain("timeToLiveAttribute: 'expiresAt'");
  expect(table).toContain('removalPolicy: cdk.RemovalPolicy.RETAIN');
  expect(stack).toContain("sortKey: { name: 'createdAt', type: dynamodb.AttributeType.NUMBER }");
  const bucket = statementAt(stack, "this.files = new s3.Bucket(this, 'Files'");
  expect(bucket).toContain('versioned: true');
  expect(bucket).toContain('blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL');
  expect(bucket).toContain('removalPolicy: cdk.RemovalPolicy.RETAIN');
});

test('a queue trigger carries its options, and the role gets the managed policy the SAM transform adds', () => {
  const { stack } = cdk({
    shapes: [{ id: 'q', type: 'queue', label: 'Jobs', props: { dlq: 'true', maxReceives: '3' } }, { id: 'f', type: 'function', label: 'Worker' }],
    edges: [{ from: 'q', to: 'f', label: 'batch=5; window=10; partial=true; concurrency=4' }],
  });
  const mapping = statementAt(stack, "new lambda.EventSourceMapping(this, 'WorkerJobsQueue'");
  expect(mapping).toContain('eventSourceArn: this.jobs.queueArn');
  expect(mapping).toContain('batchSize: 5');
  expect(mapping).toContain('maxBatchingWindow: cdk.Duration.seconds(10)');
  expect(mapping).toContain('reportBatchItemFailures: true');
  expect(mapping).toContain('maxConcurrency: 4');
  expect(stack).toContain("fromAwsManagedPolicyName('service-role/AWSLambdaSQSQueueExecutionRole')");
  expect(stack).toContain('deadLetterQueue: { queue: this.jobsDLQ, maxReceiveCount: 3 }');
});

test('a function that sends to a WebSocket API it also serves does not depend on the stage', () => {
  const { stack, plan } = cdk({
    shapes: [{ id: 'w', type: 'endpoint', label: 'Live' }, { id: 'f', type: 'function', label: 'Push' }],
    edges: [{ from: 'w', to: 'f', label: 'send-message' }, { from: 'f', to: 'w', label: 'send' }],
  });
  expect(plan.model.connections.flatMap((c) => c.grants)[0].resources[0]).toContain('/Production/'); // The SAM output uses the stage name too, for the same reason.
  const role = statementAt(stack, "this.pushRole = new iam.Role(this, 'PushRole'");
  expect(role).toContain('`arn:${cdk.Aws.PARTITION}:execute-api:${cdk.Aws.REGION}:${cdk.Aws.ACCOUNT_ID}:${this.live.apiId}/Production/*/@connections/*`');
  expect(role).not.toContain('LiveStage');
  expect(stack).toContain("this.live.addRoute('send-message'");
  expect(stack).toContain("keepChildLogicalId(liveSendmessageRoute, 'AWS::Lambda::Permission', 'LiveSendmessagePermission')");
});

test('two functions that call each other can both be built', () => {
  const { stack } = cdk({
    shapes: [{ id: 'a', type: 'function', label: 'Ping' }, { id: 'b', type: 'function', label: 'Pong' }],
    edges: [{ from: 'a', to: 'b', label: 'invoke' }, { from: 'b', to: 'a', label: 'invoke' }],
  });
  // The role exists before the functions, so it reads the ARN when the template is written.
  expect(stack).toContain('resources: [cdk.Lazy.string({ produce: () => this.pong.functionArn })]');
  expect(stack).toContain("this.ping.addEnvironment('PongFunctionName', this.pong.functionName);");
  expect(stack.indexOf("this.ping.addEnvironment('PongFunctionName'")).toBeGreaterThan(stack.indexOf('this.pong = new nodejs.NodejsFunction'));
});

test('HTTP routes go on one HttpApi that keeps the logical IDs of the SAM output', () => {
  const { stack } = cdk({
    shapes: [{ id: 'e', type: 'endpoint', label: 'GET /orders/{id}' }, { id: 'f', type: 'function', label: 'Get Order' }],
    edges: [{ from: 'e', to: 'f' }],
  });
  expect(stack).toContain("this.httpApi = new apigwv2.HttpApi(this, 'HttpApiResource'");
  expect(stack).toContain("keepLogicalId(this.httpApi.defaultStage!, 'HttpApiResourceApiGatewayDefaultStage');");
  expect(stack).toContain("path: '/orders/{id}'");
  expect(stack).toContain('methods: [apigwv2.HttpMethod.GET]');
  expect(stack).toContain("keepChildLogicalId(this.getOrdersIdRoute, 'AWS::Lambda::Permission', 'GetOrderGETordersidApiPermission');");
});

test('for a stack that moves from SAM, the HTTP API can stay an OpenAPI document so it is not created again', () => {
  const page: TestPage = {
    shapes: [{ id: 'e', type: 'endpoint', label: 'GET /orders/{id}' }, { id: 'f', type: 'function', label: 'Get Order' }],
    edges: [{ from: 'e', to: 'f' }],
  };
  const { stack } = cdk(page, undefined, defaultCatalog(), { httpApi: 'openapi' });
  expect(stack).toContain("httpApiResourceCfn.addPropertyDeletionOverride('ProtocolType');");
  expect(stack).toContain("httpApiResourceCfn.addPropertyOverride('Body', {");
  expect(stack).toContain("'/orders/{id}': {");
  expect(stack).toContain('functions/${this.getOrder.functionArn}/invocations`');
  expect(stack).toContain("new lambda.CfnPermission(this, 'GetOrderGETordersidApiPermission'");
  expect(stack).toContain('${this.httpApi.apiId}/*/GET/orders/*`');
  expect(stack).not.toContain('addRoutes');
  expect(parse(stack).errors).toEqual([]);
});

test('text from the diagram can only become a string or a comment', () => {
  const hostile = "x'); HOSTILE_CALL(); ('*/ ` ${HOSTILE_TEMPLATE} \\";
  const { stack } = cdk({
    shapes: [
      { id: 'f', type: 'function', label: `Worker */ HOSTILE_LABEL(); /*`, props: { logicalId: 'Worker', description: hostile, 'env.NOTE': hostile, 'tags.note': hostile } },
      { id: 't', type: 'table', label: 'Orders', props: { partitionKey: "pk', HOSTILE_KEY: '", ttl: hostile } },
      { id: 'b', type: 'bucket', label: 'Files' },
    ],
    edges: [{ from: 'f', to: 'b', label: "read; prefix=in/${HOSTILE_PREFIX}`'/" }],
  });
  const { errors, identifiers } = parse(stack);
  expect(errors).toEqual([]);
  expect([...identifiers].filter((i) => i.startsWith('HOSTILE'))).toEqual([]);
  expect(stack).toContain('HOSTILE_CALL');
});

test('the printer escapes what TypeScript would read as code', () => {
  expect(tsString("a'b\\c\nd\u2028")).toBe("'a\\'b\\\\c\\nd\\u2028'");
  expect(tsTemplateText('a`b${c}\\')).toBe('a\\`b\\${c}\\\\');
  expect(print({ 'a-b': 1, ok: [raw('x.y'), 'z'], gone: undefined })).toBe("{ 'a-b': 1, ok: [x.y, 'z'] }");
  expect(parseSub('arn:${AWS::Partition}:x:${Orders.Arn}/${!Literal}/*')).toEqual([{ text: 'arn:' }, { ref: 'AWS::Partition' }, { text: ':x:' }, { ref: 'Orders', attribute: 'Arn' }, { text: '/${Literal}/*' }]);
});

test('the same diagram always gives the same files', () => {
  const page: TestPage = { ...readTable, edges: [...readTable.edges!, { from: 'f', to: 't', label: 'write' }] };
  expect(cdk(page).out).toEqual(cdk(page).out);
  const out = cdk(page).out;
  expect(Object.keys(out.generated)).toEqual(['lib/generated/stack.ts']);
  expect(out.generated['lib/generated/stack.ts']).toMatch(/^\/\/ Rewritten by aws-viz on every run\. Do not edit/);
});

test('your code goes in a class that extends the generated one, created once', () => {
  const { out } = cdk(readTable);
  expect(Object.keys(out.scaffolds).sort()).toEqual(['bin/app.ts', 'cdk.json', 'lib/app-stack.ts', 'tsconfig.cdk.json']);
  expect(out.scaffolds['lib/app-stack.ts']).toContain('export class AppStack extends GeneratedStack');
  expect(parse(out.scaffolds['lib/app-stack.ts']).errors).toEqual([]);
  expect(parse(out.scaffolds['bin/app.ts']).errors).toEqual([]);
  expect(JSON.parse(out.scaffolds['cdk.json']).app).toBe('npx tsx --tsconfig tsconfig.cdk.json bin/app.ts');
  expect(Object.keys(out.dependencies)).toEqual(['aws-cdk-lib', 'constructs']);
  expect(Object.keys(out.devDependencies)).toEqual(expect.arrayContaining(['aws-cdk', 'tsx']));
  expect(out.devDependencies).not.toHaveProperty('ts-node');
});

test('the environment name is a stack property with the default of the SAM parameter', () => {
  const { stack } = cdk({ shapes: [{ id: 'e', type: 'bus', label: 'Shop' }] });
  expect(stack).toContain('readonly environmentName?: string;');
  expect(stack).toContain("props.environmentName ?? this.node.tryGetContext('environmentName')");
  expect(stack).toContain("new cdk.CfnParameter(this, 'EnvironmentName', { type: 'String', description: 'The Environment Name', default: 'dev' })");
  expect(stack).toContain("new events.EventBus(this, 'Shop', { eventBusName: `${this.environmentName}-Shop` })");
});

test('a kind the CDK output does not know is reported, never dropped silently', () => {
  const stream = defineKind({
    kind: 'acme.stream', title: 'Acme stream', suffix: 'Stream', stateful: true, shapes: ['mxgraph.aws4.kinesis_data_streams'], settings: {},
    docs: { summary: 'A stream.' }, since: '0.1',
    emit: { sam: (r, ctx) => ctx.t.resource(r.id, r.logicalId, { Type: 'AWS::Kinesis::Stream' }) },
  });
  const write = defineConnection({
    from: 'aws.lambda.function', to: 'acme.stream', intent: 'write', options: {}, defaultDoc: 'write', creates: 'permission', since: '0.1',
    resolve: (c, ctx) => void c.grants.push({ principal: c.from, actions: ['kinesis:PutRecord'], resources: [ctx.arnSub(ctx.resource(c.to))] }),
  });
  const catalog = defaultCatalog([{ name: 'acme', kinds: [stream], rules: [write] }]);
  const { out, stack, diagnostics, plan } = cdk(
    { shapes: [{ id: 'f', type: 'function', label: 'Writer' }, { id: 's', type: 'shape=mxgraph.aws4.kinesis_data_streams;', label: 'Clicks' }], edges: [{ from: 'f', to: 's' }] },
    undefined,
    catalog,
  );
  expect(plan.model.resources.map((r) => r.kind)).toContain('acme.stream');
  expect(out.unsupported.map((u) => u.reason)).toEqual([
    "'Clicks' (Acme stream) is not part of the CDK output yet, so it is left out.",
    "The arrow from 'Writer' to 'Clicks' is not part of the CDK output yet, so its permissions and triggers are left out.",
  ]);
  expect(diagnostics.items.map((d) => d.code)).toEqual(['AVZ413', 'AVZ413']);
  expect(stack).not.toContain('kinesis');
  expect(stack).toContain("new nodejs.NodejsFunction(this, 'Writer'");
});
