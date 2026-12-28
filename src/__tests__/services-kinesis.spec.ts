import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { drawio, memoryProject, TestPage } from '../testing.js';
import type { Plan } from '../core/plan.js';

// ---- helpers (each services-*.spec.ts carries its own copy, so the files stand alone) ----------
const icon = (name: string) => `shape=mxgraph.aws4.resourceIcon;resIcon=mxgraph.aws4.${name};`;
const shape = (name: string) => `shape=mxgraph.aws4.${name};`;
const sampleText = (name: string) => fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'Sample Files', 'services', `${name}.drawio`), 'utf8');
const projectOf = (page: TestPage) => memoryProject({ 'app.drawio': drawio(page) });
const planOf = (page: TestPage) => projectOf(page).plan();
const resources = (p: Plan) => p.template['Resources'] as Record<string, any>;
const codes = (p: Plan, severity?: string) => p.changeSet.diagnostics.filter((d) => severity === undefined || d.severity === severity).map((d) => d.code);
/** Every action a principal is granted, from the model. */
const actionsOf = (p: Plan, principal: string) => {
  const id = p.model.resources.find((r) => r.logicalId === principal)!.id;
  return p.model.connections.flatMap((c) => c.grants.filter((g) => g.principal === id).flatMap((g) => g.actions)).sort();
};
/** The same items in any order. */
const sorted = (items: unknown[]) => [...items].map((x) => JSON.stringify(x)).sort();
// Not every file uses every helper.
void [icon, shape, projectOf, actionsOf, sorted];
const allActions = (p: Plan) => p.model.connections.flatMap((c) => c.grants.flatMap((g) => g.actions));
const hasCfnLint = spawnSync('cfn-lint', ['--version'], { encoding: 'utf8' }).status === 0;
/** Lines of cfn-lint output that are errors. Warnings and notes are not failures. */
function lintErrors(name: string, text: string): string[] {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avz-services-'));
  try {
    fs.writeFileSync(path.join(dir, name), text);
    const r = spawnSync('cfn-lint', ['--format', 'parseable', name], { cwd: dir, encoding: 'utf8' });
    return `${r.stdout}${r.stderr}`.split('\n').filter((line) => /:E\d{4}:/.test(line) || /^E\d{4}\b/.test(line));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
/** The sample generates without errors, passes cfn-lint, and a second run changes nothing. */
function checkSample(name: string): void {
  describe(`sample ${name}.drawio`, () => {
    const project = memoryProject({ 'app.drawio': sampleText(name) });
    const first = project.generate();
    test('generates without errors and uses every shape and arrow', () => {
      expect(codes(first, 'error')).toEqual([]);
      expect(first.blocked).toBe(false);
      expect(first.model.unused).toEqual([]);
      expect(first.model.connections.length).toBeGreaterThan(0);
    });
    test('grants no wildcard actions', () => {
      expect(allActions(first).filter((a) => a.includes('*'))).toEqual([]);
    });
    test('a second generate changes nothing', () => {
      const second = project.plan();
      expect(second.changeSet.files).toEqual([]);
      expect(second.changeSet.resources).toEqual([]);
    });
    (hasCfnLint ? test : test.skip)('the template passes cfn-lint with no errors', () => {
      expect(lintErrors('template.yaml', project.files['template.yaml'])).toEqual([]);
    }, 120000);
  });
}
// -------------------------------------------------------------------------------------------------

checkSample('kinesis');

describe('Kinesis data stream', () => {
  test('an unlabelled arrow from a function grants PutRecord and PutRecords on that stream only', () => {
    const project = projectOf({ shapes: [{ id: 'f', type: 'function', label: 'Ingest' }, { id: 's', type: icon('kinesis_data_streams'), label: 'Clicks' }], edges: [{ from: 'f', to: 's' }] });
    const p = project.generate();
    expect(codes(p)).toEqual([]);
    const fn = resources(p)['Ingest'].Properties;
    expect(fn.Policies).toEqual([{ Statement: [{ Effect: 'Allow', Action: ['kinesis:PutRecord', 'kinesis:PutRecords'], Resource: [{ 'Fn::GetAtt': ['Clicks', 'Arn'] }] }] }]);
    expect(fn.Environment.Variables).toEqual({ ClicksStreamName: { Ref: 'Clicks' } });
    expect(resources(p)['Clicks']).toEqual({ Type: 'AWS::Kinesis::Stream', Properties: { StreamModeDetails: { StreamMode: 'ON_DEMAND' }, StreamEncryption: { EncryptionType: 'KMS', KeyId: 'alias/aws/kinesis' } } });
    expect(project.files['src/generated/Ingest.ts']).toContain("import { KinesisClient } from '@aws-sdk/client-kinesis';");
  });

  test('an unlabelled arrow to a function is a trigger with batches of 100, starting at new records', () => {
    const project = projectOf({ shapes: [{ id: 's', type: icon('kinesis_data_streams'), label: 'Clicks' }, { id: 'f', type: 'function', label: 'Count' }], edges: [{ from: 's', to: 'f' }] });
    const p = project.generate();
    expect(codes(p)).toEqual([]);
    expect(resources(p)['Count'].Properties.Events).toEqual({
      ClicksStream: { Type: 'Kinesis', Properties: { Stream: { 'Fn::GetAtt': ['Clicks', 'Arn'] }, BatchSize: 100, StartingPosition: 'LATEST', BisectBatchOnFunctionError: true } },
    });
    expect(project.files['src/generated/Count.ts']).toContain('export type Event = KinesisStreamEvent;');
    expect(JSON.parse(project.files['events/Count.json']).Records[0].eventSource).toBe('aws:kinesis');
  });

  test('batch, window, start position and partial failures are options of the arrow', () => {
    const project = projectOf({
      shapes: [{ id: 's', type: icon('kinesis'), label: 'Clicks' }, { id: 'f', type: 'function', label: 'Count' }, { id: 'q', type: 'queue', label: 'Failed' }],
      edges: [{ from: 's', to: 'f', label: 'batch=500\nwindow=30s\nstart=TRIM_HORIZON\npartial=true\nretries=3\ndlq=Failed' }],
    });
    const p = project.generate();
    expect(codes(p, 'error')).toEqual([]);
    expect(resources(p)['Count'].Properties.Events['ClicksStream'].Properties).toEqual({
      Stream: { 'Fn::GetAtt': ['Clicks', 'Arn'] }, BatchSize: 500, StartingPosition: 'TRIM_HORIZON', BisectBatchOnFunctionError: true, MaximumBatchingWindowInSeconds: 30,
      MaximumRetryAttempts: 3, FunctionResponseTypes: ['ReportBatchItemFailures'], DestinationConfig: { OnFailure: { Destination: { 'Fn::GetAtt': ['Failed', 'Arn'] } } },
    });
    expect(project.files['src/generated/Count.ts']).toContain('export type Result = KinesisStreamBatchResponse;');
  });

  test('provisioned mode, shards and retention are settings of the stream', () => {
    const p = planOf({ shapes: [{ id: 's', type: icon('kinesis_data_streams'), label: 'Clicks', props: { mode: 'provisioned', shards: '2', retention: '7d', encryption: 'false' } }] });
    expect(resources(p)['Clicks'].Properties).toEqual({ StreamModeDetails: { StreamMode: 'PROVISIONED' }, ShardCount: 2, RetentionPeriodHours: 168 });
  });

  test('invalid input is reported: shards without provisioned mode, a start position that does not exist, a dead-letter queue that is not drawn', () => {
    expect(codes(planOf({ shapes: [{ id: 's', type: icon('kinesis_data_streams'), label: 'Clicks', props: { shards: '2' } }] }), 'error')).toEqual(['AVZ203']);
    const page = (label: string): TestPage => ({ shapes: [{ id: 's', type: icon('kinesis_data_streams'), label: 'Clicks' }, { id: 'f', type: 'function', label: 'Count' }], edges: [{ from: 's', to: 'f', label }] });
    expect(codes(planOf(page('start=EARLIEST')), 'error')).toEqual(['AVZ302']);
    expect(codes(planOf(page('batch=0')), 'error')).toEqual(['AVZ302']);
    expect(codes(planOf(page('dlq=Missing')), 'error')).toEqual(['AVZ310']);
  });
});

describe('Firehose delivery stream', () => {
  const page = (extra: Partial<TestPage> = {}, deliverLabel = ''): TestPage => ({
    shapes: [{ id: 's', type: icon('kinesis_data_streams'), label: 'Clicks' }, { id: 'd', type: icon('kinesis_data_firehose'), label: 'Archive' }, { id: 'b', type: 'bucket', label: 'Lake' }, ...(extra.shapes ?? [])],
    edges: extra.edges ?? [{ from: 's', to: 'd' }, { from: 'd', to: 'b', label: deliverLabel }],
  });

  test('stream → Firehose → bucket creates a delivery stream whose role can read that stream and write that bucket, and nothing else', () => {
    const p = planOf(page());
    expect(codes(p)).toEqual([]);
    const role = resources(p)['ArchiveRole'].Properties;
    expect(role.AssumeRolePolicyDocument.Statement[0].Principal).toEqual({ Service: 'firehose.amazonaws.com' });
    expect(sorted(role.Policies[0].PolicyDocument.Statement)).toEqual(sorted([
      { Effect: 'Allow', Action: ['kinesis:DescribeStream', 'kinesis:DescribeStreamSummary', 'kinesis:GetRecords', 'kinesis:GetShardIterator', 'kinesis:ListShards'], Resource: [{ 'Fn::GetAtt': ['Clicks', 'Arn'] }] },
      { Effect: 'Allow', Action: ['s3:GetBucketLocation', 's3:ListBucket', 's3:ListBucketMultipartUploads'], Resource: [{ 'Fn::GetAtt': ['Lake', 'Arn'] }] },
      { Effect: 'Allow', Action: ['s3:AbortMultipartUpload', 's3:GetObject', 's3:PutObject'], Resource: [{ 'Fn::Sub': '${Lake.Arn}/*' }] },
    ]));
    expect(resources(p)['Archive'].Properties).toEqual({
      DeliveryStreamType: 'KinesisStreamAsSource',
      KinesisStreamSourceConfiguration: { KinesisStreamARN: { 'Fn::GetAtt': ['Clicks', 'Arn'] }, RoleARN: { 'Fn::GetAtt': ['ArchiveRole', 'Arn'] } },
      ExtendedS3DestinationConfiguration: { BucketARN: { 'Fn::GetAtt': ['Lake', 'Arn'] }, RoleARN: { 'Fn::GetAtt': ['ArchiveRole', 'Arn'] }, BufferingHints: { IntervalInSeconds: 300, SizeInMBs: 5 }, CompressionFormat: 'GZIP' },
    });
  });

  test('prefix= on the arrow to the bucket narrows where it may write', () => {
    const p = planOf(page({}, 'prefix=clicks/'));
    const statements = resources(p)['ArchiveRole'].Properties.Policies[0].PolicyDocument.Statement;
    expect(statements.find((s: any) => s.Action.includes('s3:PutObject')).Resource).toEqual([{ 'Fn::Sub': '${Lake.Arn}/clicks/*' }]);
    expect(resources(p)['Archive'].Properties.ExtendedS3DestinationConfiguration.Prefix).toBe('clicks/');
  });

  test('a function can write to a delivery stream that has no source stream', () => {
    const p = planOf(page({ shapes: [{ id: 'f', type: 'function', label: 'Ingest' }], edges: [{ from: 'f', to: 'd' }, { from: 'd', to: 'b' }] }));
    expect(codes(p)).toEqual([]);
    expect(resources(p)['Archive'].Properties.DeliveryStreamType).toBe('DirectPut');
    expect(resources(p)['Ingest'].Properties.Policies).toEqual([{ Statement: [{ Effect: 'Allow', Action: ['firehose:PutRecord', 'firehose:PutRecordBatch'], Resource: [{ 'Fn::GetAtt': ['Archive', 'Arn'] }] }] }]);
    expect(resources(p)['Ingest'].Properties.Environment.Variables).toEqual({ ArchiveDeliveryStreamName: { Ref: 'Archive' } });
  });

  test('a delivery stream needs exactly one bucket, and at most one source', () => {
    const none = planOf(page({ edges: [{ from: 's', to: 'd' }] }));
    expect(codes(none, 'error')).toEqual(['AVZ350']);
    expect(none.blocked).toBe(true);
    expect(resources(none)['Archive']).toBeUndefined();
    const two = planOf(page({ shapes: [{ id: 'b2', type: 'bucket', label: 'Other' }], edges: [{ from: 'd', to: 'b' }, { from: 'd', to: 'b2' }] }));
    expect(codes(two, 'error')).toEqual(['AVZ350']);
    const mixed = planOf(page({ shapes: [{ id: 'f', type: 'function', label: 'Ingest' }], edges: [{ from: 's', to: 'd' }, { from: 'f', to: 'd' }, { from: 'd', to: 'b' }] }));
    expect(codes(mixed, 'error')).toEqual(['AVZ350']);
  });
});
