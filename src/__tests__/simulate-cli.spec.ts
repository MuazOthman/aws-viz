import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as ts from 'typescript';
import type { CommandContext } from '../cli/command';
import { commands } from '../cli/commands/simulate';
import { drawio } from '../testing';

const DIAGRAM = drawio({
  shapes: [
    { id: 'api', type: 'endpoint', label: 'POST /orders' },
    { id: 'place', type: 'function', label: 'Place Order', props: { 'cost.duration': '100ms' } },
    { id: 'q', type: 'queue', label: 'Work' },
    { id: 'w', type: 'function', label: 'Worker' },
  ],
  edges: [
    { from: 'api', to: 'place' },
    { from: 'place', to: 'q' },
    { from: 'q', to: 'w' },
  ],
});

let dir: string;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-sim-')));
  fs.writeFileSync(path.join(dir, 'app.drawio'), DIAGRAM);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

async function run(args: string[], flags: CommandContext['flags'] = {}): Promise<{ code: number; out: string; err: string }> {
  let out = '';
  let err = '';
  const ctx: CommandContext = { cwd: dir, args, flags, out: (t) => (out += t), err: (t) => (err += t), color: false, confirm: async () => false, interactive: false, env: {} };
  const code = await commands[0].run(ctx);
  return { code, out, err };
}

describe('aws-viz simulate', () => {
  test('event: text, JSON, an event file with assume, and a test file that is never overwritten', async () => {
    const text = await run(['event'], { start: 'POST /orders' });
    expect(text.code).toBe(0);
    expect(text.out).toContain("'POST /orders' → 'Place Order'  [delivered]");
    expect(text.out).toContain('does not run your code');

    fs.writeFileSync(path.join(dir, 'request.json'), JSON.stringify({ method: 'GET', path: '/orders' }));
    const wrong = await run(['event'], { start: 'POSTorders', event: 'request.json', json: true });
    expect(JSON.parse(wrong.out).steps[0]).toMatchObject({ outcome: 'not-triggered' });

    fs.writeFileSync(path.join(dir, 'request.json'), JSON.stringify({ method: 'POST', path: '/orders', assume: { PlaceOrder: { fails: true } } }));
    const failing = JSON.parse((await run(['event'], { start: 'POST /orders', event: 'request.json', json: true })).out);
    expect(failing.event).toEqual({ method: 'POST', path: '/orders' });
    expect(failing.steps[1]).toMatchObject({ from: 'PlaceOrder', outcome: 'not-triggered' });

    const written = await run(['event'], { start: 'POST /orders', 'write-test': 'tests/orders.test.ts' });
    expect(written.code).toBe(0);
    const file = fs.readFileSync(path.join(dir, 'tests/orders.test.ts'), 'utf-8');
    expect(file).toContain("from \"../src/handlers/PlaceOrder/PlaceOrder\"");
    expect(ts.transpileModule(file, { reportDiagnostics: true }).diagnostics).toEqual([]);
    fs.writeFileSync(path.join(dir, 'tests/orders.test.ts'), 'mine');
    const again = await run(['event'], { start: 'POST /orders', 'write-test': 'tests/orders.test.ts' });
    expect(again.code).toBe(1);
    expect(again.err).toContain('already exists');
    expect(fs.readFileSync(path.join(dir, 'tests/orders.test.ts'), 'utf-8')).toBe('mine');
    // The test file stays inside the project.
    await expect(run(['event'], { start: 'POST /orders', 'write-test': '../outside.test.ts' })).rejects.toThrow('AVZ409');
  });

  test('failure and capacity', async () => {
    const failure = await run(['failure'], { break: 'Worker' });
    expect(failure.code).toBe(0);
    expect(failure.out).toContain('Work → Worker');
    expect(failure.out).toContain('4 days (documented default)');

    // 1,000 requests/s × 0.1 s = 100 running at once for Place Order, 10% of the 1,000 default.
    const capacity = await run(['capacity'], { rate: ['POST /orders=1,000/second'], json: true });
    expect(capacity.code).toBe(0);
    const report = JSON.parse(capacity.out);
    expect(report.loads.find((l: any) => l.resource === 'PlaceOrder')).toMatchObject({ invocationsPerSecond: 1000, concurrency: 100 });
    expect((await run(['capacity'], { rate: ['POST /orders=1,000/second'] })).out).toContain('none was read from your account');
  });

  test('mistakes are explained', async () => {
    expect((await run([])).err).toContain('event, failure or capacity');
    expect((await run(['weather'])).code).toBe(1);
    expect((await run(['event'])).err).toContain('--start');
    expect((await run(['failure'])).err).toContain('--break');
    const unknown = await run(['failure'], { break: 'Nope' });
    expect(unknown.code).toBe(1);
    expect(unknown.err).toContain('PlaceOrder');
    expect((await run(['capacity'], { rate: ['nonsense'] })).err).toContain('is not a rate');
    expect((await run(['capacity'], { rate: ['Worker=soon'] })).err).toContain('not understood');
    expect((await run(['capacity'])).err).toContain('No rate was given');
  });
});
