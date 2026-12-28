import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { CommandContext } from '../cli/command.js';
import { importCommands } from '../cli/commands/import.js';
import { Diagnostics } from '../core/diagnostics.js';
import { importToDrawio, updateDiagram } from '../core/import/index.js';
import { defaultCatalog } from '../core/kinds/index.js';
import { parseDrawio } from '../core/parser/drawio.js';
import { readYaml } from '../core/yaml/cfn.js';
import { drawio, memoryProject, TestPage } from '../testing.js';

/** `import --update`, on projects as they are on disk. */
const catalog = defaultCatalog();
let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-update-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const invoke = async (flags: CommandContext['flags']) => {
  let out = '';
  let err = '';
  const ctx: CommandContext = { cwd: dir, args: [], flags, out: (t) => (out += t), err: (t) => (err += t), color: false, confirm: async () => false, interactive: false, env: {} };
  const code = await importCommands()[0].run(ctx);
  return { code, out, err };
};
const write = (files: Record<string, string>) => {
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
};
const read = (name: string) => fs.readFileSync(path.join(dir, name), 'utf-8');

const page = (label: string): TestPage => ({ shapes: [{ id: 'f', type: 'function', label: 'Get Items' }, { id: 't', type: 'table', label }], edges: [{ from: 'f', to: 't', label: 'read' }] });

test('a shape whose label changed is still found, by the name in the lock file', async () => {
  const project = memoryProject({ 'app.drawio': drawio(page('Orders')) });
  project.generate();
  project.files['app.drawio'] = drawio(page('Customer Orders'));
  project.generate();
  write(project.files);
  // However the path is written, it is the diagram the lock file knows.
  for (const update of ['app.drawio', './app.drawio']) {
    const r = await invoke({ update, json: true });
    expect(JSON.parse(r.out)).toMatchObject({ changed: false, added: [], addedArrows: [], unmatched: [] });
  }
});

test('a marked shape can be planned: the mark is not a setting', () => {
  const project = memoryProject({ 'app.drawio': drawio(page('Orders')) });
  project.generate();
  const more = page('Orders');
  more.shapes.push({ id: 'q', type: 'queue', label: 'Jobs' });
  const updated = updateDiagram(drawio(more), readYaml(project.files['template.yaml']).value, { catalog, file: 'app.drawio' });
  expect(updated.unmatched).toEqual(['Jobs']);
  project.files['app.drawio'] = updated.drawio;
  const plan = project.generate();
  expect(plan.changeSet.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
  expect(project.files['template.yaml']).toContain('Jobs:');
});

describe('stack boxes', () => {
  const stacks = (): TestPage => ({
    shapes: [
      { id: 's', type: 'box', label: 'Orders', props: { 'aws-viz.kind': 'stack' }, x: 40, y: 40, width: 600, height: 300 },
      { id: 'f', type: 'function', label: 'Work', parent: 's', x: 40, y: 40 },
      { id: 't', type: 'table', label: 'Items', parent: 's', x: 240, y: 40 },
      { id: 'timer', type: 'schedule', label: 'Nightly', parent: 's', x: 40, y: 180, props: { expression: 'rate(1 day)' } },
      { id: 'q', type: 'queue', label: 'Jobs', x: 800, y: 40 },
    ],
    edges: [{ from: 'f', to: 't', label: 'write' }, { from: 'timer', to: 'f' }, { from: 'f', to: 'q' }],
  });

  test('right after generate, nothing in them is marked and nothing is added', async () => {
    const project = memoryProject({ 'app.drawio': drawio(stacks()) });
    expect(project.generate().blocked).toBe(false);
    write(project.files);
    const r = JSON.parse((await invoke({ update: 'app.drawio', json: true })).out);
    expect(r).toMatchObject({ changed: false, added: [], unmatched: [] });
    // Something that really is not in the nested template is still marked.
    const more = stacks();
    more.shapes.push({ id: 'x', type: 'queue', label: 'Extra', parent: 's', x: 440, y: 40 });
    write({ 'app.drawio': drawio(more) });
    expect(JSON.parse((await invoke({ update: 'app.drawio', json: true })).out).unmatched).toEqual(['Extra']);
  });

  test('without the nested templates they are left out of the comparison, with a note', () => {
    const project = memoryProject({ 'app.drawio': drawio(stacks()) });
    project.generate();
    const r = updateDiagram(project.files['app.drawio'], readYaml(project.files['template.yaml']).value, { catalog, file: 'app.drawio' });
    expect(r.unmatched).toEqual([]);
    expect(r.notes.map((n) => n.message)).toContainEqual(expect.stringContaining('Shapes in stack boxes were not compared'));
  });
});

test('arrows and shapes that only show the template are not drawn a second time', () => {
  const template = `
Resources:
  Worker: { Type: AWS::Serverless::Function, Properties: { Environment: { Variables: { T: !Ref Cache } } } }
  Jobs: { Type: AWS::SQS::Queue }
  Cache: { Type: AWS::DynamoDB::Table }
  M: { Type: AWS::Lambda::EventSourceMapping, Properties: { EventSourceArn: !GetAtt Jobs.Arn, FunctionName: !Ref Worker } }
  Chat: { Type: AWS::ApiGatewayV2::Api, Properties: { Name: chat, ProtocolType: WEBSOCKET } }
`;
  const first = importToDrawio(template, { catalog }).drawio;
  const again = updateDiagram(first, readYaml(template).value, { catalog, file: 'app.drawio' });
  expect(again).toMatchObject({ added: [], addedArrows: [], unmatched: [] });
  expect(again.drawio).toBe(first);
});

test('new cells go on the layer the file has, whatever it is called', () => {
  const source = drawio(page('Orders')).replace('<mxCell id="1" parent="0"/>', '<mxCell id="notes" parent="0" style="locked=1;"/><mxCell id="main" parent="0"/>').replace(/parent="1"/g, 'parent="main"');
  const template = { Resources: { GetItems: { Type: 'AWS::Serverless::Function', Properties: { Policies: [{ SQSSendMessagePolicy: { QueueName: { 'Fn::GetAtt': ['Audit', 'QueueName'] } } }] } }, Orders: { Type: 'AWS::DynamoDB::Table' }, Audit: { Type: 'AWS::SQS::Queue' } } };
  const cells = parseDrawio(updateDiagram(source, template, { catalog }).drawio, 'd', new Diagnostics()).pages[0].cells;
  expect(cells.find((c) => c.id === 'avz-Audit')!.parentId).toBe('main');
  expect(cells.filter((c) => c.type === 'edge').map((c) => c.parentId)).toEqual(['main', 'main']);
});

describe('files', () => {
  const template = 'Resources:\n  Orders:\n    Type: AWS::SQS::Queue\n';

  test('the folder of --out is created, for a new diagram and for an update', async () => {
    write({ 'template.yaml': template, 'app.drawio': drawio({ shapes: [] }) });
    expect((await invoke({ out: 'docs/new.drawio' })).code).toBe(0);
    expect(read('docs/new.drawio')).toContain('avz-Orders');
    expect((await invoke({ update: 'app.drawio', out: 'other/deep/y.drawio' })).code).toBe(0);
    expect(read('other/deep/y.drawio')).toContain('avz-Orders');
  });

  test('a picture with a diagram inside is refused, not reported as updated', async () => {
    const inner = drawio({ shapes: [] });
    const svg = `<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg" content="${inner.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')}"><g/></svg>`;
    write({ 'template.yaml': template, 'app.drawio.svg': svg });
    fs.writeFileSync(path.join(dir, 'app.drawio.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]));
    for (const update of ['app.drawio.svg', 'app.drawio.png']) {
      const r = await invoke({ update });
      expect(r.code).toBe(1);
      expect(r.err).toContain('is a picture with a diagram inside');
    }
    expect(read('app.drawio.svg')).toBe(svg);
  });

  test('a diagram that cannot be read is a problem, not a success', async () => {
    write({ 'template.yaml': template, 'app.drawio': '<mxfile><diagram' });
    expect((await invoke({ update: 'app.drawio' })).code).toBe(1);
  });
});

test('a diagram that is not UTF-8 is not updated', async () => {
  const project = memoryProject({ 'app.drawio': drawio(page('Orders')) });
  project.generate();
  write(project.files);
  const template = read('template.yaml').replace('Resources:\n', 'Resources:\n  Jobs:\n    Type: AWS::SQS::Queue\n');
  write({ 'template.yaml': template });
  const file = path.join(dir, 'app.drawio');
  const before = Buffer.concat([Buffer.from('<!-- Caf\xe9 -->\n', 'latin1'), fs.readFileSync(file)]);
  fs.writeFileSync(file, before);
  await expect(invoke({ update: 'app.drawio' })).rejects.toThrow(/AVZ422.*app\.drawio/);
  expect(fs.readFileSync(file).equals(before)).toBe(true);
  // The same update goes through once the file is UTF-8.
  fs.writeFileSync(file, before.toString('latin1'));
  expect((await invoke({ update: 'app.drawio' })).code).toBe(0);
  expect(read('app.drawio')).toContain('Jobs');
});
