/**
 * One test for each defect listed in section 2.2 of the implementation plan (D-01 to D-31).
 * The extension defects D-32 to D-35 are tested in the extension's repository.
 */
import * as fs from 'fs';
import * as path from 'path';
import { compressDrawio, drawio, memoryProject, TestPage } from '../testing.js';
import { readYaml } from '../core/yaml/cfn.js';
import { getAt } from '../core/util.js';
import type { Plan } from '../core/plan.js';

const generate = (page: TestPage | TestPage[], config?: unknown) => {
  const project = memoryProject({ 'app.drawio': drawio(page) }, config);
  const plan = project.generate();
  return { project, plan, template: () => readYaml(project.files['template.yaml']).value as Record<string, any> };
};
const codes = (p: Plan) => p.changeSet.diagnostics.map((d) => d.code);
const fn = (id: string, label: string) => ({ id, type: 'function', label });

describe('reading diagrams', () => {
  test('D-01 a shape with a custom property is read, with its connections', () => {
    const { plan } = generate({
      shapes: [{ id: 'f', type: 'function', label: 'Worker', props: { memory: '512', tooltip: 'hello' } }, { id: 'q', type: 'queue', label: 'Jobs' }],
      edges: [{ from: 'q', to: 'f', props: { batch: '5' } }],
    });
    const worker = plan.model.resources.find((r) => r.logicalId === 'Worker')!;
    expect(worker.settings['memory']).toBe(512);
    expect(plan.model.connections).toHaveLength(1);
    expect(plan.model.connections[0].options['batch']).toBe(5);
  });

  test('D-02 a compressed file without the compressed attribute is read', () => {
    const text = compressDrawio(drawio({ shapes: [fn('f', 'Worker')] }), false);
    expect(text).not.toContain('compressed=');
    const p = memoryProject({ 'app.drawio': text }).plan();
    expect(p.model.resources.map((r) => r.logicalId)).toEqual(['Worker']);
  });

  test('D-03 a large compressed page (1,500 shapes) is read', () => {
    const shapes = Array.from({ length: 1500 }, (_, i) => fn(`f${i}`, `Worker${i}`));
    const p = memoryProject({ 'app.drawio': compressDrawio(drawio({ shapes })) }).plan();
    expect(p.model.resources).toHaveLength(1500);
  });

  test('D-04 shape IDs that repeat across pages do not overwrite each other', () => {
    const { plan } = generate([
      { id: 'p1', shapes: [fn('a', 'One'), { id: 'b', type: 'table', label: 'TableOne' }], edges: [{ id: 'e', from: 'a', to: 'b' }] },
      { id: 'p2', shapes: [fn('a', 'Two'), { id: 'b', type: 'queue', label: 'QueueTwo' }], edges: [{ id: 'e', from: 'a', to: 'b' }] },
    ]);
    const names = (id: string) => plan.model.resources.find((r) => r.id === id)!.logicalId;
    expect(plan.model.connections.map((c) => `${names(c.from)}>${names(c.to)}`).sort()).toEqual(['One>TableOne', 'Two>QueueTwo']);
  });

  test('D-05 a shape with no style does not crash the reader', () => {
    const text = '<mxfile><diagram id="d"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/><mxCell id="x" value="note" vertex="1" parent="1"/></root></mxGraphModel></diagram></mxfile>';
    const p = memoryProject({ 'app.drawio': text }).plan();
    expect(p.model.unused.map((u) => u.what)).toEqual(['decoration']);
  });

  test('D-06 service-style icons (resIcon) are recognised', () => {
    const { plan } = generate({ shapes: [{ id: 'f', type: 'shape=mxgraph.aws4.resourceIcon;resIcon=mxgraph.aws4.lambda;', label: 'Worker' }] });
    expect(plan.model.resources[0].kind).toBe('aws.lambda.function');
  });

  test('D-07 the VPC "Endpoints" icon is not read as an API endpoint', () => {
    const { plan } = generate({ shapes: [{ id: 'v', type: 'shape=mxgraph.aws4.endpoints;', label: 'VPC endpoints' }] });
    expect(plan.model.resources).toHaveLength(0);
    expect(codes(plan)).toContain('AVZ201');
  });

  test('D-08 HTML in an arrow label is removed', () => {
    const { plan } = generate({
      shapes: [{ id: 'b', type: 'bucket', label: 'Uploads' }, fn('f', 'Worker')],
      edges: [{ from: 'b', to: 'f', label: '<b>s3:ObjectCreated:*</b>' }],
    });
    expect(plan.model.connections[0].label).toBe('s3:ObjectCreated:*');
    expect(plan.blocked).toBe(false);
  });

  test('D-09 unknown shapes, dangling arrows and unsupported connections are all reported', () => {
    const { plan } = generate({
      shapes: [{ id: 'k', type: 'shape=mxgraph.aws4.kinesis_data_streams_x;', label: 'Stream' }, { id: 't', type: 'table', label: 'Items' }, { id: 'q', type: 'queue', label: 'Jobs' }],
      edges: [{ id: 'dangling', from: 't' }, { id: 'bad', from: 't', to: 'q' }, { id: 'tounknown', from: 't', to: 'k' }],
    });
    expect(codes(plan)).toEqual(expect.arrayContaining(['AVZ201', 'AVZ110', 'AVZ301', 'AVZ111']));
    // Every shape and arrow is either used or listed as unused.
    const used = plan.model.resources.flatMap((r) => r.shapes).length + plan.model.connections.flatMap((c) => c.shapes).length;
    expect(used + plan.model.unused.length).toBe(plan.model.stats.shapes + plan.model.stats.arrows);
  });

  test('D-10 an unnamed function is an error, not a resource with an empty name', () => {
    const { plan } = generate({ shapes: [fn('f', '')] });
    expect(codes(plan)).toContain('AVZ202');
    expect(plan.blocked).toBe(true);
    expect(plan.model.resources).toHaveLength(0);
  });

  test('D-11 the same component on two pages combines properties and connections from both', () => {
    const { plan } = generate([
      { id: 'p1', shapes: [{ id: 'f', type: 'function', label: 'Worker', props: { memory: '512' } }, { id: 't', type: 'table', label: 'Items' }], edges: [{ from: 'f', to: 't', label: 'read' }] },
      { id: 'p2', shapes: [{ id: 'g', type: 'function', label: 'Worker', props: { timeout: '60' } }, { id: 'q', type: 'queue', label: 'Jobs' }], edges: [{ from: 'g', to: 'q' }] },
    ]);
    const worker = plan.model.resources.find((r) => r.logicalId === 'Worker')!;
    expect(worker.shapes).toHaveLength(2);
    expect(worker.settings).toMatchObject({ memory: 512, timeout: 60 });
    expect(plan.model.connections.filter((c) => c.from === worker.id)).toHaveLength(2);
  });

  test('D-11 conflicting values on two pages are reported with both shapes', () => {
    const { plan } = generate([
      { id: 'p1', shapes: [{ id: 'f', type: 'function', label: 'Worker', props: { memory: '512' } }] },
      { id: 'p2', shapes: [{ id: 'g', type: 'function', label: 'Worker', props: { memory: '1024' } }] },
    ]);
    const d = plan.changeSet.diagnostics.find((x) => x.code === 'AVZ204')!;
    expect(d.shapes).toHaveLength(2);
  });
});

describe('generating the template', () => {
  test('D-12 topic → queue and topic → function create subscriptions', () => {
    const { template } = generate({
      shapes: [{ id: 't', type: 'topic', label: 'Events' }, { id: 'q', type: 'queue', label: 'Jobs' }, fn('f', 'Worker')],
      edges: [{ from: 't', to: 'q', label: 'filter.type=refund; raw=true' }, { from: 't', to: 'f' }],
    });
    const r = template().Resources;
    expect(r.EventsToJobsSubscription).toMatchObject({ Type: 'AWS::SNS::Subscription', Properties: { Protocol: 'sqs', FilterPolicy: { type: ['refund'] }, RawMessageDelivery: true } });
    expect(r.JobsPolicy.Properties.PolicyDocument.Statement[0]).toMatchObject({ Action: 'sqs:SendMessage', Condition: { ArnEquals: { 'aws:SourceArn': { Ref: 'Events' } } } });
    expect(r.Worker.Properties.Events.EventsTopic).toMatchObject({ Type: 'SNS', Properties: { Topic: { Ref: 'Events' } } });
  });

  test('D-13 an unlabelled bucket → function arrow fires on object creation', () => {
    const { template } = generate({ shapes: [{ id: 'b', type: 'bucket', label: 'Uploads' }, fn('f', 'Worker')], edges: [{ from: 'b', to: 'f' }] });
    expect(template().Resources.Worker.Properties.Events.UploadsBucket.Properties.Events).toEqual(['s3:ObjectCreated:*']);
  });

  test('D-14 a function triggered by a bucket it also uses does not create a cycle', () => {
    const { template, plan } = generate({
      shapes: [{ id: 'b', type: 'bucket', label: 'Photos' }, fn('f', 'Resize Image')],
      edges: [{ from: 'b', to: 'f', label: 's3:ObjectCreated:*\nprefix=in/' }, { from: 'f', to: 'b', label: 'write; prefix=out/' }],
    });
    const r = template().Resources;
    expect(codes(plan)).toContain('AVZ303');
    expect(codes(plan)).not.toContain('AVZ304');
    expect(r.Photos.Properties.NotificationConfiguration).toEqual({ EventBridgeConfiguration: { EventBridgeEnabled: true } });
    expect(r.ResizeImage.Properties.Events.PhotosBucket.Type).toBe('EventBridgeRule');
    // The bucket no longer refers to the function.
    expect(JSON.stringify(r.Photos)).not.toContain('ResizeImage');
    expect(r.ResizeImage.Properties.Policies[0].Statement[0]).toMatchObject({ Action: ['s3:PutObject'], Resource: [{ 'Fn::Sub': '${Photos.Arn}/out/*' }] });
  });

  test('D-14 writing back to the triggering bucket without separate prefixes is a warning', () => {
    const { plan } = generate({ shapes: [{ id: 'b', type: 'bucket', label: 'Photos' }, fn('f', 'Resize')], edges: [{ from: 'b', to: 'f' }, { from: 'f', to: 'b', label: 'write' }] });
    expect(codes(plan)).toContain('AVZ304');
  });

  test('D-15 names with spaces or punctuation become valid logical IDs', () => {
    const { template } = generate({ shapes: [fn('f', 'Get Items!'), { id: 't', type: 'table', label: 'my-items (v2)' }] });
    expect(Object.keys(template().Resources).sort()).toEqual(['GetItems', 'MyItemsV2']);
  });

  test('D-16 two shapes with the same name and different types both work', () => {
    const { plan, template } = generate({ shapes: [{ id: 't', type: 'table', label: 'Orders' }, { id: 'q', type: 'queue', label: 'Orders' }] });
    expect(plan.blocked).toBe(false);
    expect(codes(plan)).toContain('AVZ205');
    expect(template().Resources.Orders.Type).toBe('AWS::DynamoDB::Table');
    expect(template().Resources.OrdersQueue.Type).toBe('AWS::SQS::Queue');
  });

  test('D-17 only the table with a stream consumer gets a stream', () => {
    const { template } = generate({
      shapes: [{ id: 'a', type: 'table', label: 'Alpha' }, { id: 'b', type: 'table', label: 'Beta' }, fn('f', 'Worker')],
      edges: [{ from: 'a', to: 'f' }],
    });
    expect(template().Resources.Alpha.Properties.StreamSpecification).toBeDefined();
    expect(template().Resources.Beta.Properties.StreamSpecification).toBeUndefined();
  });

  test('D-18 the first generation writes no YAML anchors or aliases', () => {
    const { project } = generate({ shapes: [{ id: 'a', type: 'table', label: 'Alpha' }, { id: 'b', type: 'table', label: 'Beta' }] });
    expect(project.files['template.yaml']).not.toMatch(/[&*]ref_\d|: &|: \*[a-z]/);
  });

  test('D-19 function → function grants invoke and passes the name', () => {
    const { template } = generate({ shapes: [fn('a', 'Caller'), fn('b', 'Callee')], edges: [{ from: 'a', to: 'b' }] });
    const caller = template().Resources.Caller.Properties;
    expect(caller.Policies[0].Statement[0]).toMatchObject({ Action: ['lambda:InvokeFunction'], Resource: [{ 'Fn::GetAtt': ['Callee', 'Arn'] }] });
    expect(caller.Environment.Variables.CalleeFunctionName).toEqual({ Ref: 'Callee' });
  });

  test('D-20 repeated filter keys add up', () => {
    const { template } = generate({ shapes: [{ id: 'b', type: 'bus', label: 'Bus' }, fn('f', 'Worker')], edges: [{ from: 'b', to: 'f', label: 'source=a\nsource=b' }] });
    expect(template().Resources.Worker.Properties.Events.BusRule.Properties.Pattern).toEqual({ source: ['a', 'b'] });
  });

  test('D-21 a WebSocket API is recognised without a colour mapping', () => {
    const { template, plan } = generate({
      shapes: [{ id: 'api', type: 'endpoint', label: 'Chat' }, fn('c', 'OnConnect'), fn('m', 'OnMessage')],
      edges: [{ from: 'api', to: 'c', label: '$connect' }, { from: 'api', to: 'm', label: 'sendMessage' }, { from: 'm', to: 'api' }],
    });
    const r = template().Resources;
    expect(plan.blocked).toBe(false);
    expect(r.Chat.Properties.ProtocolType).toBe('WEBSOCKET');
    expect(r.ChatConnectRoute.Properties.RouteKey).toBe('$connect');
    expect(r.ChatSendMessageRoute.Properties.RouteKey).toBe('sendMessage');
    expect(r.ChatConnectPermission.Properties.SourceArn).toBeDefined();
    expect(r.OnMessage.Properties.Policies[0].Statement[0].Action).toEqual(['execute-api:ManageConnections']);
    expect(r.HttpApiResource).toBeUndefined();
  });

  test('D-21 HTTP routes accept any case and ANY', () => {
    const { template } = generate({ shapes: [{ id: 'e', type: 'endpoint', label: 'any /{proxy+}' }, fn('f', 'Worker')], edges: [{ from: 'e', to: 'f' }] });
    expect(Object.values(template().Resources.Worker.Properties.Events)[0]).toMatchObject({ Type: 'HttpApi', Properties: { Method: 'ANY', Path: '/{proxy+}' } });
  });

  test('D-22 the WebSocket deployment changes when routes change', () => {
    const page = (extra: boolean): TestPage => ({
      shapes: [{ id: 'api', type: 'endpoint', label: 'Chat' }, fn('c', 'OnConnect'), fn('m', 'OnMessage')],
      edges: [{ id: 'e1', from: 'api', to: 'c', label: '$connect' }, ...(extra ? [{ id: 'e2', from: 'api', to: 'm', label: 'sendMessage' }] : [])],
    });
    const project = memoryProject({ 'app.drawio': drawio(page(false)) });
    project.generate();
    const before = Object.keys((readYaml(project.files['template.yaml']).value as any).Resources).filter((k) => k.startsWith('ChatDeployment'));
    project.files['app.drawio'] = drawio(page(true));
    project.generate();
    const resources = (readYaml(project.files['template.yaml']).value as any).Resources;
    const after = Object.keys(resources).filter((k) => k.startsWith('ChatDeployment'));
    expect(before).toHaveLength(1);
    expect(after).toHaveLength(1);
    expect(after[0]).not.toBe(before[0]);
    expect(resources.ChatStage.Properties.DeploymentId).toEqual({ Ref: after[0] });
  });
});

describe('regenerating', () => {
  const base: TestPage = {
    shapes: [{ id: 'e', type: 'endpoint', label: 'GET /items' }, fn('f', 'Get Items'), { id: 't', type: 'table', label: 'Items' }, fn('old', 'Old Worker'), { id: 'q', type: 'queue', label: 'Jobs' }],
    edges: [{ id: 'e1', from: 'e', to: 'f' }, { id: 'e2', from: 'f', to: 't', label: 'read' }, { id: 'e3', from: 'q', to: 'old' }, { id: 'e4', from: 'old', to: 't', label: 'write' }],
  };

  test('D-23 renamed, disconnected and deleted shapes leave nothing behind', () => {
    const project = memoryProject({ 'app.drawio': drawio(base) });
    project.generate();
    // Rename the function, disconnect it from the table, delete the old worker and its queue.
    project.files['app.drawio'] = drawio({
      shapes: [{ id: 'e', type: 'endpoint', label: 'GET /items' }, fn('f', 'List Items'), { id: 't', type: 'table', label: 'Items' }],
      edges: [{ id: 'e1', from: 'e', to: 'f' }],
    });
    const blocked = project.plan();
    expect(blocked.blocked).toBe(true);
    expect(codes(blocked)).toContain('AVZ403'); // The queue is stateful.
    const p = project.generate({ allowRemove: ['Jobs'] });
    expect(p.blocked).toBe(false);
    const r = (readYaml(project.files['template.yaml']).value as any).Resources;
    expect(Object.keys(r).sort()).toEqual(['GetItems', 'HttpApiResource', 'Items']);
    // The renamed function keeps its deployed name, and has lost its permission and variable.
    expect(r.GetItems.Properties.Policies).toBeUndefined();
    expect(r.GetItems.Properties.Environment).toBeUndefined();
    expect(p.changeSet.resources.find((x) => x.op === 'relabel')?.logicalId).toBe('GetItems');
    expect(p.changeSet.permissions.removed.length).toBeGreaterThan(0);
    // The removed function's handler is yours and is kept.
    expect(project.files['src/handlers/OldWorker/OldWorker.ts']).toBeDefined();
    expect(project.files['src/generated/OldWorker.ts']).toBeUndefined();
  });

  test('D-24 hand edits to runtime, globals and other values are kept', () => {
    const project = memoryProject({ 'app.drawio': drawio(base) });
    project.generate();
    let text = project.files['template.yaml'];
    text = text.replace('Runtime: nodejs26.x', 'Runtime: nodejs22.x').replace('MemorySize: 128', 'MemorySize: 1024');
    text = text.replace('      Handler: src/handlers/GetItems/GetItems.Handler', '      Handler: src/handlers/GetItems/GetItems.Handler\n      Runtime: python3.13\n      Tracing: Active');
    project.files['template.yaml'] = text;
    // Change the diagram too, so there is something to merge.
    project.files['app.drawio'] = drawio({ ...base, edges: [...base.edges!, { id: 'e5', from: 'f', to: 'q' }] });
    const p = project.generate();
    expect(p.blocked).toBe(false);
    const t = readYaml(project.files['template.yaml']).value as any;
    expect(t.Globals.Function.Runtime).toBe('nodejs22.x');
    expect(t.Globals.Function.MemorySize).toBe(1024);
    expect(t.Resources.GetItems.Properties.Runtime).toBe('python3.13');
    expect(t.Resources.GetItems.Properties.Tracing).toBe('Active');
    expect(t.Resources.GetItems.Properties.Environment.Variables.JobsQueueUrl).toEqual({ Ref: 'Jobs' });
  });

  test('D-24 changing the same value on both sides is a conflict, resolved either way', () => {
    const page = (memory: string): TestPage => ({ shapes: [{ id: 'f', type: 'function', label: 'Worker', props: { memory } }] });
    const project = memoryProject({ 'app.drawio': drawio(page('256')) });
    project.generate();
    project.files['template.yaml'] = project.files['template.yaml'].replace('MemorySize: 256', 'MemorySize: 300');
    project.files['app.drawio'] = drawio(page('512'));
    const conflict = project.plan();
    expect(conflict.blocked).toBe(true);
    expect(conflict.changeSet.conflicts).toEqual([expect.objectContaining({ path: '/Resources/Worker/Properties/MemorySize', base: 256, current: 300, desired: 512 })]);
    const mine = project.plan({ keepMine: ['/Resources/Worker/Properties/MemorySize'] });
    expect(mine.blocked).toBe(false);
    expect(mine.writes['template.yaml']).toBeUndefined();
    const theirs = project.generate({ acceptDiagram: ['*'] });
    expect(theirs.blocked).toBe(false);
    expect(project.files['template.yaml']).toContain('MemorySize: 512');
  });

  test('D-25 comments and spacing in template.yaml are kept byte for byte', () => {
    const project = memoryProject({ 'app.drawio': drawio(base) });
    project.generate();
    expect(project.files['template.yaml']).toContain('    Runtime: nodejs26.x');
    const commented = project.files['template.yaml']
      .replace('Resources:\n', '# All resources below.\nResources:\n\n  # The API function\n')
      .replace('    Runtime: nodejs26.x', '    Runtime: nodejs26.x   # keep in step with CI');
    project.files['template.yaml'] = commented;
    project.files['app.drawio'] = drawio({ ...base, shapes: [...base.shapes, { id: 'b', type: 'bucket', label: 'Archive' }], edges: [...base.edges!, { id: 'e5', from: 'f', to: 'b', label: 'write' }] });
    project.generate();
    const after = project.files['template.yaml'];
    for (const line of commented.split('\n')) expect(after).toContain(line);
    expect(after).toContain('# The API function');
    expect(after).toContain('ArchiveBucketName');
  });

  test('D-26 a new arrow updates the generated file, and never the handler', () => {
    const project = memoryProject({ 'app.drawio': drawio(base) });
    project.generate();
    project.files['src/handlers/GetItems/GetItems.ts'] += '\n// my code\n';
    const mine = project.files['src/handlers/GetItems/GetItems.ts'];
    project.files['app.drawio'] = drawio({ ...base, edges: [...base.edges!, { id: 'e5', from: 'f', to: 'q' }] });
    const p = project.generate();
    expect(project.files['src/handlers/GetItems/GetItems.ts']).toBe(mine);
    expect(project.files['src/generated/GetItems.ts']).toContain('SQSClient');
    expect(project.files['src/generated/GetItems.ts']).toContain('jobsQueueUrl');
    expect(p.changeSet.files.map((f) => f.path)).toEqual(expect.arrayContaining(['src/generated/GetItems.ts', 'template.yaml', 'package.json']));
    expect(JSON.parse(project.files['package.json']).dependencies['@aws-sdk/client-sqs']).toBeDefined();
  });
});

describe('generated code', () => {
  const { project, template } = generate({
    shapes: [{ id: 'api', type: 'endpoint', label: 'Chat' }, fn('m', 'OnMessage'), { id: 't', type: 'table', label: 'Connections' }, { id: 'e', type: 'endpoint', label: 'GET /items' }, fn('g', 'GetItems')],
    edges: [{ from: 'api', to: 'm', label: 'sendMessage' }, { from: 'm', to: 'api' }, { from: 'm', to: 't' }, { from: 'e', to: 'g' }, { from: 'g', to: 't', label: 'read' }],
  });
  const all = () => Object.entries(project.files).filter(([p]) => p.endsWith('.ts')).map(([, c]) => c).join('\n');

  test('D-27 WebSocket senders get a broadcast helper that awaits outside the loop and reports stale connections', () => {
    const helper = project.files['src/generated/websocket.ts'];
    expect(helper).toContain('await Promise.all(');
    expect(helper).toContain('410');
    expect(project.files['src/generated/OnMessage.ts']).toContain('broadcastToChat');
    expect(getAt(template(), ['Resources', 'OnMessage', 'Properties', 'Environment', 'Variables', 'ChatEndpoint'])).toBeDefined();
  });

  test('D-28 DynamoDB code uses the document client from SDK v3', () => {
    expect(project.files['src/generated/GetItems.ts']).toContain("import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';");
  });

  test('D-29 HTTP handlers do not read AllowedDomain: CORS is configured on the API', () => {
    expect(all()).not.toContain('AllowedDomain');
    expect(template().Resources.HttpApiResource.Properties.CorsConfiguration.AllowOrigins).toEqual([{ Ref: 'AllowedDomain' }]);
  });

  test('D-30 the default runtime is current', () => {
    expect(template().Globals.Function.Runtime).toBe('nodejs26.x');
  });

  test('D-31 nothing imports AWS SDK v2', () => {
    expect(all()).not.toMatch(/from 'aws-sdk/);
    expect(JSON.parse(project.files['package.json']).dependencies['aws-sdk']).toBeUndefined();
  });
});

describe('samples', () => {
  const dir = path.join(import.meta.dirname, '..', '..', 'Sample Files');
  const samples = fs.readdirSync(dir).filter((f) => /\.(drawio|xml)$/.test(f));
  test.each(samples)('%s: every shape and arrow is used or reported, and a second run changes nothing', (file) => {
    const project = memoryProject({ [file]: fs.readFileSync(path.join(dir, file), 'utf-8') }, undefined, undefined, file);
    const first = project.generate();
    expect(first.blocked).toBe(false);
    const m = first.model;
    const used = m.resources.flatMap((r) => r.shapes).length + m.connections.flatMap((c) => c.shapes).length;
    expect(used + m.unused.length).toBe(m.stats.shapes + m.stats.arrows);
    for (const u of m.unused.filter((x) => x.what !== 'decoration')) {
      expect(m.diagnostics.some((d) => d.shapes.some((s) => s.cellId === u.shape.cellId))).toBe(true);
    }
    const second = project.plan();
    expect(second.changeSet.files).toEqual([]);
    expect(second.changeSet.resources).toEqual([]);
  });
});
