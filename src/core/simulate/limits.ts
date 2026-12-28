/**
 * Every number the simulation uses, in one table, so it can be audited in one place.
 *
 * These are AWS's documented defaults as known when this file was written. They were NOT read from
 * anybody's account, most can be raised with a quota request, and those marked `varies` differ
 * between regions (the value here is the lowest documented one, to stay on the safe side).
 * `source` names the AWS documentation page to check a value against.
 */
export interface DocumentedLimit {
  value: number;
  unit: string;
  what: string;
  /** The AWS documentation page the value comes from. */
  source: string;
  /** True when the value differs between regions or accounts; `value` is then a conservative figure. */
  varies: boolean;
  /** True when AWS lets you raise it (a quota request or a setting). */
  adjustable: boolean;
}

const LAMBDA_QUOTAS = 'AWS Lambda Developer Guide, "Lambda quotas" (docs.aws.amazon.com/lambda/latest/dg/gettingstarted-limits.html)';
const LAMBDA_ASYNC = 'AWS Lambda Developer Guide, "How Lambda handles errors and retries with asynchronous invocation" (docs.aws.amazon.com/lambda/latest/dg/invocation-async-error-handling.html)';
const LAMBDA_SCALING = 'AWS Lambda Developer Guide, "Lambda scaling behavior" (docs.aws.amazon.com/lambda/latest/dg/scaling-behavior.html)';
const LAMBDA_DDB = 'AWS Lambda Developer Guide, "Using Lambda with DynamoDB" (docs.aws.amazon.com/lambda/latest/dg/with-ddb.html)';
const APIGW_QUOTAS = 'Amazon API Gateway Developer Guide, "Amazon API Gateway quotas" (docs.aws.amazon.com/apigateway/latest/developerguide/limits.html)';
const SQS_QUOTAS = 'Amazon SQS Developer Guide, "Amazon SQS message quotas" and "FIFO queue quotas" (docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-quotas.html)';
const DDB_QUOTAS = 'Amazon DynamoDB Developer Guide, "Quotas in Amazon DynamoDB" (docs.aws.amazon.com/amazondynamodb/latest/developerguide/ServiceQuotas.html)';
const DDB_ONDEMAND = 'Amazon DynamoDB Developer Guide, "DynamoDB on-demand capacity mode" (docs.aws.amazon.com/amazondynamodb/latest/developerguide/on-demand-capacity-mode.html)';
const SNS_QUOTAS = 'AWS General Reference, "Amazon SNS endpoints and quotas" (docs.aws.amazon.com/general/latest/gr/sns.html)';
const SNS_RETRIES = 'Amazon SNS Developer Guide, "Amazon SNS message delivery retries" (docs.aws.amazon.com/sns/latest/dg/sns-message-delivery-retries.html)';
const EVENTBRIDGE_QUOTAS = 'Amazon EventBridge User Guide, "Amazon EventBridge quotas" (docs.aws.amazon.com/eventbridge/latest/userguide/eb-quota.html)';
const EVENTBRIDGE_RETRIES = 'Amazon EventBridge User Guide, "Retrying event delivery" / "Using dead-letter queues" (docs.aws.amazon.com/eventbridge/latest/userguide/eb-rule-dlq.html)';
const S3_PERFORMANCE = 'Amazon S3 User Guide, "Best practices design patterns: optimizing Amazon S3 performance" (docs.aws.amazon.com/AmazonS3/latest/userguide/optimizing-performance.html)';
const SDK_RETRY = 'AWS SDKs and Tools Reference Guide, "Retry behavior" (docs.aws.amazon.com/sdkref/latest/guide/feature-retry-behavior.html)';

export const LIMITS = {
  // ---- Lambda ----------------------------------------------------------------------------------
  lambdaAccountConcurrency: { value: 1000, unit: 'concurrent executions', what: 'Lambda: concurrent executions for all functions of an account in one region', source: LAMBDA_QUOTAS, varies: true, adjustable: true },
  lambdaScalingStep: { value: 1000, unit: 'concurrent executions per 10 seconds', what: 'Lambda: how fast one function can add concurrency during a burst', source: LAMBDA_SCALING, varies: false, adjustable: false },
  lambdaAsyncRetries: { value: 2, unit: 'retries', what: 'Lambda: retries of an asynchronous invocation when the function fails (3 attempts in all)', source: LAMBDA_ASYNC, varies: false, adjustable: true },
  lambdaAsyncMaxAge: { value: 21600, unit: 'seconds', what: 'Lambda: longest an asynchronous event is kept while waiting to be processed (6 hours)', source: LAMBDA_ASYNC, varies: false, adjustable: true },
  lambdaMaxTimeout: { value: 900, unit: 'seconds', what: 'Lambda: longest a function can run', source: LAMBDA_QUOTAS, varies: false, adjustable: false },
  dynamoStreamRetention: { value: 86400, unit: 'seconds', what: 'DynamoDB Streams: how long a record stays in the stream (24 hours). A stream trigger retries a failing batch until then unless a retry count is set', source: LAMBDA_DDB, varies: false, adjustable: false },
  // ---- API Gateway -----------------------------------------------------------------------------
  apiGatewayAccountRps: { value: 10000, unit: 'requests/second', what: 'API Gateway: requests per second for all APIs of an account in one region', source: APIGW_QUOTAS, varies: true, adjustable: true },
  apiGatewayBurst: { value: 5000, unit: 'requests', what: 'API Gateway: burst size of the account-level throttle', source: APIGW_QUOTAS, varies: true, adjustable: true },
  httpApiIntegrationTimeout: { value: 30, unit: 'seconds', what: 'API Gateway HTTP API: longest wait for the function before the caller gets 504', source: APIGW_QUOTAS, varies: false, adjustable: false },
  webSocketIntegrationTimeout: { value: 29, unit: 'seconds', what: 'API Gateway WebSocket (and REST) API: longest wait for the function', source: APIGW_QUOTAS, varies: false, adjustable: false },
  // ---- SQS -------------------------------------------------------------------------------------
  sqsFifoPerAction: { value: 300, unit: 'API calls/second', what: 'SQS FIFO queue: SendMessage, ReceiveMessage or DeleteMessage calls per second, each counted separately, without high-throughput mode', source: SQS_QUOTAS, varies: false, adjustable: true },
  sqsFifoBatched: { value: 3000, unit: 'messages/second', what: 'SQS FIFO queue: messages per second when every call carries a batch of 10', source: SQS_QUOTAS, varies: false, adjustable: true },
  sqsDefaultRetention: { value: 345600, unit: 'seconds', what: 'SQS: how long a message is kept when the queue sets no retention (4 days)', source: SQS_QUOTAS, varies: false, adjustable: true },
  sqsMaxRetention: { value: 1209600, unit: 'seconds', what: 'SQS: longest retention (14 days). aws-viz sets this on the dead-letter queue it creates for dlq=true', source: SQS_QUOTAS, varies: false, adjustable: false },
  sqsDefaultVisibility: { value: 30, unit: 'seconds', what: 'SQS: visibility timeout when the queue sets none; a failed message is delivered again after it', source: SQS_QUOTAS, varies: false, adjustable: true },
  // ---- DynamoDB --------------------------------------------------------------------------------
  dynamoOnDemandTableWrites: { value: 40000, unit: 'write request units/second', what: 'DynamoDB on-demand: default write throughput quota per table', source: DDB_QUOTAS, varies: true, adjustable: true },
  dynamoOnDemandTableReads: { value: 40000, unit: 'read request units/second', what: 'DynamoDB on-demand: default read throughput quota per table', source: DDB_QUOTAS, varies: true, adjustable: true },
  dynamoOnDemandNewTableWrites: { value: 4000, unit: 'writes/second', what: 'DynamoDB on-demand: what a new table serves at once; beyond that it can take double the previous peak, and more only after scaling', source: DDB_ONDEMAND, varies: false, adjustable: false },
  dynamoOnDemandNewTableReads: { value: 12000, unit: 'reads/second', what: 'DynamoDB on-demand: what a new table serves at once; beyond that it can take double the previous peak', source: DDB_ONDEMAND, varies: false, adjustable: false },
  awsVizProvisionedDefault: { value: 5, unit: 'capacity units', what: 'aws-viz: read and write capacity it writes for billing=provisioned when the shape sets none', source: 'aws-viz, src/core/kinds/aws/serverless.ts', varies: false, adjustable: true },
  // ---- SNS -------------------------------------------------------------------------------------
  snsPublishPerSecond: { value: 300, unit: 'messages/second', what: 'SNS standard topic: Publish calls per second. From 300 in the smallest regions to 30,000 in us-east-1; the lowest is used here', source: SNS_QUOTAS, varies: true, adjustable: true },
  snsFifoPublishPerSecond: { value: 300, unit: 'messages/second', what: 'SNS FIFO topic: messages per second per topic without high-throughput mode', source: SNS_QUOTAS, varies: false, adjustable: false },
  snsManagedRetries: { value: 100015, unit: 'delivery attempts', what: 'SNS: delivery attempts to SQS or Lambda when the service itself cannot be reached, spread over 23 days', source: SNS_RETRIES, varies: false, adjustable: false },
  snsManagedRetryDays: { value: 23, unit: 'days', what: 'SNS: how long delivery to SQS or Lambda is retried', source: SNS_RETRIES, varies: false, adjustable: false },
  // ---- EventBridge -----------------------------------------------------------------------------
  eventBridgePutEvents: { value: 600, unit: 'requests/second', what: 'EventBridge: PutEvents calls per second. From 600 in the smallest regions to 10,000 in the largest; the lowest is used here', source: EVENTBRIDGE_QUOTAS, varies: true, adjustable: true },
  eventBridgeInvocations: { value: 1100, unit: 'invocations/second', what: 'EventBridge: targets invoked per second. From 1,100 in the smallest regions to 18,750 in the largest; the lowest is used here', source: EVENTBRIDGE_QUOTAS, varies: true, adjustable: true },
  eventBridgeRetries: { value: 185, unit: 'retries', what: 'EventBridge: delivery retries when the target cannot be invoked', source: EVENTBRIDGE_RETRIES, varies: false, adjustable: true },
  eventBridgeMaxAge: { value: 86400, unit: 'seconds', what: 'EventBridge: how long delivery is retried (24 hours)', source: EVENTBRIDGE_RETRIES, varies: false, adjustable: true },
  // ---- S3 and the SDK --------------------------------------------------------------------------
  s3WritesPerPrefix: { value: 3500, unit: 'requests/second', what: 'S3: PUT, COPY, POST or DELETE requests per second for one prefix; S3 scales beyond this over time', source: S3_PERFORMANCE, varies: false, adjustable: false },
  sdkAttempts: { value: 3, unit: 'attempts', what: 'AWS SDK: attempts per call in the standard retry mode, for throttling and transient errors', source: SDK_RETRY, varies: false, adjustable: true },
} satisfies Record<string, DocumentedLimit>;

export type LimitKey = keyof typeof LIMITS;

/** Where a number in a report comes from. */
export type Origin = 'documented default' | 'from the diagram' | 'aws-viz default' | 'assumption';

export interface SourcedNumber {
  what: string;
  value: number;
  unit: string;
  origin: Origin;
  /** Key into `LIMITS`, when the number is a documented default. */
  limit?: LimitKey;
}

export const DISCLAIMER =
  "This models AWS's documented behaviour, worked out from the diagram alone. It does not run your code and reads nothing from your AWS account.";

export const LIMITS_NOTE =
  'Limits are documented defaults. They can usually be raised, some differ between regions, and none was read from your account.';
