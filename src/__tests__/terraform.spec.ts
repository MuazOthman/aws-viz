import { normaliseConfig } from '../core/config.js';
import { Diagnostics } from '../core/diagnostics.js';
import { emitTerraform } from '../core/emit/terraform/index.js';
import { attr, block, expr, hclName, hclString, hclValue, nested, template, writeBlock } from '../core/emit/terraform/hcl.js';
import { defaultCatalog, defineKind } from '../core/kinds/index.js';
import type { Catalog } from '../core/kinds/index.js';
import { drawio, memoryProject, TestPage } from '../testing.js';

// The structure check of scripts/check-terraform.js: strings closed, braces balanced.
const { structure } = (await import(new URL('../../scripts/check-terraform.js', import.meta.url).href)) as { structure(text: string, file: string): string[] };

function terraform(page: TestPage, config?: unknown, catalog: Catalog = defaultCatalog()) {
  const plan = memoryProject({ 'app.drawio': drawio(page) }, config, catalog).plan();
  const diagnostics = new Diagnostics();
  const out = emitTerraform(plan.model, { ...normaliseConfig(config), build: 'esbuild' }, catalog, diagnostics);
  // `terraform fmt` lines up the equals signs of neighbouring lines. The tests read the text without that padding.
  const flat = (text: string) => text.replace(/ +=/g, ' =');
  const all = flat(Object.values(out.generated).join('\n'));
  return { plan, out, diagnostics, all, main: flat(out.generated['infra/generated/main.tf']), iam: flat(out.generated['infra/generated/iam.tf']) };
}

/** `type.name` of every resource block, in order. */
const resources = (text: string) => [...text.matchAll(/^resource "([a-z0-9_]+)" "([a-z0-9_]+)" \{$/gm)].map((m) => `${m[1]}.${m[2]}`);

/** The text of one block, from its first line to the `}` in the first column that closes it. */
function blockOf(text: string, address: string): string {
  const [type, name] = address.split('.');
  const start = text.indexOf(`resource "${type}" "${name}" {`);
  expect(start).toBeGreaterThanOrEqual(0);
  return text.slice(start, text.indexOf('\n}\n', start) + 2);
}

/** Every IAM action in the text. Condition keys such as "s3:prefix" look the same but are followed by `=`. */
const actionsIn = (text: string) => [...text.matchAll(/"([a-z0-9-]+:[A-Za-z*]+)"(?! *=)/g)].map((m) => m[1]);

function arrow(from: [string, string, Record<string, string>?], to: [string, string, Record<string, string>?], label = '') {
  return terraform({
    shapes: [
      { id: 'a', type: from[0], label: from[1], ...(from[2] ? { props: from[2] } : {}) },
      { id: 'b', type: to[0], label: to[1], ...(to[2] ? { props: to[2] } : {}) },
    ],
    edges: [{ from: 'a', to: 'b', label }],
  });
}

test('the keys of an index are key_schema blocks; the table keeps hash_key and range_key', () => {
  const { main, out } = terraform({ shapes: [{ id: 't', type: 'table', label: 'Items', props: { 'index.byEmail': 'email', 'index.byDay': 'day,at:N' } }], edges: [] });
  const table = blockOf(main, 'aws_dynamodb_table.items');
  expect(table.match(/hash_key/g)).toHaveLength(1);
  expect(table.match(/range_key/g)).toHaveLength(1);
  const [byDay, byEmail] = table.split('global_secondary_index {').slice(1).map((t) => [...t.split('server_side_encryption')[0].matchAll(/key_schema \{\s+attribute_name = "(\w+)"\s+key_type = "(\w+)"\s+\}/g)].map((m) => [m[1], m[2]]));
  expect(byDay).toEqual([['day', 'HASH'], ['at', 'RANGE']]);
  expect(byEmail).toEqual([['email', 'HASH']]);
  // The first provider version that accepts the default runtimes; it also has the fixes for key_schema.
  expect(out.generated['infra/generated/versions.tf']).toContain('">= 6.58"');
  expect(Object.values(out.scaffolds).join('\n')).toContain('">= 6.58"');
});

test('a function that reads a table gets one policy with exactly the actions of the grant', () => {
  const { plan, iam, main } = arrow(['function', 'Get Items'], ['table', 'Items'], 'read');
  const grant = plan.model.connections[0].grants[0];
  expect(resources(iam)).toEqual(['aws_iam_role.get_items_role', 'aws_iam_role_policy_attachment.get_items_role_aws_lambda_basic_execution_role', 'aws_iam_role_policy.get_items_role_policy0']);
  const policy = blockOf(iam, 'aws_iam_role_policy.get_items_role_policy0');
  expect(actionsIn(policy)).toEqual(grant.actions);
  expect(policy).not.toContain('dynamodb:PutItem');
  expect(policy).toContain('Resource = [aws_dynamodb_table.items.arn, "${aws_dynamodb_table.items.arn}/index/*"]');
  expect(policy).toContain('role = aws_iam_role.get_items_role.id');
  expect(resources(main)).toEqual(['aws_dynamodb_table.items', 'aws_lambda_function.get_items']);
  const fn = blockOf(main, 'aws_lambda_function.get_items');
  expect(fn).toContain('ItemsTableName = aws_dynamodb_table.items.name');
  expect(fn).toContain('EnvironmentName = var.environment_name');
  expect(fn).toContain('filename = "${local.package_dir}/GetItems.zip"');
  expect(fn).toContain('handler = "index.Handler"');
  expect(fn).toContain('runtime = "nodejs26.x"');
});

test('write access, and access to a prefix of a bucket with listing, are exactly the grants', () => {
  const table = arrow(['function', 'Save'], ['table', 'Items'], 'write');
  expect(actionsIn(table.iam)).toEqual(['sts:AssumeRole', 'dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem', 'dynamodb:BatchWriteItem']);
  const bucket = arrow(['function', 'Read'], ['bucket', 'Files'], 'read; prefix=in/; list=true');
  expect(actionsIn(bucket.iam)).toEqual(['sts:AssumeRole', ...bucket.plan.model.connections[0].grants.flatMap((g) => g.actions)]);
  expect(actionsIn(bucket.iam)).toEqual(['sts:AssumeRole', 's3:GetObject', 's3:ListBucket']);
  expect(bucket.iam).toContain('Resource = ["${aws_s3_bucket.files.arn}/in/*"]');
  expect(blockOf(bucket.iam, 'aws_iam_role_policy.read_role_policy1')).toContain('"s3:prefix" = ["in/*"]');
});

test.each([
  ['queue to function', ['queue', 'Jobs'], ['function', 'Worker'], 'batch=5', ['aws_sqs_queue.jobs', 'aws_lambda_function.worker', 'aws_lambda_event_source_mapping.worker_jobs_queue']],
  ['table to function', ['table', 'Orders'], ['function', 'On Change'], 'stream', ['aws_dynamodb_table.orders', 'aws_lambda_function.on_change', 'aws_lambda_event_source_mapping.on_change_orders_stream']],
  ['topic to function', ['topic', 'Events'], ['function', 'Notify'], 'kind=order', ['aws_sns_topic.events', 'aws_lambda_function.notify', 'aws_lambda_permission.notify_events_topic_permission', 'aws_sns_topic_subscription.notify_events_topic']],
  ['topic to queue', ['topic', 'Events'], ['queue', 'Jobs'], '', ['aws_sns_topic.events', 'aws_sqs_queue.jobs', 'aws_sns_topic_subscription.events_to_jobs_subscription', 'aws_sqs_queue_policy.jobs']],
  ['bus to function', ['bus', 'Shop'], ['function', 'On Paid'], 'source=shop', ['aws_cloudwatch_event_bus.shop', 'aws_lambda_function.on_paid', 'aws_cloudwatch_event_rule.on_paid_shop_rule', 'aws_cloudwatch_event_target.on_paid_shop_rule', 'aws_lambda_permission.on_paid_shop_rule_permission']],
  ['schedule to function', ['schedule', 'Hourly', { expression: 'rate(1 hour)' }], ['function', 'Tick'], '', ['aws_lambda_function.tick', 'aws_cloudwatch_event_rule.tick_hourly_timer_rule', 'aws_cloudwatch_event_target.tick_hourly_timer_rule', 'aws_lambda_permission.tick_hourly_timer_rule_permission']],
  ['schedule with a time zone', ['schedule', 'Nightly', { expression: 'cron(0 2 * * ? *)', timezone: 'Europe/Berlin' }], ['function', 'Tick'], '', ['aws_lambda_function.tick', 'aws_scheduler_schedule.tick_nightly_timer_rule']],
  ['bucket to function', ['bucket', 'Files'], ['function', 'Resize'], 'prefix=in/', ['aws_s3_bucket.files', 'aws_lambda_function.resize', 'aws_lambda_permission.resize_files_bucket_permission', 'aws_s3_bucket_notification.files']],
  ['HTTP endpoint to function', ['endpoint', 'GET /items'], ['function', 'List'], '', ['aws_apigatewayv2_api.http_api_resource', 'aws_apigatewayv2_stage.http_api_resource_api_gateway_default_stage', 'aws_lambda_function.list', 'aws_apigatewayv2_integration.ge_titems_integration', 'aws_apigatewayv2_route.ge_titems_route', 'aws_lambda_permission.list_ge_titems_api_permission']],
  ['WebSocket API to function', ['endpoint', 'Live'], ['function', 'On Connect'], '$connect', ['aws_apigatewayv2_api.live', 'aws_lambda_function.on_connect', 'aws_apigatewayv2_integration.live_connect_integration', 'aws_apigatewayv2_route.live_connect_route', 'aws_lambda_permission.live_connect_permission', 'aws_apigatewayv2_stage.live_stage']],
  ['function to queue', ['function', 'Send'], ['queue', 'Jobs'], '', ['aws_sqs_queue.jobs', 'aws_lambda_function.send']],
  ['function to topic', ['function', 'Send'], ['topic', 'Events'], '', ['aws_sns_topic.events', 'aws_lambda_function.send']],
  ['function to bus', ['function', 'Send'], ['bus', 'Shop'], '', ['aws_cloudwatch_event_bus.shop', 'aws_lambda_function.send']],
  ['function to function', ['function', 'Ping'], ['function', 'Pong'], '', ['aws_lambda_function.ping', 'aws_lambda_function.pong']],
] as Array<[string, [string, string, Record<string, string>?], [string, string, Record<string, string>?], string, string[]]>)('%s creates the expected resources and no permission the arrow does not give', (_name, from, to, label, expected) => {
  const { main, iam, plan, all } = arrow(from, to, label);
  expect(plan.blocked).toBe(false);
  expect(resources(main)).toEqual(expected);
  // Every action in the IAM file is the trust policy, or an action of a grant in the model.
  const granted = plan.model.connections.flatMap((c) => c.grants.flatMap((g) => g.actions));
  expect(actionsIn(iam).filter((a) => a !== 'sts:AssumeRole' && a !== 'lambda:InvokeFunction').sort()).toEqual(granted.filter((a) => a !== 'lambda:InvokeFunction').sort());
  expect(Object.entries({ main, iam }).flatMap(([file, text]) => structure(text, file))).toEqual([]);
  expect(all).not.toContain('undefined');
});

test('the triggers carry their options', () => {
  const queue = arrow(['queue', 'Jobs', { dlq: 'true', maxReceives: '3' }], ['function', 'Worker'], 'batch=5; window=10; partial=true; concurrency=4');
  const mapping = blockOf(queue.main, 'aws_lambda_event_source_mapping.worker_jobs_queue');
  expect(mapping).toContain('event_source_arn = aws_sqs_queue.jobs.arn');
  expect(mapping).toContain('batch_size = 5');
  expect(mapping).toContain('maximum_batching_window_in_seconds = 10');
  expect(mapping).toContain('function_response_types = ["ReportBatchItemFailures"]');
  expect(mapping).toContain('maximum_concurrency = 4');
  expect(mapping).toContain('depends_on = [aws_iam_role_policy_attachment.worker_role_aws_lambda_sqs_queue_execution_role]');
  expect(blockOf(queue.main, 'aws_sqs_queue.jobs')).toContain('deadLetterTargetArn = aws_sqs_queue.jobs_dlq.arn');
  expect(blockOf(queue.main, 'aws_sqs_queue.jobs')).toContain('maxReceiveCount = 3');

  const bus = arrow(['bus', 'Shop'], ['function', 'On Paid'], 'source=shop; detail-type=OrderPaid; detail.status=paid; retries=2');
  const rule = blockOf(bus.main, 'aws_cloudwatch_event_rule.on_paid_shop_rule');
  expect(rule).toContain('event_bus_name = aws_cloudwatch_event_bus.shop.name');
  expect(rule).toContain('"detail-type" = ["OrderPaid"]');
  expect(rule).toContain('status = ["paid"]');
  expect(blockOf(bus.main, 'aws_cloudwatch_event_target.on_paid_shop_rule')).toContain('maximum_retry_attempts = 2');
  expect(blockOf(bus.main, 'aws_lambda_permission.on_paid_shop_rule_permission')).toContain('source_arn = aws_cloudwatch_event_rule.on_paid_shop_rule.arn');

  const topic = arrow(['topic', 'Events'], ['queue', 'Jobs'], 'kind=job; raw=true');
  const subscription = blockOf(topic.main, 'aws_sns_topic_subscription.events_to_jobs_subscription');
  expect(subscription).toContain('protocol = "sqs"');
  expect(subscription).toContain('raw_message_delivery = true');
  expect(subscription).toContain('kind = ["job"]');
  expect(blockOf(topic.main, 'aws_sqs_queue_policy.jobs')).toContain('"aws:SourceArn" = aws_sns_topic.events.arn');
});

test('a bucket gets its settings as separate resources, and holds on to its data', () => {
  const { main } = terraform({ shapes: [{ id: 'b', type: 'bucket', label: 'Files', props: { versioning: 'true', expireAfter: '90d', public: 'false' } }, { id: 'c', type: 'client', label: 'Browser' }], edges: [{ from: 'c', to: 'b', label: 'upload' }] });
  expect(resources(main)).toEqual(['aws_s3_bucket.files', 'aws_s3_bucket_versioning.files', 'aws_s3_bucket_lifecycle_configuration.files', 'aws_s3_bucket_public_access_block.files', 'aws_s3_bucket_cors_configuration.files']);
  expect(blockOf(main, 'aws_s3_bucket.files')).toContain('prevent_destroy = true');
  expect(blockOf(main, 'aws_s3_bucket_lifecycle_configuration.files')).toContain('days = 90');
  expect(blockOf(main, 'aws_s3_bucket_cors_configuration.files')).toContain('allowed_origins = [var.allowed_domain]');
});

test('resource names are the snake case of the logical IDs', () => {
  const { main, plan } = arrow(['function', 'Get Presigned Upload URL'], ['table', 'DataStore'], 'read');
  expect(plan.model.resources.map((r) => r.logicalId)).toEqual(['DataStore', 'GetPresignedUploadURL']);
  expect(resources(main)).toEqual(['aws_dynamodb_table.data_store', 'aws_lambda_function.get_presigned_upload_url']);
});

test('the environment name is a variable with the default of the SAM parameter', () => {
  const { out } = arrow(['function', 'Send'], ['bus', 'Shop']);
  expect(out.generated['infra/generated/variables.tf']).toContain('variable "environment_name" {\n  description = "The Environment Name"\n  type        = string\n  default     = "dev"\n}');
  expect(out.generated['infra/generated/main.tf']).toContain('name = "${var.environment_name}-Shop"');
  expect(out.generated['infra/generated/outputs.tf']).toContain('output "shop_name" {\n  value = aws_cloudwatch_event_bus.shop.name\n}');
});

test('strings are escaped: text from the diagram cannot start a template or a new block', () => {
  expect(hclString('a"b\\c\nd')).toBe('"a\\"b\\\\c\\nd"');
  expect(hclString('${var.secret} %{ if true }x%{ endif } $${ok} 100% $')).toBe('"$${var.secret} %%{ if true }x%%{ endif } $$${ok} 100% $"');
  expect(hclString('\u0000\u2028')).toBe('"\\u0000\\u2028"');
  expect(template(['a${b}', expr('aws_sqs_queue.q.arn'), '/"x"'])).toEqual(expr('"a$${b}${aws_sqs_queue.q.arn}/\\"x\\""'));
  expect(template(['only text ${x}'])).toBe('only text ${x}');
  expect(hclName('Get-Items 2')).toBe('get_items_2');
  expect(hclName('9lives')).toBe('r_9lives');
  expect(hclValue({ 'aws:SourceArn': 'x', plain: [1, true], none: undefined })).toBe('{\n  "aws:SourceArn" = "x"\n  plain           = [1, true]\n}');
  expect(writeBlock(block('resource', ['a"b', 'c'], [...attr('x', 'y'), ...attr('gone', undefined), ...nested('n', attr('long_name', 1))], 'line one\nline two'))).toBe(
    '# line one\n# line two\nresource "a\\"b" "c" {\n  x = "y"\n\n  n {\n    long_name = 1\n  }\n}\n',
  );
});

test('a hostile label, description or option stays inside its string', () => {
  const hostile = '"\n}\nresource "aws_iam_user" "evil" {\n  name = "${file("/etc/passwd")}"\n}\n# %{ for x in [] }';
  const { all, main, out } = terraform({
    shapes: [
      { id: 'f', type: 'function', label: `Worker\n# }} "`, props: { logicalId: 'Worker', description: hostile, 'env.NOTE': hostile, 'tags.note': hostile } },
      { id: 't', type: 'table', label: 'Orders', props: { partitionKey: 'pk" }\nresource "x" "y" {', ttl: hostile } },
      { id: 'b', type: 'bucket', label: 'Files' },
    ],
    edges: [{ from: 'f', to: 'b', label: 'read; prefix=${path.module}/"' }],
  });
  expect(resources(all).filter((r) => r.includes('evil') || r.startsWith('x.'))).toEqual([]);
  expect(all).not.toMatch(/^resource "aws_iam_user"/m);
  // Nothing from the diagram is left as a live template: every `${` it contained is doubled.
  expect(all).toContain('$${file(');
  expect(all).not.toMatch(/[^$]\$\{file\(/);
  expect(all).not.toMatch(/[^$]\$\{path\.module\}\/\\"/);
  expect(all).not.toMatch(/[^%]%\{ for/);
  expect(Object.entries({ ...out.generated, ...out.scaffolds }).filter(([f]) => f.endsWith('.tf')).flatMap(([file, text]) => structure(text, file))).toEqual([]);
  // Comments stay on one line.
  expect(main).toContain(`# 'Worker # }} "'. Its code is`);
});

test('the same diagram always gives the same files', () => {
  const page: TestPage = {
    shapes: [{ id: 'f', type: 'function', label: 'Worker' }, { id: 'q', type: 'queue', label: 'Jobs' }, { id: 't', type: 'table', label: 'Orders' }],
    edges: [{ from: 'q', to: 'f' }, { from: 'f', to: 't' }],
  };
  const first = terraform(page).out;
  expect(terraform(page).out).toEqual(first);
  expect(Object.keys(first.generated).sort()).toEqual(['infra/generated/iam.tf', 'infra/generated/main.tf', 'infra/generated/outputs.tf', 'infra/generated/variables.tf', 'infra/generated/versions.tf']);
  for (const text of Object.values(first.generated)) expect(text).toMatch(/^# Rewritten by aws-viz on every run\. Do not edit/);
});

test('your files call the generated module, and the build is yours to run', () => {
  const { out } = arrow(['function', 'Get Items'], ['table', 'Items'], 'read');
  expect(Object.keys(out.scaffolds).sort()).toEqual(['infra/build.sh', 'infra/main.tf', 'infra/providers.tf']);
  expect(out.scaffolds['infra/main.tf']).toContain('module "app" {\n  source           = "./generated"');
  expect(out.scaffolds['infra/providers.tf']).toContain('source  = "hashicorp/aws"');
  expect(out.scaffolds['infra/providers.tf']).toContain('provider "aws" {');
  expect(out.scaffolds['infra/build.sh']).toContain("HANDLERS='src/handlers'");
  expect(out.scaffolds['infra/build.sh']).toContain('dist/$name.zip');
  expect(out.scaffolds['infra/build.sh']).toMatch(/^#!\/usr\/bin\/env bash\n# Created once by aws-viz; this file is yours\./);
});

test('two functions that call each other do not depend on each other', () => {
  const { main } = terraform({
    shapes: [{ id: 'a', type: 'function', label: 'Ping' }, { id: 'b', type: 'function', label: 'Pong' }],
    edges: [{ from: 'a', to: 'b', label: 'invoke' }, { from: 'b', to: 'a', label: 'invoke' }],
  });
  expect(blockOf(main, 'aws_lambda_function.ping')).toContain('PongFunctionName = "${var.environment_name}-Pong"');
  expect(blockOf(main, 'aws_lambda_function.ping')).not.toContain('aws_lambda_function.pong');
  expect(blockOf(main, 'aws_lambda_function.pong')).toContain('function_name = "${var.environment_name}-Pong"');
});

test('a kind the Terraform output does not know is reported, never dropped silently', () => {
  const stream = defineKind({
    kind: 'acme.stream', title: 'Acme stream', suffix: 'Stream', stateful: true, shapes: ['mxgraph.aws4.kinesis_data_streams'], settings: {},
    docs: { summary: 'A stream.' }, since: '0.1',
  });
  const catalog = defaultCatalog([{ name: 'acme', kinds: [stream] }]);
  const { out, all, diagnostics } = terraform({ shapes: [{ id: 'f', type: 'function', label: 'Writer' }, { id: 's', type: 'shape=mxgraph.aws4.kinesis_data_streams;', label: 'Clicks' }] }, undefined, catalog);
  expect(out.unsupported).toEqual([{ resourceId: expect.any(String), reason: "'Clicks' (Acme stream) is not part of the Terraform output yet, so it is left out." }]);
  expect(diagnostics.items.map((d) => `${d.code} ${d.severity}`)).toEqual(['AVZ413 warning']);
  expect(all).not.toContain('clicks');
  expect(resources(all)).toContain('aws_lambda_function.writer');
});
