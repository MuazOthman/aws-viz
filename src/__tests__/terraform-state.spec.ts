import { importToPages, writeDrawio } from '../core/import/index.js';
import { importTerraformState, looksSecret } from '../core/import/terraform-state.js';
import { defaultCatalog } from '../core/kinds/index.js';
import { drawio, memoryProject } from '../testing.js';

const catalog = defaultCatalog();
const ACCOUNT = '111122223333';
const REGION = 'eu-west-1';
const arn = (service: string, rest: string) => `arn:aws:${service}:${REGION}:${ACCOUNT}:${rest}`;

// Planted in every place a state file keeps secrets. None of these may reach the diagram or the result.
const SECRET = 'hunter2-PLANTED-s3cr3t';
const SECRET_KEY = 'AKIAIOSFODNN7EXAMPLE';

interface Instance {
  type: string;
  name: string;
  module?: string;
  attributes: Record<string, unknown>;
  sensitive?: string[][];
  dependencies?: string[];
}

/** A version 4 state file, as `terraform apply` writes it. */
function tfstate(instances: Instance[]) {
  return {
    version: 4,
    terraform_version: '1.9.5',
    serial: 12,
    lineage: '5f1e0c3a-0000-0000-0000-000000000000',
    outputs: {},
    resources: instances.map((i) => ({
      ...(i.module ? { module: i.module } : {}),
      mode: 'managed',
      type: i.type,
      name: i.name,
      provider: 'provider["registry.terraform.io/hashicorp/aws"]',
      instances: [
        {
          schema_version: 0,
          attributes: i.attributes,
          // As Terraform writes paths: attribute names, and list positions as typed values.
          sensitive_attributes: (i.sensitive ?? []).map((path) => path.map((value) => (/^\d+$/.test(value) ? { type: 'index', value: { value: Number(value), type: 'number' } } : { type: 'get_attr', value }))),
          ...(i.dependencies ? { dependencies: i.dependencies } : {}),
        },
      ],
    })),
    check_results: null,
  };
}

/** The same state as `terraform show -json` prints it. */
function showJson(instances: Instance[]) {
  const mask = (i: Instance) => {
    const out: Record<string, unknown> = {};
    for (const path of i.sensitive ?? []) {
      if (path.length === 1) out[path[0]] = true;
      // `environment` is a list with one block.
      else if (path[0] === 'environment') out['environment'] = [{ variables: true }];
    }
    return out;
  };
  const resource = (i: Instance) => ({ address: `${i.module ? `${i.module}.` : ''}${i.type}.${i.name}`, mode: 'managed', type: i.type, name: i.name, provider_name: 'registry.terraform.io/hashicorp/aws', schema_version: 0, values: i.attributes, sensitive_values: mask(i), ...(i.dependencies ? { depends_on: i.dependencies } : {}) });
  const modules = [...new Set(instances.map((i) => i.module).filter((m): m is string => m !== undefined))];
  return {
    format_version: '1.0',
    terraform_version: '1.9.5',
    values: {
      root_module: {
        resources: instances.filter((i) => !i.module).map(resource),
        child_modules: modules.map((m) => ({ address: m, resources: instances.filter((i) => i.module === m).map(resource) })),
      },
    },
  };
}

const policy = (action: string[], resource: string[]) => JSON.stringify({ Version: '2012-10-17', Statement: [{ Effect: 'Allow', Action: action, Resource: resource }] });
const role = (name: string): Instance => ({ type: 'aws_iam_role', name, attributes: { id: `dev-${name}`, name: `dev-${name}`, arn: `arn:aws:iam::${ACCOUNT}:role/dev-${name}`, assume_role_policy: '{}', inline_policy: [], managed_policy_arns: [] } });
const lambda = (name: string, id: string, roleName: string, variables: Record<string, string>, more: Record<string, unknown> = {}): Instance => ({
  type: 'aws_lambda_function',
  name,
  attributes: {
    id: `dev-${id}`,
    function_name: `dev-${id}`,
    arn: arn('lambda', `function:dev-${id}`),
    invoke_arn: `arn:aws:apigateway:${REGION}:lambda:path/2015-03-31/functions/${arn('lambda', `function:dev-${id}`)}/invocations`,
    role: `arn:aws:iam::${ACCOUNT}:role/dev-${roleName}`,
    runtime: 'nodejs22.x',
    handler: 'index.handler',
    architectures: ['arm64'],
    memory_size: 256,
    timeout: 10,
    reserved_concurrent_executions: -1,
    description: '',
    environment: [{ variables }],
    tags: {},
    tags_all: {},
    ...more,
  },
  // The AWS provider marks the variables of a function as sensitive.
  sensitive: [['environment', '0', 'variables']],
});

/**
 * What `terraform apply` records for the Terraform files aws-viz writes (src/core/emit/terraform) for:
 *
 *   GET /items ─▶ Get Items ─read─▶ Items            Jobs ─▶ Worker ─write─▶ Items
 *                 Get Items ─────▶ Jobs              Alerts ─▶ Worker
 *
 * Built by hand: one entry per `resource` block the emitter writes, with the attributes the AWS provider fills in.
 */
function shop(): Instance[] {
  const table = arn('dynamodb', 'table/dev-Items');
  const jobs = arn('sqs', 'dev-Jobs');
  const jobsUrl = `https://sqs.${REGION}.amazonaws.com/${ACCOUNT}/dev-Jobs`;
  const alerts = arn('sns', 'dev-Alerts');
  return [
    { type: 'aws_dynamodb_table', name: 'items', attributes: { id: 'dev-Items', name: 'dev-Items', arn: table, billing_mode: 'PAY_PER_REQUEST', hash_key: 'PK', range_key: 'SK', attribute: [{ name: 'PK', type: 'S' }, { name: 'SK', type: 'S' }], global_secondary_index: [], local_secondary_index: [], ttl: [{ attribute_name: '', enabled: false }], point_in_time_recovery: [{ enabled: false }], stream_enabled: false, stream_view_type: '', tags: {} } },
    { type: 'aws_sqs_queue', name: 'jobs', attributes: { id: jobsUrl, url: jobsUrl, name: 'dev-Jobs', arn: jobs, fifo_queue: false, visibility_timeout_seconds: 60, message_retention_seconds: 345600, redrive_policy: '', tags: {} } },
    { type: 'aws_sns_topic', name: 'alerts', attributes: { id: alerts, arn: alerts, name: 'dev-Alerts', fifo_topic: false, tags: {} } },
    role('get_items_role'),
    role('worker_role'),
    { type: 'aws_iam_role_policy_attachment', name: 'get_items_role_aws_lambda_basic_execution_role', attributes: { id: 'dev-get_items_role-2024', role: 'dev-get_items_role', policy_arn: 'arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole' } },
    { type: 'aws_iam_role_policy', name: 'get_items_items', attributes: { id: 'dev-get_items_role:GetItemsItems', name: 'GetItemsItems', role: 'dev-get_items_role', policy: policy(['dynamodb:GetItem', 'dynamodb:Query', 'dynamodb:Scan', 'dynamodb:BatchGetItem'], [table, `${table}/index/*`]) } },
    { type: 'aws_iam_role_policy', name: 'get_items_jobs', attributes: { id: 'dev-get_items_role:GetItemsJobs', name: 'GetItemsJobs', role: 'dev-get_items_role', policy: policy(['sqs:SendMessage'], [jobs]) } },
    { type: 'aws_iam_role_policy', name: 'worker_items', attributes: { id: 'dev-worker_role:WorkerItems', name: 'WorkerItems', role: 'dev-worker_role', policy: policy(['dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem', 'dynamodb:BatchWriteItem'], [table]) } },
    lambda('get_items', 'GetItems', 'get_items_role', { ITEMS_TABLE_NAME: 'dev-Items', JOBS_QUEUE_URL: jobsUrl, STRIPE_KEY: SECRET }),
    lambda('worker', 'Worker', 'worker_role', { ITEMS_TABLE_NAME: 'dev-Items', LOG_LEVEL: 'debug' }),
    { type: 'aws_apigatewayv2_api', name: 'http_api', attributes: { id: 'a1b2c3d4e5', name: 'dev-http', protocol_type: 'HTTP', arn: `arn:aws:apigateway:${REGION}::/apis/a1b2c3d4e5`, execution_arn: arn('execute-api', 'a1b2c3d4e5'), api_endpoint: `https://a1b2c3d4e5.execute-api.${REGION}.amazonaws.com` } },
    { type: 'aws_apigatewayv2_stage', name: 'http_api_stage', attributes: { id: '$default', api_id: 'a1b2c3d4e5', name: '$default', auto_deploy: true } },
    { type: 'aws_apigatewayv2_integration', name: 'get_items_integration', attributes: { id: 'int123', api_id: 'a1b2c3d4e5', integration_type: 'AWS_PROXY', integration_uri: `arn:aws:apigateway:${REGION}:lambda:path/2015-03-31/functions/${arn('lambda', 'function:dev-GetItems')}/invocations`, payload_format_version: '2.0' } },
    { type: 'aws_apigatewayv2_route', name: 'get_items_route', attributes: { id: 'rt456', api_id: 'a1b2c3d4e5', route_key: 'GET /items', target: 'integrations/int123' } },
    { type: 'aws_lambda_permission', name: 'get_items_api_permission', attributes: { id: 'GetItemsApiPermission', statement_id: 'GetItemsApiPermission', action: 'lambda:InvokeFunction', function_name: 'dev-GetItems', principal: 'apigateway.amazonaws.com', source_arn: `${arn('execute-api', 'a1b2c3d4e5')}/*/GET/items` } },
    { type: 'aws_lambda_event_source_mapping', name: 'worker_jobs', attributes: { id: 'uuid-1', uuid: 'uuid-1', event_source_arn: jobs, function_arn: arn('lambda', 'function:dev-Worker'), function_name: arn('lambda', 'function:dev-Worker'), batch_size: 5, maximum_batching_window_in_seconds: 0, maximum_retry_attempts: 0, function_response_types: ['ReportBatchItemFailures'], starting_position: '', scaling_config: [], destination_config: [] } },
    { type: 'aws_sns_topic_subscription', name: 'worker_alerts', attributes: { id: `${alerts}:sub-1`, arn: `${alerts}:sub-1`, topic_arn: alerts, protocol: 'lambda', endpoint: arn('lambda', 'function:dev-Worker'), filter_policy: '{"severity":["high"]}', raw_message_delivery: false } },
    { type: 'aws_lambda_permission', name: 'worker_alerts_permission', attributes: { id: 'WorkerAlertsPermission', statement_id: 'WorkerAlertsPermission', action: 'lambda:InvokeFunction', function_name: 'dev-Worker', principal: 'sns.amazonaws.com', source_arn: alerts } },
  ];
}

const draw = (result: ReturnType<typeof importTerraformState>) => writeDrawio(importToPages(result, catalog));
const shapes = (result: ReturnType<typeof importTerraformState>) => result.resources.map((r) => `${r.kind} ${r.label}`);
const arrows = (result: ReturnType<typeof importTerraformState>) => result.connections.map((c) => `${c.from} -> ${c.to}${c.label ? ` [${c.label.replace(/\n/g, '; ')}]` : ''}${c.confidence === 'likely' ? ' ?' : ''}`);

describe('a state that mirrors what the Terraform output of aws-viz deploys', () => {
  const result = importTerraformState(tfstate(shop()), { catalog, file: 'terraform.tfstate' });

  test('imports to the shapes of the diagram, with settings recovered from attributes', () => {
    expect(result.notes.filter((n) => n.severity === 'error')).toEqual([]);
    expect(shapes(result)).toEqual(['aws.sns.topic Alerts', 'aws.apigateway.endpoint GET /items', 'aws.lambda.function GetItems', 'aws.dynamodb.table Items', 'aws.sqs.queue Jobs', 'aws.lambda.function Worker']);
    const byId = Object.fromEntries(result.resources.map((r) => [r.logicalId, r]));
    expect(byId['GetItems'].properties).toEqual({ runtime: 'nodejs22.x', memory: '256', timeout: '10', architecture: 'arm64' });
    // 60 is not the default of SQS, so it is kept; the default retention is not written.
    expect(byId['Jobs'].properties).toEqual({ visibility: '60' });
    expect(byId['Items'].properties).toEqual({});
    expect(result.resources.every((r) => r.managed)).toBe(true);
  });

  test('imports to the arrows of the diagram: triggers, subscriptions, routes and permissions by action', () => {
    expect(arrows(result)).toEqual([
      'Alerts -> Worker [severity=high]',
      'GETitems -> GetItems',
      'GetItems -> Items [read]',
      'GetItems -> Jobs',
      'Jobs -> Worker [batch=5; partial=true]',
      'Worker -> Items [write]',
    ]);
    expect(result.connections.every((c) => c.confidence === 'certain')).toBe(true);
  });

  test('helper resources are folded into the shape or arrow they belong to, not shown', () => {
    const fn = result.resources.find((r) => r.logicalId === 'GetItems')!;
    expect(fn.folded).toEqual(['GetItemsApiPermission', 'GetItemsItems', 'GetItemsJobs', 'GetItemsRole', 'GetItemsRoleAwsLambdaBasicExecutionRole']);
    expect(result.connections.find((c) => c.from === 'Jobs')!.folded).toEqual(['WorkerJobs']);
    expect(result.connections.find((c) => c.from === 'Alerts')!.folded).toEqual(['WorkerAlerts']);
    expect(result.resources.find((r) => r.logicalId === 'GETitems')!.folded).toEqual(expect.arrayContaining(['HttpApi', 'HttpApiStage']));
    expect(result.resources.some((r) => r.kind === 'generic')).toBe(false);
  });

  test('the drawing goes through the normal pipeline without errors, and gives the same application', () => {
    const project = memoryProject({ 'app.drawio': draw(result) });
    const plan = project.generate();
    expect(plan.changeSet.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    expect(plan.blocked).toBe(false);

    // The diagram the Terraform files were generated from.
    const original = memoryProject({
      'app.drawio': drawio({
        shapes: [
          { id: 'e', type: 'endpoint', label: 'GET /items' },
          { id: 'f', type: 'function', label: 'Get Items', props: { runtime: 'nodejs22.x', memory: '256', timeout: '10', architecture: 'arm64' } },
          { id: 'w', type: 'function', label: 'Worker', props: { runtime: 'nodejs22.x', memory: '256', timeout: '10', architecture: 'arm64' } },
          { id: 't', type: 'table', label: 'Items' },
          { id: 'q', type: 'queue', label: 'Jobs', props: { visibility: '60' } },
          { id: 'a', type: 'topic', label: 'Alerts' },
        ],
        edges: [
          { from: 'e', to: 'f' },
          { from: 'f', to: 't', label: 'read' },
          { from: 'f', to: 'q' },
          { from: 'q', to: 'w', label: 'batch=5\npartial=true' },
          { from: 'w', to: 't', label: 'write' },
          { from: 'a', to: 'w', label: 'severity=high' },
        ],
      }),
    }).plan();
    expect(original.changeSet.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    const summary = (model: typeof plan.model) => {
      const name = new Map(model.resources.map((r) => [r.id, r.logicalId]));
      return {
        resources: model.resources.map((r) => `${r.kind} ${r.logicalId} ${JSON.stringify(r.settings)}`).sort(),
        connections: model.connections.map((c) => `${name.get(c.from)} ${c.intent} ${name.get(c.to)} ${JSON.stringify(c.options)} ${JSON.stringify(c.filters)}`).sort(),
        grants: model.connections.flatMap((c) => c.grants.map((g) => `${name.get(g.principal)} ${g.actions.join(',')} ${g.resources.join(',')}`)).sort(),
      };
    };
    expect(summary(plan.model)).toEqual(summary(original.model));
  });

  test("the output of 'terraform show -json' gives the same result", () => {
    const shown = importTerraformState(showJson(shop()), { catalog, file: 'terraform.tfstate' });
    expect(shown).toEqual(result);
  });

  test('is deterministic, and does not change its input', () => {
    const state = tfstate(shop());
    const before = JSON.stringify(state);
    const again = importTerraformState(state, { catalog, file: 'terraform.tfstate' });
    expect(JSON.stringify(state)).toBe(before);
    expect(again).toEqual(result);
    expect(draw(importTerraformState(tfstate(shop().reverse()), { catalog, file: 'terraform.tfstate' }))).toBe(draw(result));
  });
});

describe('the keys of an index', () => {
  const table = (index: Record<string, unknown>) => [
    {
      type: 'aws_dynamodb_table', name: 'items',
      attributes: {
        id: 'dev-Items', name: 'dev-Items', arn: arn('dynamodb', 'table/dev-Items'), billing_mode: 'PAY_PER_REQUEST', hash_key: 'PK', range_key: 'SK',
        attribute: ['PK', 'SK', 'day', 'shop'].map((name) => ({ name, type: 'S' })).concat({ name: 'at', type: 'N' }),
        global_secondary_index: [{ name: 'byDay', projection_type: 'ALL', ...index }], tags: {},
      },
    },
  ];
  const read = (index: Record<string, unknown>) => importTerraformState(tfstate(table(index)), { catalog, file: 'terraform.tfstate' });
  const key = (attribute_name: string, key_type: string) => ({ attribute_name, key_type });

  test.each([
    ['hash_key and range_key', { hash_key: 'day', range_key: 'at', key_schema: [] }],
    ['hash_key and range_key, from a provider without key_schema', { hash_key: 'day', range_key: 'at' }],
    ['key_schema', { hash_key: '', range_key: '', key_schema: [key('at', 'RANGE'), key('day', 'HASH')] }],
    ['both', { hash_key: 'day', range_key: 'at', key_schema: [key('day', 'HASH'), key('at', 'RANGE')] }],
  ])('are read from %s', (_name, index) => {
    expect(read(index).resources[0].properties).toEqual({ 'index.byDay': 'day,at:N' });
  });

  test('without a sort key', () => {
    expect(read({ key_schema: [key('day', 'HASH')] }).resources[0].properties).toEqual({ 'index.byDay': 'day' });
    expect(read({ hash_key: 'day', range_key: '' }).resources[0].properties).toEqual({ 'index.byDay': 'day' });
  });

  test('keys made of several attributes are reported, not cut short', () => {
    const result = read({ key_schema: [key('shop', 'HASH'), key('day', 'HASH'), key('at', 'RANGE')] });
    expect(result.resources[0].properties).toEqual({});
    expect(result.notes.map((n) => n.message).join()).toContain("The index 'byDay' of 'Items' has keys made of several attributes");
  });
});

describe('secrets', () => {
  const state = () =>
    tfstate([
      ...shop(),
      // Marked sensitive by the provider.
      { type: 'aws_db_instance', name: 'main', attributes: { id: 'main', arn: arn('rds', 'db:main'), username: 'admin', password: SECRET, tags: {} }, sensitive: [['password']] },
      { type: 'aws_secretsmanager_secret_version', name: 'key', attributes: { id: 'x', secret_string: `{"k":"${SECRET}"}` }, sensitive: [['secret_string']] },
      // Not marked, but they look like secrets: by name, and by form.
      { ...lambda('mailer', 'Mailer', 'worker_role', { API_TOKEN: SECRET, AWS_KEY: SECRET_KEY, REGION_HINT: 'eu' }, { tags: { owner: 'shop', password: SECRET } }), sensitive: [] },
      { type: 'random_password', name: 'db', attributes: { id: 'none', result: SECRET }, sensitive: [['result']] },
    ]);

  test('nothing marked sensitive, and nothing that looks like a secret, reaches the result or the drawing', () => {
    // Values of variables are only copied when asked for.
    const result = importTerraformState(state(), { catalog, file: 'terraform.tfstate', copyEnvironment: true });
    const text = draw(result);
    for (const planted of [SECRET, SECRET_KEY]) {
      expect(text).not.toContain(planted);
      expect(JSON.stringify(result)).not.toContain(planted);
    }
    // What is not a secret is still copied.
    const mailer = result.resources.find((r) => r.logicalId === 'Mailer')!;
    expect(mailer.properties).toMatchObject({ 'env.REGION_HINT': 'eu', 'tags.owner': 'shop' });
    expect(Object.keys(mailer.properties).some((k) => /TOKEN|KEY|password/.test(k))).toBe(false);
  });

  test('says what was left out, by name and never by value', () => {
    const messages = importTerraformState(state(), { catalog, file: 'terraform.tfstate', copyEnvironment: true }).notes.map((n) => n.message);
    expect(messages).toContainEqual("The values of 3 environment variables of 'GetItems' are marked sensitive in the state, so they were not copied into the diagram: ITEMS_TABLE_NAME, JOBS_QUEUE_URL, STRIPE_KEY.");
    expect(messages).toContainEqual("The environment variable 'API_TOKEN' of 'Mailer' looks like a secret, so its value was not copied into the diagram.");
    expect(messages).toContainEqual("The environment variable 'AWS_KEY' of 'Mailer' looks like a secret, so its value was not copied into the diagram.");
    expect(messages).toContainEqual("The tag 'password' of 'Mailer' looks like a secret, so its value was not copied into the diagram.");
    expect(messages).toContainEqual(expect.stringMatching(/^terraform\.tfstate marks values of \d+ resources as sensitive\. None of them was copied into the diagram\.$/));
    expect(messages).toContainEqual('1 resource of helper providers (random, null, time, ...) is not shown: random_password.db.');
  });

  test('a sensitive variable still shows what it refers to, as a dashed arrow, when nothing stronger does', () => {
    // No policy says the function may use the bucket: only a variable (marked sensitive) names it.
    const result = importTerraformState(
      tfstate([
        { type: 'aws_s3_bucket', name: 'uploads', attributes: { id: 'dev-uploads-1', bucket: 'dev-uploads-1', arn: 'arn:aws:s3:::dev-uploads-1', tags: {} } },
        role('resize_role'),
        lambda('resize', 'Resize', 'resize_role', { UPLOADS_BUCKET_NAME: 'dev-uploads-1' }),
      ]),
      { catalog },
    );
    expect(arrows(result)).toEqual(['Resize -> Uploads ?']);
    expect(result.connections[0].evidence[0].detail).toBe("environment variable 'UPLOADS_BUCKET_NAME' of 'Resize' refers to 'Uploads'");
    expect(draw(result)).not.toContain('dev-uploads-1');
  });

  test('looksSecret', () => {
    expect(looksSecret('DB_PASSWORD', 'x')).toBe(true);
    expect(looksSecret('SECRET_ARN', arn('secretsmanager', 'secret:db'))).toBe(false);
    expect(looksSecret('URL', 'postgres://admin:pw@db.example.com/app')).toBe(true);
    expect(looksSecret('KEY_ID', 'wJalrXUtnFEMI7K7MDENGbPxRfiCYEXAMPLEKEYab')).toBe(true);
    expect(looksSecret('TABLE_NAME', 'dev-Items')).toBe(false);
    expect(looksSecret('LOG_LEVEL', 'debug')).toBe(false);
  });
});

describe('everything else in a state', () => {
  test('types aws-viz has no shape for become plain boxes with a note, and no attributes', () => {
    const result = importTerraformState(
      tfstate([
        ...shop(),
        { type: 'aws_kinesis_stream', name: 'clicks', attributes: { id: 'clicks', arn: arn('kinesis', 'stream/clicks'), shard_count: 1 }, dependencies: ['aws_lambda_function.worker'] },
        { type: 'aws_cloudfront_distribution', name: 'site', attributes: { id: 'E123', arn: `arn:aws:cloudfront::${ACCOUNT}:distribution/E123` } },
      ]),
      { catalog, file: 'terraform.tfstate' },
    );
    const generic = result.resources.filter((r) => !r.managed);
    expect(generic.map((r) => [r.logicalId, r.kind, r.cfnType, r.properties])).toEqual([
      ['Clicks', 'generic', 'aws_kinesis_stream', { 'aws-viz.cfnType': 'aws_kinesis_stream' }],
      ['Site', 'generic', 'aws_cloudfront_distribution', { 'aws-viz.cfnType': 'aws_cloudfront_distribution' }],
    ]);
    expect(result.notes.map((n) => n.message)).toContainEqual("'Clicks' (aws_kinesis_stream) has no shape in aws-viz. It is shown as a plain box, and aws-viz does not manage it.");
    // A dependency is weak evidence: a dashed arrow.
    expect(arrows(result)).toContain('Clicks -> Worker ?');
    const plan = memoryProject({ 'app.drawio': draw(result) }).plan();
    expect(plan.changeSet.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
  });

  test('schedules, rules on a bus, bucket settings and bucket notifications', () => {
    const bucket = 'arn:aws:s3:::dev-uploads-1';
    const fn = arn('lambda', 'function:dev-Resize');
    const result = importTerraformState(
      tfstate([
        { type: 'aws_s3_bucket', name: 'uploads', attributes: { id: 'dev-uploads-1', bucket: 'dev-uploads-1', arn: bucket, tags: { team: 'media' } } },
        { type: 'aws_s3_bucket_versioning', name: 'uploads', attributes: { id: 'dev-uploads-1', bucket: 'dev-uploads-1', versioning_configuration: [{ status: 'Enabled', mfa_delete: '' }] } },
        { type: 'aws_s3_bucket_lifecycle_configuration', name: 'uploads', attributes: { id: 'dev-uploads-1', bucket: 'dev-uploads-1', rule: [{ id: 'expire', status: 'Enabled', expiration: [{ days: 30 }] }] } },
        { type: 'aws_s3_bucket_notification', name: 'uploads', attributes: { id: 'dev-uploads-1', bucket: 'dev-uploads-1', eventbridge: false, lambda_function: [{ lambda_function_arn: fn, events: ['s3:ObjectCreated:*'], filter_prefix: 'in/', filter_suffix: '' }], queue: [], topic: [] } },
        role('resize_role'),
        { type: 'aws_iam_role_policy', name: 'resize_uploads', attributes: { id: 'x', name: 'ResizeUploads', role: 'dev-resize_role', policy: policy(['s3:GetObject', 's3:PutObject'], [`${bucket}/*`]) } },
        lambda('resize', 'Resize', 'resize_role', {}),
        { type: 'aws_cloudwatch_event_bus', name: 'shop', attributes: { id: 'dev-Shop', name: 'dev-Shop', arn: arn('events', 'event-bus/dev-Shop') } },
        { type: 'aws_cloudwatch_event_rule', name: 'resize_shop', attributes: { id: 'dev-Shop/dev-ResizeShop', name: 'dev-ResizeShop', arn: arn('events', 'rule/dev-Shop/dev-ResizeShop'), event_bus_name: 'dev-Shop', schedule_expression: '', event_pattern: '{"detail-type":["OrderPlaced"],"source":["shop"]}' } },
        { type: 'aws_cloudwatch_event_target', name: 'resize_shop', attributes: { id: 'x', rule: 'dev-ResizeShop', event_bus_name: 'dev-Shop', target_id: 'Resize', arn: fn, retry_policy: [], dead_letter_config: [] } },
        { type: 'aws_cloudwatch_event_rule', name: 'nightly', attributes: { id: 'dev-Nightly', name: 'dev-Nightly', arn: arn('events', 'rule/dev-Nightly'), event_bus_name: 'default', schedule_expression: 'rate(1 day)', event_pattern: null } },
        { type: 'aws_cloudwatch_event_target', name: 'nightly', attributes: { id: 'y', rule: 'dev-Nightly', event_bus_name: 'default', target_id: 'Resize', arn: fn } },
        role('hourly_scheduler_role'),
        { type: 'aws_iam_role_policy', name: 'hourly_scheduler_role', attributes: { id: 'z', name: 'Invoke', role: 'dev-hourly_scheduler_role', policy: policy(['lambda:InvokeFunction'], [fn]) } },
        { type: 'aws_scheduler_schedule', name: 'hourly', attributes: { id: 'default/dev-Hourly', name: 'dev-Hourly', arn: arn('scheduler', 'schedule/default/dev-Hourly'), schedule_expression: 'rate(1 hour)', schedule_expression_timezone: 'Europe/Berlin', flexible_time_window: [{ mode: 'OFF' }], target: [{ arn: fn, role_arn: `arn:aws:iam::${ACCOUNT}:role/dev-hourly_scheduler_role` }] } },
      ]),
      { catalog, file: 'terraform.tfstate' },
    );
    expect(shapes(result)).toEqual(['aws.events.schedule Hourly', 'aws.events.schedule Nightly', 'aws.lambda.function Resize', 'aws.events.bus Shop', 'aws.s3.bucket Uploads']);
    const byId = Object.fromEntries(result.resources.map((r) => [r.logicalId, r]));
    expect(byId['Uploads'].properties).toEqual({ versioning: 'true', expireAfter: '30d', 'tags.team': 'media' });
    expect(byId['Uploads'].folded).toEqual(['UploadsS3BucketLifecycleConfiguration', 'UploadsS3BucketNotification', 'UploadsS3BucketVersioning']);
    expect(byId['Hourly'].properties).toMatchObject({ expression: 'rate(1 hour)', timezone: 'Europe/Berlin' });
    expect(byId['Hourly'].folded).toEqual(['HourlySchedulerRoleIamRole', 'HourlySchedulerRoleIamRolePolicy']);
    expect(byId['Nightly'].properties).toEqual({ expression: 'rate(1 day)' });
    expect(arrows(result)).toEqual(['Hourly -> Resize', 'Nightly -> Resize', 'Resize -> Uploads', 'Shop -> Resize [detail-type=OrderPlaced; source=shop]', 'Uploads -> Resize [prefix=in/]']);
    expect(result.resources.some((r) => r.kind === 'generic')).toBe(false);
    const plan = memoryProject({ 'app.drawio': draw(result) }).plan();
    expect(plan.changeSet.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
  });

  test('child modules: the module goes in front of a name only when names clash', () => {
    const queue = (module: string | undefined, name: string, physical: string): Instance => ({ type: 'aws_sqs_queue', name, ...(module ? { module } : {}), attributes: { id: `https://sqs/${physical}`, url: `https://sqs/${physical}`, name: physical, arn: arn('sqs', physical), visibility_timeout_seconds: 30, message_retention_seconds: 345600 } });
    const instances = [queue('module.orders', 'jobs', 'orders-jobs'), queue('module.billing', 'jobs', 'billing-jobs'), queue('module.billing', 'invoices', 'invoices'), queue(undefined, 'audit', 'audit')];
    for (const state of [tfstate(instances), showJson(instances)]) {
      const result = importTerraformState(state, { catalog });
      expect(result.resources.map((r) => r.label)).toEqual(['Audit', 'BillingJobs', 'Invoices', 'OrdersJobs']);
    }
  });

  test('a role and a function with the same name: the function keeps the name, and the role is folded', () => {
    const result = importTerraformState(tfstate([{ ...role('orders'), attributes: { ...role('orders').attributes } }, lambda('orders', 'Orders', 'orders', {})]), { catalog });
    expect(result.resources.map((r) => [r.logicalId, r.folded])).toEqual([['Orders', ['OrdersIamRole']]]);
  });

  test('helper resources that nothing uses are left out, and said so', () => {
    const result = importTerraformState(tfstate([role('unused'), ...shop()]), { catalog });
    expect(result.resources.some((r) => r.logicalId === 'Unused')).toBe(false);
    expect(result.notes.map((n) => n.message)).toContainEqual('1 helper resource (roles, policies, permissions) that no shape or arrow uses is not shown: Unused.');
  });

  test('hostile names and values are escaped in the drawing', () => {
    const hostile = '"><script>alert(1)</script><img src=x onerror=alert(2)>';
    const result = importTerraformState(
      tfstate([
        { type: 'aws_sqs_queue', name: hostile, attributes: { id: 'u', url: 'u', name: 'q', arn: arn('sqs', 'q'), tags: { note: hostile, [hostile]: 'x' } } },
        { type: `aws_${hostile}`, name: 'odd', attributes: { id: hostile } },
        { ...lambda('fn', 'Fn', 'none', {}, { description: hostile }), sensitive: [] },
      ]),
      { catalog, file: hostile },
    );
    const text = draw(result);
    expect(text).not.toMatch(/<script|<img|onerror=alert\(2\)>/);
    expect(text).toContain('&lt;script&gt;');
    // The drawing still parses and plans.
    const plan = memoryProject({ 'app.drawio': text }).plan();
    expect(plan.model.resources.map((r) => r.kind).sort()).toEqual(['aws.lambda.function', 'aws.sqs.queue']);
  });

  test('what is not state is refused with a reason', () => {
    const message = (state: unknown) => importTerraformState(state, { catalog, file: 'x.json' }).notes.map((n) => `${n.severity}: ${n.message}`);
    expect(message('text')).toEqual(['error: x.json is not Terraform state: it is not a JSON object.']);
    expect(message({ Resources: {} })).toEqual(['error: x.json is not Terraform state.']);
    expect(message({ version: 3, resources: [] })).toEqual(['error: x.json is Terraform state of version 3; aws-viz reads version 4.']);
    expect(message({ version: 4, resources: [] })).toEqual(['error: x.json has no managed resources, so there is nothing to import.']);
    expect(message({ format_version: '1.0' })).toEqual(['error: x.json has no resources: the state is empty, or this is the JSON of a plan.']);
    // Data sources are not resources.
    expect(message({ version: 4, resources: [{ mode: 'data', type: 'aws_caller_identity', name: 'current', instances: [{ attributes: {} }] }] })).toEqual(['error: x.json has no managed resources, so there is nothing to import.']);
  });
});
