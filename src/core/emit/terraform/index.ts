/**
 * The Terraform output: plain HCL for the `hashicorp/aws` provider. It also runs under OpenTofu.
 *
 * aws-viz owns the module in `infra/generated/` and rewrites it on every run. `infra/main.tf` and
 * `infra/providers.tf` are created once and are yours: they call the module, and your own resources
 * go beside them. So nothing is ever merged.
 *
 * Permissions come from `Connection.grants`, as in every output: one `aws_iam_role_policy` per grant,
 * with exactly its actions and resources.
 */
import type { Config } from '../../config.js';
import { Diagnostics } from '../../diagnostics.js';
import { createContext } from '../../context.js';
import type { Catalog, ModelContext, TerraformEmitContext } from '../../kinds/registry.js';
import { managedModel } from '../../managed.js';
import { AppModel } from '../../model.js';
import { toSnakeCase } from '../../names.js';
import { shortHash } from '../../util.js';
import { Blueprint, buildBlueprint, parseSub, StatementSpec, Sub, SubRef, Unsupported, UNSUPPORTED_CODE } from '../cdk/blueprint.js';
import { TERRAFORM_AWS_PROVIDER, TERRAFORM_VERSION } from '../versions.js';
import { attr, Block, block, call, Expr, expr, HclValue, hclName, hclString, hclValue, Item, nested, template, writeFile } from './hcl.js';

export type { Unsupported } from '../cdk/blueprint.js';

export interface TerraformOutput {
  /** Rewritten on every run; marked "do not edit". */
  generated: Record<string, string>;
  /** Created once and then yours. */
  scaffolds: Record<string, string>;
  /** Everything in the diagram this output can't express, with the reason. Each also gets a diagnostic. */
  unsupported: Unsupported[];
}

export const TERRAFORM_DIR = 'infra';
export const TERRAFORM_GENERATED_DIR = 'infra/generated';

const HEADER = ['Rewritten by aws-viz on every run. Do not edit: your own resources belong in the files beside infra/main.tf.'];

type Kind = 'table' | 'bucket' | 'queue' | 'topic' | 'bus' | 'function' | 'api' | 'role';

const ATTRIBUTES: Record<Kind, Record<string, string>> = {
  table: { '': 'name', Arn: 'arn', StreamArn: 'stream_arn' },
  bucket: { '': 'bucket', Arn: 'arn' },
  queue: { '': 'url', Arn: 'arn', QueueName: 'name', QueueUrl: 'url' },
  topic: { '': 'arn', TopicArn: 'arn', TopicName: 'name' },
  bus: { '': 'name', Arn: 'arn', Name: 'name' },
  function: { '': 'function_name', Arn: 'arn' },
  api: { '': 'id', ApiId: 'id', ApiEndpoint: 'api_endpoint' },
  role: { '': 'name', Arn: 'arn' },
};

const PSEUDO: Record<string, string> = {
  'AWS::Partition': 'data.aws_partition.current.partition',
  'AWS::Region': 'data.aws_region.current.region',
  'AWS::AccountId': 'data.aws_caller_identity.current.account_id',
  'AWS::URLSuffix': 'data.aws_partition.current.dns_suffix',
};

class Writer {
  /** Logical ID → Terraform resource name. */
  private readonly names = new Map<string, string>();
  private readonly taken = new Set<string>();
  /** Logical ID → address such as `aws_sqs_queue.orders`. */
  readonly known = new Map<string, { kind: Kind; address: string }>();
  /** Logical ID of a function → the parts of its name, which is known without the resource. */
  readonly functionNames = new Map<string, Array<string | Expr>>();
  /** Logical ID of a service that writes its own HCL → what its references mean. */
  readonly services = new Map<string, Record<string, string>>();
  readonly variables = new Map<string, string>();
  readonly pseudo = new Set<string>();
  readonly main: Block[] = [];
  readonly iam: Block[] = [];
  readonly outputs: Block[] = [];
  /** What `limited` was asked for. */
  readonly limitedNames = new Set<string>();

  constructor(private readonly bp: Blueprint, private readonly diagnostics: Diagnostics) {}

  /** The Terraform name for a logical ID: its snake case, made unique. */
  name(logicalId: string): string {
    const found = this.names.get(logicalId);
    if (found) return found;
    let name = hclName(toSnakeCase(logicalId));
    for (let i = 2, base = name; this.taken.has(name); i++) name = `${base}_${i}`;
    this.taken.add(name);
    this.names.set(logicalId, name);
    return name;
  }

  register(logicalId: string, kind: Kind, type: string): string {
    const address = `${type}.${this.name(logicalId)}`;
    this.known.set(logicalId, { kind, address });
    return address;
  }

  address(logicalId: string): string {
    return this.known.get(logicalId)!.address;
  }

  /** `${var.environment_name}-Orders`, for the names Terraform needs and CloudFormation invents. */
  named(suffix: string): Expr {
    return template([expr('var.environment_name'), `-${suffix}`]) as Expr;
  }

  /** As `named`, for a name AWS limits to 64 characters: a longer one is cut in `local.names`, see `build`. */
  limited(id: string): Expr {
    this.limitedNames.add(id);
    return expr(`local.names[${hclString(id)}]`);
  }

  /** Translates a `Fn::Sub` string into a string, a reference or a template. */
  sub(text: Sub): string | Expr {
    const parts: Array<string | Expr> = [];
    for (const p of parseSub(text, this.bp.literals)) {
      if ('text' in p) {
        parts.push(p.text);
        continue;
      }
      if (p.attribute === undefined && Object.hasOwn(PSEUDO, p.ref)) {
        this.pseudo.add(PSEUDO[p.ref].split('.').slice(0, 3).join('.'));
        parts.push(expr(PSEUDO[p.ref]));
        continue;
      }
      if (p.attribute === undefined && this.variables.has(p.ref)) {
        parts.push(expr(`var.${this.variables.get(p.ref)}`));
        continue;
      }
      const own = this.services.get(p.ref)?.[p.attribute ?? ''];
      if (own !== undefined) {
        parts.push(expr(own));
        continue;
      }
      const known = this.known.get(p.ref);
      const attribute = known ? ATTRIBUTES[known.kind][p.attribute ?? ''] : undefined;
      if (known && attribute !== undefined) {
        // A function's name is known without the function, which keeps two functions that call each other out of a cycle.
        if (known.kind === 'function' && p.attribute === undefined) parts.push(...this.functionNames.get(p.ref)!);
        else parts.push(expr(`${known.address}.${attribute}`));
        continue;
      }
      const original = `\${${p.ref}${p.attribute ? `.${p.attribute}` : ''}}`;
      this.diagnostics.add({
        code: UNSUPPORTED_CODE,
        severity: 'warning',
        message: `The Terraform output can't resolve the reference ${original}; it is written as text.`,
        hint: 'It refers to something the Terraform output does not create. Replace it in your own Terraform code.',
      });
      this.bp.unsupported.push({ resourceId: 'config', reason: `The reference ${original} has no Terraform equivalent and is written as text.` });
      parts.push(original);
    }
    return template(parts);
  }

  /** Plain data in which `SubRef` values become references. */
  data(value: unknown): HclValue {
    if (value instanceof SubRef) return this.sub(value.text);
    if (Array.isArray(value)) return value.map((v) => this.data(v));
    if (typeof value === 'object' && value !== null) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, this.data(v)]));
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
    return '';
  }
}

const json = (value: HclValue) => call('jsonencode', value);
const tagsOf = (tags: Record<string, string>): Item[] => (Object.keys(tags).length > 0 ? attr('tags', tags) : []);
const KEEP = nested('lifecycle', attr('prevent_destroy', true));

function policyDocument(w: Writer, statements: StatementSpec[]): Expr {
  return json({
    Version: '2012-10-17',
    Statement: statements.map((s) => ({
      Effect: 'Allow',
      Action: s.actions,
      Resource: s.resources.map((r) => w.sub(r)),
      ...(s.conditions ? { Condition: w.data(s.conditions) } : {}),
    })),
  });
}

function assumeRole(service: string): Expr {
  return json({ Version: '2012-10-17', Statement: [{ Effect: 'Allow', Action: 'sts:AssumeRole', Principal: { Service: service } }] });
}

function permission(w: Writer, id: string, functionId: string, principal: string, source: Item[]): string {
  const name = w.name(id);
  w.main.push(
    block('resource', ['aws_lambda_permission', name], [
      // A statement ID can be 100 characters long.
      ...attr('statement_id', id.length > 100 ? `${id.slice(0, 91)}-${shortHash(id, 8)}` : id),
      ...attr('action', 'lambda:InvokeFunction'),
      ...attr('function_name', expr(`${w.address(functionId)}.function_name`)),
      ...attr('principal', principal),
      ...source,
    ]),
  );
  return `aws_lambda_permission.${name}`;
}

function build(bp: Blueprint, diagnostics: Diagnostics, ctx: ModelContext): { main: string; iam: string; variables: string; outputs: string; versions: string; services?: string } {
  const w = new Writer(bp, diagnostics);
  const outputNames = new Set<string>();
  const output = (wanted: string, value: HclValue, description?: string) => {
    let name = hclName(wanted);
    for (let i = 2, base = name; outputNames.has(name); i++) name = `${base}_${i}`;
    outputNames.add(name);
    w.outputs.push(block('output', [name], [...attr('description', description), ...attr('value', value)]));
  };

  // ---- variables --------------------------------------------------------------------------------
  const variables: Block[] = [
    block('variable', ['environment_name'], [...attr('description', 'The Environment Name'), ...attr('type', expr('string')), ...attr('default', bp.defaultEnvironment)]),
  ];
  w.variables.set('EnvironmentName', 'environment_name');
  for (const p of bp.parameters) {
    const name = hclName(toSnakeCase(p.name));
    w.variables.set(p.name, name);
    variables.push(block('variable', [name], [...attr('description', p.description), ...attr('type', expr('string')), ...attr('default', p.default)]));
  }
  if (bp.functions.length > 0) {
    variables.push(
      block('variable', ['package_dir'], [
        ...attr('description', 'Folder with one zip file per function, named <LogicalId>.zip. Empty means dist/ in the project folder, where infra/build.sh puts them.'),
        ...attr('type', expr('string')),
        ...attr('default', ''),
      ]),
    );
    w.main.push(block('locals', [], attr('package_dir', expr('var.package_dir != "" ? var.package_dir : "${path.module}/../../dist"'))));
  }

  // ---- tables -----------------------------------------------------------------------------------
  for (const t of bp.tables) {
    const address = w.register(t.id, 'table', 'aws_dynamodb_table');
    w.main.push(
      block('resource', ['aws_dynamodb_table', w.name(t.id)], [
        ...attr('name', w.named(t.id)),
        ...attr('billing_mode', t.provisioned ? 'PROVISIONED' : 'PAY_PER_REQUEST'),
        ...attr('read_capacity', t.provisioned?.read),
        ...attr('write_capacity', t.provisioned?.write),
        ...attr('hash_key', t.hashKey.name),
        ...attr('range_key', t.rangeKey?.name),
        ...attr('stream_enabled', t.streamView ? true : undefined),
        ...attr('stream_view_type', t.streamView),
        ...tagsOf(t.tags),
        ...t.attributes.flatMap((a) => nested('attribute', [...attr('name', a.name), ...attr('type', a.type)])),
        ...t.indexes.flatMap((i) =>
          nested('global_secondary_index', [
            ...attr('name', i.name),
            ...attr('projection_type', 'ALL'),
            ...attr('read_capacity', t.provisioned?.read),
            ...attr('write_capacity', t.provisioned?.write),
            // hash_key and range_key are deprecated here, though not on the table itself.
            ...nested('key_schema', [...attr('attribute_name', i.hashKey.name), ...attr('key_type', 'HASH')]),
            ...(i.rangeKey ? nested('key_schema', [...attr('attribute_name', i.rangeKey.name), ...attr('key_type', 'RANGE')]) : []),
          ]),
        ),
        ...nested('server_side_encryption', attr('enabled', true)),
        ...(t.ttl ? nested('ttl', [...attr('attribute_name', t.ttl), ...attr('enabled', true)]) : []),
        ...(t.pitr ? nested('point_in_time_recovery', attr('enabled', true)) : []),
        ...KEEP,
      ], `'${t.resource.label}'. It holds data, so Terraform refuses to destroy it.`),
    );
    output(`${w.name(t.id)}_name`, expr(`${address}.name`));
    output(`${w.name(t.id)}_arn`, expr(`${address}.arn`));
  }

  // ---- buckets ----------------------------------------------------------------------------------
  for (const b of bp.buckets) {
    const name = w.name(b.id);
    const address = w.register(b.id, 'bucket', 'aws_s3_bucket');
    const bucket = expr(`${address}.id`);
    w.main.push(
      block('resource', ['aws_s3_bucket', name], [
        // Bucket names are global and lower case; the prefix can be 37 characters long.
        ...attr('bucket_prefix', call('substr', call('lower', w.named(`${b.id}-`)), 0, 37)),
        ...tagsOf(b.tags),
        ...KEEP,
      ], `'${b.resource.label}'. It holds data, so Terraform refuses to destroy it.`),
    );
    if (b.versioning) w.main.push(block('resource', ['aws_s3_bucket_versioning', name], [...attr('bucket', bucket), ...nested('versioning_configuration', attr('status', 'Enabled'))]));
    if (b.expireDays !== undefined) {
      w.main.push(
        block('resource', ['aws_s3_bucket_lifecycle_configuration', name], [
          ...attr('bucket', bucket),
          ...nested('rule', [...attr('id', 'Expire'), ...attr('status', 'Enabled'), ...nested('filter', []), ...nested('expiration', attr('days', b.expireDays))]),
        ]),
      );
    }
    if (b.blockPublic) {
      w.main.push(
        block('resource', ['aws_s3_bucket_public_access_block', name], [
          ...attr('bucket', bucket), ...attr('block_public_acls', true), ...attr('block_public_policy', true), ...attr('ignore_public_acls', true), ...attr('restrict_public_buckets', true),
        ]),
      );
    }
    if (b.cors) {
      w.main.push(
        block('resource', ['aws_s3_bucket_cors_configuration', name], [
          ...attr('bucket', bucket),
          ...nested('cors_rule', [...attr('allowed_headers', ['*']), ...attr('allowed_methods', ['PUT']), ...attr('allowed_origins', [w.sub('${AllowedDomain}')])]),
        ]),
      );
    }
    output(`${w.name(b.id)}_name`, expr(`${address}.bucket`));
    output(`${w.name(b.id)}_arn`, expr(`${address}.arn`));
  }

  // ---- topics and buses -------------------------------------------------------------------------
  for (const t of bp.topics) {
    const address = w.register(t.id, 'topic', 'aws_sns_topic');
    w.main.push(
      block('resource', ['aws_sns_topic', w.name(t.id)], [
        ...attr('name', t.fifo ? (template([expr('var.environment_name'), `-${t.id}.fifo`]) as Expr) : w.named(t.id)),
        ...attr('fifo_topic', t.fifo ? true : undefined),
        ...attr('content_based_deduplication', t.fifo ? true : undefined),
        ...tagsOf(t.tags),
      ], `'${t.resource.label}'`),
    );
    output(`${w.name(t.id)}_arn`, expr(`${address}.arn`));
  }
  for (const b of bp.buses) {
    const address = w.register(b.id, 'bus', 'aws_cloudwatch_event_bus');
    w.main.push(block('resource', ['aws_cloudwatch_event_bus', w.name(b.id)], attr('name', w.sub(b.name)), `'${b.resource.label}'`));
    output(`${w.name(b.id)}_name`, expr(`${address}.name`));
  }

  // ---- queues -----------------------------------------------------------------------------------
  // Registered first, so a queue can name another one as its dead-letter queue whatever the order.
  for (const q of bp.queues) {
    if (q.ownDlq) w.register(q.ownDlq.id, 'queue', 'aws_sqs_queue');
    w.register(q.id, 'queue', 'aws_sqs_queue');
  }
  const queueName = (id: string, fifo: boolean) => (fifo ? (template([expr('var.environment_name'), `-${id}.fifo`]) as Expr) : w.named(id));
  for (const q of bp.queues) {
    if (q.ownDlq) {
      w.main.push(
        block('resource', ['aws_sqs_queue', w.name(q.ownDlq.id)], [
          ...attr('name', queueName(q.ownDlq.id, q.ownDlq.fifo)),
          ...attr('fifo_queue', q.ownDlq.fifo ? true : undefined),
          ...attr('message_retention_seconds', q.ownDlq.retention),
        ], `Messages '${q.resource.label}' could not deliver.`),
      );
    }
    const address = w.address(q.id);
    w.main.push(
      block('resource', ['aws_sqs_queue', w.name(q.id)], [
        ...attr('name', queueName(q.id, q.fifo)),
        ...attr('fifo_queue', q.fifo ? true : undefined),
        ...attr('content_based_deduplication', q.fifo ? true : undefined),
        ...attr('visibility_timeout_seconds', q.visibility),
        ...attr('message_retention_seconds', q.retention),
        ...attr('redrive_policy', q.redrive ? json({ deadLetterTargetArn: w.sub(q.redrive.targetArn), maxReceiveCount: q.redrive.maxReceives }) : undefined),
        ...tagsOf(q.tags),
      ], `'${q.resource.label}'`),
    );
    output(`${w.name(q.id)}_url`, expr(`${address}.url`));
    output(`${w.name(q.id)}_arn`, expr(`${address}.arn`));
  }

  // ---- APIs -------------------------------------------------------------------------------------
  if (bp.httpApi) {
    const name = w.name(bp.httpApi.id);
    const address = w.register(bp.httpApi.id, 'api', 'aws_apigatewayv2_api');
    w.main.push(
      block('resource', ['aws_apigatewayv2_api', name], [
        ...attr('name', w.named('http')),
        ...attr('protocol_type', 'HTTP'),
        ...(bp.httpApi.cors
          ? nested('cors_configuration', [...attr('allow_headers', ['*']), ...attr('allow_methods', ['GET', 'POST', 'DELETE', 'PUT', 'PATCH']), ...attr('allow_origins', [w.sub('${AllowedDomain}')])])
          : []),
      ], 'The HTTP API all HTTP routes of the diagram belong to.'),
    );
    w.main.push(block('resource', ['aws_apigatewayv2_stage', w.name(bp.httpApi.stageId)], [...attr('api_id', expr(`${address}.id`)), ...attr('name', '$default'), ...attr('auto_deploy', true)]));
  }
  for (const api of bp.webSockets) {
    w.register(api.id, 'api', 'aws_apigatewayv2_api');
    w.main.push(
      block('resource', ['aws_apigatewayv2_api', w.name(api.id)], [
        ...attr('name', w.sub(api.name)), ...attr('protocol_type', 'WEBSOCKET'), ...attr('route_selection_expression', '$request.body.action'),
      ], `'${api.resource.label}'`),
    );
  }

  // ---- functions and their roles ----------------------------------------------------------------
  for (const f of bp.functions) {
    w.register(f.id, 'function', 'aws_lambda_function');
    w.register(f.roleId, 'role', 'aws_iam_role');
    // Written out while the environment name has at least 20 characters left; the others are cut when they must be.
    w.functionNames.set(f.id, f.id.length > 43 ? [w.limited(f.id)] : [expr('var.environment_name'), `-${f.id}`]);
  }

  // ---- services that write their own HCL (before functions, which refer to them) ----------------
  const hooks: TerraformEmitContext = { ...ctx, name: (id) => w.name(id), expression: (text) => hclValue(w.sub(text)) };
  const services: string[] = [];
  for (const { resource, kind } of bp.services) {
    const part = kind.emit?.terraform?.(resource, hooks);
    if (!part) continue;
    services.push(part.hcl.trim());
    w.services.set(resource.logicalId, part.attributes);
  }

  /** Function logical ID → addresses of what must exist before a trigger is created. */
  const attachments = new Map<string, Map<string, string>>();
  for (const f of bp.functions) {
    const roleName = w.name(f.roleId);
    const role = w.address(f.roleId);
    w.iam.push(
      block('resource', ['aws_iam_role', roleName], [
        // A role name prefix can be 38 characters long.
        ...attr('name_prefix', call('substr', w.named(`${f.id}-`), 0, 38)),
        ...attr('assume_role_policy', assumeRole('lambda.amazonaws.com')),
        ...tagsOf(f.tags),
      ], `What '${f.resource.label}' may do: exactly what the arrows of the diagram give it.`),
    );
    const attached = new Map<string, string>();
    attachments.set(f.id, attached);
    for (const policy of f.managedPolicies) {
      const name = `${roleName}_${hclName(toSnakeCase(policy.replace(/^.*\//, '')))}`;
      attached.set(policy, `aws_iam_role_policy_attachment.${name}`);
      w.iam.push(
        block('resource', ['aws_iam_role_policy_attachment', name], [
          ...attr('role', expr(`${role}.name`)),
          ...attr('policy_arn', w.sub(`arn:\${AWS::Partition}:iam::aws:policy/${policy}`)),
        ]),
      );
    }
    for (const p of f.policies) {
      w.iam.push(
        block('resource', ['aws_iam_role_policy', w.name(p.name)], [
          ...attr('name', p.name),
          ...attr('role', expr(`${role}.id`)),
          ...attr('policy', policyDocument(w, [p.statement])),
        ]),
      );
    }
    const zip = template([expr('local.package_dir'), `/${f.id}.zip`]) as Expr;
    const environment: Record<string, HclValue> = {};
    for (const e of f.env) environment[e.name] = w.sub(e.value);
    w.main.push(
      block('resource', ['aws_lambda_function', w.name(f.id)], [
        ...attr('function_name', template(w.functionNames.get(f.id)!) as Expr),
        ...attr('description', f.description),
        ...attr('role', expr(`${role}.arn`)),
        ...attr('runtime', f.runtime),
        // infra/build.sh bundles a TypeScript handler into index.js at the top of its zip file.
        ...attr('handler', 'entry' in f.code ? `index.${f.code.export}` : f.code.handler),
        ...attr('architectures', f.architecture ? [f.architecture] : undefined),
        ...attr('memory_size', f.memory),
        ...attr('timeout', f.timeout),
        ...attr('reserved_concurrent_executions', f.concurrency),
        ...attr('filename', zip),
        ...attr('source_code_hash', expr(`fileexists(${zip.code}) ? filebase64sha256(${zip.code}) : null`)),
        ...attr('layers', f.layers.length > 0 ? f.layers.map((l) => w.sub(l)) : undefined),
        ...tagsOf(f.tags),
        ...nested('environment', attr('variables', environment)),
        ...(f.tracing ? nested('tracing_config', attr('mode', 'Active')) : []),
      ], `'${f.resource.label}'. Its code is ${'entry' in f.code ? f.code.entry : `${f.code.folder.startsWith(`${f.dir}/`) ? f.dir : f.code.folder}/`}, packaged by infra/build.sh.`),
    );
    output(`${w.name(f.id)}_name`, expr(`${w.address(f.id)}.function_name`));
    output(`${w.name(f.id)}_arn`, expr(`${w.address(f.id)}.arn`));
    output(`${w.name(f.roleId)}_name`, expr(`${role}.name`), `Attach your own policies to the role of '${f.resource.label}' with this name.`);
  }

  // ---- HTTP routes ------------------------------------------------------------------------------
  if (bp.httpApi) {
    const api = w.address(bp.httpApi.id);
    for (const r of bp.httpApi.routes) {
      const integration = w.name(`${r.id}Integration`);
      w.main.push(
        block('resource', ['aws_apigatewayv2_integration', integration], [
          ...attr('api_id', expr(`${api}.id`)),
          ...attr('integration_type', 'AWS_PROXY'),
          ...attr('integration_uri', expr(`${w.address(r.functionId)}.invoke_arn`)),
          ...attr('payload_format_version', '2.0'),
        ], `'${r.resource.label}'`),
      );
      w.main.push(
        block('resource', ['aws_apigatewayv2_route', w.name(`${r.id}Route`)], [
          ...attr('api_id', expr(`${api}.id`)),
          ...attr('route_key', `${r.method} ${r.path}`),
          ...attr('target', template(['integrations/', expr(`aws_apigatewayv2_integration.${integration}.id`)]) as Expr),
        ]),
      );
      // As the SAM output: any stage, this method, and this path with any value for its parameters.
      const pattern = `/*/${r.method === 'ANY' ? '*' : r.method}${r.path.replace(/\{[^}]*\}/g, '*')}`;
      permission(w, r.permissionId, r.functionId, 'apigateway.amazonaws.com', attr('source_arn', template([expr(`${api}.execution_arn`), pattern]) as Expr));
    }
  }

  // ---- WebSocket routes -------------------------------------------------------------------------
  for (const ws of bp.webSockets) {
    const api = w.address(ws.id);
    const routes: Expr[] = [];
    for (const r of ws.routes) {
      const integration = w.name(r.integrationId);
      w.main.push(
        block('resource', ['aws_apigatewayv2_integration', integration], [
          ...attr('api_id', expr(`${api}.id`)), ...attr('integration_type', 'AWS_PROXY'), ...attr('integration_uri', expr(`${w.address(r.functionId)}.invoke_arn`)),
        ]),
      );
      w.main.push(
        block('resource', ['aws_apigatewayv2_route', w.name(r.routeId)], [
          ...attr('api_id', expr(`${api}.id`)),
          ...attr('route_key', r.key),
          ...attr('authorization_type', 'NONE'),
          ...attr('operation_name', r.operationName),
          ...attr('target', template(['integrations/', expr(`aws_apigatewayv2_integration.${integration}.id`)]) as Expr),
        ]),
      );
      routes.push(expr(`aws_apigatewayv2_route.${w.name(r.routeId)}`));
      // Only this API may invoke the function.
      permission(w, r.permissionId, r.functionId, 'apigateway.amazonaws.com', attr('source_arn', template([expr(`${api}.execution_arn`), '/*']) as Expr));
    }
    w.main.push(
      block('resource', ['aws_apigatewayv2_stage', w.name(ws.stageId)], [
        ...attr('api_id', expr(`${api}.id`)),
        ...attr('name', ws.stageName),
        // New and changed routes go live without a deployment resource.
        ...attr('auto_deploy', true),
        ...attr('depends_on', routes.length > 0 ? routes : undefined),
      ]),
    );
  }

  // ---- triggers ---------------------------------------------------------------------------------
  for (const m of bp.mappings) {
    const needs = attachments.get(m.functionId)?.get(m.source === 'sqs' ? 'service-role/AWSLambdaSQSQueueExecutionRole' : 'service-role/AWSLambdaDynamoDBExecutionRole');
    w.main.push(
      block('resource', ['aws_lambda_event_source_mapping', w.name(m.id)], [
        ...attr('event_source_arn', w.sub(m.sourceArn)),
        ...attr('function_name', expr(`${w.address(m.functionId)}.arn`)),
        ...attr('batch_size', m.batchSize),
        ...attr('maximum_batching_window_in_seconds', m.window),
        ...attr('starting_position', m.startingPosition),
        ...attr('bisect_batch_on_function_error', m.bisect ? true : undefined),
        ...attr('maximum_retry_attempts', m.retries),
        ...attr('function_response_types', m.reportFailures ? ['ReportBatchItemFailures'] : undefined),
        // Lambda checks the role's permissions when the trigger is created.
        ...attr('depends_on', needs ? [expr(needs)] : undefined),
        ...(m.maxConcurrency !== undefined ? nested('scaling_config', attr('maximum_concurrency', m.maxConcurrency)) : []),
        ...(m.onFailureArn ? nested('destination_config', nested('on_failure', attr('destination_arn', w.sub(m.onFailureArn)))) : []),
      ]),
    );
  }
  for (const s of bp.subscriptions) {
    const allowed = s.permissionId && s.functionId ? permission(w, s.permissionId, s.functionId, 'sns.amazonaws.com', attr('source_arn', w.sub(s.topicArn))) : undefined;
    w.main.push(
      block('resource', ['aws_sns_topic_subscription', w.name(s.id)], [
        ...attr('topic_arn', w.sub(s.topicArn)),
        ...attr('protocol', s.protocol),
        ...attr('endpoint', w.sub(s.endpoint)),
        ...attr('filter_policy', s.filterPolicy ? json(Object.fromEntries(Object.keys(s.filterPolicy).sort().map((k) => [k, s.filterPolicy![k]]))) : undefined),
        ...attr('raw_message_delivery', s.raw ? true : undefined),
        ...attr('depends_on', allowed ? [expr(allowed)] : undefined),
      ]),
    );
  }
  for (const r of bp.rules) {
    const name = w.name(r.id);
    const busName = r.busName !== undefined ? w.sub(r.busName) : undefined;
    w.main.push(
      block('resource', ['aws_cloudwatch_event_rule', name], [
        ...attr('name', w.limited(r.id)),
        ...attr('event_bus_name', busName),
        ...attr('schedule_expression', r.scheduleExpression !== undefined ? w.sub(r.scheduleExpression) : undefined),
        ...attr('event_pattern', r.pattern ? json(w.data(r.pattern)) : undefined),
      ]),
    );
    w.main.push(
      block('resource', ['aws_cloudwatch_event_target', name], [
        ...attr('rule', expr(`aws_cloudwatch_event_rule.${name}.name`)),
        ...attr('event_bus_name', busName),
        ...attr('target_id', r.targetId),
        ...attr('arn', expr(`${w.address(r.functionId)}.arn`)),
        ...(r.retries !== undefined ? nested('retry_policy', attr('maximum_retry_attempts', r.retries)) : []),
        ...(r.dlqArn ? nested('dead_letter_config', attr('arn', w.sub(r.dlqArn))) : []),
      ]),
    );
    permission(w, r.permissionId, r.functionId, 'events.amazonaws.com', attr('source_arn', expr(`aws_cloudwatch_event_rule.${name}.arn`)));
  }
  for (const s of bp.schedulers) {
    const roleName = w.name(s.roleId);
    const fn = w.address(s.functionId);
    w.iam.push(
      block('resource', ['aws_iam_role', roleName], [
        ...attr('name_prefix', call('substr', w.named(`${s.id}-`), 0, 38)),
        ...attr('assume_role_policy', assumeRole('scheduler.amazonaws.com')),
      ], 'Lets EventBridge Scheduler invoke the function, and nothing else.'),
    );
    w.iam.push(
      block('resource', ['aws_iam_role_policy', roleName], [
        ...attr('name', s.policyName),
        ...attr('role', expr(`aws_iam_role.${roleName}.id`)),
        ...attr('policy', json({ Version: '2012-10-17', Statement: [{ Effect: 'Allow', Action: 'lambda:InvokeFunction', Resource: expr(`${fn}.arn`) }] })),
      ]),
    );
    w.main.push(
      block('resource', ['aws_scheduler_schedule', w.name(s.id)], [
        ...attr('name', w.limited(s.id)),
        ...attr('schedule_expression', s.expression),
        ...attr('schedule_expression_timezone', s.timezone),
        ...nested('flexible_time_window', attr('mode', 'OFF')),
        ...nested('target', [...attr('arn', expr(`${fn}.arn`)), ...attr('role_arn', expr(`aws_iam_role.${roleName}.arn`))]),
      ]),
    );
  }

  // ---- bucket notifications ---------------------------------------------------------------------
  for (const b of bp.buckets) {
    if (b.notifications.length === 0 && !b.eventBridge) continue;
    const bucket = w.address(b.id);
    const allowed = b.notifications.map((n) =>
      permission(w, n.permissionId, n.functionId, 's3.amazonaws.com', [
        ...attr('source_arn', expr(`${bucket}.arn`)),
        ...attr('source_account', w.sub('${AWS::AccountId}')),
      ]),
    );
    w.main.push(
      block('resource', ['aws_s3_bucket_notification', w.name(b.id)], [
        ...attr('bucket', expr(`${bucket}.id`)),
        ...attr('eventbridge', b.eventBridge ? true : undefined),
        // S3 checks that it may invoke the functions when the notification is set.
        ...attr('depends_on', allowed.length > 0 ? allowed.map((a) => expr(a)) : undefined),
        ...b.notifications.flatMap((n) =>
          nested('lambda_function', [
            ...attr('lambda_function_arn', expr(`${w.address(n.functionId)}.arn`)),
            ...attr('events', n.events),
            ...attr('filter_prefix', n.prefix),
            ...attr('filter_suffix', n.suffix),
          ]),
        ),
      ]),
    );
  }

  // ---- queue policies ---------------------------------------------------------------------------
  for (const q of bp.queues) {
    if (!q.policy) continue;
    const queue = w.address(q.id);
    w.main.push(
      block('resource', ['aws_sqs_queue_policy', w.name(q.id)], [
        ...attr('queue_url', expr(`${queue}.url`)),
        ...attr(
          'policy',
          json({
            Version: '2012-10-17',
            Statement: q.policy.statements.map((s) => ({
              Effect: 'Allow',
              Principal: { Service: s.service },
              Action: 'sqs:SendMessage',
              Resource: expr(`${queue}.arn`),
              Condition: { ArnEquals: { 'aws:SourceArn': w.sub(s.sourceArn) } },
            })),
          }),
        ),
      ], `Who else may send to '${q.resource.label}'.`),
    );
  }

  // ---- other services ---------------------------------------------------------------------------
  for (const c of bp.serviceArrows) {
    const hcl = ctx.catalog.rule(ctx.resource(c.from).kind, ctx.resource(c.to).kind)?.emit?.terraform?.(c, hooks);
    if (hcl) services.push(hcl.trim());
  }

  // ---- outputs of the diagram -------------------------------------------------------------------
  for (const o of bp.outputs) output(toSnakeCase(o.name), w.sub(o.value), o.description);

  if (w.limitedNames.size > 0) {
    // The names differ at the end, which is what cutting them loses, so a hash of the full name takes its place.
    const full = '"${var.environment_name}-${id}"';
    const cut = '"${substr("${var.environment_name}-${id}", 0, 55)}-${substr(sha1("${var.environment_name}-${id}"), 0, 8)}"';
    const names = `{\n  for id in ${hclValue([...w.limitedNames].sort(), '  ')} :\n  id => length(${full}) <= 64 ? ${full} : ${cut}\n}`;
    w.main.unshift(block('locals', [], attr('names', expr(names)), 'Names AWS limits to 64 characters. A longer one is cut and ends in a hash of the full name, so that no two are the same.'));
  }

  const data = [...w.pseudo].sort().map((address) => block('data', address.split('.').slice(1), []));
  const versions = [
    block('terraform', [], [
      ...attr('required_version', TERRAFORM_VERSION),
      ...nested('required_providers', attr('aws', { source: 'hashicorp/aws', version: TERRAFORM_AWS_PROVIDER })),
    ]),
  ];
  return {
    main: writeFile(HEADER, [...data, ...w.main]),
    iam: writeFile(HEADER, w.iam),
    variables: writeFile(HEADER, variables),
    outputs: writeFile(HEADER, w.outputs),
    versions: writeFile(HEADER, versions),
    ...(services.length > 0 ? { services: `${writeFile(HEADER, []).trimEnd()}\n\n${services.join('\n\n')}\n` } : {}),
  };
}

function providersScaffold(): string {
  return writeFile(
    [
      'Created once by aws-viz; this file is yours.',
      '',
      'The resources of the diagram are in the module in ./generated, which aws-viz rewrites on every run.',
      'Put your own resources in files beside this one. Works with Terraform 1.5 or later and with OpenTofu.',
    ],
    [
      block('terraform', [], [
        ...attr('required_version', TERRAFORM_VERSION),
        ...nested('required_providers', attr('aws', { source: 'hashicorp/aws', version: TERRAFORM_AWS_PROVIDER })),
        { comment: 'Keep the state somewhere shared before more than one person deploys, for example:' },
        { comment: 'backend "s3" { bucket = "my-terraform-state", key = "app.tfstate", region = "eu-west-1" }' },
      ]),
      block('provider', ['aws'], [{ comment: 'The region comes from AWS_REGION or your AWS profile. Set it here to fix it:' }, { comment: 'region = "eu-west-1"' }]),
    ],
  );
}

function mainScaffold(bp: Blueprint): string {
  const pass = bp.parameters.map((p) => hclName(toSnakeCase(p.name)));
  return writeFile(
    ['Created once by aws-viz; this file is yours.', '', 'Everything in the diagram. Its outputs, such as the names and ARNs of every resource, are in generated/outputs.tf.'],
    [
      block('variable', ['environment_name'], [...attr('description', 'The Environment Name'), ...attr('type', expr('string')), ...attr('default', bp.defaultEnvironment)]),
      block('module', ['app'], [
        ...attr('source', './generated'),
        ...attr('environment_name', expr('var.environment_name')),
        ...(pass.length > 0 ? [{ comment: `Other settings of the module, with their defaults in generated/variables.tf: ${pass.join(', ')}.` }] : []),
      ]),
      block('output', ['app'], [...attr('description', 'Names, ARNs and addresses of everything in the diagram.'), ...attr('value', expr('module.app'))]),
    ],
  );
}

function buildScaffold(config: Config, catalog: Catalog): string {
  const others = catalog.languages.flatMap((l) => (l.package ? [{ title: l.title, ...l.package }] : []));
  const dir = config.handlers.directory.replace(/[\r\n]+/g, ' ');
  // A project from aws-viz 0.0.x keeps its webpack build, which writes build/<Name>/<Name>.js for every function.
  const webpack = config.build === 'webpack';
  return `#!/usr/bin/env bash
# Created once by aws-viz; this file is yours.
#
# Terraform does not build code. This script does: it packages every function in ${dir}/
# into dist/<Name>.zip, which is where infra/generated/main.tf looks for it.
#
#   TypeScript (${dir}/<Name>/<Name>.ts): ${webpack ? 'bundled with webpack into build/<Name>/, so the handler is <Name>.Handler.' : 'bundled with esbuild into index.js, so the handler is index.Handler.'}
#   Python     (${dir}/<Name>/handler.py): the folder as it is, plus requirements.txt if there is one.
${others.map((l) => `#   ${l.title.padEnd(10)} (${dir}/<Name>/${l.detect}): ${l.doc}\n`).join('')}#
# Run it before 'terraform apply' (or 'tofu apply') whenever the code changes:
#
#   bash infra/build.sh && terraform -chdir=infra apply
#
# Needs: zip, and for TypeScript the ${webpack ? 'webpack' : 'esbuild'} package (npm install).
set -euo pipefail
cd "$(dirname "$0")/.."

HANDLERS='${dir.replace(/'/g, "'\\''")}'
rm -rf dist
mkdir -p dist
${webpack ? '\n# Builds every TypeScript function at once.\nif [ -f webpack.config.ts ] || [ -f webpack.config.js ]; then\n  npx --no-install webpack\nfi\n' : ''}
for dir in "$HANDLERS"/*/; do
  name="$(basename "$dir")"
  if [ -f "$dir$name.ts" ]; then
${
    webpack
      ? '    cp -R "build/$name" "dist/$name"'
      : `    npx --no-install esbuild "$dir$name.ts" --bundle --platform=node --target=es2022 --sourcemap \\
      '--external:@aws-sdk/*' --outfile="dist/$name/index.js" --log-level=warning`
  }
  elif [ -f "\${dir}handler.py" ]; then
    mkdir -p "dist/$name"
    cp -R "$dir". "dist/$name/"
    if [ -f "\${dir}requirements.txt" ]; then
      python3 -m pip install --quiet --requirement "\${dir}requirements.txt" --target "dist/$name"
    fi
${others.map((l) => `  elif [ -f "\${dir}${l.detect}" ]; then\n${l.script.trimEnd().split('\n').map((x) => (x === '' ? '' : `    ${x}`)).join('\n')}\n`).join('')}  else
    continue
  fi
  (cd "dist/$name" && zip -q -r -X "../$name.zip" . -x 'test_*' '*.test.*' '__pycache__/*')
  echo "dist/$name.zip"
done
`;
}

/** Builds the Terraform files aws-viz wants for a model. Pure: returns file contents, writes nothing. */
export function emitTerraform(whole: AppModel, config: Config, catalog: Catalog, diagnostics: Diagnostics): TerraformOutput {
  const model = managedModel(whole);
  const bp = buildBlueprint(model, config, catalog, diagnostics, 'Terraform', 'terraform');
  const files = build(bp, diagnostics, createContext(model, config, catalog, diagnostics));
  const generated: Record<string, string> = {
    [`${TERRAFORM_GENERATED_DIR}/main.tf`]: files.main,
    [`${TERRAFORM_GENERATED_DIR}/variables.tf`]: files.variables,
    [`${TERRAFORM_GENERATED_DIR}/outputs.tf`]: files.outputs,
    [`${TERRAFORM_GENERATED_DIR}/versions.tf`]: files.versions,
    ...(files.services !== undefined ? { [`${TERRAFORM_GENERATED_DIR}/services.tf`]: files.services } : {}),
  };
  // Always written, so a run that removes the last function leaves no stale roles behind.
  generated[`${TERRAFORM_GENERATED_DIR}/iam.tf`] = files.iam;
  const scaffolds: Record<string, string> = {
    [`${TERRAFORM_DIR}/providers.tf`]: providersScaffold(),
    [`${TERRAFORM_DIR}/main.tf`]: mainScaffold(bp),
  };
  if (bp.functions.length > 0) scaffolds[`${TERRAFORM_DIR}/build.sh`] = buildScaffold(config, catalog);
  return { generated, scaffolds, unsupported: bp.unsupported };
}
