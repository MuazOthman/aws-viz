/**
 * Checks what CloudFormation would do to a deployed stack when its template changes from the SAM
 * output (after the SAM transform) to the template CDK synthesises.
 *
 * CloudFormation knows a resource by its logical ID. A logical ID that disappears is a deleted
 * resource; one whose type changes, or whose create-only properties change, is deleted and created
 * again. For a table, a bucket or a queue that means losing what it holds, so the switch must stop.
 *
 * Pure: two templates in, a report out.
 */

type Json = Record<string, unknown>;

export interface SwitchResource {
  logicalId: string;
  /** The CloudFormation type in the SAM template (for `added`: in the CDK template). */
  type: string;
  stateful: boolean;
  /** Why it is listed: 'removed', 'type-changed', or the create-only property that differs. */
  reason: string;
  /** For 'type-changed': the type in the CDK template. */
  newType?: string;
}

export interface SwitchReport {
  /** Resources CloudFormation would delete, or delete and create again. */
  replaced: SwitchResource[];
  /** Resources that only the CDK template has. Created on the switch; nothing is lost. */
  added: SwitchResource[];
  /** Logical IDs present in both with the same type and the same create-only properties. */
  kept: string[];
  /** Things that are not replacements but deserve a look before deploying. */
  risks: string[];
  /** True when a resource that holds data would be deleted or replaced. The switch must not go on. */
  blocked: boolean;
  /** What to tell the user. */
  message: string;
}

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
  'AWS::ApiGatewayV2::Api': ['ProtocolType'],
  'AWS::Lambda::Function': ['FunctionName'],
  'AWS::IAM::Role': ['RoleName', 'Path'],
};

/** Resources CDK adds for its own bookkeeping. */
const IGNORED_TYPES = new Set(['AWS::CDK::Metadata']);

function isObject(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (isObject(v)) return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`;
  return JSON.stringify(v) ?? 'null';
}

/**
 * Writes simple intrinsic functions one way, so that `!Sub ${EnvironmentName}-Shop` and a join that
 * means the same compare equal.
 */
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (!isObject(v)) return v;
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

function resourcesOf(template: unknown): Record<string, Json> {
  const out: Record<string, Json> = {};
  if (!isObject(template) || !isObject(template['Resources'])) return out;
  for (const [id, r] of Object.entries(template['Resources'])) {
    if (isObject(r) && typeof r['Type'] === 'string' && !IGNORED_TYPES.has(r['Type'])) out[id] = r;
  }
  return out;
}

export interface SwitchOptions {
  /** More CloudFormation types whose replacement must stop the switch. */
  statefulTypes?: string[];
}

/**
 * Compares the SAM template after the SAM transform with the template CDK synthesises for the same
 * diagram, and says what CloudFormation would delete or replace if the second were deployed over the first.
 */
export function checkSwitch(samTemplateTransformed: unknown, cdkTemplate: unknown, options: SwitchOptions = {}): SwitchReport {
  const blocking = new Set([...STATEFUL_TYPES, ...(options.statefulTypes ?? [])]);
  const before = resourcesOf(samTemplateTransformed);
  const after = resourcesOf(cdkTemplate);
  const report: SwitchReport = { replaced: [], added: [], kept: [], risks: [], blocked: false, message: '' };

  for (const id of Object.keys(before).sort()) {
    const old = before[id];
    const type = String(old['Type']);
    const stateful = blocking.has(type);
    const now = after[id];
    if (!now) {
      report.replaced.push({ logicalId: id, type, stateful, reason: 'removed' });
      continue;
    }
    if (now['Type'] !== type) {
      report.replaced.push({ logicalId: id, type, stateful, reason: 'type-changed', newType: String(now['Type']) });
      continue;
    }
    const oldProps = isObject(old['Properties']) ? old['Properties'] : {};
    const newProps = isObject(now['Properties']) ? now['Properties'] : {};
    const differing = (CREATE_ONLY[type] ?? []).filter((p) => stable(canonical(oldProps[p])) !== stable(canonical(newProps[p])));
    if (differing.length > 0) {
      report.replaced.push({ logicalId: id, type, stateful, reason: `${differing.join(', ')} can't be changed in place` });
      if (type === 'AWS::ApiGatewayV2::Api') {
        report.risks.push(`${id} is created again, so the address of the API changes. Clients that call it must be given the new address, unless it is behind a custom domain.`);
      }
      continue;
    }
    report.kept.push(id);
    if (stateful && old['DeletionPolicy'] === 'Retain' && now['DeletionPolicy'] !== 'Retain') {
      report.risks.push(`${id} (${type}) is kept on deletion in the SAM template but not in the CDK template.`);
    }
    if (type === 'AWS::ApiGatewayV2::Api' && oldProps['Body'] !== undefined && newProps['Body'] === undefined) {
      report.risks.push(
        `${id} gets its routes from an OpenAPI document in the SAM template and from separate route resources in the CDK template. ` +
          'API Gateway may refuse to create a route that already exists; if the deployment fails, CloudFormation rolls back and nothing is lost. Deploy to a test stage first.',
      );
    }
  }
  for (const id of Object.keys(after).sort()) {
    if (before[id]) continue;
    const type = String(after[id]['Type']);
    report.added.push({ logicalId: id, type, stateful: blocking.has(type), reason: 'added' });
  }

  const stateful = report.replaced.filter((r) => r.stateful);
  report.blocked = stateful.length > 0;
  if (report.blocked) {
    report.message =
      `Switching to CDK would replace ${stateful.length === 1 ? 'a resource that holds data' : `${stateful.length} resources that hold data`}: ` +
      stateful.map((r) => `${r.logicalId} (${r.type}; ${r.reason === 'type-changed' ? `becomes ${r.newType}` : r.reason})`).join(', ') +
      '. CloudFormation would delete them, and their contents with them unless they are retained, in which case the stack would lose track of them. Nothing was changed.';
  } else if (report.replaced.length > 0) {
    report.message =
      `Switching to CDK keeps every resource that holds data. ${report.replaced.length === 1 ? 'One resource that holds none is' : `${report.replaced.length} resources that hold none are`} deleted or created again: ` +
      report.replaced.map((r) => `${r.logicalId} (${r.reason})`).join(', ') +
      '.';
  } else {
    report.message = 'Switching to CDK replaces nothing: every resource keeps its logical ID and type.';
  }
  return report;
}
