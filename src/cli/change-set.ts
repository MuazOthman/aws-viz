/**
 * What a CloudFormation change set, as `aws cloudformation describe-change-set` prints it, would do to data.
 * When something can't be read or is not understood it counts as a risk, never as "nothing to report".
 */
import { STATEFUL_TYPES } from '../core/data-loss.js';
import type { Catalog } from '../core/kinds/index.js';
import { isPlainObject } from '../core/util.js';

/** Types that hold data and that aws-viz itself never writes, but that people add to a template by hand. */
const MORE_STATEFUL_TYPES = [
  'AWS::Events::EventBus', 'AWS::Events::Archive', 'AWS::EC2::Volume', 'AWS::EC2::Instance', 'AWS::DocDB::DBCluster', 'AWS::Neptune::DBCluster', 'AWS::Redshift::Cluster',
  'AWS::RedshiftServerless::Namespace', 'AWS::RDS::GlobalCluster', 'AWS::MemoryDB::Cluster', 'AWS::ElastiCache::ServerlessCache', 'AWS::OpenSearchServerless::Collection', 'AWS::MSK::Cluster', 'AWS::MSK::ServerlessCluster',
  'AWS::AmazonMQ::Broker', 'AWS::FSx::FileSystem', 'AWS::FSx::Volume', 'AWS::Backup::BackupVault', 'AWS::CodeCommit::Repository', 'AWS::Cassandra::Keyspace', 'AWS::Cassandra::Table', 'AWS::DSQL::Cluster', 'AWS::DAX::Cluster',
  'AWS::S3Express::DirectoryBucket', 'AWS::S3Tables::TableBucket', 'AWS::S3Tables::Table', 'AWS::S3Vectors::VectorBucket', 'AWS::S3Vectors::Index', 'AWS::QLDB::Ledger', 'AWS::Cognito::UserPoolUser', 'AWS::ApiGateway::ApiKey',
];

const NESTED_STACK = 'AWS::CloudFormation::Stack';

/** CloudFormation says this when a change set, often that of one nested stack, has nothing in it. */
const NO_CHANGES = /didn't contain changes|no updates are to be performed/i;

export function statefulTypes(catalog: Catalog): Set<string> {
  return new Set([...STATEFUL_TYPES, ...MORE_STATEFUL_TYPES, ...catalog.kinds.filter((k) => k.stateful).flatMap((k) => k.cfnTypes ?? [])]);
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

const text = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

/** Reads the output of `describe-change-set`. `within` is the path of nested stacks, for the messages. */
export function readChangeSet(output: string, stateful: Set<string>, within = ''): ChangeSetReport {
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
  const removed = changes.filter((c) => c?.['Action'] === 'Remove' && ['AWS::Lambda::Function', 'AWS::ECS::Service'].includes(String(c['ResourceType']))).map((c) => String(c!['LogicalResourceId']));
  for (const c of changes) {
    if (!c) continue;
    const id = String(c['LogicalResourceId']);
    const type = String(c['ResourceType']);
    const action = text(c['Action']);
    const replacement = text(c['Replacement']);
    const say = (verb: string, more = '') => report.risks.push(`${verb} ${within === '' ? '' : `${within}/`}${id} (${type}${more})`);
    if (action === 'Add' || action === 'Import') continue;
    // Deleting or replacing a nested stack deletes everything in it.
    const holds = type === NESTED_STACK || stateful.has(type);
    // The log group of a function or a service goes with it, as in `plan`.
    if (action === 'Remove' && type === 'AWS::Logs::LogGroup' && /.LogGroup$/.test(id) && removed.some((r) => r.startsWith(id.slice(0, -'LogGroup'.length)))) continue;
    if (holds && action === 'Remove') say('DELETE');
    else if (holds && replacement === 'True') say('REPLACE');
    else if (holds && replacement === 'Conditional') say('MAY REPLACE');
    else if (holds && action !== 'Modify') say('MAY REPLACE', `, action ${action ?? 'unknown'}`);
    else if (type === 'AWS::SecretsManager::Secret' && JSON.stringify(c['Details'] ?? '').includes('GenerateSecretString')) say('NEW VALUE FOR');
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
