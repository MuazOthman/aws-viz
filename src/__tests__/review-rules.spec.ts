import { normaliseConfig } from '../core/config.js';
import { defaultCatalog } from '../core/kinds/index.js';
import type { Diagnostic } from '../core/model.js';
import type { Plan } from '../core/plan.js';
import { review } from '../core/review/index.js';
import { readYaml } from '../core/yaml/cfn.js';
import { drawio, memoryProject, TestPage } from '../testing.js';


interface RunOptions {
  config?: unknown;
  /** Changes the template on disk after generating, as a hand edit would. */
  edit?: (template: any) => void;
  /** Changes the plan before the review, for cases a diagram cannot express. */
  mutate?: (plan: Plan) => void;
}

/** Plans a diagram and reviews it. With `edit`, the project is generated first and the template on disk is changed. */
function run(page: TestPage, options: RunOptions = {}): Diagnostic[] {
  const project = memoryProject({ 'app.drawio': drawio(page) }, options.config);
  let currentTemplate: unknown;
  if (options.edit) {
    project.generate();
    currentTemplate = readYaml(project.files['template.yaml']).value;
    options.edit(currentTemplate);
  }
  const p = project.plan();
  options.mutate?.(p);
  return review({ model: p.model, config: normaliseConfig(options.config), catalog: defaultCatalog(), template: p.template, currentTemplate });
}

const codes = (items: Diagnostic[]): string[] => [...new Set(items.map((d) => d.code))].sort();
const only = (items: Diagnostic[], code: string): Diagnostic[] => items.filter((d) => d.code === code);

const fn = (id: string, label: string, props?: Record<string, string>) => ({ id, type: 'function', label, ...(props ? { props } : {}) });

describe('security', () => {
  test('AVZ501: a grant on every queue of the account is reported, the objects of one bucket are not', () => {
    const wide = run({
      shapes: [fn('f', 'Send'), { id: 'q', type: 'queue', label: 'Any Queue', props: { external: 'arn:aws:sqs:eu-west-1:111122223333:*' } }],
      edges: [{ from: 'f', to: 'q' }],
    });
    expect(only(wide, 'AVZ501')).toHaveLength(1);
    expect(only(wide, 'AVZ501')[0].message).toContain("'Send'");
    expect(only(wide, 'AVZ501')[0].message).toContain('arn:aws:sqs:eu-west-1:111122223333:*');

    const narrow = run({ shapes: [fn('f', 'Save'), { id: 'b', type: 'bucket', label: 'Files' }, { id: 't', type: 'table', label: 'Items' }], edges: [{ from: 'f', to: 'b' }, { from: 'f', to: 't', label: 'read' }] });
    expect(only(narrow, 'AVZ501')).toEqual([]);
  });

  test('AVZ501: every action of a service is reported', () => {
    const out = run(
      { shapes: [fn('f', 'Save'), { id: 't', type: 'table', label: 'Items' }], edges: [{ from: 'f', to: 't', label: 'read' }] },
      { mutate: (p) => (p.model.connections[0].grants[0].actions = ['dynamodb:*']) },
    );
    expect(only(out, 'AVZ501')[0].message).toContain('every action of dynamodb');
  });

  test('AVZ502: public=true is reported with a fix, public=false is not', () => {
    const open = only(run({ shapes: [{ id: 'b', type: 'bucket', label: 'Site', props: { public: 'true' } }] }), 'AVZ502');
    expect(open).toHaveLength(1);
    expect(open[0].fix?.edits[0]).toMatchObject({ op: 'setProperty', key: 'public', value: 'false' });
    expect(only(run({ shapes: [{ id: 'b', type: 'bucket', label: 'Site', props: { public: 'false' } }] }), 'AVZ502')).toEqual([]);
  });

  const api = { shapes: [{ id: 'e', type: 'endpoint', label: 'GET /items' }, fn('f', 'Get Items')], edges: [{ from: 'e', to: 'f' }] };

  test('AVZ503: a route without an authoriser is a note; an authoriser in the template or an ignore accepts it', () => {
    const open = only(run(api), 'AVZ503');
    expect(open).toHaveLength(1);
    expect(open[0].severity).toBe('info');
    expect(only(run(api, { edit: (t) => (t.Resources.HttpApiResource.Properties.Auth = { DefaultAuthorizer: 'Jwt' }) }), 'AVZ503')).toEqual([]);
    const accepted = { ...api, shapes: [{ id: 'e', type: 'endpoint', label: 'GET /items', props: { 'aws-viz.ignore': 'AVZ503: public catalogue' } }, fn('f', 'Get Items')] };
    expect(only(run(accepted), 'AVZ503')).toEqual([]);
  });

  test('AVZ504: every origin is reported for an HTTP API and for browser uploads, unless CORS is off or the default was changed', () => {
    expect(only(run(api), 'AVZ504')).toHaveLength(1);
    expect(only(run(api, { config: { cors: false } }), 'AVZ504')).toEqual([]);
    expect(only(run(api, { edit: (t) => (t.Parameters.AllowedDomain.Default = 'https://example.com') }), 'AVZ504')).toEqual([]);
    const upload = { shapes: [{ id: 'c', type: 'client', label: 'Browser' }, { id: 'b', type: 'bucket', label: 'Uploads' }], edges: [{ from: 'c', to: 'b' }] };
    expect(only(run(upload), 'AVZ504')[0].message).toContain("Bucket 'Uploads'");
    expect(only(run({ shapes: [{ id: 'b', type: 'bucket', label: 'Uploads' }] }), 'AVZ504')).toEqual([]);
  });

  test('AVZ505: a topic without a key and a table without SSESpecification are reported; generated tables, buckets and queues are not', () => {
    const topic = { shapes: [fn('f', 'Announce'), { id: 't', type: 'topic', label: 'News' }], edges: [{ from: 'f', to: 't' }] };
    expect(only(run(topic), 'AVZ505')[0].message).toContain("Topic 'News'");
    expect(only(run(topic, { edit: (t) => (t.Resources.News.Properties = { KmsMasterKeyId: 'alias/aws/sns' }) }), 'AVZ505')).toEqual([]);
    const stores = { shapes: [{ id: 't', type: 'table', label: 'Items' }, { id: 'b', type: 'bucket', label: 'Files' }, { id: 'q', type: 'queue', label: 'Jobs' }] };
    expect(only(run(stores), 'AVZ505')).toEqual([]);
    const legacy = { legacy: { defaultTableProperties: { BillingMode: 'PAY_PER_REQUEST', AttributeDefinitions: [{ AttributeName: 'id', AttributeType: 'S' }], KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }] } } };
    expect(only(run(stores, { config: legacy }), 'AVZ505')[0].message).toContain("Table 'Items'");
  });

  test('AVZ506: a secret resolved into a variable is reported, the ARN of a secret is not', () => {
    const plain = run({ shapes: [fn('f', 'Connect', { 'env.DB_PASSWORD': '{{resolve:secretsmanager:prod/db:SecretString:password}}' })] });
    expect(only(plain, 'AVZ506')).toHaveLength(1);
    expect(only(plain, 'AVZ506')[0].message).toContain("'DB_PASSWORD'");
    expect(only(run({ shapes: [fn('f', 'Connect', { 'env.DB_SECRET_ARN': 'arn:aws:secretsmanager:eu-west-1:111122223333:secret:prod/db', 'env.LOG_LEVEL': 'debug' })] }), 'AVZ506')).toEqual([]);
  });

  test('AVZ506: a secret in the defaults of the config is reported once, not once per function', () => {
    const out = only(run({ shapes: [fn('a', 'One'), fn('b', 'Two')] }, { config: { defaults: { 'aws.lambda.function': { env: { API_TOKEN: 'abc123def' } } } } }), 'AVZ506');
    expect(out).toHaveLength(1);
    expect(out[0].shapes).toEqual([]);
  });

  const socket = { shapes: [{ id: 'e', type: 'endpoint', label: 'Chat' }, fn('f', 'On Connect')], edges: [{ from: 'e', to: 'f', label: '$connect' }] };

  test('AVZ508: a permission without SourceArn is reported; the ones aws-viz writes are not', () => {
    expect(only(run(socket), 'AVZ508')).toEqual([]);
    const out = only(run(socket, { edit: (t) => (t.Resources.Extra = { Type: 'AWS::Lambda::Permission', Properties: { Action: 'lambda:InvokeFunction', FunctionName: { Ref: 'OnConnect' }, Principal: 's3.amazonaws.com' } }) }), 'AVZ508');
    expect(out).toHaveLength(1);
    expect(out[0].message).toContain('Extra');
    expect(out[0].message).toContain("'On Connect'");
  });

  const reader = { shapes: [fn('f', 'Get Items'), { id: 't', type: 'table', label: 'Items' }], edges: [{ from: 'f', to: 't', label: 'read' }] };

  test('AVZ510: a policy added by hand is reported; the generated template is not', () => {
    expect(only(run(reader, { edit: () => undefined }), 'AVZ510')).toEqual([]);
    const statement = only(run(reader, { edit: (t) => t.Resources.GetItems.Properties.Policies.push({ Statement: [{ Effect: 'Allow', Action: ['s3:GetObject'], Resource: '*' }] }) }), 'AVZ510');
    expect(statement).toHaveLength(1);
    expect(statement[0].message).toContain('s3:GetObject');
    const managed = only(run(reader, { edit: (t) => t.Resources.GetItems.Properties.Policies.push('AmazonS3FullAccess') }), 'AVZ510');
    expect(managed[0].message).toContain('the managed policy AmazonS3FullAccess');
    const more = only(run(reader, { edit: (t) => t.Resources.GetItems.Properties.Policies[0].Statement[0].Action.push('dynamodb:DeleteItem') }), 'AVZ510');
    expect(more[0].message).toContain('dynamodb:DeleteItem');
    expect(more[0].message).not.toContain('dynamodb:GetItem');
    // A Deny takes access away, so it is not reported.
    expect(only(run(reader, { edit: (t) => t.Resources.GetItems.Properties.Policies.push({ Statement: [{ Effect: 'Deny', Action: ['dynamodb:Scan'], Resource: '*' }] }) }), 'AVZ510')).toEqual([]);
  });
});

describe('reliability', () => {
  const one = { shapes: [fn('f', 'Work')] };

  test('AVZ511: a retired runtime edited into the template is reported; a retired runtime on the shape stays with AVZ210', () => {
    expect(only(run(one, { edit: () => undefined }), 'AVZ511')).toEqual([]);
    const globals = only(run(one, { edit: (t) => (t.Globals.Function.Runtime = 'nodejs16.x') }), 'AVZ511');
    expect(globals).toHaveLength(1);
    expect(globals[0].message).toBe("The template's Globals set the runtime nodejs16.x, which Lambda stopped supporting on 2024-06-12. From 2027-07-29, new functions can't be created on it. Functions that use it: 'Work'.");
    const own = only(run(one, { edit: (t) => (t.Resources.Work.Properties.Runtime = 'python3.9') }), 'AVZ511');
    expect(own[0].message).toBe("'Work' has the runtime python3.9 in the template, which Lambda stopped supporting on 2025-12-15. From 2027-07-29, new functions can't be created on it. The diagram says nodejs26.x.");
    expect(only(run({ shapes: [fn('f', 'Work', { runtime: 'nodejs18.x' })] }, { edit: () => undefined }), 'AVZ511')).toEqual([]);
  });

  test('AVZ512: topic, bus and bucket triggers without a dead-letter queue are reported; a queue trigger and a rule with dlq are not', () => {
    const topic = run({ shapes: [{ id: 't', type: 'topic', label: 'News' }, fn('f', 'Read News')], edges: [{ from: 't', to: 'f' }] });
    expect(only(topic, 'AVZ512')).toHaveLength(1);
    const bucket = run({ shapes: [{ id: 'b', type: 'bucket', label: 'Files' }, fn('f', 'On File')], edges: [{ from: 'b', to: 'f' }] });
    expect(only(bucket, 'AVZ512')).toHaveLength(1);
    const bus = { shapes: [{ id: 'b', type: 'bus', label: 'Orders Bus' }, fn('f', 'On Order'), { id: 'q', type: 'queue', label: 'Dead' }] };
    expect(only(run({ ...bus, edges: [{ from: 'b', to: 'f', label: 'source=orders' }] }), 'AVZ512')).toHaveLength(1);
    expect(only(run({ ...bus, edges: [{ from: 'b', to: 'f', label: 'source=orders; dlq=Dead' }] }), 'AVZ512')).toEqual([]);
    const queue = run({ shapes: [{ id: 'q', type: 'queue', label: 'Jobs' }, fn('f', 'Do Job')], edges: [{ from: 'q', to: 'f' }] });
    expect(only(queue, 'AVZ512')).toEqual([]);
    // A dead-letter queue added to the function by hand counts.
    const edited = run({ shapes: [{ id: 't', type: 'topic', label: 'News' }, fn('f', 'Read News')], edges: [{ from: 't', to: 'f' }] }, { edit: (t) => (t.Resources.ReadNews.Properties.DeadLetterQueue = { Type: 'SQS', TargetArn: 'arn:aws:sqs:eu-west-1:111122223333:dead' }) });
    expect(only(edited, 'AVZ512')).toEqual([]);
  });

  test('AVZ513: a chosen visibility timeout under six times the function timeout is reported; AVZ313 keeps the case it already covers', () => {
    const page = (visibility?: string) => ({
      shapes: [{ id: 'q', type: 'queue', label: 'Jobs', ...(visibility ? { props: { visibility } } : {}) }, fn('f', 'Do Job', { timeout: '30' })],
      edges: [{ from: 'q', to: 'f' }],
    });
    const short = only(run(page('60')), 'AVZ513');
    expect(short).toHaveLength(1);
    expect(short[0].fix?.edits[0]).toMatchObject({ op: 'setProperty', key: 'visibility', value: '180' });
    expect(only(run(page('180')), 'AVZ513')).toEqual([]);
    expect(only(run(page()), 'AVZ513')).toEqual([]);
    expect(only(run(page('20')), 'AVZ513')).toEqual([]);
  });

  test('AVZ514: a function behind an API with a timeout over 30 seconds is reported', () => {
    const page = (timeout?: string) => ({ shapes: [{ id: 'e', type: 'endpoint', label: 'POST /report' }, fn('f', 'Make Report', timeout ? { timeout } : undefined)], edges: [{ from: 'e', to: 'f' }] });
    const slow = only(run(page('60')), 'AVZ514');
    expect(slow).toHaveLength(1);
    expect(slow[0].fix?.edits[0]).toMatchObject({ key: 'timeout', value: '29' });
    expect(only(run(page()), 'AVZ514')).toEqual([]);
    expect(only(run(page('30')), 'AVZ514')).toEqual([]);
  });

  test('AVZ515: three functions in a row and a loop are reported, two functions are not', () => {
    const shapes = [fn('a', 'First'), fn('b', 'Second'), fn('c', 'Third')];
    const chain = only(run({ shapes, edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }] }), 'AVZ515');
    expect(chain).toHaveLength(1);
    expect(chain[0].message).toContain("'First' → 'Second' → 'Third'");
    expect(only(run({ shapes, edges: [{ from: 'a', to: 'b' }] }), 'AVZ515')).toEqual([]);
    const loop = only(run({ shapes, edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'a' }] }), 'AVZ515');
    expect(loop).toHaveLength(1);
    expect(loop[0].message).toContain('loop');
  });

  test('AVZ516: a loop through a queue and a topic is reported; a pipeline and the direct bucket case are not', () => {
    const shapes = [fn('a', 'Split'), { id: 'q', type: 'queue', label: 'Parts' }, fn('b', 'Join'), { id: 't', type: 'topic', label: 'Done' }];
    const line = [{ from: 'a', to: 'q' }, { from: 'q', to: 'b' }, { from: 'b', to: 't' }];
    const loop = only(run({ shapes, edges: [...line, { from: 't', to: 'a' }] }), 'AVZ516');
    expect(loop).toHaveLength(1);
    expect(loop[0].message).toContain("'Join' can trigger itself: 'Join' → 'Done' → 'Split' → 'Parts' → 'Join'");
    expect(only(run({ shapes, edges: line }), 'AVZ516')).toEqual([]);

    const direct = run({ shapes: [fn('f', 'Resize'), { id: 'b', type: 'bucket', label: 'Images' }], edges: [{ from: 'b', to: 'f' }, { from: 'f', to: 'b', label: 'write' }] });
    expect(only(direct, 'AVZ516')).toEqual([]);
  });

  test('AVZ516: a function that writes to the table whose stream it reads is reported; reading it is not', () => {
    const page = (access: string) => ({ shapes: [fn('f', 'Project'), { id: 't', type: 'table', label: 'Items' }], edges: [{ from: 't', to: 'f' }, { from: 'f', to: 't', label: access }] });
    expect(only(run(page('write')), 'AVZ516')).toHaveLength(1);
    expect(only(run(page('read')), 'AVZ516')).toEqual([]);
  });

  const stream = (label?: string) => ({ shapes: [{ id: 't', type: 'table', label: 'Items' }, fn('f', 'On Change'), { id: 'q', type: 'queue', label: 'Dead' }], edges: [{ from: 't', to: 'f', ...(label ? { label } : {}) }] });

  test('AVZ517: a stream consumer without dlq is reported', () => {
    expect(only(run(stream()), 'AVZ517')).toHaveLength(1);
    expect(only(run(stream('dlq=Dead')), 'AVZ517')).toEqual([]);
  });

  test('AVZ518: a batch consumer without partial=true gets a note with a fix on the arrow', () => {
    const out = only(run(stream()), 'AVZ518');
    expect(out).toHaveLength(1);
    expect(out[0].severity).toBe('info');
    expect(out[0].fix?.edits[0]).toMatchObject({ op: 'setProperty', key: 'partial', value: 'true', shape: { cellId: 'e1' } });
    expect(only(run(stream('partial=true')), 'AVZ518')).toEqual([]);
    const queue = (label?: string) => ({ shapes: [{ id: 'q', type: 'queue', label: 'Jobs' }, fn('f', 'Do Job')], edges: [{ from: 'q', to: 'f', ...(label ? { label } : {}) }] });
    expect(only(run(queue()), 'AVZ518')).toHaveLength(1);
    expect(only(run(queue('partial=true')), 'AVZ518')).toEqual([]);
  });

  test('AVZ519: a table without point-in-time recovery is reported with a fix', () => {
    const out = only(run({ shapes: [{ id: 't', type: 'table', label: 'Items' }] }), 'AVZ519');
    expect(out).toHaveLength(1);
    expect(out[0].message).toBe("Table 'Items' has no point-in-time recovery.");
    expect(out[0].fix?.edits).toEqual([expect.objectContaining({ op: 'setProperty', key: 'pitr', value: 'true' })]);
    expect(only(run({ shapes: [{ id: 't', type: 'table', label: 'Items', props: { pitr: 'true' } }] }), 'AVZ519')).toEqual([]);
  });

  test('AVZ520: a queue has no DeletionPolicy and is noted; tables and buckets are retained', () => {
    const out = only(run({ shapes: [{ id: 'q', type: 'queue', label: 'Jobs', props: { dlq: 'true' } }, { id: 't', type: 'table', label: 'Items' }, { id: 'b', type: 'bucket', label: 'Files' }] }), 'AVZ520');
    expect(out).toHaveLength(1);
    expect(out[0].severity).toBe('info');
    expect(out[0].message).toContain('Jobs, JobsDLQ have no DeletionPolicy');
    const kept = run({ shapes: [{ id: 'q', type: 'queue', label: 'Jobs' }] }, { edit: (t) => (t.Resources.Jobs.DeletionPolicy = 'Retain') });
    expect(only(kept, 'AVZ520')).toEqual([]);
  });

  test('AVZ521: mixing FIFO and standard is reported', () => {
    const pair = (topicFifo: boolean, queueFifo: boolean) => ({
      shapes: [{ id: 't', type: 'topic', label: 'News', ...(topicFifo ? { props: { fifo: 'true' } } : {}) }, { id: 'q', type: 'queue', label: 'Inbox', ...(queueFifo ? { props: { fifo: 'true' } } : {}) }],
      edges: [{ from: 't', to: 'q' }],
    });
    const toFifo = only(run(pair(false, true)), 'AVZ521');
    expect(toFifo).toHaveLength(1);
    expect(toFifo[0].message).toContain("can't deliver");
    expect(only(run(pair(true, false)), 'AVZ521')[0].fix?.edits[0]).toMatchObject({ key: 'fifo', value: 'true', shape: { cellId: 'q' } });
    expect(only(run(pair(true, true)), 'AVZ521')).toEqual([]);
    expect(only(run(pair(false, false)), 'AVZ521')).toEqual([]);
    const direct = run({ shapes: [{ id: 't', type: 'topic', label: 'News', props: { fifo: 'true' } }, fn('f', 'Read')], edges: [{ from: 't', to: 'f' }] });
    expect(only(direct, 'AVZ521')[0].message).toContain('FIFO topics deliver to queues only');
    const dlq = run({ shapes: [{ id: 'q', type: 'queue', label: 'Jobs', props: { fifo: 'true', dlq: 'Dead' } }, { id: 'd', type: 'queue', label: 'Dead' }] });
    expect(only(dlq, 'AVZ521')[0].message).toContain('same type');
  });
});

describe('cost and performance', () => {
  test('AVZ531: functions without a log group that expires are noted together; a log group in the template stops it', () => {
    const page = { shapes: [fn('a', 'One'), fn('b', 'Two')] };
    const out = only(run(page), 'AVZ531');
    expect(out).toHaveLength(1);
    expect(out[0].severity).toBe('info');
    expect(out[0].message).toContain("2 functions are kept forever: 'One' and 'Two'");
    const withGroups = run(page, {
      edit: (t) => {
        t.Resources.OneLogs = { Type: 'AWS::Logs::LogGroup', Properties: { LogGroupName: { 'Fn::Sub': '/aws/lambda/${One}' }, RetentionInDays: 30 } };
        t.Resources.TwoLogs = { Type: 'AWS::Logs::LogGroup', Properties: { LogGroupName: { 'Fn::Sub': '/aws/lambda/${Two}' }, RetentionInDays: 30 } };
      },
    });
    expect(only(withGroups, 'AVZ531')).toEqual([]);
    // Ignoring it on one function leaves the other in the finding.
    const partly = only(run({ shapes: [fn('a', 'One', { 'aws-viz.ignore': 'AVZ531: debug function' }), fn('b', 'Two')] }), 'AVZ531');
    expect(partly[0].message).toBe("The logs of 'Two' are kept forever.");
  });

  test('AVZ532: a Node.js function without an architecture gets a note with a fix', () => {
    const out = only(run({ shapes: [fn('f', 'Work')] }), 'AVZ532');
    expect(out).toHaveLength(1);
    expect(out[0].fix?.edits[0]).toMatchObject({ op: 'setProperty', key: 'architecture', value: 'arm64' });
    expect(only(run({ shapes: [fn('f', 'Work', { architecture: 'arm64' })] }), 'AVZ532')).toEqual([]);
    expect(only(run({ shapes: [fn('f', 'Work', { architecture: 'x86_64' })] }), 'AVZ532')).toEqual([]);
    expect(only(run({ shapes: [fn('f', 'Work', { runtime: 'java21' })] }), 'AVZ532')).toEqual([]);
  });

  test('AVZ534: versioning without a lifecycle rule is reported', () => {
    expect(only(run({ shapes: [{ id: 'b', type: 'bucket', label: 'Files', props: { versioning: 'true' } }] }), 'AVZ534')).toHaveLength(1);
    expect(only(run({ shapes: [{ id: 'b', type: 'bucket', label: 'Files', props: { versioning: 'true', expireAfter: '90d' } }] }), 'AVZ534')).toEqual([]);
    expect(only(run({ shapes: [{ id: 'b', type: 'bucket', label: 'Files' }] }), 'AVZ534')).toEqual([]);
  });

  test('AVZ535: provisioned capacity is reported with a fix; on-demand is not', () => {
    const out = only(run({ shapes: [{ id: 't', type: 'table', label: 'Items', props: { billing: 'provisioned', readCapacity: '10' } }] }), 'AVZ535');
    expect(out).toHaveLength(1);
    expect(out[0].message).toContain('10 read, 5 write');
    expect(out[0].fix?.edits[0]).toMatchObject({ key: 'billing', value: 'on-demand' });
    expect(only(run({ shapes: [{ id: 't', type: 'table', label: 'Items' }] }), 'AVZ535')).toEqual([]);
  });
});

describe('clarity', () => {
  test('AVZ541: a shape without arrows is reported; a connected one and a dead-letter queue are not', () => {
    const out = only(run({ shapes: [{ id: 't', type: 'table', label: 'Forgotten' }] }), 'AVZ541');
    expect(out).toHaveLength(1);
    expect(out[0].message).toBe("DynamoDB table 'Forgotten' isn't connected to anything.");
    const used = run({
      shapes: [{ id: 'q', type: 'queue', label: 'Jobs', props: { dlq: 'Dead' } }, { id: 'd', type: 'queue', label: 'Dead' }, fn('f', 'Do Job'), { id: 's', type: 'schedule', label: 'Nightly', props: { expression: 'rate(1 day)' } }, fn('g', 'Start')],
      edges: [{ from: 'q', to: 'f' }, { from: 's', to: 'g' }, { from: 'g', to: 'q' }],
    });
    expect(only(used, 'AVZ541')).toEqual([]);
  });

  test('AVZ542: a queue nothing reads is reported', () => {
    const shapes = [{ id: 's', type: 'schedule', label: 'Nightly', props: { expression: 'rate(1 day)' } }, fn('f', 'Start'), { id: 'q', type: 'queue', label: 'Jobs' }, fn('g', 'Do Job')];
    const edges = [{ from: 's', to: 'f' }, { from: 'f', to: 'q' }];
    const out = only(run({ shapes: shapes.slice(0, 3), edges }), 'AVZ542');
    expect(out).toHaveLength(1);
    expect(out[0].message).toBe("Nothing consumes the queue 'Jobs', which 'Start' sends to.");
    expect(only(run({ shapes, edges: [...edges, { from: 'q', to: 'g' }] }), 'AVZ542')).toEqual([]);
  });

  test('AVZ543: a function with nothing pointing at it is reported', () => {
    const shapes = [fn('f', 'Save'), { id: 't', type: 'table', label: 'Items' }, { id: 's', type: 'schedule', label: 'Nightly', props: { expression: 'rate(1 day)' } }];
    expect(only(run({ shapes, edges: [{ from: 'f', to: 't' }] }), 'AVZ543')).toHaveLength(1);
    expect(only(run({ shapes, edges: [{ from: 'f', to: 't' }, { from: 's', to: 'f' }] }), 'AVZ543')).toEqual([]);
    // No arrows at all is AVZ541, not both.
    expect(codes(run({ shapes: [fn('f', 'Save')] }))).toEqual(expect.not.arrayContaining(['AVZ543']));
  });

  test('AVZ544: a function connected to more than six resources gets a note', () => {
    const page = (n: number) => ({
      shapes: [fn('f', 'Do Everything'), ...Array.from({ length: n }, (_, i) => ({ id: `t${i}`, type: 'table', label: `Table ${i}` }))],
      edges: Array.from({ length: n }, (_, i) => ({ from: 'f', to: `t${i}`, label: 'read' })),
    });
    const out = only(run(page(7)), 'AVZ544');
    expect(out).toHaveLength(1);
    expect(out[0].severity).toBe('info');
    expect(out[0].message).toContain('7 resources');
    expect(only(run(page(6)), 'AVZ544')).toEqual([]);
  });
});
