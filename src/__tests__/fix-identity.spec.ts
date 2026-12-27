import { drawio, memoryProject, TestPage, TestShape } from '../testing.js';
import { AWSViz } from '../legacy.js';
import type { Plan } from '../core/plan.js';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const one = (type: string, label: string, props?: Record<string, string>): TestPage => ({ shapes: [{ id: 'x', type, label, ...(props ? { props } : {}) }] });
const ids = (p: Plan) => p.model.resources.map((r) => r.logicalId).sort();
const codes = (p: Plan) => p.changeSet.diagnostics.map((d) => d.code);
const errors = (p: Plan) => p.changeSet.diagnostics.filter((d) => d.severity === 'error').map((d) => d.code);
const message = (p: Plan, code: string) => p.changeSet.diagnostics.find((d) => d.code === code)?.message ?? '';
const inTemplate = (p: Plan) => Object.keys(p.template['Resources'] as object).sort();

describe('names of a project from aws-viz 0.0.x', () => {
  const template = [
    "AWSTemplateFormatVersion: '2010-09-09'",
    'Transform: AWS::Serverless-2016-10-31',
    'Resources:',
    '  users:',
    '    Type: AWS::DynamoDB::Table',
    '    DeletionPolicy: Retain',
    '    Properties:',
    '      BillingMode: PAY_PER_REQUEST',
    '      AttributeDefinitions: [{ AttributeName: PK, AttributeType: S }, { AttributeName: SK, AttributeType: S }]',
    '      KeySchema: [{ AttributeName: PK, KeyType: HASH }, { AttributeName: SK, KeyType: RANGE }]',
    '  getUsers:',
    '    Type: AWS::Serverless::Function',
    '    Properties:',
    '      CodeUri: build/getUsers',
    '      Handler: getUsers.Handler',
    '  oldstuff:',
    '    Type: AWS::S3::Bucket',
    '',
  ].join('\n');
  const page: TestPage = {
    shapes: [{ id: 'f', type: 'function', label: 'getUsers' }, { id: 't', type: 'table', label: 'users' }, { id: 'b', type: 'bucket', label: 'old stuff' }],
    edges: [{ from: 'f', to: 't', label: 'read' }],
  };

  test('resources in the template keep their names, and none is created twice', () => {
    const project = memoryProject({ 'app.drawio': drawio(page), 'template.yaml': template });
    const p = project.generate();
    expect(p.blocked).toBe(false);
    expect(ids(p)).toEqual(['getUsers', 'oldstuff', 'users']);
    expect(codes(p)).not.toContain('AVZ406');
    expect(project.files['template.yaml']).not.toMatch(/^ {2}(GetUsers|Users|OldStuff):/m);
    expect(project.plan().changeSet.files).toEqual([]);
  });

  test('a name of another type is not taken over', () => {
    const p = memoryProject({ 'app.drawio': drawio(one('queue', 'users')), 'template.yaml': template }).plan();
    expect(ids(p)).toEqual(['Users']);
  });

  test('updateWorkspace keeps them too', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'avz-names-'));
    try {
      fs.writeFileSync(path.join(root, 'app.drawio'), drawio(one('table', 'users')));
      fs.writeFileSync(path.join(root, 'template.yaml'), template);
      new AWSViz().updateWorkspace(path.join(root, 'app.drawio'), root);
      expect(fs.readFileSync(path.join(root, 'template.yaml'), 'utf-8')).not.toMatch(/^ {2}Users:/m);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('a lost lock file keeps the names of a nested stack', () => {
    const boxed: TestPage = { shapes: [{ id: 's', type: 'box', label: 'data', props: { 'aws-viz.kind': 'stack' } }, { id: 't', type: 'table', label: 'users', parent: 's' }] };
    const project = memoryProject({ 'app.drawio': drawio(boxed) });
    project.generate();
    project.files['template.Data.yaml'] = project.files['template.Data.yaml'].replace(/\bUsers\b/g, 'users');
    delete project.files['aws-viz.lock.json'];
    expect(ids(project.plan())).toEqual(['users']);
  });
});

describe('which shapes are the same resource', () => {
  test('two routes that differ only in punctuation are two routes', () => {
    const p = memoryProject({
      'app.drawio': drawio({
        shapes: [{ id: 'a', type: 'endpoint', label: 'GET /user/name' }, { id: 'b', type: 'endpoint', label: 'GET /username' }, { id: 'f', type: 'function', label: 'Get' }],
        edges: [{ id: 'e1', from: 'a', to: 'f' }, { id: 'e2', from: 'b', to: 'f' }],
      }),
    }).plan();
    expect(errors(p)).toEqual([]);
    expect(codes(p)).toContain('AVZ205');
    const text = JSON.stringify(p.template);
    expect(text).toContain('"Path":"/user/name"');
    expect(text).toContain('"Path":"/username"');
  });

  test('the case of a path counts, the case and spacing of a method do not', () => {
    const shapes = ['GET /Items', 'GET /items', 'get  /items'].map((label, i): TestShape => ({ id: `r${i}`, type: 'endpoint', label }));
    const p = memoryProject({ 'app.drawio': drawio({ shapes }) }).plan();
    expect(p.model.resources.map((r) => r.shapes.length).sort()).toEqual([1, 2]);
  });

  test('names that differ only in letters of another script are two functions', () => {
    const p = memoryProject({ 'app.drawio': drawio({ shapes: [{ id: 'a', type: 'function', label: '注文 API' }, { id: 'b', type: 'function', label: '支払い API' }] }) }).plan();
    expect(ids(p)).toEqual(['API', 'APIFunction']);
    expect(codes(p)).toContain('AVZ205');
  });

  test('case and extra spaces still make no difference', () => {
    const p = memoryProject({ 'app.drawio': drawio({ shapes: [{ id: 'a', type: 'table', label: 'Order Items' }, { id: 'b', type: 'table', label: 'order  items' }] }) }).plan();
    expect(ids(p)).toEqual(['OrderItems']);
  });

  test('functions never get names that differ only in case, because their folders would be the same on some systems', () => {
    const p = memoryProject({ 'app.drawio': drawio({ shapes: [{ id: 'a', type: 'function', label: 'Getusers' }, { id: 'b', type: 'function', label: 'Get Users' }] }) }).plan();
    expect(new Set(ids(p).map((x) => x.toLowerCase())).size).toBe(2);
  });

  test.each([['table', 'error'], ['function', 'warning']])('shapes that an older version joined into one %s are pointed out', (type, severity) => {
    const project = memoryProject({ 'app.drawio': drawio(one(type, 'Order Items')) });
    project.generate();
    const lock = JSON.parse(project.files['aws-viz.lock.json']);
    const [entry] = Object.values(lock.resources) as Array<{ shapes: unknown[] }>;
    entry.shapes.push({ file: 'app.drawio', page: 'page1', cell: 'y' });
    project.files['aws-viz.lock.json'] = JSON.stringify(lock);
    const second = (props?: Record<string, string>): TestPage => ({ shapes: [...one(type, 'Order Items').shapes, { id: 'y', type, label: 'Order-Items', ...(props ? { props } : {}) }] });
    project.files['app.drawio'] = drawio(second());
    const p = project.plan();
    expect(ids(p)).toContain('OrderItems');
    expect(p.changeSet.diagnostics.find((d) => d.code === 'AVZ220')?.severity).toBe(severity);
    const other = ids(p).find((x) => x !== 'OrderItems')!;
    project.files['app.drawio'] = drawio(second({ logicalId: other }));
    expect(codes(project.plan())).not.toContain('AVZ220');
  });
});

describe('logicalId on a shape', () => {
  test('a copy that kept it but has a new label is an error, not a silent merge', () => {
    const p = memoryProject({
      'app.drawio': drawio({ shapes: [{ id: 'a', type: 'function', label: 'Order Worker', props: { logicalId: 'OrderWorker' } }, { id: 'b', type: 'function', label: 'Refund Worker', props: { logicalId: 'OrderWorker' } }] }),
    }).plan();
    expect(errors(p)).toEqual(['AVZ211']);
    expect(message(p, 'AVZ211')).toMatch(/Order Worker.*Refund Worker.*logicalId=OrderWorker/);
  });

  test('a shape without it joins the one of the same name that has it', () => {
    const p = memoryProject({
      'app.drawio': drawio([
        { shapes: [{ id: 'f', type: 'function', label: 'Write' }, { id: 't', type: 'table', label: 'Orders' }], edges: [{ from: 'f', to: 't', label: 'write' }] },
        { shapes: [{ id: 'g', type: 'function', label: 'Read' }, { id: 'u', type: 'table', label: 'Orders', props: { logicalId: 'OrdersTable' } }], edges: [{ from: 'g', to: 'u', label: 'read' }] },
      ]),
    }).plan();
    expect(ids(p)).toEqual(['OrdersTable', 'Read', 'Write']);
    expect(new Set(p.model.connections.map((c) => c.to)).size).toBe(1);
  });

  test('two that are deployed already stay two, with a warning', () => {
    const project = memoryProject({ 'app.drawio': drawio({ shapes: [{ id: 'a', type: 'table', label: 'Orders' }, { id: 'b', type: 'table', label: 'Archive', props: { logicalId: 'OrdersTable' } }] }) });
    project.generate();
    project.files['app.drawio'] = drawio({ shapes: [{ id: 'a', type: 'table', label: 'Orders' }, { id: 'b', type: 'table', label: 'Orders', props: { logicalId: 'OrdersTable' } }] });
    const p = project.plan();
    expect(ids(p)).toEqual(['Orders', 'OrdersTable']);
    expect(codes(p)).toContain('AVZ221');
    expect(p.blocked).toBe(false);
  });

  test.each(['orders-table', 'Orders Table', '1abc'])('%s is refused', (logicalId) => {
    const p = memoryProject({ 'app.drawio': drawio(one('table', 'Orders', { logicalId })) }).plan();
    expect(errors(p)).toEqual(['AVZ203']);
    expect(message(p, 'AVZ203')).toContain(logicalId);
  });
});

describe('a name that was a resource of another type', () => {
  const table = () => {
    const project = memoryProject({ 'app.drawio': drawio(one('table', 'Orders')) });
    project.generate();
    return project;
  };

  test('the new resource gets a logical ID of its own, and removing the old one is still asked about', () => {
    const project = table();
    project.files['app.drawio'] = drawio(one('bucket', 'Orders'));
    const p = project.plan();
    expect(p.blocked).toBe(true);
    expect(errors(p)).toEqual(['AVZ403']);
    expect(p.changeSet.resources.map((r) => `${r.op} ${r.logicalId}`)).toEqual(['remove Orders', 'add OrdersBucket']);
    expect(project.generate({ allowRemove: ['Orders'] }).blocked).toBe(false);
    expect(inTemplate(project.plan())).toEqual(['OrdersBucket']);
    expect(project.plan().changeSet.files).toEqual([]);
  });

  test('a logicalId that asks for it is refused, whatever is confirmed', () => {
    const project = table();
    project.files['app.drawio'] = drawio(one('bucket', 'Orders', { logicalId: 'Orders' }));
    const p = project.plan({ allowRemove: ['*'] });
    expect(errors(p)).toEqual(['AVZ223']);
    expect(p.blocked).toBe(true);
  });
});
