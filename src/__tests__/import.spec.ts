import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { main } from '../cli/main.js';
import { importCommands } from '../cli/commands/import.js';
import type { CommandContext } from '../cli/command.js';
import { Diagnostics } from '../core/diagnostics.js';
import { IMPORT_CODES, importTemplate, importToDrawio, importToPages, layout, LayoutEdge, LayoutNode, styleForKind, UNMATCHED_PROPERTY, updateDiagram, writeDrawio } from '../core/import/index.js';
import { Catalog } from '../core/kinds/index.js';
import { serverless } from '../core/kinds/aws/serverless.js';
import { parseDrawio } from '../core/parser/drawio.js';
import { readYaml } from '../core/yaml/cfn.js';
import { AwsCliError, CommandRunner, getStackTemplate, IMPORT_POLICY } from '../node/aws.js';
import { drawio, memoryProject } from '../testing.js';

// The nine original kinds only, so that what counts as "no definition" does not change as services are added.
const catalog = new Catalog().register(serverless);
const yaml = (text: string) => readYaml(text).value;

/** A template nobody generated: plain CloudFormation with a role, a function and an event source mapping. */
const HAND_WRITTEN = `
AWSTemplateFormatVersion: '2010-09-09'
Parameters:
  Stage: { Type: String, Default: dev }
Resources:
  WorkerRole:
    Type: AWS::IAM::Role
    Properties:
      AssumeRolePolicyDocument:
        Version: '2012-10-17'
        Statement:
          - Effect: Allow
            Principal: { Service: lambda.amazonaws.com }
            Action: sts:AssumeRole
      ManagedPolicyArns:
        - arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole
      Policies:
        - PolicyName: work
          PolicyDocument:
            Version: '2012-10-17'
            Statement:
              - Effect: Allow
                Action: [sqs:ReceiveMessage, sqs:DeleteMessage, sqs:GetQueueAttributes]
                Resource: !GetAtt Jobs.Arn
              - Effect: Allow
                Action: [dynamodb:GetItem, dynamodb:Query]
                Resource: !GetAtt Results.Arn
              - Effect: Allow
                Action: s3:PutObject
                Resource: !Sub '\${Reports.Arn}/daily/*'
              - Effect: Allow
                Action: states:StartExecution
                Resource: !Ref Pipeline
              - Effect: Allow
                Action: ssm:GetParameter
                Resource: arn:aws:ssm:*:*:parameter/app/*
  Worker:
    Type: AWS::Lambda::Function
    DependsOn: Alarm
    Properties:
      Runtime: python3.13
      Handler: app.handler
      MemorySize: 256
      Timeout: 20
      Role: !GetAtt WorkerRole.Arn
      Code: { S3Bucket: deploy, S3Key: worker.zip }
      Environment:
        Variables:
          STAGE: !Ref Stage
          MODE: fast
          API_TOKEN: abc123
          CACHE_TABLE: !Ref Cache
  WorkerJobs:
    Type: AWS::Lambda::EventSourceMapping
    Properties:
      EventSourceArn: !GetAtt Jobs.Arn
      FunctionName: !Ref Worker
      BatchSize: 5
  Jobs:
    Type: AWS::SQS::Queue
    Properties:
      VisibilityTimeout: 120
  Results:
    Type: AWS::DynamoDB::Table
    Properties:
      BillingMode: PAY_PER_REQUEST
      AttributeDefinitions: [{ AttributeName: id, AttributeType: S }]
      KeySchema: [{ AttributeName: id, KeyType: HASH }]
  Cache:
    Type: AWS::DynamoDB::Table
    Properties:
      BillingMode: PAY_PER_REQUEST
      AttributeDefinitions: [{ AttributeName: k, AttributeType: S }]
      KeySchema: [{ AttributeName: k, KeyType: HASH }]
  Reports:
    Type: AWS::S3::Bucket
  Pipeline:
    Type: AWS::StepFunctions::StateMachine
    Properties:
      RoleArn: arn:aws:iam::111122223333:role/pipeline
      DefinitionString: '{}'
  Alarm:
    Type: AWS::CloudWatch::Alarm
    Properties:
      MetricName: Errors
      Namespace: AWS/Lambda
      ComparisonOperator: GreaterThanThreshold
      EvaluationPeriods: 1
      Period: 60
      Statistic: Sum
      Threshold: 1
`;

describe('importTemplate', () => {
  test('resource types without a definition become generic boxes, each with a note', () => {
    const result = importTemplate(yaml(HAND_WRITTEN), { catalog, file: 'stack.yaml' });
    const generic = result.resources.filter((r) => !r.managed);
    expect(generic.map((r) => [r.logicalId, r.kind, r.label, r.cfnType, r.properties])).toEqual([
      ['Alarm', 'generic', 'Alarm', 'AWS::CloudWatch::Alarm', { 'aws-viz.cfnType': 'AWS::CloudWatch::Alarm' }],
      ['Pipeline', 'generic', 'Pipeline', 'AWS::StepFunctions::StateMachine', { 'aws-viz.cfnType': 'AWS::StepFunctions::StateMachine' }],
    ]);
    const notes = result.notes.filter((n) => n.code === IMPORT_CODES.generic);
    expect(notes.map((n) => n.message)).toEqual([expect.stringContaining("'Alarm' (AWS::CloudWatch::Alarm)"), expect.stringContaining("'Pipeline' (AWS::StepFunctions::StateMachine)")]);
    expect(notes.every((n) => n.file === 'stack.yaml')).toBe(true);
  });

  test('every resource of the template is a shape, part of a shape or arrow, or a generic box: nothing is dropped', () => {
    const template = yaml(HAND_WRITTEN) as { Resources: Record<string, unknown> };
    const result = importTemplate(template, { catalog });
    const accounted = new Set([...result.resources.map((r) => r.logicalId), ...result.resources.flatMap((r) => r.folded), ...result.connections.flatMap((c) => c.folded)]);
    expect(Object.keys(template.Resources).filter((id) => !accounted.has(id))).toEqual([]);
    // The role is the function's, and the mapping is the arrow: neither is a box.
    expect(result.resources.find((r) => r.logicalId === 'Worker')!.folded).toEqual(['WorkerRole']);
    expect(result.resources.map((r) => r.logicalId)).not.toContain('WorkerRole');
    expect(result.resources.map((r) => r.logicalId)).not.toContain('WorkerJobs');
  });

  test('a hand-written template: settings, arrows from the mapping and the role, each with its evidence', () => {
    const result = importTemplate(yaml(HAND_WRITTEN), { catalog });
    expect(result.resources.find((r) => r.logicalId === 'Worker')!.properties).toEqual({ runtime: 'python3.13', memory: '256', timeout: '20', 'env.MODE': 'fast' });
    expect(result.resources.find((r) => r.logicalId === 'Jobs')!.properties).toEqual({ visibility: '120' });
    expect(result.resources.find((r) => r.logicalId === 'Results')!.properties).toEqual({ partitionKey: 'id', sortKey: 'none' });
    const arrows = result.connections.map((c) => [c.from, c.to, c.label, c.confidence, c.evidence.map((e) => e.kind)]);
    expect(arrows).toEqual([
      ['Jobs', 'Worker', 'batch=5', 'certain', ['event']],
      ['Worker', 'Alarm', '', 'likely', ['dependsOn']],
      ['Worker', 'Cache', '', 'likely', ['environment']],
      ['Worker', 'Pipeline', '', 'certain', ['policy']],
      ['Worker', 'Reports', 'write\nprefix=daily/', 'certain', ['policy']],
      ['Worker', 'Results', 'read', 'certain', ['policy']],
    ]);
    const mapping = result.connections.find((c) => c.from === 'Jobs')!;
    expect(mapping.evidence[0]).toEqual({ kind: 'event', detail: "event source mapping 'WorkerJobs'", pointer: '/Resources/WorkerJobs' });
    expect(mapping.folded).toEqual(['WorkerJobs']);
    expect(result.connections.find((c) => c.to === 'Results')!.evidence[0].pointer).toBe('/Resources/WorkerRole/Properties/Policies/0/PolicyDocument/Statement/1');
    expect(result.connections.find((c) => c.to === 'Cache')!.evidence[0].pointer).toBe('/Resources/Worker/Properties/Environment/Variables/CACHE_TABLE');
  });

  test('what cannot be expressed is said: a guessed arrow, a secret-looking variable, a permission on a literal ARN', () => {
    const result = importTemplate(yaml(HAND_WRITTEN), { catalog });
    const messages = result.notes.map((n) => `${n.code} ${n.message}`);
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^AVZ602 The arrow 'Worker' → 'Cache' is a guess \(environment variable 'CACHE_TABLE'/),
        expect.stringMatching(/^AVZ602 The arrow 'Worker' → 'Alarm' is a guess/),
        expect.stringMatching(/^AVZ603 The environment variable 'API_TOKEN' of 'Worker' looks like a secret/),
        expect.stringMatching(/^AVZ603 A permission of 'Worker' was not turned into an arrow: ssm:GetParameter on arn:aws:ssm/),
      ]),
    );
    // Reading the queue that triggers the function is part of the trigger: no separate note, no extra arrow.
    expect(messages.filter((m) => m.includes('sqs:ReceiveMessage'))).toEqual([]);
  });

  test('the diagram written for a hand-written template is read back by the normal pipeline without errors', () => {
    const { drawio: text, result } = importToDrawio(HAND_WRITTEN, { catalog });
    const plan = memoryProject({ 'app.drawio': text }, undefined, catalog).plan();
    expect(plan.changeSet.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    expect(plan.model.resources.map((r) => `${r.kind} ${r.logicalId}`)).toEqual(['aws.dynamodb.table Cache', 'aws.sqs.queue Jobs', 'aws.s3.bucket Reports', 'aws.dynamodb.table Results', 'aws.lambda.function Worker']);
    // Generic boxes are shown and not managed: the engine sees them as decoration.
    expect(plan.model.unused.filter((u) => u.what === 'decoration').map((u) => u.detail)).toEqual(['Alarm\nAWS::CloudWatch::Alarm', 'Pipeline\nAWS::StepFunctions::StateMachine']);
    // The guessed arrow to the table grants nothing until it is confirmed.
    // The queue has its own mapping already, and 'read' would allow more than GetItem and Query on the table:
    // those two arrows show what is there, and only the write to the bucket is generated.
    expect(plan.model.connections.filter((c) => c.existing === undefined).map((c) => c.intent)).toEqual(['write']);
    expect(plan.model.connections.filter((c) => c.existing !== undefined).map((c) => c.intent).sort()).toEqual(['consume', 'read']);
    // This project has no template, so nothing is "left as it is" there.
    expect(plan.changeSet.diagnostics.filter((d) => d.code === 'AVZ605')).toEqual([]);
    expect(plan.changeSet.diagnostics.filter((d) => d.code === 'AVZ606')).toHaveLength(2);
    expect(plan.changeSet.diagnostics.filter((d) => d.code === 'AVZ602')).toHaveLength(1);
    // Guessed arrows are dashed and say why.
    const parsed = parseDrawio(text, 'app.drawio', new Diagnostics());
    const dashed = parsed.pages.flatMap((p) => p.cells).filter((c) => c.type === 'edge' && c.style['dashed'] === '1');
    expect(dashed.map((c) => [c.sourceId, c.targetId, c.properties['x-aws-viz.confidence']])).toEqual([
      ['avz-Worker', 'avz-Alarm', 'likely'],
      ['avz-Worker', 'avz-Cache', 'likely'],
    ]);
    expect(dashed.every((c) => c.properties['x-aws-viz.evidence'] !== '')).toBe(true);
    expect(result.connections.filter((c) => c.confidence === 'likely')).toHaveLength(2);
  });

  test('SAM policy templates decide the label', () => {
    const result = importTemplate(
      yaml(`
Transform: AWS::Serverless-2016-10-31
Resources:
  Fn:
    Type: AWS::Serverless::Function
    Properties:
      Policies:
        - AWSLambdaBasicExecutionRole
        - DynamoDBCrudPolicy: { TableName: !Ref A }
        - DynamoDBReadPolicy: { TableName: !Ref B }
        - S3ReadPolicy: { BucketName: !Ref C }
        - S3CrudPolicy: { BucketName: !Ref D }
        - SQSSendMessagePolicy: { QueueName: !GetAtt E.QueueName }
        - SNSPublishMessagePolicy: { TopicName: !GetAtt F.TopicName }
        - EventBridgePutEventsPolicy: { EventBusName: !Ref G }
        - LambdaInvokePolicy: { FunctionName: !Ref H }
        - KMSDecryptPolicy: { KeyId: abc }
  A: { Type: AWS::DynamoDB::Table }
  B: { Type: AWS::Serverless::SimpleTable }
  C: { Type: AWS::S3::Bucket }
  D: { Type: AWS::S3::Bucket }
  E: { Type: AWS::SQS::Queue }
  F: { Type: AWS::SNS::Topic }
  G: { Type: AWS::Events::EventBus }
  H: { Type: AWS::Serverless::Function }
`),
      { catalog },
    );
    expect(result.connections.map((c) => [c.to, c.label, c.confidence])).toEqual([
      ['A', '', 'certain'],
      ['B', 'read', 'certain'],
      ['C', 'read\nlist=true', 'certain'],
      ['D', 'delete=true\nlist=true', 'certain'],
      ['E', '', 'certain'],
      ['F', '', 'certain'],
      ['G', '', 'certain'],
      ['H', '', 'certain'],
    ]);
    expect(result.notes.map((n) => n.message)).toEqual([expect.stringContaining('KMSDecryptPolicy')]);
  });

  test('something that is not a template gives an error note, not an exception', () => {
    for (const bad of [null, 42, 'text', [], {}, { Resources: [] }]) {
      const result = importTemplate(bad, { catalog });
      expect(result.resources).toEqual([]);
      expect(result.notes.map((n) => [n.code, n.severity])).toEqual([[IMPORT_CODES.unreadable, 'error']]);
    }
    expect(importToDrawio('a: [unclosed', { catalog }).result.notes[0].code).toBe(IMPORT_CODES.unreadable);
  });

  test('JSON templates are read as well as YAML', () => {
    const { result } = importToDrawio(JSON.stringify({ Resources: { Q: { Type: 'AWS::SQS::Queue', Properties: { FifoQueue: true } } } }), { catalog });
    expect(result.resources.map((r) => [r.kind, r.logicalId, r.properties])).toEqual([['aws.sqs.queue', 'Q', { fifo: 'true' }]]);
  });
});

describe('writing draw.io', () => {
  const hostile = '"><mxCell id="x" value="pwned"/><!-- & \' ]]> <script>alert(1)</script>';

  test('hostile descriptions, values and labels are escaped, and read back exactly', () => {
    const template = {
      Resources: {
        Fn: { Type: 'AWS::Serverless::Function', Properties: { Description: hostile, Environment: { Variables: { NOTE: hostile } }, Events: { T: { Type: 'SNS', Properties: { Topic: { Ref: 'Topic' }, FilterPolicy: { kind: ['a<b>&"c"'] } } } } } },
        Topic: { Type: 'AWS::SNS::Topic' },
        Odd: { Type: `Custom::${hostile}` },
      },
    };
    const result = importTemplate(template, { catalog });
    const text = writeDrawio(importToPages(result, catalog));
    expect(text).not.toContain('pwned"/>');
    expect(text).not.toContain('<script>');
    const diagnostics = new Diagnostics();
    const parsed = parseDrawio(text, 'x.drawio', diagnostics);
    expect(diagnostics.items).toEqual([]);
    const cells = parsed.pages[0].cells;
    expect(cells.map((c) => c.id.replace(/-[0-9a-f]{6}$/, '-HASH'))).toEqual(['0', '1', 'avz-Fn', 'avz-Odd', 'avz-Topic', 'avz-e-Topic-Fn-HASH']);
    const fn = cells.find((c) => c.id === 'avz-Fn')!;
    expect(fn.properties['description']).toBe(hostile);
    expect(fn.properties['env.NOTE']).toBe(hostile);
    expect(cells.find((c) => c.id === 'avz-Odd')!.label).toBe(`Odd\nCustom::${hostile}`);
    const plan = memoryProject({ 'app.drawio': text }).plan();
    expect(plan.model.connections[0].filters).toEqual({ kind: ['a<b>&"c"'] });
    expect(plan.model.resources.find((r) => r.logicalId === 'Fn')!.settings['description']).toBe(hostile);
  });

  test('a hostile logical ID cannot break out of an attribute or an ID', () => {
    // CloudFormation would refuse this name; a file on disk can still contain it.
    const result = importTemplate({ Resources: { 'A"b<c>&\'d e': { Type: 'AWS::SQS::Queue' }, 'x" onload="y': { Type: 'Custom::Thing' } } }, { catalog });
    const text = writeDrawio(importToPages(result, catalog));
    const diagnostics = new Diagnostics();
    const cells = parseDrawio(text, 'x.drawio', diagnostics).pages[0].cells;
    expect(diagnostics.items).toEqual([]);
    expect(cells.map((c) => c.id)).toEqual(['0', '1', 'avz-A_b_c___d_e', 'avz-x__onload__y']);
    expect(cells[2].label).toBe('A"b<c>&\'d e');
    expect(text).not.toMatch(/onload="y"/);
  });

  test('shapes use the AWS styles of the sample diagrams, arrows are orthogonal, and cell IDs come from logical IDs', () => {
    const dir = path.join(import.meta.dirname, '..', '..', 'Sample Files');
    const sample = fs.readFileSync(path.join(dir, 'web-app1.drawio'), 'utf-8');
    const project = memoryProject({ 'app.drawio': sample });
    project.generate();
    const { drawio: text } = importToDrawio(project.files['template.yaml'], { catalog });
    expect(text).toContain('<mxfile host="aws-viz" compressed="false">');
    const sampleStyles = new Set(
      fs.readdirSync(dir).filter((f) => f.endsWith('.drawio')).flatMap((f) => parseDrawio(fs.readFileSync(path.join(dir, f), 'utf-8'), f, new Diagnostics()).pages.flatMap((p) => p.cells).filter((c) => c.type === 'vertex').map((c) => c.styleText)),
    );
    const cells = parseDrawio(text, 'x', new Diagnostics()).pages.flatMap((p) => p.cells);
    for (const c of cells.filter((x) => x.type === 'vertex')) expect(sampleStyles).toContain(c.styleText);
    for (const c of cells.filter((x) => x.type === 'edge')) expect(c.style['edgeStyle']).toBe('orthogonalEdgeStyle');
    expect(new Set(cells.filter((c) => c.type === 'vertex').map((c) => c.style['shape']))).toEqual(new Set(['mxgraph.aws4.lambda_function', 'mxgraph.aws4.table', 'mxgraph.aws4.bucket', 'mxgraph.aws4.queue', 'mxgraph.aws4.topic', 'mxgraph.aws4.event_time_based', 'mxgraph.aws4.endpoint', 'mxgraph.aws4.client']));
    expect(sampleStyles).toContain(styleForKind(catalog.kind('aws.events.bus')!));
    // web-app1 has one client that only documents the API and uploads to a bucket: it returns as 'Client'.
    expect(cells.filter((c) => c.type === 'vertex').map((c) => c.id)).toEqual([...project.plan().model.resources.filter((r) => r.kind !== 'client').map((r) => `avz-${r.logicalId}`), 'avz-Client'].sort());
  });
});

describe('layout', () => {
  const chain = (n: number, prefix: string): { nodes: LayoutNode[]; edges: LayoutEdge[] } => ({
    nodes: Array.from({ length: n }, (_, i) => ({ id: `${prefix}${i}`, width: 78, height: 78 })),
    edges: Array.from({ length: n - 1 }, (_, i) => ({ from: `${prefix}${i}`, to: `${prefix}${i + 1}` })),
  });
  const overlapping = (nodes: Array<{ x: number; y: number; width: number; height: number }>) => {
    const pairs: string[] = [];
    for (let i = 0; i < nodes.length; i++) for (let j = i + 1; j < nodes.length; j++) {
      const a = nodes[i];
      const b = nodes[j];
      if (a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height) pairs.push(`${i}/${j}`);
    }
    return pairs;
  };

  test('the same input in any order gives the same positions', () => {
    const nodes: LayoutNode[] = ['Api', 'Fn1', 'Fn2', 'Table', 'Queue', 'Worker', 'Alone'].map((id) => ({ id, width: 78, height: 78 }));
    const edges: LayoutEdge[] = [{ from: 'Api', to: 'Fn1' }, { from: 'Api', to: 'Fn2' }, { from: 'Fn1', to: 'Table' }, { from: 'Fn2', to: 'Table' }, { from: 'Fn2', to: 'Queue' }, { from: 'Queue', to: 'Worker' }, { from: 'Worker', to: 'Table' }];
    const first = layout(nodes, edges);
    expect(layout([...nodes].reverse(), [...edges].reverse())).toEqual(first);
    expect(layout(nodes, edges)).toEqual(first);
  });

  test('flow runs left to right, and no two shapes overlap', () => {
    const nodes: LayoutNode[] = ['Api', 'Fn1', 'Fn2', 'Table', 'Queue', 'Worker'].map((id) => ({ id, width: 78, height: 78 }));
    const edges: LayoutEdge[] = [{ from: 'Api', to: 'Fn1' }, { from: 'Api', to: 'Fn2' }, { from: 'Fn1', to: 'Table' }, { from: 'Fn2', to: 'Queue' }, { from: 'Queue', to: 'Worker' }, { from: 'Worker', to: 'Table' }];
    const placed = layout(nodes, edges).pages[0].nodes;
    const x = (id: string) => placed.find((n) => n.id === id)!.x;
    for (const e of edges) expect(x(e.from)).toBeLessThan(x(e.to));
    expect(overlapping(placed)).toEqual([]);
  });

  test('cycles are handled: every node is placed once, and only the arrow that closes the cycle points left', () => {
    const nodes: LayoutNode[] = ['A', 'B', 'C', 'D'].map((id) => ({ id, width: 78, height: 78 }));
    const edges: LayoutEdge[] = [{ from: 'A', to: 'B' }, { from: 'B', to: 'C' }, { from: 'C', to: 'A' }, { from: 'C', to: 'D' }, { from: 'D', to: 'D' }];
    const placed = layout(nodes, edges).pages[0].nodes;
    expect(placed.map((n) => n.id).sort()).toEqual(['A', 'B', 'C', 'D']);
    const x = (id: string) => placed.find((n) => n.id === id)!.x;
    expect(edges.filter((e) => e.from !== e.to && x(e.from) >= x(e.to))).toEqual([{ from: 'C', to: 'A' }]);
    expect(overlapping(placed)).toEqual([]);
  });

  test('a large system is split by connected group; shapes without arrows share a page', () => {
    const a = chain(14, 'a');
    const b = chain(10, 'b');
    const c = chain(2, 'c');
    const single: LayoutNode[] = ['s1', 's2', 's3'].map((id) => ({ id, width: 180, height: 60 }));
    const result = layout([...a.nodes, ...b.nodes, ...c.nodes, ...single], [...a.edges, ...b.edges, ...c.edges]);
    expect(result.pages.map((p) => [p.id, p.nodes.length])).toEqual([['page-1', 14], ['page-2', 10], ['page-3', 2], ['page-4', 3]]);
    expect(result.pages[3].name).toBe('Not connected');
    for (const page of result.pages) expect(overlapping(page.nodes)).toEqual([]);
    // 25 shapes or fewer stay on one page.
    const small = layout([...b.nodes, ...c.nodes, ...single], [...b.edges, ...c.edges]);
    expect(small.pages).toHaveLength(1);
    expect(small.pages[0].nodes).toHaveLength(15);
    expect(overlapping(small.pages[0].nodes)).toEqual([]);
  });

  test('the layout of every sample has no overlaps and is the same on a second run', () => {
    const dir = path.join(import.meta.dirname, '..', '..', 'Sample Files');
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.drawio'))) {
      const project = memoryProject({ 'app.drawio': fs.readFileSync(path.join(dir, file), 'utf-8') });
      project.generate();
      const one = importToDrawio(project.files['template.yaml'], { catalog }).drawio;
      expect(importToDrawio(project.files['template.yaml'], { catalog }).drawio).toBe(one);
      for (const page of parseDrawio(one, file, new Diagnostics()).pages) {
        expect(overlapping(page.cells.filter((c) => c.type === 'vertex' && c.bounds && c.bounds.width > 0).map((c) => c.bounds!))).toEqual([]);
      }
    }
  });
});

describe('updateDiagram', () => {
  const existing = drawio({
    shapes: [
      { id: 'f', type: 'function', label: 'Get Items', x: 300, y: 120 },
      { id: 't', type: 'table', label: 'Items', x: 520, y: 120 },
      { id: 'old', type: 'queue', label: 'Legacy Queue', x: 300, y: 320, props: { fifo: 'true' } },
      { id: 'note', type: 'text', label: 'Owned by team A', x: 40, y: 40, width: 160, height: 30 },
      { id: 'c', type: 'client', label: 'Browser', x: 40, y: 120 },
    ],
    edges: [{ id: 'e1', from: 'f', to: 't', label: 'read' }],
  });
  const template = yaml(`
Transform: AWS::Serverless-2016-10-31
Resources:
  GetItems:
    Type: AWS::Serverless::Function
    Properties:
      Policies:
        - DynamoDBReadPolicy: { TableName: !Ref Items }
        - SQSSendMessagePolicy: { QueueName: !GetAtt Audit.QueueName }
  Items:
    Type: AWS::DynamoDB::Table
  Audit:
    Type: AWS::SQS::Queue
  Archiver:
    Type: AWS::Serverless::Function
    Properties:
      Events:
        Q: { Type: SQS, Properties: { Queue: !GetAtt Audit.Arn } }
  Dashboard:
    Type: AWS::CloudWatch::Dashboard
`);
  const boundsOf = (text: string): Record<string, { x: number; y: number; width: number; height: number }> => Object.fromEntries(parseDrawio(text, 'd', new Diagnostics()).pages[0].cells.filter((c) => c.bounds).map((c) => [c.id, c.bounds!]));
  const cellText = (text: string, id: string) => new RegExp(`<mxCell id="${id}"[^>]*>.*?</mxCell>`).exec(text)?.[0];

  test('adds what is missing next to what it connects to, without moving or overlapping anything', () => {
    const result = updateDiagram(existing, template, { catalog });
    expect(result.added).toEqual(['Archiver', 'Audit', 'Dashboard']);
    expect(result.addedArrows).toEqual(['Audit -> Archiver', 'GetItems -> Audit']);
    const before = boundsOf(existing);
    const after = boundsOf(result.drawio);
    for (const id of Object.keys(before)) expect(after[id]).toEqual(before[id]);
    // Shapes that match are untouched, byte for byte.
    for (const id of ['f', 't', 'note', 'c', 'e1']) {
      expect(cellText(existing, id)).toBeDefined();
      expect(result.drawio).toContain(cellText(existing, id)!);
    }
    // Audit is to the right of the function it is used by; Archiver to the right of Audit.
    expect(after['avz-Audit'].x).toBeGreaterThan(before['f'].x);
    expect(after['avz-Archiver'].x).toBeGreaterThan(after['avz-Audit'].x);
    const rects = Object.values(after);
    for (let i = 0; i < rects.length; i++) for (let j = i + 1; j < rects.length; j++) {
      const a = rects[i];
      const b = rects[j];
      expect(a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height).toBe(false);
    }
    // The result is a diagram the engine reads, with the new arrows in place.
    const plan = memoryProject({ 'app.drawio': result.drawio }).plan();
    expect(plan.model.resources.map((r) => r.logicalId)).toEqual(['Archiver', 'Audit', 'Browser', 'GetItems', 'Items', 'LegacyQueue']);
    expect(plan.model.connections.map((c) => c.intent).sort()).toEqual(['consume', 'read', 'send']);
  });

  test('a shape that matches nothing is marked and listed, never deleted; a client is left alone', () => {
    const result = updateDiagram(existing, template, { catalog });
    expect(result.unmatched).toEqual(['LegacyQueue']);
    const cells = parseDrawio(result.drawio, 'd', new Diagnostics()).pages[0].cells;
    const old = cells.find((c) => c.id === 'old')!;
    expect(old.label).toBe('Legacy Queue');
    expect(old.properties).toEqual({ fifo: 'true', [UNMATCHED_PROPERTY]: 'true' });
    expect(old.style).toMatchObject({ dashed: '1', strokeColor: '#FF0000', shape: 'mxgraph.aws4.queue' });
    expect(old.bounds).toEqual({ x: 300, y: 320, width: 78, height: 78 });
    expect(cells.find((c) => c.id === 'c')!.properties).toEqual({});
    expect(cells.find((c) => c.id === 'f')!.properties).toEqual({});
  });

  test('running it twice changes nothing more, and a mark is cleared when the resource returns', () => {
    const once = updateDiagram(existing, template, { catalog });
    const twice = updateDiagram(once.drawio, template, { catalog });
    expect(twice.drawio).toBe(once.drawio);
    expect(twice.added).toEqual([]);
    expect(twice.addedArrows).toEqual([]);
    expect(twice.unmatched).toEqual(['Dashboard', 'LegacyQueue'].filter((x) => x !== 'Dashboard'));
    const back = updateDiagram(once.drawio, { Resources: { ...(template as any).Resources, LegacyQueue: { Type: 'AWS::SQS::Queue' } } }, { catalog });
    expect(back.unmatched).toEqual([]);
    const old = parseDrawio(back.drawio, 'd', new Diagnostics()).pages[0].cells.find((c) => c.id === 'old')!;
    expect(old.properties).toEqual({ fifo: 'true' });
    expect(old.styleText).toBe('shape=mxgraph.aws4.queue;');
  });

  test('a generic box that left the template is marked too', () => {
    const once = updateDiagram(existing, template, { catalog });
    const without = { Resources: { ...(template as any).Resources } };
    delete without.Resources.Dashboard;
    const result = updateDiagram(once.drawio, without, { catalog });
    expect(result.unmatched).toEqual(['Dashboard', 'LegacyQueue']);
    expect(result.drawio).toContain('avz-Dashboard');
  });

  test('an empty diagram gets everything, and a template that cannot be read changes nothing', () => {
    const empty = drawio({ shapes: [] });
    const result = updateDiagram(empty, template, { catalog });
    expect(result.added).toEqual(['Archiver', 'Audit', 'Dashboard', 'GetItems', 'Items']);
    expect(memoryProject({ 'app.drawio': result.drawio }).plan().model.resources).toHaveLength(4);
    const bad = updateDiagram(existing, 'nonsense', { catalog });
    expect(bad.drawio).toBe(existing);
    expect(bad.notes[0].severity).toBe('error');
  });
});

describe('import from a deployed stack (fake AWS CLI; never run against AWS here)', () => {
  const body = 'Resources:\n  Orders:\n    Type: AWS::SQS::Queue\n';
  const fake = (answers: Record<string, { code?: number; stdout?: string; stderr?: string }>): { run: CommandRunner; calls: string[][] } => {
    const calls: string[][] = [];
    return {
      calls,
      run: async (command, args) => {
        calls.push([command, ...args]);
        const key = Object.keys(answers).find((k) => args.join(' ').includes(k));
        const a = key ? answers[key] : { code: 255, stderr: 'unexpected call' };
        return { code: a.code ?? 0, stdout: a.stdout ?? '', stderr: a.stderr ?? '' };
      },
    };
  };

  test('asks for the original template with the exact read-only command', async () => {
    const { run, calls } = fake({ 'get-template': { stdout: JSON.stringify({ TemplateBody: body, StagesAvailable: ['Original', 'Processed'] }) } });
    const result = await getStackTemplate('orders-prod', { run, region: 'eu-west-1', profile: 'dev' });
    expect(result).toEqual({ template: { Resources: { Orders: { Type: 'AWS::SQS::Queue' } } }, stage: 'Original' });
    expect(calls).toEqual([['aws', 'cloudformation', 'get-template', '--stack-name', 'orders-prod', '--template-stage', 'Original', '--region', 'eu-west-1', '--profile', 'dev', '--output', 'json']]);
  });

  test('falls back to the processed template, and reads a JSON template returned as an object', async () => {
    const { run, calls } = fake({ 'Original': { code: 254, stderr: 'An error occurred (ValidationError)' }, 'Processed': { stdout: JSON.stringify({ TemplateBody: { Resources: { A: { Type: 'AWS::SNS::Topic' } } } }) } });
    const result = await getStackTemplate('s', { run });
    expect(result.stage).toBe('Processed');
    expect(result.template).toEqual({ Resources: { A: { Type: 'AWS::SNS::Topic' } } });
    expect(calls.map((c) => c[6])).toEqual(['Original', 'Processed']);
  });

  test('failures are explained: no CLI, no permission, a name that is not a stack name', async () => {
    await expect(getStackTemplate('s', { run: fake({ 'get-template': { code: 127 } }).run })).rejects.toThrow(/AWS CLI is not installed/);
    const denied = await getStackTemplate('s', { run: fake({ 'get-template': { code: 254, stderr: 'An error occurred (AccessDenied) when calling the GetTemplate operation: not authorized' } }).run }).catch((e) => e);
    expect(denied).toBeInstanceOf(AwsCliError);
    expect(denied.hint).toContain('--print-policy');
    const never = fake({});
    await expect(getStackTemplate('--endpoint-url=http://evil', { run: never.run })).rejects.toThrow(/not a stack name/);
    await expect(getStackTemplate('ok', { run: never.run, profile: 'a b' })).rejects.toThrow(/can't be used/);
    expect(never.calls).toEqual([]);
  });

  test('the policy is read-only and lists exactly what import and drift call', () => {
    const actions = IMPORT_POLICY.Statement.flatMap((s) => [...s.Action]);
    expect(actions).toEqual(['cloudformation:GetTemplate', 'cloudformation:DescribeStacks', 'cloudformation:DetectStackDrift', 'cloudformation:DetectStackResourceDrift', 'cloudformation:DescribeStackDriftDetectionStatus', 'cloudformation:DescribeStackResourceDrifts', 'cloudformation:ListStackResources', 'cloudformation:BatchDescribeTypeConfigurations']);
    expect(actions.every((a) => /^cloudformation:(Get|Describe|List|Detect|BatchDescribe)/.test(a))).toBe(true);
  });

  describe('the command', () => {
    let dir: string;
    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-import-'));
    });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
    const invoke = async (flags: CommandContext['flags'], run?: CommandRunner) => {
      let out = '';
      let err = '';
      const ctx: CommandContext = { cwd: dir, args: [], flags, out: (t) => (out += t), err: (t) => (err += t), color: false, confirm: async () => false, interactive: false, env: {} };
      const code = await importCommands(run ? { run } : {})[0].run(ctx);
      return { code, out, err };
    };

    test('--stack writes a diagram and says what was imported', async () => {
      const { run } = fake({ 'get-template': { stdout: JSON.stringify({ TemplateBody: `${body}  Thing:\n    Type: AWS::Glue::Job\n` }) } });
      const r = await invoke({ stack: 'orders-prod' }, run);
      expect(r).toMatchObject({ code: 0, err: '' });
      expect(r.out).toContain("Imported from stack 'orders-prod' (original template): 1 resource, 0 arrows, 1 plain box");
      expect(r.out).toContain('+ Orders  (SQS queue)');
      expect(r.out).toContain('? Thing  (AWS::Glue::Job)');
      expect(memoryProject({ 'app.drawio': fs.readFileSync(path.join(dir, 'architecture.drawio'), 'utf-8') }).plan().model.resources.map((x) => x.logicalId)).toEqual(['Orders']);
    });

    test('refuses to replace an existing file unless --force, and never writes outside the project', async () => {
      fs.writeFileSync(path.join(dir, 'template.yaml'), body);
      fs.writeFileSync(path.join(dir, 'mine.drawio'), 'precious');
      const refused = await invoke({ out: 'mine.drawio' });
      expect(refused.code).toBe(1);
      expect(refused.err).toContain("'mine.drawio' already exists");
      expect(fs.readFileSync(path.join(dir, 'mine.drawio'), 'utf-8')).toBe('precious');
      expect((await invoke({ out: 'mine.drawio', force: true })).code).toBe(0);
      expect(fs.readFileSync(path.join(dir, 'mine.drawio'), 'utf-8')).toContain('avz-Orders');
      await expect(invoke({ out: '../escape.drawio' })).rejects.toThrow(/outside the project folder/);
    });

    test('--update changes the diagram in place and lists what was added and marked', async () => {
      fs.writeFileSync(path.join(dir, 'template.yaml'), body);
      fs.writeFileSync(path.join(dir, 'app.drawio'), drawio({ shapes: [{ id: 'gone', type: 'topic', label: 'Gone' }] }));
      const r = await invoke({ update: 'app.drawio' });
      expect(r.code).toBe(0);
      expect(r.out).toContain('Updated app.drawio from template.yaml. Existing shapes were not moved.');
      expect(r.out).toContain('+ Orders');
      expect(r.out).toContain('? Gone');
      const json = await invoke({ update: 'app.drawio', json: true });
      expect(JSON.parse(json.out)).toMatchObject({ changed: false, added: [], unmatched: ['Gone'] });
    });

    test('--print-policy prints the policy; --json prints the result; a missing template is a plain error', async () => {
      expect(JSON.parse((await invoke({ 'print-policy': true })).out)).toEqual(IMPORT_POLICY);
      await expect(invoke({})).rejects.toThrow(/'template.yaml' does not exist/);
      fs.writeFileSync(path.join(dir, 'template.yaml'), body);
      const r = await invoke({ json: true, out: 'x.drawio' });
      expect(JSON.parse(r.out)).toMatchObject({ source: 'template.yaml', diagram: 'x.drawio', resources: [{ logicalId: 'Orders', kind: 'aws.sqs.queue' }], connections: [], notes: [] });
    });
  });
});

test('main() does not know the command until it is registered; the module exports it ready to register', () => {
  // src/cli/commands/index.ts is owned by someone else: this only checks the shape of what it will import.
  const [command] = importCommands();
  expect(command.name).toBe('import');
  expect(Object.keys(command.flags)).toEqual(expect.arrayContaining(['template', 'stack', 'out', 'update', 'json', 'force']));
  expect(typeof main).toBe('function');
});
