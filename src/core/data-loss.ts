/**
 * Finds changes that make CloudFormation delete a resource that holds data, by comparing two templates.
 *
 * Comparing diagrams is not enough: one shape can create several resources (`dlq=true` makes a second
 * queue), and one setting can change a property that CloudFormation can't change in place, such as the
 * key of a table. Pure: templates in, a list out.
 */
import type { Catalog } from './kinds/registry.js';
import { isPlainObject, stableStringify } from './util.js';

/** Types whose resources hold data or state that a replacement loses. */
export const STATEFUL_TYPES: readonly string[] = [
  'AWS::DynamoDB::Table', 'AWS::DynamoDB::GlobalTable', 'AWS::S3::Bucket', 'AWS::SQS::Queue', 'AWS::Kinesis::Stream',
  'AWS::Logs::LogGroup', 'AWS::Cognito::UserPool', 'AWS::Cognito::IdentityPool', 'AWS::RDS::DBInstance', 'AWS::RDS::DBCluster',
  'AWS::SecretsManager::Secret', 'AWS::SSM::Parameter', 'AWS::KMS::Key', 'AWS::EFS::FileSystem', 'AWS::ElastiCache::CacheCluster',
  'AWS::ElastiCache::ReplicationGroup', 'AWS::OpenSearchService::Domain', 'AWS::Elasticsearch::Domain', 'AWS::ECR::Repository',
  'AWS::Timestream::Table', 'AWS::Timestream::Database',
];

/** Properties that can't be changed in place, for the types that hold data and the ones aws-viz names. */
const CREATE_ONLY: Record<string, string[]> = {
  'AWS::DynamoDB::Table': ['TableName', 'KeySchema', 'LocalSecondaryIndexes'],
  'AWS::S3::Bucket': ['BucketName', 'ObjectLockEnabled'],
  'AWS::SQS::Queue': ['QueueName', 'FifoQueue'],
  'AWS::SNS::Topic': ['TopicName', 'FifoTopic'],
  'AWS::Events::EventBus': ['Name'],
  'AWS::Kinesis::Stream': ['Name'],
  'AWS::Logs::LogGroup': ['LogGroupName'],
  'AWS::SecretsManager::Secret': ['Name'],
  'AWS::SSM::Parameter': ['Name'],
  'AWS::RDS::DBCluster': ['DBClusterIdentifier', 'DatabaseName', 'DBSubnetGroupName', 'Engine', 'KmsKeyId', 'MasterUsername', 'StorageEncrypted'],
  'AWS::ApiGatewayV2::Api': ['ProtocolType'],
  'AWS::Lambda::Function': ['FunctionName'],
  'AWS::IAM::Role': ['RoleName', 'Path'],
};

/** Properties whose change gives the resource, which stays, another value than the one it holds now. */
export const NEW_VALUE: Record<string, string[]> = {
  'AWS::SecretsManager::Secret': ['GenerateSecretString', 'SecretString'],
};

/**
 * Writes simple intrinsic functions one way, so that `!Sub ${EnvironmentName}-Shop` and a join that
 * means the same compare equal.
 */
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (!isPlainObject(v)) return v;
  const keys = Object.keys(v);
  if (keys.length === 1 && keys[0] === 'Ref' && typeof v['Ref'] === 'string') return `\${${v['Ref']}}`;
  if (keys.length === 1 && keys[0] === 'Fn::GetAtt' && Array.isArray(v['Fn::GetAtt'])) return `\${${(v['Fn::GetAtt'] as unknown[]).join('.')}}`;
  if (keys.length === 1 && keys[0] === 'Fn::Sub' && typeof v['Fn::Sub'] === 'string') return v['Fn::Sub'];
  if (keys.length === 1 && keys[0] === 'Fn::Join' && Array.isArray(v['Fn::Join'])) {
    const [separator, items] = v['Fn::Join'] as [unknown, unknown];
    if (typeof separator === 'string' && Array.isArray(items)) {
      const parts = items.map(canonical);
      if (parts.every((p) => typeof p === 'string')) return parts.join(separator);
    }
  }
  return Object.fromEntries(keys.map((k) => [k, canonical(v[k])]));
}

/** Attribute name → type, for the attributes of a table. */
function attributeTypes(properties: Record<string, unknown>): Map<string, unknown> {
  const list = properties['AttributeDefinitions'];
  return new Map((Array.isArray(list) ? list : []).filter(isPlainObject).map((a) => [String(a['AttributeName']), a['AttributeType']]));
}

/** The properties that differ and that CloudFormation can only change by creating the resource again. */
export function createOnlyChanges(type: string, before: Record<string, unknown>, after: Record<string, unknown>, more: readonly string[] = []): string[] {
  const names = [...new Set([...(CREATE_ONLY[type] ?? []), ...more])];
  // false is the default of every one of these, so leaving it out is no change.
  const text = (v: unknown) => (v === undefined || v === false ? 'none' : stableStringify(canonical(v)));
  const out = names.filter((p) => text(before[p]) !== text(after[p]));
  if (type === 'AWS::DynamoDB::Table') {
    // A new attribute (for an index) is fine; another type for one that exists is not.
    const now = attributeTypes(after);
    if ([...attributeTypes(before)].some(([name, t]) => now.has(name) && now.get(name) !== t)) out.push('AttributeDefinitions');
  }
  return out;
}

export interface TemplateResource {
  type: string;
  properties: Record<string, unknown>;
  /** Whether the resource and its data stay in the account when it leaves the template, or is replaced. */
  retained: { remove: boolean; replace: boolean };
}

const keeps = (policy: unknown) => policy === 'Retain' || policy === 'Snapshot';

/** Logical ID → resource, for every resource of a template whose data would be lost with it. */
export function resourcesWithData(template: unknown, catalog: Catalog): Record<string, TemplateResource> {
  const resources = isPlainObject(template) && isPlainObject(template['Resources']) ? template['Resources'] : {};
  const types = new Set([...STATEFUL_TYPES, ...catalog.kinds.filter((k) => k.stateful).flatMap((k) => k.cfnTypes ?? [])]);
  // The logs of a function or a service go with it, and those can be removed without confirmation.
  types.delete('AWS::Logs::LogGroup');
  const out = Object.create(null) as Record<string, TemplateResource>;
  for (const [id, r] of Object.entries(resources)) {
    if (!isPlainObject(r) || typeof r['Type'] !== 'string' || !types.has(r['Type'])) continue;
    const properties = isPlainObject(r['Properties']) ? r['Properties'] : {};
    // An instance of a cluster holds nothing of its own.
    if (r['Type'] === 'AWS::RDS::DBInstance' && properties['DBClusterIdentifier'] !== undefined) continue;
    out[id] = { type: r['Type'], properties, retained: { remove: keeps(r['DeletionPolicy']), replace: keeps(r['UpdateReplacePolicy']) } };
  }
  return out;
}

export interface DataLoss {
  logicalId: string;
  type: string;
  op: 'remove' | 'replace';
  /** Reads on from the name of the resource: 'its KeySchema can't be changed in place'. */
  reason: string;
  retained: boolean;
  /** The resource itself stays; the value it holds is replaced. No policy keeps it. */
  inPlace?: true;
}

/** The resources with data that deploying `after` over `before` would delete, or delete and create again. */
export function findDataLoss(before: Record<string, TemplateResource>, after: Record<string, TemplateResource>, catalog: Catalog): DataLoss[] {
  const out: DataLoss[] = [];
  for (const logicalId of Object.keys(before).sort()) {
    const { type, properties, retained } = before[logicalId];
    const now = after[logicalId];
    if (!now) {
      out.push({ logicalId, type, op: 'remove', reason: 'it is no longer in the template', retained: retained.remove });
      continue;
    }
    const more = catalog.kinds.filter((k) => k.cfnTypes?.includes(type)).flatMap((k) => k.createOnly ?? []);
    const changed = now.type === type ? createOnlyChanges(type, properties, now.properties, more) : [];
    if (now.type !== type) out.push({ logicalId, type, op: 'replace', reason: `its type changes from ${type} to ${now.type}`, retained: retained.replace });
    else if (changed.length > 0) out.push({ logicalId, type, op: 'replace', reason: `its ${changed.join(' and ')} can't be changed in place`, retained: retained.replace });
    else {
      const renewed = (NEW_VALUE[type] ?? []).filter((p) => stableStringify(canonical(properties[p])) !== stableStringify(canonical(now.properties[p])));
      if (renewed.length > 0) out.push({ logicalId, type, op: 'replace', reason: `a change to its ${renewed.join(' and ')} gives it a new value`, retained: false, inPlace: true });
    }
  }
  return out;
}
