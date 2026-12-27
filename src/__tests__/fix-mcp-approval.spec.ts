import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PassThrough } from 'stream';
import { createServer, handle, runStdio } from '../mcp/server.js';
import { applyPlan } from '../node/apply.js';
import { planProject } from '../node/project.js';
import { drawio } from '../testing.js';

let root: string;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-mcp-')));
  fs.writeFileSync(path.join(root, 'app.drawio'), drawio({ shapes: [{ id: 'f', type: 'function', label: 'Worker' }] }));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
const config = (value: unknown) => fs.writeFileSync(path.join(root, 'aws-viz.config.json'), JSON.stringify(value));

describe('an approval holds for one plan only', () => {
  const call = (args: Record<string, unknown>) => {
    const reply = handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'generate', arguments: args } }, createServer({ cwd: root })) as { result: { isError: boolean; content: Array<{ text: string }> } };
    return { isError: reply.result.isError, text: reply.result.content.map((c) => c.text).join('\n') };
  };
  const hashOf = (text: string) => /inputHash: ([0-9a-f]{64})/.exec(text)![1];

  test.each<[string, unknown]>([
    ['a default', { version: 1, defaults: { 'aws.lambda.function': { memory: 10240 } } }],
    ['alarms', { version: 1, alarms: true }],
    ['a layer from another account', { version: 1, legacy: { lambdaXRayTracingLayer: 'arn:aws:lambda:eu-west-1:111122223333:layer:x:1' } }],
  ])('a config that changes %s needs a new one', (_name, changed) => {
    config({ version: 1 });
    const approved = hashOf(call({}).text);
    config(changed);
    const refused = call({ confirm_hash: approved });
    expect(refused).toMatchObject({ isError: true, text: expect.stringContaining('files changed since the plan') });
    expect(fs.existsSync(path.join(root, 'template.yaml'))).toBe(false);
    expect(call({ confirm_hash: hashOf(refused.text) }).isError).toBe(false);
    expect(fs.existsSync(path.join(root, 'template.yaml'))).toBe(true);
  });

  test('a config saved while the command line waits for an answer stops the write', () => {
    const plan = planProject({ root });
    config({ version: 1, alarms: true });
    expect(() => applyPlan(root, plan)).toThrow(/aws-viz\.config\.json' changed since/);
  });
});

describe('messages on standard input', () => {
  const serve = async (...chunks: Array<string | Buffer>) => {
    const input = new PassThrough();
    const output = new PassThrough();
    const done = runStdio(createServer({ cwd: root }), input, output);
    for (const c of chunks) input.write(c);
    input.end();
    await done;
    output.end();
    let text = '';
    for await (const c of output) text += String(c);
    return text.trim().split('\n').map((l) => JSON.parse(l) as Record<string, any>);
  };
  const ping = (id: string) => JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' });

  // Node.js 24 and later split lines at U+2028, and every version at a lone carriage return, which JSON allows between values.
  test.each([['U+2028', ping('a\u2028b'), 'a\u2028b'], ['U+2029', ping('a\u2029b'), 'a\u2029b'], ['a carriage return', ping('a').replace(',', ',\r'), 'a']])('a message with %s stays one message', async (_name, message, id) => {
    expect(await serve(`${message}\n`)).toEqual([{ jsonrpc: '2.0', id, result: {} }]);
  });

  test('messages are found in any chunks, with either line ending, and without a last one', async () => {
    const bytes = Buffer.from(`${ping('ä')}\r\n\n${ping('2')}\n${ping('3')}`);
    const at = bytes.indexOf(0xc3) + 1;
    expect((await serve(bytes.subarray(0, at), bytes.subarray(at))).map((r) => r['id'])).toEqual(['ä', '2', '3']);
  });
});
