import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';
import { drawio, memoryProject } from '../testing.js';
import { extractDrawioFromPng, parseDrawio } from '../core/parser/drawio.js';
import { Diagnostics } from '../core/diagnostics.js';
import { planProject } from '../node/project.js';
import { applyDiagramEdits } from '../core/diagram-edit.js';
import { compressDrawio } from '../testing.js';
import { main } from '../cli/main.js';

const diagram = drawio({ shapes: [{ id: 'f', type: 'function', label: 'Worker' }, { id: 'q', type: 'queue', label: 'Jobs' }], edges: [{ id: 'e', from: 'q', to: 'f' }] });
const escapeAttr = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function png(text: string, compressed: boolean): Uint8Array {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    let crc = 0xffffffff;
    for (const b of body) crc = crcTable[(crc ^ b) & 0xff] ^ (crc >>> 8);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE((crc ^ 0xffffffff) >>> 0, body.length + 4);
    return out;
  };
  const payload = Buffer.from(encodeURIComponent(text), 'latin1');
  const textChunk = compressed
    ? chunk('zTXt', Buffer.concat([Buffer.from('mxfile\0\0', 'latin1'), zlib.deflateSync(payload)]))
    : chunk('tEXt', Buffer.concat([Buffer.from('mxfile\0', 'latin1'), payload]));
  return new Uint8Array(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', Buffer.alloc(13)), textChunk, chunk('IEND', Buffer.alloc(0))]));
}

describe('file formats', () => {
  test('.drawio.svg: the diagram embedded in an SVG is read', () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" content="${escapeAttr(diagram)}"><rect/></svg>`;
    const p = memoryProject({ 'app.drawio.svg': svg }, undefined, undefined, 'app.drawio.svg').plan();
    expect(p.model.resources.map((r) => r.logicalId)).toEqual(['Jobs', 'Worker']);
    expect(p.model.connections).toHaveLength(1);
  });

  test('an SVG without a diagram is reported', () => {
    const d = new Diagnostics();
    parseDrawio('<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>', 'x.svg', d);
    expect(d.items[0]).toMatchObject({ code: 'AVZ101' });
    expect(d.items[0].hint).toContain('Include a copy of my diagram');
  });

  test.each([['tEXt', false], ['zTXt', true]])('.drawio.png: the diagram embedded in a %s chunk is read', (_name, compressed) => {
    expect(extractDrawioFromPng(png(diagram, compressed as boolean))).toBe(diagram);
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-png-')));
    try {
      fs.writeFileSync(path.join(root, 'app.drawio.png'), png(diagram, compressed as boolean));
      expect(planProject({ root }).model.resources.map((r) => r.logicalId)).toEqual(['Jobs', 'Worker']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('a PNG without a diagram, or a damaged one, gives nothing and does not throw', () => {
    expect(extractDrawioFromPng(new Uint8Array([1, 2, 3]))).toBeUndefined();
    expect(extractDrawioFromPng(png(diagram, false).slice(0, 40))).toBeUndefined();
  });

  test('a bare <mxGraphModel> file is read', () => {
    const inner = /<mxGraphModel>[\s\S]*<\/mxGraphModel>/.exec(diagram)![0];
    expect(memoryProject({ 'app.drawio': inner }).plan().model.resources).toHaveLength(2);
  });

  test('plain-text labels keep their line breaks; HTML labels are cleaned', () => {
    const text = `<mxfile><diagram id="d"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>
      <mxCell id="b" value="Bus" style="shape=mxgraph.aws4.eventbridge_custom_event_bus_resource;" vertex="1" parent="1"/>
      <mxCell id="f" value="&lt;div&gt;&lt;b&gt;Work&lt;/b&gt;er&lt;/div&gt;" style="shape=mxgraph.aws4.lambda_function;html=1;" vertex="1" parent="1"/>
      <mxCell id="e" value="source=a&#10;detail-type=Placed" edge="1" source="b" target="f" parent="1"/>
    </root></mxGraphModel></diagram></mxfile>`;
    const p = memoryProject({ 'app.drawio': text }).plan();
    expect(p.model.resources.map((r) => r.label)).toEqual(['Bus', 'Worker']);
    expect(p.model.connections[0].filters).toEqual({ source: ['a'], 'detail-type': ['Placed'] });
  });

  test('malformed XML is reported with a line number', () => {
    const d = new Diagnostics();
    parseDrawio('<mxfile>\n<diagram>\n<mxGraphModel><root>\n<mxCell id="1"\n</root></mxGraphModel></diagram></mxfile>', 'x.drawio', d);
    expect(d.items[0].code).toBe('AVZ101');
    expect(d.items[0].line).toBeGreaterThan(1);
  });

  test('empty pages and a page with one shape are fine', () => {
    const text = '<mxfile><diagram id="a" name="Empty"><mxGraphModel><root/></mxGraphModel></diagram><diagram id="b" name="One"><mxGraphModel><root><mxCell id="x" value="Solo" style="shape=mxgraph.aws4.topic;" vertex="1"/></root></mxGraphModel></diagram></mxfile>';
    const p = memoryProject({ 'app.drawio': text }).plan();
    expect(p.model.stats.pages).toBe(2);
    expect(p.model.resources.map((r) => r.logicalId)).toEqual(['Solo']);
  });
});

describe('editing diagrams', () => {
  const shape = (cellId: string) => ({ file: 'app.drawio', pageId: 'page1', cellId });

  test('a label and a property are changed, and nothing else', () => {
    const edited = applyDiagramEdits(diagram, [{ op: 'setLabel', shape: shape('q'), value: 'Work "Queue" <1>' }, { op: 'setProperty', shape: shape('q'), key: 'dlq', value: 'true' }]);
    const p = memoryProject({ 'app.drawio': edited }).plan();
    const q = p.model.resources.find((r) => r.kind === 'aws.sqs.queue')!;
    expect(q.label).toBe('Work "Queue" <1>');
    expect(q.settings['dlq']).toBe(true);
    expect(p.model.connections).toHaveLength(1);
    // Editing again changes the property in place.
    const again = applyDiagramEdits(edited, [{ op: 'setProperty', shape: shape('q'), key: 'dlq', value: 'false' }]);
    expect(again.match(/dlq=/g)).toHaveLength(1);
    expect(memoryProject({ 'app.drawio': again }).plan().model.resources.find((r) => r.kind === 'aws.sqs.queue')!.settings['dlq']).toBe(false);
  });

  test('compressed diagrams are edited too', () => {
    const edited = applyDiagramEdits(compressDrawio(diagram), [{ op: 'setLabel', shape: shape('f'), value: 'Renamed' }]);
    expect(memoryProject({ 'app.drawio': edited }).plan().model.resources.map((r) => r.label)).toContain('Renamed');
  });

  test('a shape that is not there is an error, not a silent no-op', () => {
    expect(() => applyDiagramEdits(diagram, [{ op: 'setLabel', shape: shape('nope'), value: 'x' }])).toThrow(/not on page/);
    expect(() => applyDiagramEdits(diagram, [{ op: 'setProperty', shape: shape('q'), key: 'bad key"', value: 'x' }])).toThrow(/property name/);
  });

  test('moving a shape into a container keeps where it is drawn', () => {
    const text = drawio({ shapes: [{ id: 'g', type: 'box', label: 'Group', props: { 'aws-viz.kind': 'group' }, x: 100, y: 100, width: 400, height: 300 }, { id: 'f', type: 'function', label: 'Worker', x: 150, y: 160 }] });
    const edited = applyDiagramEdits(text, [{ op: 'setParent', shape: shape('f'), value: 'g' }]);
    const p = memoryProject({ 'app.drawio': edited }).plan();
    const worker = p.model.resources[0];
    expect(worker.containerId).toBeDefined();
    expect(worker.shapes[0].bounds).toMatchObject({ x: 150, y: 160 });
  });
});

describe('deploy (F-23), with stand-ins for the SAM and AWS command lines', () => {
  let root: string;
  let bin: string;
  const run = async (args: string[], answer?: boolean) => {
    let out = '';
    let err = '';
    const code = await main(args, { out: (t) => (out += t), err: (t) => (err += t), isTTY: false, env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env['PATH']}`, FAKE_LOG: path.join(root, 'calls.log'), FAKE_CHANGES: process.env['FAKE_CHANGES'] ?? '[]' }, cwd: root, ...(answer === undefined ? {} : { answer: async () => answer }) });
    return { code, out, err, calls: fs.existsSync(path.join(root, 'calls.log')) ? fs.readFileSync(path.join(root, 'calls.log'), 'utf-8') : '' };
  };
  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-deploy-')));
    bin = path.join(root, '.bin');
    fs.mkdirSync(bin);
    const arn = 'arn:aws:cloudformation:us-east-1:123456789012:changeSet/samcli-deploy1/abc';
    fs.writeFileSync(path.join(bin, 'sam'), `#!/bin/sh\necho "sam $*" >> "$FAKE_LOG"\ncase "$1" in deploy) echo "Changeset created successfully. ${arn}";; esac\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'aws'), `#!/bin/sh\necho "aws $*" >> "$FAKE_LOG"\ncase "$2" in describe-change-set) echo "{\\"StackId\\": \\"demo\\", \\"Changes\\": $FAKE_CHANGES}";; describe-stacks) echo "{\\"Stacks\\": [{\\"StackStatus\\": \\"UPDATE_COMPLETE\\"}]}";; esac\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(root, 'app.drawio'), diagram);
    delete process.env['FAKE_CHANGES'];
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
  const skip = process.platform === 'win32';

  (skip ? test.skip : test)('refuses when generated files are out of date', async () => {
    const r = await run(['deploy', '--yes']);
    expect(r.code).toBe(2);
    expect(r.err).toContain("Run 'aws-viz generate' first");
    expect(r.calls).toBe('');
  });

  (skip ? test.skip : test)('builds, creates a change set without executing it, then executes after confirmation', async () => {
    await run(['generate', '--yes']);
    const refused = await run(['deploy', '--stack-name', 'demo']);
    expect(refused.code).toBe(2);
    expect(refused.calls).toContain('sam deploy --no-execute-changeset');
    expect(refused.calls).not.toContain('execute-change-set');
    fs.rmSync(path.join(root, 'calls.log'));
    const ok = await run(['deploy', '--stack-name', 'demo', '--yes']);
    expect(ok.code).toBe(0);
    expect(ok.calls.split('\n').filter(Boolean).map((l) => l.split(' ').slice(0, 3).join(' '))).toEqual(['sam build --template', 'sam deploy --no-execute-changeset', 'aws cloudformation describe-change-set', 'aws cloudformation describe-stacks', 'aws cloudformation execute-change-set', 'aws cloudformation wait']);
  });

  (skip ? test.skip : test)('asks separately before replacing or deleting stateful resources', async () => {
    await run(['generate', '--yes']);
    process.env['FAKE_CHANGES'] = JSON.stringify([{ ResourceChange: { Action: 'Remove', LogicalResourceId: 'Jobs', ResourceType: 'AWS::SQS::Queue' } }, { ResourceChange: { Action: 'Modify', Replacement: 'True', LogicalResourceId: 'Items', ResourceType: 'AWS::DynamoDB::Table' } }, { ResourceChange: { Action: 'Modify', Replacement: 'False', LogicalResourceId: 'Worker', ResourceType: 'AWS::Lambda::Function' } }]);
    const r = await run(['deploy', '--yes']);
    expect(r.code).toBe(2);
    expect(r.out).toContain('! DELETE Jobs (AWS::SQS::Queue)');
    expect(r.out).toContain('! REPLACE Items (AWS::DynamoDB::Table)');
    expect(r.out).not.toContain('Worker (');
    expect(r.calls).not.toContain('execute-change-set');
    expect((await run(['deploy', '--yes', '--allow-data-loss'])).code).toBe(0);
  });
});
