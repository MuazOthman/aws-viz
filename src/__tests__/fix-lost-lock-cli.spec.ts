import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { main } from '../cli/main.js';
import { drawio, TestPage } from '../testing.js';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-lost-lock-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
const file = (name: string) => path.join(dir, name);
const draw = (page: TestPage, name = 'app.drawio') => fs.writeFileSync(file(name), drawio(page));
async function cli(...args: string[]) {
  let out = '';
  const log = (t: string) => void (out += t);
  const code = await main(args, { cwd: dir, out: log, err: log, env: {}, isTTY: false });
  return { code, out };
}
const LOCK = 'aws-viz.lock.json';
const orders = (label: string, props: Record<string, string> = {}): TestPage => ({ shapes: [{ id: 'f', type: 'function', label: 'Worker' }, { id: 't', type: 'table', label, props }], edges: [{ from: 'f', to: 't', label: 'read' }] });

describe('a renamed table, and no lock file', () => {
  beforeEach(async () => {
    draw(orders('Orders'));
    expect((await cli('generate', '--yes')).code).toBe(0);
    draw(orders('Customer Orders'));
    expect((await cli('generate', '--yes')).code).toBe(0);
    fs.rmSync(file(LOCK));
  });

  test('lock --repair stops and writes nothing, until logicalId answers', async () => {
    const r = await cli('lock', '--repair');
    expect(r.code).toBe(1);
    expect(r.out).toContain('AVZ427');
    expect(fs.existsSync(file(LOCK))).toBe(false);
    draw(orders('Customer Orders', { logicalId: 'Orders' }));
    expect((await cli('lock', '--repair')).code).toBe(0);
    const template = fs.readFileSync(file('template.yaml'), 'utf-8');
    expect((await cli('generate', '--yes')).code).toBe(0);
    expect(fs.readFileSync(file('template.yaml'), 'utf-8')).toBe(template);
  });

  test('adopt, for a project that never had one, goes on with a warning', async () => {
    const r = await cli('adopt');
    expect(r.code).toBe(0);
    expect(r.out).toContain('AVZ427');
  });

  test('generate asks before it writes an empty twin', async () => {
    const before = fs.readFileSync(file('template.yaml'), 'utf-8');
    const r = await cli('generate', '--yes');
    expect(r.code).toBe(1);
    expect(r.out).toContain('AVZ427');
    expect(fs.readFileSync(file('template.yaml'), 'utf-8')).toBe(before);
    draw(orders('Customer Orders', { logicalId: 'CustomerOrders' }));
    expect((await cli('generate', '--yes')).code).toBe(0);
  });
});

test.each([['lock', '--repair'], ['adopt']])('%s %s counts a route that is in the template, and names one that is not', async (...command) => {
  const page = (routes: string[]): TestPage => ({ shapes: [{ id: 'f', type: 'function', label: 'Worker' }, ...routes.map((label) => ({ id: label, type: 'endpoint', label }))], edges: routes.map((from) => ({ from, to: 'f' })) });
  draw(page(['GET /items']));
  await cli('generate', '--yes');
  if (command[0] === 'adopt') fs.rmSync(file(LOCK));
  const r = await cli(...command);
  expect(r.out).toContain('2 of the 2 resources');
  expect(r.out).not.toContain('Not in the template yet');
  draw(page(['GET /items', 'POST /items']));
  if (command[0] === 'adopt') fs.rmSync(file(LOCK));
  expect((await cli(...command)).out).toContain('Not in the template yet: POSTitems.');
});

test('a diagram that can not be read is an error with a reason', async () => {
  fs.mkdirSync(file('app.drawio'));
  for (const command of ['generate', 'validate', 'plan']) {
    const r = await cli(command);
    expect(r.code).toBe(1);
    expect(r.out).toContain("AVZ423: 'app.drawio' could not be read (EISDIR)");
    expect(r.out).not.toContain('unexpectedly');
  }
});

test('drift for one of two diagrams does not say that the resources of the other were removed', async () => {
  draw(orders('Orders'), 'a.drawio');
  draw({ shapes: [{ id: 'q', type: 'queue', label: 'Report', props: { dlq: 'true' } }] }, 'b.drawio');
  expect((await cli('generate', '--yes')).code).toBe(0);
  const r = await cli('drift', 'a.drawio');
  expect(r.code).toBe(0);
  expect(r.out).not.toContain('removed');
  expect(r.out).toContain('b.drawio was read too');
  // A diagram that is gone really took its resources with it.
  fs.rmSync(file('b.drawio'));
  expect((await cli('drift', 'a.drawio')).out).toContain("'Report' was removed from the diagram");
});

test('adopt counts a resource of another type than aws-viz writes', async () => {
  fs.writeFileSync(file('template.yaml'), 'Transform: AWS::Serverless-2016-10-31\nResources:\n  Tiny: { Type: AWS::Serverless::SimpleTable }\n');
  await cli('import', '--template', 'template.yaml', '--out', 'app.drawio');
  const { out } = await cli('adopt');
  expect(out).toContain('1 of the 1 resources in the diagram is in the template');
  expect(out).not.toContain('Not in the template yet');
});
