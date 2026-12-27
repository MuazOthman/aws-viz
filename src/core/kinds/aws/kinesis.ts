import { Resource } from '../../model.js';
import { ConnectionRule, defineConnection, defineKind, Plugin } from '../registry.js';
import { BUCKET, FUNCTION, QUEUE, eventKey, grant, namedQueue, setEnv, setEvent, tagsOf } from './helpers.js';
import { FIREHOSE, STREAM, emitServiceRole, externalOf, grantsOf, problem, statementOf, subText } from './common.js';

// ============================================================================================
// Kinesis Data Streams and Data Firehose (E-14)

const streamArn = (r: Resource): string => {
  const e = externalOf(r);
  return e !== undefined ? `arn:\${AWS::Partition}:kinesis:\${AWS::Region}:\${AWS::AccountId}:stream/${e}` : `\${${r.logicalId}.Arn}`;
};

const stream = defineKind({
  kind: STREAM,
  title: 'Kinesis data stream',
  suffix: 'Stream',
  stateful: true,
  cfnTypes: ['AWS::Kinesis::Stream'],
  shapes: [{ resIcon: 'mxgraph.aws4.kinesis_data_streams' }, { resIcon: 'mxgraph.aws4.kinesis' }],
  settings: {
    mode: { type: 'string', enum: ['on-demand', 'provisioned'], default: 'on-demand', doc: 'Capacity mode.' },
    shards: { type: 'number', integer: true, min: 1, doc: 'Number of shards, with mode=provisioned.', example: '2' },
    retention: { type: 'duration', min: 86400, max: 31536000, doc: 'How long records are kept. The default is 24 hours.', example: '7d' },
    encryption: { type: 'boolean', default: true, doc: 'Encrypt records with the AWS managed key for Kinesis.' },
  },
  refSub: (r) => `\${${r.logicalId}}`,
  arnSub: streamArn,
  validate(r, ctx) {
    if (typeof r.settings['shards'] === 'number' && r.settings['mode'] !== 'provisioned') {
      ctx.diag('AVZ203', `Stream '${r.label}' has shards=${r.settings['shards']}, which only applies with mode=provisioned.`, [r], 'Set mode=provisioned, or remove shards.');
    }
  },
  emit: {
    sam(r, ctx) {
      if (externalOf(r) !== undefined) return;
      const s = r.settings;
      const props: Record<string, unknown> = {};
      if (s['mode'] === 'provisioned') {
        props['StreamModeDetails'] = { StreamMode: 'PROVISIONED' };
        props['ShardCount'] = typeof s['shards'] === 'number' ? s['shards'] : 1;
      } else props['StreamModeDetails'] = { StreamMode: 'ON_DEMAND' };
      if (typeof s['retention'] === 'number') props['RetentionPeriodHours'] = Math.ceil(s['retention'] / 3600);
      if (s['encryption'] === true) props['StreamEncryption'] = { EncryptionType: 'KMS', KeyId: 'alias/aws/kinesis' };
      const tags = tagsOf(r);
      if (tags) props['Tags'] = tags;
      ctx.t.resource(r.id, r.logicalId, { Type: 'AWS::Kinesis::Stream', Properties: props });
    },
  },
  sdk: {
    env: 'StreamName',
    client: 'kinesis',
    imports: ["import { KinesisClient } from '@aws-sdk/client-kinesis';"],
    declaration: 'export const kinesis = new KinesisClient({});',
    packages: ['@aws-sdk/client-kinesis'],
    pyClient: "kinesis = boto3.client('kinesis')",
    hint: (label, envProp) => `Write to '${label}': await kinesis.send(new PutRecordsCommand({ StreamName: env.${envProp}, Records: [{ PartitionKey: '...', Data: Buffer.from('...') }] })) from '@aws-sdk/client-kinesis'.`,
    pyHint: (label, envProp) => `'${label}': kinesis.put_records(StreamName=env.${envProp}, Records=[{'PartitionKey': '...', 'Data': b'...'}])`,
  },
  docs: { summary: 'An ordered stream of records that several consumers can read.' },
  since: '0.2',
});

const COMPRESSION: Record<string, string> = { none: 'UNCOMPRESSED', gzip: 'GZIP', snappy: 'Snappy' };

const firehose = defineKind({
  kind: FIREHOSE,
  title: 'Firehose delivery stream',
  suffix: 'Delivery',
  stateful: false,
  cfnTypes: ['AWS::KinesisFirehose::DeliveryStream'],
  shapes: [{ resIcon: 'mxgraph.aws4.kinesis_data_firehose' }],
  settings: {
    bufferSeconds: { type: 'duration', min: 0, max: 900, default: 300, doc: 'Longest time records wait before they are written.' },
    bufferMB: { type: 'number', integer: true, min: 1, max: 128, default: 5, doc: 'Most data buffered before it is written, in MB.' },
    compression: { type: 'string', enum: ['none', 'gzip', 'snappy'], default: 'gzip', doc: 'Compression of the files written.' },
  },
  refSub: (r) => `\${${r.logicalId}}`,
  arnSub: (r) => (externalOf(r) !== undefined ? `arn:\${AWS::Partition}:firehose:\${AWS::Region}:\${AWS::AccountId}:deliverystream/${externalOf(r)}` : `\${${r.logicalId}.Arn}`),
  validate(r, ctx) {
    if (externalOf(r) !== undefined) return;
    const buckets = ctx.outgoing(r).filter((c) => ctx.resource(c.to).kind === BUCKET);
    const sources = ctx.incoming(r).filter((c) => ctx.resource(c.from).kind === STREAM);
    const direct = ctx.incoming(r).filter((c) => ctx.resource(c.from).kind === FUNCTION);
    if (buckets.length !== 1) {
      problem(ctx, 'AVZ350', buckets.length === 0 ? `Delivery stream '${r.label}' has nowhere to deliver to.` : `Delivery stream '${r.label}' has ${buckets.length} arrows to buckets, but it delivers to one.`, [r, ...buckets], 'Draw one arrow from the delivery stream to a bucket.');
    }
    if (sources.length > 1) problem(ctx, 'AVZ350', `Delivery stream '${r.label}' reads from ${sources.length} streams, but it can read from one.`, [r, ...sources]);
    if (sources.length > 0 && direct.length > 0) {
      problem(ctx, 'AVZ350', `Delivery stream '${r.label}' reads from a Kinesis stream, so functions can't also write to it directly.`, [r, ...direct], 'Point the function at the Kinesis stream instead.');
    }
  },
  emit: {
    sam(r, ctx) {
      if (externalOf(r) !== undefined) return;
      const s = r.settings;
      const toBucket = ctx.outgoing(r).filter((c) => ctx.resource(c.to).kind === BUCKET);
      const fromStream = ctx.incoming(r).filter((c) => ctx.resource(c.from).kind === STREAM);
      if (toBucket.length !== 1 || fromStream.length > 1) return; // Reported by validate.
      const role = `${r.logicalId}Role`;
      const roleArn = { 'Fn::GetAtt': [role, 'Arn'] };
      // The role can read that stream and write to that bucket, and nothing else.
      emitServiceRole(ctx, r.id, role, 'firehose.amazonaws.com', grantsOf(r, ctx).map((g) => statementOf(g, ctx)), { externalId: true });
      const delivery = toBucket[0];
      const prefix = typeof delivery.options['prefix'] === 'string' ? delivery.options['prefix'] : undefined;
      const destination: Record<string, unknown> = {
        BucketARN: ctx.arn(ctx.resource(delivery.to)),
        RoleARN: roleArn,
        BufferingHints: { IntervalInSeconds: s['bufferSeconds'], SizeInMBs: s['bufferMB'] },
        CompressionFormat: COMPRESSION[String(s['compression'])] ?? 'GZIP',
      };
      if (prefix !== undefined) destination['Prefix'] = prefix;
      const props: Record<string, unknown> = { DeliveryStreamType: fromStream.length === 1 ? 'KinesisStreamAsSource' : 'DirectPut', ExtendedS3DestinationConfiguration: destination };
      if (fromStream.length === 1) props['KinesisStreamSourceConfiguration'] = { KinesisStreamARN: ctx.arn(ctx.resource(fromStream[0].from)), RoleARN: roleArn };
      else props['DeliveryStreamEncryptionConfigurationInput'] = { KeyType: 'AWS_OWNED_CMK' };
      const tags = tagsOf(r);
      if (tags) props['Tags'] = tags;
      ctx.t.resource(r.id, r.logicalId, { Type: 'AWS::KinesisFirehose::DeliveryStream', Properties: props });
    },
  },
  sdk: {
    env: 'DeliveryStreamName',
    client: 'firehose',
    imports: ["import { FirehoseClient } from '@aws-sdk/client-firehose';"],
    declaration: 'export const firehose = new FirehoseClient({});',
    packages: ['@aws-sdk/client-firehose'],
    pyClient: "firehose = boto3.client('firehose')",
    hint: (label, envProp) => `Write to '${label}': await firehose.send(new PutRecordBatchCommand({ DeliveryStreamName: env.${envProp}, Records: [{ Data: Buffer.from('...') }] })) from '@aws-sdk/client-firehose'.`,
    pyHint: (label, envProp) => `'${label}': firehose.put_record_batch(DeliveryStreamName=env.${envProp}, Records=[{'Data': b'...'}])`,
  },
  docs: { summary: 'Collects records and writes them to a bucket in batches.' },
  since: '0.2',
});

/** What Firehose and Pipes need to read a stream. All of these take the stream as their resource. */
export const KINESIS_READ = ['kinesis:DescribeStream', 'kinesis:DescribeStreamSummary', 'kinesis:GetRecords', 'kinesis:GetShardIterator', 'kinesis:ListShards'];

const KINESIS_SAMPLE = {
  Records: [
    {
      kinesis: { kinesisSchemaVersion: '1.0', partitionKey: 'key', sequenceNumber: '49590338271490256608559692538361571095921575989136588898', data: 'eyJoZWxsbyI6IndvcmxkIn0=', approximateArrivalTimestamp: 1545084650.987 },
      eventSource: 'aws:kinesis',
      eventVersion: '1.0',
      eventID: 'shardId-000000000006:49590338271490256608559692538361571095921575989136588898',
      eventName: 'aws:kinesis:record',
      invokeIdentityArn: 'arn:aws:iam::123456789012:role/example',
      awsRegion: 'us-east-1',
      eventSourceARN: 'arn:aws:kinesis:us-east-1:123456789012:stream/example',
    },
  ],
};

const rules: ConnectionRule[] = [
  defineConnection({
    from: FUNCTION, to: STREAM, intent: 'write', options: {}, since: '0.2',
    verbs: { write: { intent: 'write', doc: 'Put records.' }, put: { intent: 'write', doc: 'Put records.' } },
    defaultDoc: 'Write', creates: '`kinesis:PutRecord`, `kinesis:PutRecords`, stream name variable',
    resolve: (c, ctx) => grant(c, ctx.resource(c.from), ctx.resource(c.to), ['kinesis:PutRecord', 'kinesis:PutRecords'], [ctx.arnSub(ctx.resource(c.to))]),
    emit: { sam: (c, ctx) => setEnv(ctx, ctx.resource(c.from), `${ctx.resource(c.to).logicalId}StreamName`, ctx.ref(ctx.resource(c.to))) },
  }),
  defineConnection({
    from: STREAM, to: FUNCTION, intent: 'stream', since: '0.2',
    verbs: { stream: { intent: 'stream', doc: 'Receive records.' }, consume: { intent: 'stream', doc: 'Receive records.' } },
    options: {
      batch: { type: 'number', integer: true, min: 1, max: 10000, default: 100, doc: 'Records per invocation.' },
      window: { type: 'duration', min: 0, max: 300, doc: 'Longest wait to fill a batch.' },
      start: { type: 'string', enum: ['LATEST', 'TRIM_HORIZON'], default: 'LATEST', doc: 'Where to start reading: new records only, or everything the stream still holds.' },
      partial: { type: 'boolean', doc: 'The function reports which records failed.' },
      retries: { type: 'number', integer: true, min: 0, max: 10000, doc: 'Attempts before a batch is given up.' },
      parallel: { type: 'number', integer: true, min: 1, max: 10, doc: 'Batches processed at once from each shard.' },
      dlq: { type: 'string', doc: 'Name of a queue that receives details of failed batches.' },
    },
    defaultDoc: 'Batch of 100, new records only', creates: 'Trigger',
    resolve(c, ctx) {
      // Lambda writes details of failed batches with the function's own role, and checks that it may when the trigger is created.
      const dlq = namedQueue(ctx, c, c.options['dlq']);
      if (dlq) grant(c, ctx.resource(c.to), dlq, ['sqs:SendMessage'], [ctx.arnSub(dlq)]);
    },
    emit: {
      sam(c, ctx) {
        const s = ctx.resource(c.from);
        const props: Record<string, unknown> = { Stream: ctx.arn(s), BatchSize: c.options['batch'], StartingPosition: c.options['start'], BisectBatchOnFunctionError: true };
        if (typeof c.options['window'] === 'number') props['MaximumBatchingWindowInSeconds'] = c.options['window'];
        if (typeof c.options['retries'] === 'number') props['MaximumRetryAttempts'] = c.options['retries'];
        if (typeof c.options['parallel'] === 'number') props['ParallelizationFactor'] = c.options['parallel'];
        if (c.options['partial'] === true) props['FunctionResponseTypes'] = ['ReportBatchItemFailures'];
        const dlq = typeof c.options['dlq'] === 'string' ? ctx.byName(c.options['dlq'], QUEUE) : undefined;
        if (dlq) props['DestinationConfig'] = { OnFailure: { Destination: ctx.arn(dlq) } };
        setEvent(ctx, ctx.resource(c.to), eventKey(ctx, c, `${s.logicalId}Stream`), { Type: 'Kinesis', Properties: props });
      },
    },
    trigger: (c, ctx) =>
      c.options['partial'] === true
        ? { type: 'KinesisStreamEvent', result: 'KinesisStreamBatchResponse', imports: ['KinesisStreamEvent', 'KinesisStreamBatchResponse'], sample: KINESIS_SAMPLE, what: `records from '${ctx.resource(c.from).label}'`, ret: '{ batchItemFailures: [] }', pyReturn: "{'batchItemFailures': []}" }
        : { type: 'KinesisStreamEvent', imports: ['KinesisStreamEvent'], sample: KINESIS_SAMPLE, what: `records from '${ctx.resource(c.from).label}'` },
  }),
  defineConnection({
    from: STREAM, to: FIREHOSE, intent: 'deliver', options: {}, since: '0.2',
    defaultDoc: 'All records', creates: 'Source of the delivery stream; its role may read that stream only',
    resolve: (c, ctx) => grant(c, ctx.resource(c.to), ctx.resource(c.from), KINESIS_READ, [ctx.arnSub(ctx.resource(c.from))]),
  }),
  defineConnection({
    from: FIREHOSE, to: BUCKET, intent: 'deliver', since: '0.2',
    options: { prefix: { type: 'string', doc: 'Folder the files are written under.', example: 'events/' } },
    defaultDoc: 'Batches of 5 MB or 5 minutes, gzip', creates: 'Delivery stream; its role may write to that bucket only',
    resolve(c, ctx) {
      const f = ctx.resource(c.from);
      const b = ctx.resource(c.to);
      const prefix = typeof c.options['prefix'] === 'string' ? c.options['prefix'] : '';
      // The set Firehose documents for an S3 destination, split by what each action applies to.
      grant(c, f, b, ['s3:GetBucketLocation', 's3:ListBucket', 's3:ListBucketMultipartUploads'], [ctx.arnSub(b)]);
      grant(c, f, b, ['s3:AbortMultipartUpload', 's3:GetObject', 's3:PutObject'], [`${ctx.arnSub(b)}/${subText(prefix)}*`], prefix ? { scope: `${prefix}*` } : {});
    },
  }),
  defineConnection({
    from: FUNCTION, to: FIREHOSE, intent: 'write', options: {}, since: '0.2',
    verbs: { write: { intent: 'write', doc: 'Put records.' }, put: { intent: 'write', doc: 'Put records.' } },
    defaultDoc: 'Write', creates: '`firehose:PutRecord`, `firehose:PutRecordBatch`, delivery stream name variable',
    resolve: (c, ctx) => grant(c, ctx.resource(c.from), ctx.resource(c.to), ['firehose:PutRecord', 'firehose:PutRecordBatch'], [ctx.arnSub(ctx.resource(c.to))]),
    emit: { sam: (c, ctx) => setEnv(ctx, ctx.resource(c.from), `${ctx.resource(c.to).logicalId}DeliveryStreamName`, ctx.ref(ctx.resource(c.to))) },
  }),
];

/** Kinesis Data Streams and Data Firehose. */
export const kinesis: Plugin = { name: 'aws-kinesis', kinds: [stream, firehose], rules };
