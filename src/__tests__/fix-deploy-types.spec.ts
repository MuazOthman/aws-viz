import * as fs from 'fs';
import * as path from 'path';
import { dataTypes, readChangeSet } from '../cli/change-set.js';
import { STATEFUL_TYPES } from '../core/data-loss.js';
import { defaultCatalog } from '../core/kinds/index.js';

type Change = Record<string, unknown>;
const change = (Action: string, LogicalResourceId: string, ResourceType: string, more: Change = {}): Change => ({ Action, LogicalResourceId, ResourceType, ...more });
const holdsData = dataTypes(defaultCatalog());
const risks = (...changes: Change[]) => readChangeSet(JSON.stringify({ Status: 'CREATE_COMPLETE', Changes: changes.map((c) => ({ Type: 'Resource', ResourceChange: c })) }), holdsData).risks;

/** Every type the services and the emitters write, read from the source, so that a new one can't be forgotten. */
const writtenTypes = (): string[] => {
  const files = ['emit', 'kinds'].flatMap((dir) => {
    const root = path.join(import.meta.dirname, '..', 'core', dir);
    return (fs.readdirSync(root, { recursive: true }) as string[]).filter((f) => f.endsWith('.ts')).map((f) => path.join(root, f));
  });
  return [...new Set(files.flatMap((f) => [...fs.readFileSync(f, 'utf-8').matchAll(/Type: '(AWS::[A-Za-z0-9]+::[A-Za-z0-9]+)'/g)].map((m) => m[1])))].sort();
};
/** What SAM turns the resources aws-viz writes into. The change set has these. */
const SAM_TYPES = [
  'AWS::Lambda::Function', 'AWS::Lambda::Permission', 'AWS::Lambda::EventSourceMapping', 'AWS::Lambda::EventInvokeConfig', 'AWS::Lambda::Version', 'AWS::Lambda::Alias', 'AWS::Lambda::Url', 'AWS::Lambda::LayerVersion',
  'AWS::IAM::Role', 'AWS::IAM::ManagedPolicy', 'AWS::Events::Rule', 'AWS::Scheduler::Schedule', 'AWS::SNS::Subscription', 'AWS::SQS::QueuePolicy', 'AWS::StepFunctions::StateMachine',
  'AWS::ApiGatewayV2::Api', 'AWS::ApiGatewayV2::Stage', 'AWS::ApiGateway::RestApi', 'AWS::ApiGateway::Deployment', 'AWS::ApiGateway::Stage', 'AWS::CodeDeploy::Application', 'AWS::CodeDeploy::DeploymentGroup',
  'AWS::CloudWatch::Alarm', 'AWS::CloudWatch::Dashboard',
];

describe('types in a change set', () => {
  test.each([
    'AWS::DocDBElastic::Cluster', 'AWS::NeptuneGraph::Graph', 'AWS::Timestream::InfluxDBInstance', 'AWS::CloudTrail::EventDataStore', 'AWS::KinesisVideo::Stream', 'AWS::SDB::Domain', 'AWS::Lightsail::Database',
    'AWS::HealthLake::FHIRDatastore', 'AWS::SageMaker::Domain', 'AWS::Kendra::Index', 'AWS::Glue::Table', 'Custom::Thing', 'Some::New::Thing',
  ])('%s is not known, so losing it counts, and the message says why', (type) => {
    const why = `(${type}; aws-viz does not know this type, so it may hold data)`;
    expect(risks(change('Remove', 'X', type))).toEqual([`DELETE X ${why}`]);
    expect(risks(change('Modify', 'X', type, { Replacement: 'True' }))).toEqual([`REPLACE X ${why}`]);
    expect(risks(change('Modify', 'X', type, { Replacement: 'Conditional' }))).toEqual([`MAY REPLACE X ${why}`]);
    expect(risks(change('Add', 'X', type), change('Modify', 'Y', type, { Replacement: 'False' }))).toEqual([]);
  });

  test('a change with no type at all counts too', () => {
    expect(risks({ Action: 'Remove', LogicalResourceId: 'X' })).toHaveLength(1);
  });

  test('aws-viz knows every type it writes, and SAM makes of it', () => {
    const written = writtenTypes();
    expect(written.length).toBeGreaterThan(50);
    // In a change set these two are a nested stack, which always counts, and what SAM made of it.
    const known = [...written.filter((t) => t !== 'AWS::Serverless::Application' && !t.startsWith('AWS::Serverless::')), ...SAM_TYPES];
    expect(known.filter((t) => holdsData(t) === 'unknown')).toEqual([]);
    const ask = [...new Set(known.filter((t) => risks(change('Remove', 'X', t)).length > 0))].sort();
    expect(ask).toEqual([
      'AWS::Cognito::UserPool', 'AWS::DynamoDB::Table', 'AWS::Kinesis::Stream', 'AWS::Logs::LogGroup', 'AWS::RDS::DBCluster', 'AWS::RDS::DBInstance',
      'AWS::S3::Bucket', 'AWS::SQS::Queue', 'AWS::SSM::Parameter', 'AWS::SecretsManager::Secret',
    ]);
  });

  test('everything marked stateful counts when it is removed or may be replaced', () => {
    const types = new Set([...STATEFUL_TYPES, ...defaultCatalog().kinds.filter((k) => k.stateful).flatMap((k) => k.cfnTypes ?? [])]);
    for (const type of types) {
      expect(risks(change('Remove', 'X', type))).toEqual([`DELETE X (${type})`]);
      for (const more of [{ Replacement: 'Conditional' }, { Replacement: 'TRUE' }, {}]) expect(risks(change('Modify', 'X', type, more))).toEqual([`MAY REPLACE X (${type})`]);
    }
  });

  test('a plugin says whether its types hold data, but not about types that are known to', () => {
    const kind = (name: string, stateful: boolean, type: string) => ({ kind: `acme.${name}`, title: name, suffix: name, stateful, shapes: [], settings: {}, cfnTypes: [type], docs: { summary: name }, since: '1' });
    const types = dataTypes(defaultCatalog([{ name: 'acme', kinds: [kind('one', false, 'Acme::A::One'), kind('two', true, 'Acme::A::Two'), kind('three', false, 'AWS::EFS::FileSystem')] }]));
    expect(['Acme::A::One', 'Acme::A::Two', 'AWS::EFS::FileSystem'].map(types)).toEqual(['no', 'yes', 'yes']);
  });
});

describe('log groups and secrets in a change set', () => {
  test('a log group goes only with the function or service that has exactly its name', () => {
    const logs = change('Remove', 'AuditLogGroup', 'AWS::Logs::LogGroup');
    const refused = ['DELETE AuditLogGroup (AWS::Logs::LogGroup)'];
    expect(risks(change('Remove', 'AuditTrailWriter', 'AWS::Lambda::Function'), logs)).toEqual(refused);
    expect(risks(change('Remove', 'AuditService', 'AWS::ECS::Service'), logs)).toEqual(refused);
    expect(risks(change('Remove', 'Audit', 'AWS::Lambda::Function'), logs)).toEqual([]);
    expect(risks(change('Remove', 'Audit', 'AWS::ECS::Service'), logs)).toEqual([]);
  });

  test('another value for a secret counts, another description does not', () => {
    const secret = (...targets: Change[]) => risks(change('Modify', 'Key', 'AWS::SecretsManager::Secret', { Replacement: 'False', Details: targets.map((Target) => ({ Target })) }));
    const lost = ['NEW VALUE FOR Key (AWS::SecretsManager::Secret)'];
    expect(secret({ Attribute: 'Properties', Name: 'SecretString' })).toEqual(lost);
    expect(secret({ Attribute: 'Tags' }, { Attribute: 'Properties', Name: 'GenerateSecretString' })).toEqual(lost);
    expect(secret({ Attribute: 'Properties' })).toEqual(lost);
    expect(secret()).toEqual(lost);
    expect(secret({ Attribute: 'Tags' }, { Attribute: 'Properties', Name: 'Description' })).toEqual([]);
  });
});
