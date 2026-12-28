/**
 * What a CloudFormation change set, as `aws cloudformation describe-change-set` prints it, would do to data.
 * When something can't be read or is not understood it counts as a risk, never as "nothing to report".
 */
import { NEW_VALUE, STATEFUL_TYPES } from '../core/data-loss.js';
import type { Catalog } from '../core/kinds/index.js';
import { isPlainObject } from '../core/util.js';

/** Types that hold data and that aws-viz itself never writes, but that people add to a template by hand. */
const MORE_STATEFUL_TYPES = [
  'AWS::Events::Archive', 'AWS::EC2::Volume', 'AWS::EC2::Instance', 'AWS::DocDB::DBCluster', 'AWS::Neptune::DBCluster', 'AWS::Redshift::Cluster',
  'AWS::RedshiftServerless::Namespace', 'AWS::RDS::GlobalCluster', 'AWS::MemoryDB::Cluster', 'AWS::ElastiCache::ServerlessCache', 'AWS::OpenSearchServerless::Collection', 'AWS::MSK::Cluster', 'AWS::MSK::ServerlessCluster',
  'AWS::AmazonMQ::Broker', 'AWS::FSx::FileSystem', 'AWS::FSx::Volume', 'AWS::Backup::BackupVault', 'AWS::CodeCommit::Repository', 'AWS::Cassandra::Keyspace', 'AWS::Cassandra::Table', 'AWS::DSQL::Cluster', 'AWS::DAX::Cluster',
  'AWS::S3Express::DirectoryBucket', 'AWS::S3Tables::TableBucket', 'AWS::S3Tables::Table', 'AWS::S3Vectors::VectorBucket', 'AWS::S3Vectors::Index', 'AWS::QLDB::Ledger', 'AWS::Cognito::UserPoolUser', 'AWS::ApiGateway::ApiKey', 'AWS::AppSync::ApiKey',
];

/**
 * Types known to hold no data, by service: all that aws-viz writes itself, what SAM makes of them, and others of that
 * sort. A type that is on neither list is taken to hold data, so add one here only when nothing in it can be lost.
 */
const NO_DATA: Record<string, string> = {
  ApiGateway: 'Account Authorizer BasePathMapping BasePathMappingV2 Deployment DomainName DomainNameAccessAssociation DomainNameV2 GatewayResponse Method Model RequestValidator Resource RestApi Stage UsagePlan UsagePlanKey VpcLink',
  ApiGatewayV2: 'Api ApiMapping Authorizer Deployment DomainName Integration IntegrationResponse Model Route RouteResponse Stage VpcLink',
  AppSync: 'DataSource FunctionConfiguration GraphQLApi GraphQLSchema Resolver',
  ApplicationAutoScaling: 'ScalableTarget ScalingPolicy',
  CloudFormation: 'WaitCondition WaitConditionHandle',
  CloudFront: 'CachePolicy CloudFrontOriginAccessIdentity Distribution Function OriginAccessControl OriginRequestPolicy ResponseHeadersPolicy',
  CloudWatch: 'Alarm AnomalyDetector CompositeAlarm Dashboard',
  CodeDeploy: 'Application DeploymentConfig DeploymentGroup',
  Cognito: 'IdentityPoolRoleAttachment UserPoolClient UserPoolDomain UserPoolResourceServer',
  EC2: 'EIP EIPAssociation InternetGateway NatGateway NetworkAcl NetworkAclEntry Route RouteTable SecurityGroup SecurityGroupEgress SecurityGroupIngress Subnet SubnetNetworkAclAssociation SubnetRouteTableAssociation VPC VPCEndpoint VPCGatewayAttachment',
  ECS: 'CapacityProvider Cluster ClusterCapacityProviderAssociations Service TaskDefinition',
  EFS: 'MountTarget',
  ElasticLoadBalancingV2: 'Listener ListenerCertificate ListenerRule LoadBalancer TargetGroup',
  Events: 'ApiDestination EventBus EventBusPolicy Rule',
  IAM: 'GroupPolicy InstanceProfile ManagedPolicy Policy Role RolePolicy ServiceLinkedRole UserPolicy',
  IoT: 'TopicRule',
  KinesisFirehose: 'DeliveryStream',
  KMS: 'Alias',
  Lambda: 'Alias CodeSigningConfig EventInvokeConfig EventSourceMapping Function LayerVersion LayerVersionPermission Permission Url Version',
  Logs: 'MetricFilter QueryDefinition ResourcePolicy SubscriptionFilter',
  Pipes: 'Pipe',
  RDS: 'DBClusterParameterGroup DBParameterGroup DBSubnetGroup',
  Route53: 'RecordSet RecordSetGroup',
  S3: 'BucketPolicy',
  Scheduler: 'Schedule ScheduleGroup',
  SecretsManager: 'ResourcePolicy RotationSchedule',
  SNS: 'Subscription Topic TopicInlinePolicy TopicPolicy',
  SQS: 'QueueInlinePolicy QueuePolicy',
  StepFunctions: 'StateMachine StateMachineAlias StateMachineVersion',
  WAFv2: 'WebACL WebACLAssociation',
};

const NESTED_STACK = 'AWS::CloudFormation::Stack';

/** CloudFormation says this when a change set, often that of one nested stack, has nothing in it. */
const NO_CHANGES = /didn't contain changes|no updates are to be performed/i;

const text = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

/** Whether resources of a type hold data. Anything aws-viz has not heard of is 'unknown', which counts as a yes. */
export type HoldsData = (type: string) => 'yes' | 'no' | 'unknown';

/** What is known about types: the lists here, and what the kinds of the catalog, plugins included, say about theirs. */
export function dataTypes(catalog: Catalog): HoldsData {
  const typesOf = (stateful: boolean) => catalog.kinds.filter((k) => k.stateful === stateful).flatMap((k) => k.cfnTypes ?? []);
  const yes = new Set([...STATEFUL_TYPES, ...MORE_STATEFUL_TYPES, ...typesOf(true)]);
  const no = new Set([...Object.entries(NO_DATA).flatMap(([service, names]) => names.split(' ').map((n) => `AWS::${service}::${n}`)), ...typesOf(false)]);
  return (type) => (yes.has(type) ? 'yes' : no.has(type) ? 'no' : 'unknown');
}

/** Whether a change to a resource that stays gives it another value than the one it holds. Without details it could. */
function newValue(type: string, details: unknown): boolean {
  const properties = Object.prototype.hasOwnProperty.call(NEW_VALUE, type) ? NEW_VALUE[type] : [];
  if (properties.length === 0) return false;
  if (!Array.isArray(details) || details.length === 0) return true;
  return details.some((d) => {
    const target = isPlainObject(d) && isPlainObject(d['Target']) ? d['Target'] : {};
    const name = text(target['Name']);
    return name === undefined ? target['Attribute'] === undefined || target['Attribute'] === 'Properties' : properties.includes(name);
  });
}

export interface ChangeSetReport {
  /** One line for each resource whose data the change set would, or could, delete. */
  risks: string[];
  /** Why the change set, or a part of it, could not be checked. */
  unchecked: string[];
  /** Nested stacks that change and have a change set of their own. */
  nested: Array<{ logicalId: string; changeSetId: string }>;
  /** Nested stacks that change, where the change set does not say how. */
  unseen: string[];
  stackId?: string;
  /** The description itself, when it could be read. */
  description?: Record<string, unknown>;
}

/** Reads the output of `describe-change-set`. `within` is the path of nested stacks, for the messages. */
export function readChangeSet(output: string, holdsData: HoldsData, within = ''): ChangeSetReport {
  const report: ChangeSetReport = { risks: [], unchecked: [], nested: [], unseen: [] };
  const what = within === '' ? 'the change set' : `the change set of nested stack ${within}`;
  let description: unknown;
  try {
    description = JSON.parse(output);
  } catch {
    description = undefined;
  }
  if (!isPlainObject(description) || !Array.isArray(description['Changes'])) {
    report.unchecked.push(`${what} was not described as JSON with a list of changes`);
    return report;
  }
  report.description = description;
  const stackId = text(description['StackId']) ?? text(description['StackName']);
  if (stackId !== undefined) report.stackId = stackId;
  if (text(description['NextToken']) !== undefined) report.unchecked.push(`the list of changes in ${what} is not complete`);
  const status = text(description['Status']);
  if (status !== undefined && status !== 'CREATE_COMPLETE' && !(status === 'FAILED' && NO_CHANGES.test(String(description['StatusReason'])))) report.unchecked.push(`${what} has the status ${status}`);

  const changes = description['Changes'].map((c) => (isPlainObject(c) && isPlainObject(c['ResourceChange']) ? c['ResourceChange'] : undefined));
  if (changes.includes(undefined)) report.unchecked.push(`${what} has a change that is not about a resource`);
  // The log group of a function or a service goes with it, as in `plan`. Only the exact name says that it is theirs.
  const goneLogs = new Set(changes.filter((c) => c?.['Action'] === 'Remove' && ['AWS::Lambda::Function', 'AWS::ECS::Service'].includes(String(c['ResourceType']))).map((c) => `${String(c!['LogicalResourceId'])}LogGroup`));
  for (const c of changes) {
    if (!c) continue;
    const id = String(c['LogicalResourceId']);
    const type = String(c['ResourceType']);
    const action = text(c['Action']);
    const replacement = text(c['Replacement']);
    // Deleting or replacing a nested stack deletes everything in it.
    const known = type === NESTED_STACK ? 'yes' : holdsData(type);
    const holds = known !== 'no';
    const unknown = known === 'unknown' ? '; aws-viz does not know this type, so it may hold data' : '';
    const say = (verb: string, more = '') => report.risks.push(`${verb} ${within === '' ? '' : `${within}/`}${id} (${type}${more}${unknown})`);
    if (action === 'Add' || action === 'Import') continue;
    if (action === 'Remove' && type === 'AWS::Logs::LogGroup' && goneLogs.has(id)) continue;
    if (holds && action === 'Remove') say('DELETE');
    else if (holds && replacement === 'True') say('REPLACE');
    // Conditional, or not said in a way that is understood. For a nested stack its own change set says more.
    else if (holds && action === 'Modify' && replacement !== 'False' && (type !== NESTED_STACK || replacement !== undefined)) say('MAY REPLACE');
    else if (holds && action !== 'Modify') say('MAY REPLACE', `, action ${action ?? 'unknown'}`);
    else if (newValue(type, c['Details'])) say('NEW VALUE FOR');
    else if (type === NESTED_STACK) {
      const changeSetId = text(c['ChangeSetId']);
      if (changeSetId !== undefined) report.nested.push({ logicalId: `${within === '' ? '' : `${within}/`}${id}`, changeSetId });
      else report.unseen.push(`${within === '' ? '' : `${within}/`}${id}`);
    }
  }
  return report;
}

/**
 * The request for a second change set of the same deployment that also describes its nested stacks. SAM never asks for
 * that. It is only looked at and never executed, so a hidden parameter may keep its present value.
 */
export function nestedChangeSetRequest(description: Record<string, unknown>, templateBody: unknown, name: string): Record<string, unknown> | undefined {
  const stack = text(description['StackId']) ?? text(description['StackName']);
  const body = isPlainObject(templateBody) ? JSON.stringify(templateBody) : text(templateBody);
  // CloudFormation takes a longer template only from a bucket.
  if (stack === undefined || body === undefined || Buffer.byteLength(body) > 51_200) return undefined;
  const parameters = (Array.isArray(description['Parameters']) ? description['Parameters'] : []).filter(isPlainObject).map((p) => {
    const value = p['ParameterValue'];
    return typeof value === 'string' && !/^\*+$/.test(value) ? { ParameterKey: p['ParameterKey'], ParameterValue: value } : { ParameterKey: p['ParameterKey'], UsePreviousValue: true };
  });
  return {
    StackName: stack,
    ChangeSetName: name,
    ChangeSetType: 'UPDATE',
    Description: 'Made by aws-viz to look inside nested stacks. Never executed.',
    TemplateBody: body,
    Parameters: parameters,
    Capabilities: Array.isArray(description['Capabilities']) ? description['Capabilities'] : [],
    Tags: Array.isArray(description['Tags']) ? description['Tags'] : [],
    IncludeNestedStacks: true,
  };
}
