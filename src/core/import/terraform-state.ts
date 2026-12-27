/**
 * Draws a diagram from Terraform state: `terraform.tfstate` (version 4) or the output of
 * `terraform show -json`.
 *
 * The state is first rewritten as the CloudFormation resources it stands for, with the IDs and ARNs that
 * resources hold of each other turned back into references. `importTemplate` then does what it does for
 * any template, so both imports draw the same shapes and arrows for the same application.
 *
 * State files hold secrets. Nothing marked sensitive is copied. Of environment variables only the names are
 * reported, because a list of patterns can't recognise every secret: values are copied when the caller asks for
 * them, except those that look like one. Tags are checked the same way, and plain boxes carry a name and a type only.
 */
import { hookError } from '../kinds/hooks.js';
import type { TerraformImport } from '../kinds/hooks.js';
import type { Catalog } from '../kinds/registry.js';
import { toLogicalId } from '../names.js';
import { compareStrings, isPlainObject } from '../util.js';
import { looksSecret } from './secrets.js';
import { importTemplate } from './template.js';
import { GENERIC_KIND, IMPORT_CODES, ImportOptions, ImportResult } from './types.js';
import type { Diagnostic } from '../model.js';

export { looksSecret };

type Json = Record<string, unknown>;

/** One resource instance of the state, in the form both file formats are read into. */
interface StateResource {
  /** `module.orders.aws_sqs_queue.jobs["a"]` */
  address: string;
  /** `module.orders`, or '' for the root module. */
  module: string;
  type: string;
  name: string;
  key?: string;
  /** Attributes with everything marked sensitive removed. */
  attrs: Json;
  /** Names of environment variables whose values are marked sensitive, with the shape their value refers to, if any. */
  hiddenEnv: Record<string, unknown>;
  /** True when something was removed because it is marked sensitive. */
  redacted: boolean;
  dependencies: string[];
  /** The logical ID given to it. */
  id: string;
}

// ---------------------------------------------------------------------------------------------
// Reading the two formats

const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]);
/** Terraform stores a nested block as a list with one object. */
const block = (v: unknown): Json | undefined => {
  const first = Array.isArray(v) ? v[0] : v;
  return isPlainObject(first) ? first : undefined;
};
const blocks = (v: unknown): Json[] => arr(v).filter(isPlainObject);

function parseJson(v: unknown): unknown {
  if (typeof v !== 'string') return isPlainObject(v) ? v : undefined;
  try {
    return JSON.parse(v) as unknown;
  } catch {
    return undefined;
  }
}

function copy(value: unknown, depth = 0): unknown {
  if (depth > 60) return undefined;
  if (Array.isArray(value)) return value.map((v) => copy(v, depth + 1));
  if (isPlainObject(value)) return Object.fromEntries(Object.keys(value).map((k) => [k, copy(value[k], depth + 1)]));
  return value;
}

/** Removes what a `sensitive_values` mask of `terraform show -json` marks. Returns true if anything was removed. */
function stripByMask(value: unknown, mask: unknown, depth = 0): boolean {
  if (depth > 60) return false;
  let removed = false;
  if (isPlainObject(value) && isPlainObject(mask)) {
    for (const k of Object.keys(mask)) {
      if (!(k in value)) continue;
      if (mask[k] === true) {
        delete value[k];
        removed = true;
      } else if (stripByMask(value[k], mask[k], depth + 1)) removed = true;
    }
  } else if (Array.isArray(value) && Array.isArray(mask)) {
    mask.forEach((m, i) => {
      if (i >= value.length) return;
      if (m === true) {
        value[i] = null;
        removed = true;
      } else if (stripByMask(value[i], m, depth + 1)) removed = true;
    });
  }
  return removed;
}

/** Removes what one path of `sensitive_attributes` in a version 4 state names. */
function stripByPath(root: Json, path: unknown): boolean {
  const steps = arr(path).map((step) => {
    if (!isPlainObject(step)) return step;
    const v = step['value'];
    return isPlainObject(v) ? v['value'] : v;
  });
  if (steps.length === 0) return false;
  let at: unknown = root;
  for (let i = 0; i < steps.length - 1; i++) {
    const step = steps[i];
    if (Array.isArray(at) && typeof step === 'number') at = at[step];
    else if (isPlainObject(at) && (typeof step === 'string' || typeof step === 'number')) at = at[String(step)];
    else return false;
  }
  const last = steps[steps.length - 1];
  if (Array.isArray(at) && typeof last === 'number' && last < at.length) {
    at[last] = null;
    return true;
  }
  if (isPlainObject(at) && (typeof last === 'string' || typeof last === 'number') && String(last) in at) {
    delete at[String(last)];
    return true;
  }
  return false;
}

const envOf = (attrs: Json): Json => {
  const variables = block(attrs['environment'])?.['variables'];
  return isPlainObject(variables) ? variables : {};
};

function instance(type: string, name: string, module: string, key: unknown, raw: unknown, strip: (clean: Json) => boolean, dependencies: unknown): StateResource {
  const original = isPlainObject(raw) ? raw : {};
  const attrs = copy(original) as Json;
  const redacted = strip(attrs);
  const hiddenEnv: Record<string, unknown> = {};
  if (type === 'aws_lambda_function') {
    const kept = envOf(attrs);
    const all = envOf(original);
    for (const k of Object.keys(all)) if (!(k in kept)) hiddenEnv[k] = all[k];
  }
  const keyText = typeof key === 'string' || typeof key === 'number' ? String(key) : undefined;
  const address = `${module !== '' ? `${module}.` : ''}${type}.${name}${keyText !== undefined ? `[${typeof key === 'number' ? keyText : JSON.stringify(keyText)}]` : ''}`;
  return { address, module, type, name, ...(keyText !== undefined ? { key: keyText } : {}), attrs, hiddenEnv, redacted, dependencies: arr(dependencies).filter((d): d is string => typeof d === 'string'), id: '' };
}

function readV4(state: Json): StateResource[] {
  const out: StateResource[] = [];
  for (const r of blocks(state['resources'])) {
    if (r['mode'] !== 'managed' || typeof r['type'] !== 'string' || typeof r['name'] !== 'string') continue;
    for (const i of blocks(r['instances'])) {
      out.push(
        instance(r['type'], r['name'], str(r['module']) ?? '', i['index_key'], i['attributes'], (clean) => arr(i['sensitive_attributes']).map((p) => stripByPath(clean, p)).some(Boolean), i['dependencies']),
      );
    }
  }
  return out;
}

function readShow(root: Json, out: StateResource[] = [], depth = 0): StateResource[] {
  if (depth > 30) return out;
  for (const r of blocks(root['resources'])) {
    if (r['mode'] !== 'managed' || typeof r['type'] !== 'string' || typeof r['name'] !== 'string') continue;
    const address = str(r['address']) ?? '';
    const own = `${r['type']}.${r['name']}`;
    const cut = address.lastIndexOf(own);
    const module = cut > 0 ? address.slice(0, cut - 1) : (str(root['address']) ?? '');
    out.push(instance(r['type'], r['name'], module, r['index'], r['values'], (clean) => stripByMask(clean, r['sensitive_values']), r['depends_on']));
  }
  for (const child of blocks(root['child_modules'])) readShow(child, out, depth + 1);
  return out;
}

// ---------------------------------------------------------------------------------------------
// Names

const SHAPE_TYPES: Record<string, string> = {
  aws_lambda_function: 'Function',
  aws_dynamodb_table: 'Table',
  aws_s3_bucket: 'Bucket',
  aws_sqs_queue: 'Queue',
  aws_sns_topic: 'Topic',
  aws_cloudwatch_event_bus: 'Bus',
  aws_apigatewayv2_api: 'Api',
  aws_scheduler_schedule: 'Schedule',
  aws_cloudwatch_event_rule: 'Rule',
};

/** Providers whose resources are not infrastructure: random names, timers, local files. */
const UTILITY = /^(random|null|time|local|tls|archive|external|http|terraform)_|^terraform_data$/;

function pascal(text: string): string {
  return toLogicalId(text).replace(/Dlq$/, 'DLQ');
}

function nameResources(resources: StateResource[], shapeTypes: Record<string, string>): void {
  const base = (r: StateResource) => `${pascal(r.name) || 'Resource'}${r.key !== undefined ? pascal(r.key) : ''}`;
  const groups = new Map<string, StateResource[]>();
  for (const r of resources) (groups.get(base(r)) ?? groups.set(base(r), []).get(base(r))!).push(r);
  const wanted = new Map<StateResource, string>();
  for (const [name, members] of groups) {
    if (members.length === 1) {
      wanted.set(members[0], name);
      continue;
    }
    const shapes = members.filter((m) => m.type in shapeTypes);
    // The same name in several modules: the module goes in front.
    const modules = new Set(shapes.map((m) => m.module));
    const withModule = (m: StateResource) => `${modules.size > 1 ? pascal(m.module.replace(/\bmodule\./g, '')) : ''}${name}`;
    for (const m of shapes) {
      const clash = shapes.filter((x) => withModule(x) === withModule(m)).length > 1;
      wanted.set(m, clash ? `${withModule(m)}${shapeTypes[m.type]}` : withModule(m));
    }
    // Helpers give way to shapes: `aws_iam_role.orders` next to `aws_lambda_function.orders` is OrdersIamRole.
    for (const m of members) if (!wanted.has(m)) wanted.set(m, `${shapes.length === 0 && members.filter((x) => x.type === m.type).length === 1 ? '' : pascal(m.module.replace(/\bmodule\./g, ''))}${name}${pascal(m.type.replace(/^aws_/, ''))}`);
  }
  const taken = new Set<string>();
  for (const r of [...resources].sort((a, b) => Number(!(a.type in shapeTypes)) - Number(!(b.type in shapeTypes)) || compareStrings(a.address, b.address))) {
    const first = wanted.get(r) ?? 'Resource';
    let id = first;
    for (let i = 2; taken.has(id); i++) id = `${first}${i}`;
    taken.add(id);
    r.id = id;
  }
}

// ---------------------------------------------------------------------------------------------
// References

interface KnownType {
  definition: TerraformImport;
  /** Kind whose definition reads the type. */
  kind: string;
  suffix: string;
}

/** Terraform types that kinds of the catalog say how to read. Types aws-viz reads itself are not replaced. */
function knownTypes(catalog: Catalog): Map<string, KnownType> {
  const out = new Map<string, KnownType>();
  for (const k of catalog.kinds) for (const type of Object.keys(k.import?.terraform ?? {}).sort()) out.set(type, { definition: k.import!.terraform![type], kind: k.kind, suffix: k.suffix });
  return out;
}

class References {
  private readonly exact = new Map<string, string>();
  private arns: Array<{ arn: string; id: string }> = [];

  constructor(resources: StateResource[], known: Map<string, KnownType>) {
    for (const r of resources) {
      const own = known.get(r.type)?.definition;
      const arn = str(r.attrs[own?.arn ?? 'arn']);
      if (arn !== undefined && arn.startsWith('arn:')) this.arns.push({ arn, id: r.id });
      for (const attribute of ['id', 'name', 'url', 'function_name', 'bucket', 'invoke_arn', 'qualified_arn', 'stream_arn', 'execution_arn', ...(own?.names ?? [])]) {
        const value = str(r.attrs[attribute]);
        if (value !== undefined) this.exact.set(`${r.type}\u0000${value}`, r.id);
      }
    }
    this.arns.sort((a, b) => b.arn.length - a.arn.length || compareStrings(a.arn, b.arn));
  }

  /** The resource of one of these types whose ID, name or URL is this value. */
  byValue(value: unknown, ...types: string[]): string | undefined {
    if (typeof value !== 'string') return undefined;
    for (const type of types) {
      const id = this.exact.get(`${type}\u0000${value}`);
      if (id !== undefined) return id;
    }
    return undefined;
  }

  /** Text with every known ARN in it written as `${Id.Arn}`, as an `Fn::Sub`. Other text is returned as it is. */
  sub(value: unknown): unknown {
    if (typeof value !== 'string') return value;
    // What is left of the text must not be read as a reference.
    let text = value.replace(/\$\{/g, '$ {');
    let found = false;
    for (const { arn, id } of this.arns) {
      let from = 0;
      for (;;) {
        const at = text.indexOf(arn, from);
        if (at < 0) break;
        const next = text.charAt(at + arn.length);
        if (next === '' || !/[A-Za-z0-9_.-]/.test(next)) {
          text = `${text.slice(0, at)}\${${id}.Arn}${text.slice(at + arn.length)}`;
          found = true;
          from = at + id.length + 7;
        } else from = at + arn.length;
      }
    }
    return found ? { 'Fn::Sub': text } : value;
  }

  /** A reference by ARN, or else by the name or ID of one of the given types. */
  to(value: unknown, ...types: string[]): unknown {
    const bySub = this.sub(value);
    if (bySub !== value) return bySub;
    const id = this.byValue(value, ...types);
    return id !== undefined ? { Ref: id } : value;
  }

  deep(value: unknown, depth = 0): unknown {
    if (depth > 60) return undefined;
    if (Array.isArray(value)) return value.map((v) => this.deep(v, depth + 1));
    if (isPlainObject(value)) return Object.fromEntries(Object.keys(value).map((k) => [k, this.deep(value[k], depth + 1)]));
    return this.sub(value);
  }
}

// ---------------------------------------------------------------------------------------------
// Terraform resources as CloudFormation resources

/** Types that only support a shape or an arrow. When nothing uses them they are left out, with a note. */
const HELPER_TYPES = new Set(['AWS::IAM::Role', 'AWS::IAM::Policy', 'AWS::IAM::ManagedPolicy', 'AWS::Lambda::Permission', 'AWS::SQS::QueuePolicy', 'AWS::ApiGatewayV2::Stage', 'AWS::ApiGatewayV2::Deployment']);

function defined(properties: Json): Json {
  return Object.fromEntries(Object.entries(properties).filter(([, v]) => v !== undefined && v !== null));
}

interface Translation {
  resources: Record<string, Json>;
  /** Helper → the logical ID of the resource it was merged into. */
  merged: Array<{ helper: string; owner: string }>;
  notes: string[];
  skipped: string[];
}

function translate(all: StateResource[], file: string, catalog: Catalog, copyEnv: boolean): Translation {
  const known = knownTypes(catalog);
  const shapeTypes = { ...Object.fromEntries([...known].filter(([, k]) => !k.definition.helper).map(([type, k]) => [type, k.suffix])), ...SHAPE_TYPES };
  const out: Translation = { resources: {}, merged: [], notes: [], skipped: [] };
  const resources = all.filter((r) => {
    if (!UTILITY.test(r.type)) return true;
    out.skipped.push(r.address);
    return false;
  });
  nameResources(resources, shapeTypes);
  const refs = new References(resources, known);
  const envTypes = ['aws_dynamodb_table', 'aws_s3_bucket', 'aws_sqs_queue', 'aws_sns_topic', 'aws_cloudwatch_event_bus', 'aws_lambda_function', ...[...known].filter(([, k]) => !k.definition.helper).map(([type]) => type)];
  const ofType = (type: string) => resources.filter((r) => r.type === type).sort((a, b) => compareStrings(a.id, b.id));
  const put = (r: StateResource, type: string, properties: Json, more: Json = {}) => {
    out.resources[r.id] = { Type: type, Properties: defined(properties), ...more };
  };
  const handled = new Set<StateResource>();
  const merge = (helper: StateResource, owner: string) => {
    handled.add(helper);
    out.merged.push({ helper: helper.id, owner });
  };

  const tags = (r: StateResource): Json | undefined => {
    const given = r.attrs['tags'];
    if (!isPlainObject(given)) return undefined;
    const kept: Json = {};
    for (const k of Object.keys(given).sort()) {
      if (looksSecret(k, given[k])) out.notes.push(`The tag '${k}' of '${r.id}' looks like a secret, so its value was not copied into the diagram.`);
      else kept[k] = given[k];
    }
    return Object.keys(kept).length > 0 ? kept : undefined;
  };

  // ---- functions --------------------------------------------------------------------------------
  const events = new Map<string, Json>();
  const eventsOf = (functionId: string): Json => events.get(functionId) ?? events.set(functionId, {}).get(functionId)!;
  const functionOf = (value: unknown): string | undefined => {
    const id = refs.byValue(value, 'aws_lambda_function');
    if (id !== undefined) return id;
    const sub = refs.sub(value);
    const name = isPlainObject(sub) ? /\$\{([A-Za-z0-9]+)\.Arn\}/.exec(String(sub['Fn::Sub']))?.[1] : undefined;
    return name !== undefined && resources.some((r) => r.id === name && r.type === 'aws_lambda_function') ? name : undefined;
  };
  for (const r of ofType('aws_lambda_function')) {
    handled.add(r);
    const a = r.attrs;
    const variables: Json = {};
    const env = envOf(a);
    const named: string[] = [];
    for (const name of Object.keys(env).sort()) {
      const value = env[name];
      const ref = refs.to(value, ...envTypes);
      if (ref !== value) variables[name] = ref;
      else if (!copyEnv) named.push(name);
      else if (looksSecret(name, value)) out.notes.push(`The environment variable '${name}' of '${r.id}' looks like a secret, so its value was not copied into the diagram.`);
      else variables[name] = value;
    }
    if (named.length > 0) out.notes.push(`The values of ${named.length} environment variable${named.length === 1 ? '' : 's'} of '${r.id}' were not copied into the diagram, because any of them could be a secret: ${named.join(', ')}. Set the ones that are not on the shape as env.NAME, or import again with --env-values.`);
    const hidden = Object.keys(r.hiddenEnv).sort();
    for (const name of hidden) {
      // The value is used to see what it names, and then dropped: only the reference is kept.
      const value = r.hiddenEnv[name];
      const ref = refs.to(value, ...envTypes);
      if (ref !== value) variables[name] = ref;
    }
    if (hidden.length > 0) out.notes.push(`The values of ${hidden.length} environment variable${hidden.length === 1 ? '' : 's'} of '${r.id}' are marked sensitive in the state, so they were not copied into the diagram: ${hidden.join(', ')}.`);
    const concurrency = num(a['reserved_concurrent_executions']);
    put(r, 'AWS::Lambda::Function', {
      Runtime: str(a['runtime']),
      MemorySize: num(a['memory_size']),
      Timeout: num(a['timeout']),
      ReservedConcurrentExecutions: concurrency !== undefined && concurrency >= 0 ? concurrency : undefined,
      Architectures: arr(a['architectures']).length > 0 ? arr(a['architectures']) : undefined,
      Description: looksSecret('', a['description']) ? undefined : str(a['description']),
      Tags: tags(r),
      Environment: Object.keys(variables).length > 0 ? { Variables: variables } : undefined,
      Role: refs.to(a['role'], 'aws_iam_role'),
    });
  }

  // ---- tables -----------------------------------------------------------------------------------
  const keySchema = (hash: unknown, range: unknown): Json[] => [...(str(hash) ? [{ AttributeName: hash, KeyType: 'HASH' }] : []), ...(str(range) ? [{ AttributeName: range, KeyType: 'RANGE' }] : [])];
  // An index has key_schema blocks, or hash_key and range_key in older configurations. The provider may record both.
  const indexKeys = (g: Json): Json[] => {
    const keys = blocks(g['key_schema']).filter((k) => str(k['attribute_name']));
    if (keys.length === 0) return keySchema(g['hash_key'], g['range_key']);
    return ['HASH', 'RANGE'].flatMap((type) => keys.filter((k) => k['key_type'] === type).map((k) => ({ AttributeName: k['attribute_name'], KeyType: type })));
  };
  for (const r of ofType('aws_dynamodb_table')) {
    handled.add(r);
    const a = r.attrs;
    const provisioned = a['billing_mode'] === 'PROVISIONED';
    const ttl = block(a['ttl']);
    const pitr = block(a['point_in_time_recovery']);
    put(r, 'AWS::DynamoDB::Table', {
      AttributeDefinitions: blocks(a['attribute']).map((x) => ({ AttributeName: x['name'], AttributeType: x['type'] })),
      KeySchema: keySchema(a['hash_key'], a['range_key']),
      GlobalSecondaryIndexes: blocks(a['global_secondary_index']).map((g) => ({ IndexName: g['name'], KeySchema: indexKeys(g), Projection: { ProjectionType: g['projection_type'] ?? 'ALL' } })),
      LocalSecondaryIndexes: blocks(a['local_secondary_index']).length > 0 ? blocks(a['local_secondary_index']).map((l) => ({ IndexName: l['name'] })) : undefined,
      BillingMode: provisioned ? 'PROVISIONED' : 'PAY_PER_REQUEST',
      ProvisionedThroughput: provisioned ? { ReadCapacityUnits: a['read_capacity'], WriteCapacityUnits: a['write_capacity'] } : undefined,
      TimeToLiveSpecification: ttl && ttl['enabled'] === true && str(ttl['attribute_name']) ? { AttributeName: ttl['attribute_name'], Enabled: true } : undefined,
      PointInTimeRecoverySpecification: pitr && pitr['enabled'] === true ? { PointInTimeRecoveryEnabled: true } : undefined,
      StreamSpecification: a['stream_enabled'] === true && str(a['stream_view_type']) ? { StreamViewType: a['stream_view_type'] } : undefined,
      Tags: tags(r),
    });
  }

  // ---- buckets, with the resources that configure them ---------------------------------------------
  for (const r of ofType('aws_s3_bucket')) {
    handled.add(r);
    const properties: Json = { Tags: tags(r) };
    const mine = (type: string) => ofType(type).filter((x) => refs.byValue(x.attrs['bucket'], 'aws_s3_bucket') === r.id);
    for (const v of mine('aws_s3_bucket_versioning')) {
      merge(v, r.id);
      if (block(v.attrs['versioning_configuration'])?.['status'] === 'Enabled') properties['VersioningConfiguration'] = { Status: 'Enabled' };
    }
    for (const l of mine('aws_s3_bucket_lifecycle_configuration')) {
      merge(l, r.id);
      const rules = blocks(l.attrs['rule']).map((rule) => {
        const days = num(block(rule['expiration'])?.['days']);
        const filter = block(rule['filter']);
        const given = (v: unknown): boolean => (Array.isArray(v) ? v.some(given) : isPlainObject(v) ? Object.values(v).some(given) : v !== undefined && v !== null && v !== '' && v !== 0 && v !== false);
        // Only whether there is more than an expiry for every object matters; what it is stays in the state.
        const more = ['transition', 'noncurrent_version_expiration', 'noncurrent_version_transition', 'abort_incomplete_multipart_upload'].some((k) => given(rule[k])) || given(block(rule['expiration'])?.['date']) || given(block(rule['expiration'])?.['expired_object_delete_marker']);
        return defined({ Status: rule['status'], ExpirationInDays: days !== undefined && days > 0 ? days : undefined, Filter: given(rule['prefix']) || given(filter) ? true : undefined, More: more ? true : undefined });
      });
      properties['LifecycleConfiguration'] = { Rules: rules };
    }
    for (const b of mine('aws_s3_bucket_public_access_block')) {
      merge(b, r.id);
      properties['PublicAccessBlockConfiguration'] = { BlockPublicAcls: b.attrs['block_public_acls'], BlockPublicPolicy: b.attrs['block_public_policy'], IgnorePublicAcls: b.attrs['ignore_public_acls'], RestrictPublicBuckets: b.attrs['restrict_public_buckets'] };
    }
    for (const c of mine('aws_s3_bucket_cors_configuration')) {
      merge(c, r.id);
      properties['CorsConfiguration'] = { CorsRules: blocks(c.attrs['cors_rule']).map((rule) => ({ AllowedMethods: arr(rule['allowed_methods']), AllowedOrigins: arr(rule['allowed_origins']) })) };
    }
    for (const n of mine('aws_s3_bucket_notification')) {
      merge(n, r.id);
      blocks(n.attrs['lambda_function']).forEach((target, i) => {
        const fn = functionOf(target['lambda_function_arn']);
        if (fn === undefined) {
          out.notes.push(`A notification of '${r.id}' goes to a function that is not in the state, so no arrow was drawn for it.`);
          return;
        }
        const rules = [...(str(target['filter_prefix']) ? [{ Name: 'prefix', Value: target['filter_prefix'] }] : []), ...(str(target['filter_suffix']) ? [{ Name: 'suffix', Value: target['filter_suffix'] }] : [])];
        eventsOf(fn)[`${n.id}${i === 0 ? '' : i + 1}`] = { Type: 'S3', Properties: defined({ Bucket: { Ref: r.id }, Events: arr(target['events']), Filter: rules.length > 0 ? { S3Key: { Rules: rules } } : undefined }) };
      });
      if (blocks(n.attrs['queue']).length + blocks(n.attrs['topic']).length > 0) out.notes.push(`'${r.id}' notifies a queue or a topic directly. aws-viz has no arrow for that, so it was left out.`);
    }
    put(r, 'AWS::S3::Bucket', properties);
  }

  // ---- queues, topics, buses ----------------------------------------------------------------------
  for (const r of ofType('aws_sqs_queue')) {
    handled.add(r);
    const a = r.attrs;
    const redrive = parseJson(a['redrive_policy']);
    const maxReceives = isPlainObject(redrive) ? Number(redrive['maxReceiveCount']) : NaN;
    put(r, 'AWS::SQS::Queue', {
      FifoQueue: a['fifo_queue'] === true ? true : undefined,
      // Terraform records the defaults of SQS as well. They say nothing, so they are not written on the shape.
      VisibilityTimeout: num(a['visibility_timeout_seconds']) !== 30 ? num(a['visibility_timeout_seconds']) : undefined,
      MessageRetentionPeriod: num(a['message_retention_seconds']) !== 345600 ? num(a['message_retention_seconds']) : undefined,
      RedrivePolicy: isPlainObject(redrive) ? defined({ deadLetterTargetArn: refs.sub(redrive['deadLetterTargetArn']), maxReceiveCount: Number.isFinite(maxReceives) ? maxReceives : undefined }) : undefined,
      Tags: tags(r),
    });
  }
  for (const r of ofType('aws_sqs_queue_policy')) {
    handled.add(r);
    put(r, 'AWS::SQS::QueuePolicy', { Queues: [refs.to(r.attrs['queue_url'], 'aws_sqs_queue')] });
  }
  for (const r of ofType('aws_sns_topic')) {
    handled.add(r);
    put(r, 'AWS::SNS::Topic', { FifoTopic: r.attrs['fifo_topic'] === true ? true : undefined, Tags: tags(r) });
  }
  for (const r of ofType('aws_cloudwatch_event_bus')) {
    handled.add(r);
    put(r, 'AWS::Events::EventBus', { Name: str(r.attrs['name']) });
  }

  // ---- APIs -------------------------------------------------------------------------------------
  const apiRef = (value: unknown) => {
    const id = refs.byValue(value, 'aws_apigatewayv2_api');
    return id !== undefined ? { Ref: id } : value;
  };
  for (const r of ofType('aws_apigatewayv2_api')) {
    handled.add(r);
    put(r, 'AWS::ApiGatewayV2::Api', { ProtocolType: str(r.attrs['protocol_type']), RouteSelectionExpression: r.attrs['protocol_type'] === 'WEBSOCKET' ? str(r.attrs['route_selection_expression']) : undefined });
  }
  for (const r of ofType('aws_apigatewayv2_stage')) {
    handled.add(r);
    put(r, 'AWS::ApiGatewayV2::Stage', { ApiId: apiRef(r.attrs['api_id']) });
  }
  for (const r of ofType('aws_apigatewayv2_deployment')) {
    handled.add(r);
    put(r, 'AWS::ApiGatewayV2::Deployment', { ApiId: apiRef(r.attrs['api_id']) });
  }
  const integrations = ofType('aws_apigatewayv2_integration');
  for (const r of integrations) {
    handled.add(r);
    const fn = functionOf(r.attrs['integration_uri']);
    put(r, 'AWS::ApiGatewayV2::Integration', { ApiId: apiRef(r.attrs['api_id']), IntegrationUri: fn !== undefined ? { 'Fn::Sub': `\${${fn}.Arn}` } : undefined });
  }
  for (const r of ofType('aws_apigatewayv2_route')) {
    handled.add(r);
    const target = str(r.attrs['target']);
    const integration = integrations.find((i) => i.attrs['api_id'] === r.attrs['api_id'] && target === `integrations/${String(i.attrs['id'])}`);
    put(r, 'AWS::ApiGatewayV2::Route', { ApiId: apiRef(r.attrs['api_id']), RouteKey: str(r.attrs['route_key']), AuthorizationType: str(r.attrs['authorization_type']), Target: integration ? { 'Fn::Sub': `integrations/\${${integration.id}}` } : undefined });
  }

  // ---- triggers ---------------------------------------------------------------------------------
  for (const r of ofType('aws_lambda_event_source_mapping')) {
    handled.add(r);
    const a = r.attrs;
    const fn = functionOf(a['function_arn']) ?? functionOf(a['function_name']);
    const window = num(a['maximum_batching_window_in_seconds']);
    const retries = num(a['maximum_retry_attempts']);
    const scaling = num(block(a['scaling_config'])?.['maximum_concurrency']);
    const onFailure = block(block(a['destination_config'])?.['on_failure'])?.['destination_arn'];
    put(r, 'AWS::Lambda::EventSourceMapping', {
      FunctionName: fn !== undefined ? { Ref: fn } : undefined,
      EventSourceArn: refs.sub(a['event_source_arn']),
      BatchSize: num(a['batch_size']),
      MaximumBatchingWindowInSeconds: window !== undefined && window > 0 ? window : undefined,
      FunctionResponseTypes: arr(a['function_response_types']).length > 0 ? arr(a['function_response_types']) : undefined,
      StartingPosition: str(a['starting_position']),
      MaximumRetryAttempts: retries !== undefined && retries >= 0 ? retries : undefined,
      ScalingConfig: scaling !== undefined ? { MaximumConcurrency: scaling } : undefined,
      Enabled: a['enabled'] === false ? false : undefined,
      FilterCriteria: blocks(block(a['filter_criteria'])?.['filter']).length > 0 ? {} : undefined,
      DestinationConfig: str(onFailure) ? { OnFailure: { Destination: refs.sub(onFailure) } } : undefined,
    });
  }
  for (const r of ofType('aws_sns_topic_subscription')) {
    handled.add(r);
    const a = r.attrs;
    const filter = parseJson(a['filter_policy']);
    put(r, 'AWS::SNS::Subscription', {
      TopicArn: refs.sub(a['topic_arn']),
      Protocol: str(a['protocol']),
      Endpoint: refs.sub(a['endpoint']),
      FilterPolicy: isPlainObject(filter) ? filter : undefined,
      FilterPolicyScope: isPlainObject(filter) ? str(a['filter_policy_scope']) : undefined,
      RawMessageDelivery: a['raw_message_delivery'] === true ? true : undefined,
    });
  }
  const targets = ofType('aws_cloudwatch_event_target');
  for (const r of ofType('aws_cloudwatch_event_rule')) {
    handled.add(r);
    const a = r.attrs;
    const bus = str(a['event_bus_name']) ?? 'default';
    const mine = targets.filter((t) => t.attrs['rule'] === a['name'] && (str(t.attrs['event_bus_name']) ?? 'default') === bus);
    for (const t of mine) merge(t, r.id);
    const pattern = parseJson(a['event_pattern']);
    const busId = refs.byValue(bus, 'aws_cloudwatch_event_bus');
    put(r, 'AWS::Events::Rule', {
      ScheduleExpression: str(a['schedule_expression']),
      EventBusName: busId !== undefined ? { Ref: busId } : bus === 'default' ? undefined : refs.sub(bus),
      EventPattern: isPlainObject(pattern) ? pattern : undefined,
      State: str(a['state']) !== undefined && a['state'] !== 'ENABLED' ? 'DISABLED' : a['state'] === undefined && a['is_enabled'] === false ? 'DISABLED' : undefined,
      Targets: mine.map((t) => {
        const retries = num(block(t.attrs['retry_policy'])?.['maximum_retry_attempts']);
        const dlq = str(block(t.attrs['dead_letter_config'])?.['arn']);
        // What a target is sent can hold anything, so only that it is changed is kept.
        const input = str(t.attrs['input']) ?? str(t.attrs['input_path']) ?? block(t.attrs['input_transformer']);
        return defined({ Arn: refs.sub(t.attrs['arn']), Input: input !== undefined ? true : undefined, RetryPolicy: retries !== undefined ? { MaximumRetryAttempts: retries } : undefined, DeadLetterConfig: dlq !== undefined ? { Arn: refs.sub(dlq) } : undefined });
      }),
    });
  }
  const schedulerRoles = new Map<string, string>();
  for (const r of ofType('aws_scheduler_schedule')) {
    const target = block(r.attrs['target']);
    const fn = functionOf(target?.['arn']);
    if (fn === undefined) continue; // Shown as a plain box, below.
    handled.add(r);
    const zone = str(r.attrs['schedule_expression_timezone']);
    eventsOf(fn)[r.id] = { Type: 'ScheduleV2', Properties: defined({ ScheduleExpression: str(r.attrs['schedule_expression']), ScheduleExpressionTimezone: zone !== undefined && zone !== 'UTC' ? zone : undefined, State: r.attrs['state'] === 'DISABLED' ? 'DISABLED' : undefined, Input: str(target?.['input']) !== undefined ? true : undefined }) };
    const role = resources.find((x) => x.type === 'aws_iam_role' && x.attrs['arn'] === target?.['role_arn']);
    if (role) schedulerRoles.set(role.id, r.id);
  }
  for (const r of ofType('aws_lambda_permission')) {
    // A permission to invoke a function is part of that function: the arrow into it says the same.
    const fn = functionOf(r.attrs['function_name']);
    if (fn !== undefined) merge(r, fn);
    else {
      handled.add(r);
      put(r, 'AWS::Lambda::Permission', { Principal: str(r.attrs['principal']), SourceArn: refs.sub(r.attrs['source_arn']) });
    }
  }

  // ---- roles and policies -----------------------------------------------------------------------
  const functionRoles = new Set(ofType('aws_lambda_function').map((f) => resources.find((x) => x.type === 'aws_iam_role' && x.attrs['arn'] === f.attrs['role'])?.id));
  const roleRef = (value: unknown) => {
    const id = refs.byValue(value, 'aws_iam_role');
    return id !== undefined ? { Ref: id } : undefined;
  };
  const ownerOfRole = (role: unknown): string | undefined => (isPlainObject(role) && typeof role['Ref'] === 'string' && !functionRoles.has(role['Ref']) ? schedulerRoles.get(role['Ref']) : undefined);
  for (const r of ofType('aws_iam_role')) {
    handled.add(r);
    const scheduler = functionRoles.has(r.id) ? undefined : schedulerRoles.get(r.id);
    if (scheduler !== undefined) {
      merge(r, scheduler);
      continue;
    }
    const inline = blocks(r.attrs['inline_policy'])
      .map((p) => ({ PolicyName: p['name'], PolicyDocument: refs.deep(parseJson(p['policy'])) }))
      .filter((p) => isPlainObject(p.PolicyDocument));
    put(r, 'AWS::IAM::Role', { Policies: inline.length > 0 ? inline : undefined });
  }
  for (const r of ofType('aws_iam_role_policy')) {
    handled.add(r);
    const role = roleRef(r.attrs['role']);
    const owner = ownerOfRole(role);
    if (owner !== undefined) merge(r, owner);
    else put(r, 'AWS::IAM::Policy', { PolicyDocument: refs.deep(parseJson(r.attrs['policy'])), Roles: role ? [role] : undefined });
  }
  const attachments = ofType('aws_iam_role_policy_attachment');
  for (const r of ofType('aws_iam_policy')) {
    handled.add(r);
    const roles = attachments.filter((x) => x.attrs['policy_arn'] === r.attrs['arn']).map((x) => roleRef(x.attrs['role']));
    put(r, 'AWS::IAM::ManagedPolicy', { PolicyDocument: refs.deep(parseJson(r.attrs['policy'])), Roles: roles.filter((x) => x !== undefined) });
  }
  for (const r of attachments) {
    const role = roleRef(r.attrs['role']);
    if (role) merge(r, ownerOfRole(role) ?? role.Ref);
    else {
      handled.add(r);
      put(r, 'AWS::IAM::Policy', {});
    }
  }

  for (const [fn, list] of events) {
    const properties = out.resources[fn]?.['Properties'];
    if (isPlainObject(properties)) properties['Events'] = Object.fromEntries(Object.keys(list).sort().map((k) => [k, list[k]]));
  }

  // ---- types that kinds of the catalog read ---------------------------------------------------------
  /** A plugin decides what is copied, but not that a secret is. */
  const withoutSecrets = (value: unknown, name: string, r: StateResource, depth = 0): unknown => {
    if (depth > 60) return undefined;
    if (Array.isArray(value)) return value.map((v) => withoutSecrets(v, name, r, depth + 1)).filter((v) => v !== undefined);
    if (isPlainObject(value)) {
      const keys = Object.keys(value);
      if (keys.length === 1 && (keys[0] === 'Ref' || keys[0] === 'Fn::GetAtt')) return value;
      return Object.fromEntries(keys.map((k) => [k, withoutSecrets(value[k], k === 'Fn::Sub' ? name : k, r, depth + 1)]).filter(([, v]) => v !== undefined));
    }
    if (typeof value !== 'string' || !looksSecret(name, value)) return value;
    out.notes.push(`'${name}' of '${r.id}' looks like a secret, so its value was not copied into the diagram.`);
    return undefined;
  };
  for (const r of resources) {
    const type = known.get(r.type);
    if (!type || handled.has(r)) continue;
    const idFor = (value: unknown, ...types: string[]): string | undefined => {
      const byName = refs.byValue(value, ...types);
      if (byName !== undefined) return byName;
      const sub = refs.sub(value);
      const id = isPlainObject(sub) ? /^\$\{([A-Za-z0-9]+)\.Arn\}/.exec(String(sub['Fn::Sub']))?.[1] : undefined;
      return id !== undefined && resources.some((x) => x.id === id && types.includes(x.type)) ? id : undefined;
    };
    try {
      const answer = type.definition.read(
        { id: r.id, address: r.address, type: r.type, attributes: copy(r.attrs) as Json },
        { ref: (value, ...types) => refs.to(value, ...types), idOf: idFor, tags: () => tags(r), note: (message) => void out.notes.push(message) },
      );
      if (answer === undefined) continue;
      if ('partOf' in answer) {
        if (answer.partOf === r.id || !resources.some((x) => x.id === answer.partOf)) throw new Error(`it is part of '${answer.partOf}', which is not in the state`);
        merge(r, answer.partOf);
      } else {
        const properties = withoutSecrets(answer.properties, '', r);
        put(r, answer.type, isPlainObject(properties) ? properties : {});
        handled.add(r);
      }
    } catch (e) {
      out.notes.push(`'${r.id}' (${r.type}) is shown as a plain box, because the plugin that adds ${type.kind} could not read it: ${hookError(e)}.`);
    }
  }

  // ---- everything else: a plain box, with its name and type and nothing more --------------------------
  const idOf = new Map(resources.map((r) => [r.address.replace(/\[[^\]]*\]$/, ''), r.id]));
  for (const r of resources) {
    if (handled.has(r)) continue;
    const dependsOn = [...new Set(r.dependencies.map((d) => idOf.get(d)).filter((d): d is string => d !== undefined && d !== r.id))].sort();
    out.resources[r.id] = { Type: r.type, ...(dependsOn.length > 0 ? { DependsOn: dependsOn } : {}) };
  }
  const redacted = resources.filter((r) => r.redacted).length;
  if (redacted > 0) out.notes.push(`${file} marks values of ${redacted} resource${redacted === 1 ? '' : 's'} as sensitive. None of them was copied into the diagram.`);
  return out;
}

// ---------------------------------------------------------------------------------------------

function fail(file: string, message: string, hint?: string): ImportResult {
  return { resources: [], connections: [], notes: [{ code: IMPORT_CODES.unreadable, severity: 'error', message, shapes: [], file, ...(hint ? { hint } : {}) }] };
}

export interface TerraformStateOptions extends ImportOptions {
  /** Copy the values of environment variables, except those that look like a secret. Off: only their names are reported. */
  copyEnvironment?: boolean;
}

/**
 * Turns Terraform state (as data) into shapes and arrows, in the same form as `importTemplate`.
 * Accepts `terraform.tfstate` (version 4) and the output of `terraform show -json`.
 */
export function importTerraformState(state: unknown, options: TerraformStateOptions): ImportResult {
  const file = options.file ?? 'The Terraform state';
  if (!isPlainObject(state)) return fail(file, `${file} is not Terraform state: it is not a JSON object.`);
  let resources: StateResource[];
  if (Array.isArray(state['resources']) && state['version'] !== undefined) {
    if (state['version'] !== 4) return fail(file, `${file} is Terraform state of version ${String(state['version'])}; aws-viz reads version 4.`, "Run 'terraform show -json > state.json' with your Terraform, and import that file.");
    resources = readV4(state);
  } else if (isPlainObject(state['values']) && isPlainObject(state['values']['root_module'])) {
    resources = readShow(state['values']['root_module']);
  } else if (state['format_version'] !== undefined && state['values'] === undefined) {
    return fail(file, `${file} has no resources: the state is empty, or this is the JSON of a plan.`, "Import the output of 'terraform show -json' run without a plan file.");
  } else {
    return fail(file, `${file} is not Terraform state.`, "Give terraform.tfstate, or the output of 'terraform show -json'.");
  }
  if (resources.length === 0) return fail(file, `${file} has no managed resources, so there is nothing to import.`);

  const translated = translate(resources, file, options.catalog, options.copyEnvironment === true);
  const result = importTemplate({ Resources: translated.resources }, { ...options, fromState: true });

  // Helper resources that nothing uses are not drawn.
  const dropped = result.resources.filter((r) => r.kind === GENERIC_KIND && r.cfnType !== undefined && HELPER_TYPES.has(r.cfnType)).map((r) => r.logicalId);
  if (dropped.length > 0) {
    const gone = new Set(dropped);
    result.resources = result.resources.filter((r) => !gone.has(r.logicalId));
    result.connections = result.connections.filter((c) => !gone.has(c.from) && !gone.has(c.to));
    result.notes = result.notes.filter((n) => !(n.code === IMPORT_CODES.generic && dropped.some((id) => n.message.startsWith(`'${id}' (`))));
    result.notes = result.notes.filter((n) => !(n.code === IMPORT_CODES.likely && dropped.some((id) => n.message.includes(`'${id}'`))));
  }

  // Helpers that were merged before the import are listed with the shape or arrow that stands for them.
  const lost: string[] = [];
  for (const { helper, owner } of translated.merged) {
    const holder = result.resources.find((r) => r.logicalId === owner || r.folded.includes(owner)) ?? result.connections.find((c) => c.folded.includes(owner));
    if (!holder) lost.push(helper);
    else if (!holder.folded.includes(helper)) holder.folded.push(helper);
  }
  for (const r of result.resources) r.folded.sort();
  for (const c of result.connections) c.folded.sort();

  const note = (severity: 'warning' | 'info', message: string, hint?: string): Diagnostic => ({ code: IMPORT_CODES.notImported, severity, message, shapes: [], ...(hint ? { hint } : {}), ...(options.file ? { file: options.file } : {}) });
  const notes: Diagnostic[] = result.notes.map((n) => ({ ...n, message: n.message.replace(/\b(this|the) template\b/g, '$1 state') }));
  for (const text of translated.notes) notes.push(note('warning', text, /secret|sensitive/.test(text) ? 'Keep secrets in Secrets Manager or Parameter Store and refer to them by name.' : undefined));
  const hidden = [...dropped, ...lost].sort();
  if (hidden.length > 0) notes.push(note('info', `${hidden.length} helper resource${hidden.length === 1 ? '' : 's'} (roles, policies, permissions) that no shape or arrow uses ${hidden.length === 1 ? 'is' : 'are'} not shown: ${hidden.join(', ')}.`));
  if (translated.skipped.length > 0) notes.push(note('info', `${translated.skipped.length} resource${translated.skipped.length === 1 ? '' : 's'} of helper providers (random, null, time, ...) ${translated.skipped.length === 1 ? 'is' : 'are'} not shown: ${[...translated.skipped].sort().join(', ')}.`));
  const order = { error: 0, warning: 1, info: 2 } as const;
  notes.sort((a, b) => order[a.severity] - order[b.severity] || compareStrings(a.code, b.code) || compareStrings(a.message, b.message));
  return { resources: result.resources, connections: result.connections, notes };
}
