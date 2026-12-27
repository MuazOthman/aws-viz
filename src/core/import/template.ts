import { BUCKET, BUS, ENDPOINT, FUNCTION, QUEUE, TABLE, TOPIC } from '../kinds/aws/helpers.js';
import { hookError } from '../kinds/hooks.js';
import { compareStrings, deepEqual, isPlainObject } from '../util.js';
import { findPolicyConnections, findStrongConnections, findWeakConnections } from './connections.js';
import { asList, ImportState, pointer, referencesIn } from './state.js';
import { GENERIC_KIND, IMPORT_CODES, ImportedResource, ImportOptions, ImportResult, RawResource } from './types.js';

/** A name that can be written as an XML attribute, which is how settings are stored on a shape. */
export const PROPERTY_NAME = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
const SECRET_NAME = /(pass(word|wd)?|secret|token|api[-_]?key|private[-_]?key|credential)/i;

const isLiteral = (v: unknown): v is string | number | boolean => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';

class Settings {
  readonly values: Record<string, string> = {};
  constructor(private readonly s: ImportState, private readonly id: string) {}

  set(key: string, value: unknown, from: string): void {
    if (value === undefined || value === null) return;
    if (!isLiteral(value)) {
      this.s.notImported(`${from} of '${this.id}' is not a plain value, so it was not copied to the shape.`);
      return;
    }
    if (!PROPERTY_NAME.test(key)) {
      this.s.notImported(`${from} of '${this.id}' can't be written as a property of a shape ('${key}'), so it was left out.`);
      return;
    }
    this.values[key] = String(value);
  }

  tags(value: unknown): void {
    const entries: Array<[string, unknown]> = Array.isArray(value)
      ? value.filter(isPlainObject).map((t) => [String(t['Key']), t['Value']])
      : isPlainObject(value)
      ? Object.entries(value)
      : [];
    for (const [k, v] of entries.sort(([a], [b]) => compareStrings(a, b))) this.set(`tags.${k}`, v, `The tag '${k}'`);
  }
}

function functionSettings(s: ImportState, r: RawResource): Record<string, string> {
  const p = r.properties;
  const out = new Settings(s, r.id);
  if (typeof p['Runtime'] === 'string' && !/^[a-z]+[a-z0-9.]*$/.test(p['Runtime'])) s.notImported(`The runtime '${p['Runtime']}' of '${r.id}' is not one aws-viz can write, so it was left out.`);
  else out.set('runtime', p['Runtime'], 'Runtime');
  out.set('memory', p['MemorySize'], 'MemorySize');
  out.set('timeout', p['Timeout'], 'Timeout');
  out.set('concurrency', p['ReservedConcurrentExecutions'], 'ReservedConcurrentExecutions');
  const arch = asList(p['Architectures'])[0];
  if (arch === 'x86_64' || arch === 'arm64') out.set('architecture', arch, 'Architectures');
  if (typeof p['Description'] === 'string' && !/[\r\n]/.test(p['Description'])) out.set('description', p['Description'], 'Description');
  out.tags(p['Tags']);
  const variables = isPlainObject(p['Environment']) && isPlainObject(p['Environment']['Variables']) ? p['Environment']['Variables'] : {};
  for (const name of Object.keys(variables).sort()) {
    const value = variables[name];
    // Values that refer to other resources are evidence for arrows; see connections.ts.
    if (!isLiteral(value)) continue;
    if (SECRET_NAME.test(name) && !/(Name|Arn|Id|Path|Ref)$/.test(name)) {
      s.notImported(`The environment variable '${name}' of '${r.id}' looks like a secret, so its value was not copied into the diagram.`, 'Keep secrets in Secrets Manager or Parameter Store and refer to them by name.');
      continue;
    }
    out.set(`env.${name}`, value, `The environment variable '${name}'`);
  }
  return out.values;
}

function keyText(name: string, type: string | undefined): string {
  return type !== undefined && type !== 'S' ? `${name}:${type}` : name;
}

function tableSettings(s: ImportState, r: RawResource): Record<string, string> {
  const p = r.properties;
  const out = new Settings(s, r.id);
  if (r.type === 'AWS::Serverless::SimpleTable') {
    const key = isPlainObject(p['PrimaryKey']) ? p['PrimaryKey'] : { Name: 'id', Type: 'String' };
    const type = { String: 'S', Number: 'N', Binary: 'B' }[String(key['Type'])] ?? 'S';
    out.set('partitionKey', keyText(String(key['Name']), type), 'PrimaryKey');
    out.set('sortKey', 'none', 'PrimaryKey');
    out.tags(p['Tags']);
    return out.values;
  }
  const types = new Map<string, string>();
  for (const a of asList(p['AttributeDefinitions'])) if (isPlainObject(a)) types.set(String(a['AttributeName']), String(a['AttributeType']));
  const keysOf = (schema: unknown): { hash?: string; range?: string } => {
    const keys: { hash?: string; range?: string } = {};
    for (const k of asList(schema)) {
      if (!isPlainObject(k) || typeof k['AttributeName'] !== 'string') continue;
      const text = keyText(k['AttributeName'], types.get(k['AttributeName']));
      if (k['KeyType'] === 'HASH') keys.hash = text;
      else if (k['KeyType'] === 'RANGE') keys.range = text;
    }
    return keys;
  };
  const keys = keysOf(p['KeySchema']);
  if (keys.hash !== undefined && keys.hash !== 'PK') out.set('partitionKey', keys.hash, 'KeySchema');
  if ((keys.range ?? 'none') !== 'SK') out.set('sortKey', keys.range ?? 'none', 'KeySchema');
  for (const gsi of asList(p['GlobalSecondaryIndexes'])) {
    if (!isPlainObject(gsi) || typeof gsi['IndexName'] !== 'string') continue;
    const k = keysOf(gsi['KeySchema']);
    if (k.hash === undefined) continue;
    if (asList(gsi['KeySchema']).length > 2) {
      s.notImported(`The index '${gsi['IndexName']}' of '${r.id}' has keys made of several attributes, which aws-viz has no setting for.`);
      continue;
    }
    out.set(`index.${gsi['IndexName']}`, k.range !== undefined ? `${k.hash},${k.range}` : k.hash, `The index '${gsi['IndexName']}'`);
    const projection = isPlainObject(gsi['Projection']) ? gsi['Projection']['ProjectionType'] : undefined;
    if (projection !== undefined && projection !== 'ALL') s.notImported(`The index '${gsi['IndexName']}' of '${r.id}' projects ${String(projection)}; aws-viz writes indexes that project every attribute.`);
  }
  if (asList(p['LocalSecondaryIndexes']).length > 0) s.notImported(`'${r.id}' has local secondary indexes, which aws-viz has no setting for.`);
  const throughput = isPlainObject(p['ProvisionedThroughput']) ? p['ProvisionedThroughput'] : undefined;
  if (p['BillingMode'] === 'PROVISIONED' || (p['BillingMode'] === undefined && throughput)) {
    out.set('billing', 'provisioned', 'BillingMode');
    if (throughput && throughput['ReadCapacityUnits'] !== 5) out.set('readCapacity', throughput['ReadCapacityUnits'], 'ReadCapacityUnits');
    if (throughput && throughput['WriteCapacityUnits'] !== 5) out.set('writeCapacity', throughput['WriteCapacityUnits'], 'WriteCapacityUnits');
  }
  const ttl = p['TimeToLiveSpecification'];
  if (isPlainObject(ttl) && ttl['Enabled'] !== false) out.set('ttl', ttl['AttributeName'], 'TimeToLiveSpecification');
  const pitr = p['PointInTimeRecoverySpecification'];
  if (isPlainObject(pitr) && pitr['PointInTimeRecoveryEnabled'] === true) out.set('pitr', true, 'PointInTimeRecoverySpecification');
  const stream = p['StreamSpecification'];
  if (isPlainObject(stream) && typeof stream['StreamViewType'] === 'string' && stream['StreamViewType'] !== 'NEW_AND_OLD_IMAGES') out.set('streamView', stream['StreamViewType'], 'StreamViewType');
  out.tags(p['Tags']);
  return out.values;
}

function bucketSettings(s: ImportState, r: RawResource): Record<string, string> {
  const p = r.properties;
  const out = new Settings(s, r.id);
  if (isPlainObject(p['VersioningConfiguration']) && p['VersioningConfiguration']['Status'] === 'Enabled') out.set('versioning', true, 'VersioningConfiguration');
  const rules = isPlainObject(p['LifecycleConfiguration']) ? asList(p['LifecycleConfiguration']['Rules']) : [];
  const expiry = rules.filter(isPlainObject).find((x) => typeof x['ExpirationInDays'] === 'number' && x['Status'] !== 'Disabled');
  if (expiry) out.set('expireAfter', `${String(expiry['ExpirationInDays'])}d`, 'ExpirationInDays');
  const block = p['PublicAccessBlockConfiguration'];
  if (isPlainObject(block) && ['BlockPublicAcls', 'BlockPublicPolicy', 'IgnorePublicAcls', 'RestrictPublicBuckets'].every((k) => block[k] === true)) out.set('public', false, 'PublicAccessBlockConfiguration');
  out.tags(p['Tags']);
  return out.values;
}

function queueSettings(s: ImportState, r: RawResource): Record<string, string> {
  const p = r.properties;
  const out = new Settings(s, r.id);
  if (p['FifoQueue'] === true) out.set('fifo', true, 'FifoQueue');
  out.set('visibility', p['VisibilityTimeout'], 'VisibilityTimeout');
  out.set('retention', p['MessageRetentionPeriod'], 'MessageRetentionPeriod');
  out.tags(p['Tags']);
  return out.values;
}

function topicSettings(s: ImportState, r: RawResource): Record<string, string> {
  const out = new Settings(s, r.id);
  if (r.properties['FifoTopic'] === true) out.set('fifo', true, 'FifoTopic');
  out.tags(r.properties['Tags']);
  return out.values;
}

const RECOVER: Record<string, (s: ImportState, r: RawResource) => Record<string, string>> = {
  [FUNCTION]: functionSettings,
  [TABLE]: tableSettings,
  [BUCKET]: bucketSettings,
  [QUEUE]: queueSettings,
  [TOPIC]: topicSettings,
  [BUS]: () => ({}),
};

/** Settings of a shape: from the definition of its kind, or else the built-in reader. */
function settingsFor(s: ImportState, r: RawResource, kind: string): Record<string, string> {
  const hook = s.catalog.kind(kind)?.import;
  if (!hook?.settings) return RECOVER[kind]?.(s, r) ?? {};
  try {
    const out = new Settings(s, r.id);
    for (const [key, value] of Object.entries(hook.settings({ id: r.id, type: r.type, properties: r.properties }))) out.set(key, value, `The setting '${key}'`);
    return out.values;
  } catch (e) {
    s.notImported(`The settings of '${r.id}' were not read, because the plugin that adds its kind failed: ${hookError(e)}.`);
    return {};
  }
}

/** A queue written by the `dlq=true` setting: `<Queue>DLQ`, nothing but retention, used by nothing else. */
function foldDeadLetterQueues(s: ImportState): void {
  const uses = new Map<string, number>();
  for (const r of s.raw.values()) for (const ref of referencesIn(r.body)) uses.set(ref.id, (uses.get(ref.id) ?? 0) + 1);
  for (const ref of referencesIn(s.template['Outputs'])) uses.set(ref.id, (uses.get(ref.id) ?? 0) + 1);
  for (const r of [...s.raw.values()]) {
    const shape = s.shapes.get(r.id);
    if (!shape || shape.kind !== QUEUE) continue;
    const redrive = r.properties['RedrivePolicy'];
    if (!isPlainObject(redrive)) continue;
    const target = referencesIn(redrive['deadLetterTargetArn'])[0]?.id;
    const dlq = target !== undefined ? s.raw.get(target) : undefined;
    if (!dlq || s.shapes.get(dlq.id)?.kind !== QUEUE) {
      s.notImported(`The dead-letter queue of '${r.id}' is not a queue of this template, so the setting was left out.`);
      continue;
    }
    const wanted: Record<string, unknown> = { MessageRetentionPeriod: 1209600 };
    if (r.properties['FifoQueue'] === true) wanted['FifoQueue'] = true;
    if (dlq.id === `${r.id}DLQ` && deepEqual(dlq.properties, wanted) && uses.get(dlq.id) === 1 && dlq.body['DependsOn'] === undefined) {
      s.shapes.delete(dlq.id);
      s.shapeOf.delete(dlq.id);
      s.fold(dlq.id, shape);
      shape.properties['dlq'] = 'true';
    } else {
      shape.properties['dlq'] = dlq.id;
    }
    if (typeof redrive['maxReceiveCount'] === 'number' && redrive['maxReceiveCount'] !== 5) shape.properties['maxReceives'] = String(redrive['maxReceiveCount']);
  }
}

/**
 * Turns a SAM or CloudFormation template (as data) into shapes and arrows.
 * Everything in `Resources` ends up as a shape, as part of a shape or arrow, or as a generic box with a note.
 */
export function importTemplate(template: unknown, options: ImportOptions): ImportResult {
  const { catalog, file } = options;
  const root = isPlainObject(template) ? template : {};
  const s = new ImportState(catalog, root, file);
  const resources = root['Resources'];
  if (!isPlainObject(template) || !isPlainObject(resources)) {
    s.note(IMPORT_CODES.unreadable, 'error', `${file ?? 'The template'} has no Resources section, so there is nothing to import.`);
    return s.result();
  }
  for (const id of Object.keys(resources).sort()) {
    const body = resources[id];
    if (!isPlainObject(body) || typeof body['Type'] !== 'string') {
      s.note(IMPORT_CODES.notImported, 'warning', `'${id}' in Resources has no Type, so it was skipped.`);
      continue;
    }
    s.raw.set(id, { id, type: body['Type'], properties: isPlainObject(body['Properties']) ? body['Properties'] : {}, body });
  }

  const kindOfType = new Map<string, string>();
  for (const k of catalog.kinds) for (const t of k.cfnTypes ?? []) if (!kindOfType.has(t)) kindOfType.set(t, k.kind);

  // ---- 1. Resources that are a shape of their own ----------------------------------------------
  for (const r of s.raw.values()) {
    const kind = kindOfType.get(r.type);
    if (kind === undefined) continue;
    // An HTTP API is drawn as its routes; see connections.ts. A WebSocket API is one shape.
    if (kind === ENDPOINT && r.properties['ProtocolType'] !== 'WEBSOCKET') continue;
    const shape: ImportedResource = {
      logicalId: r.id,
      kind,
      label: r.id,
      cfnType: r.type,
      properties: settingsFor(s, r, kind),
      managed: true,
      folded: [],
      pointer: pointer('Resources', r.id),
    };
    s.addShape(shape, r.id);
  }
  foldDeadLetterQueues(s);

  // ---- 2. Arrows with strong evidence, and the helper resources behind them ------------------------
  findStrongConnections(s);

  // ---- 3. Everything else is shown as a generic box ----------------------------------------------
  for (const r of s.raw.values()) {
    if (s.shapeOf.has(r.id) || s.isFolded(r.id)) continue;
    s.addShape({ logicalId: r.id, kind: GENERIC_KIND, label: r.id, cfnType: r.type, properties: { 'aws-viz.cfnType': r.type }, managed: false, folded: [], pointer: pointer('Resources', r.id) }, r.id);
    s.note(IMPORT_CODES.generic, 'info', `'${r.id}' (${r.type}) has no shape in aws-viz. It is shown as a plain box, and aws-viz does not manage it.`);
  }

  // ---- 4. Permissions, now that everything they can point at has a shape ---------------------------
  findPolicyConnections(s);
  // The name of a bus outside the template reaches its publishers as a plain variable, written by the arrow.
  for (const c of s.connections) {
    const bus = s.shapes.get(c.to);
    const fn = s.shapes.get(c.from);
    if (!bus || !fn || bus.kind !== BUS || s.raw.has(bus.logicalId)) continue;
    const variable = `env.${bus.logicalId}BusName`;
    if (fn.properties[variable] === (bus.properties['external'] ?? 'default')) delete fn.properties[variable];
  }

  // ---- 5. Arrows that are only hinted at ------------------------------------------------------
  findWeakConnections(s);
  for (const c of s.connections) {
    if (c.confidence !== 'likely') continue;
    s.note(IMPORT_CODES.likely, 'info', `The arrow '${c.from}' → '${c.to}' is a guess (${c.evidence.map((e) => e.detail).join('; ')}). It is drawn dashed.`, 'Check it in the diagram: label it, redraw it as a normal arrow, or delete it.');
  }
  return s.result();
}
