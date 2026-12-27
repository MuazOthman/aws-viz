import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { commands } from '../cli/commands/index.js';
import { drawio } from '../testing.js';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-switch-edits-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
const file = (name: string) => path.join(dir, name);
async function cli(name: string, args: string[], flags: Record<string, string | boolean | string[]>) {
  let out = '';
  const log = (t: string) => (out += t);
  const code = await commands.find((c) => c.name === name)!.run({ cwd: dir, args, flags, out: log, err: log, color: false, confirm: async () => false, interactive: false, env: {} });
  return { code, out };
}
const draw = (table: string) => fs.writeFileSync(file('app.drawio'), drawio({ shapes: [{ id: 'f', type: 'function', label: 'Get' }, { id: 't', type: 'table', label: table }], edges: [{ from: 'f', to: 't' }] }));

test('switch lists hand edits the CDK app would not have, and generate stops until they are confirmed', async () => {
  draw('Items');
  await cli('generate', [], { yes: true });
  const template = fs.readFileSync(file('template.yaml'), 'utf-8').replace('SSEEnabled: true\n', 'SSEEnabled: true\n        KMSMasterKeyId: my-key\n').replace('      Policies:\n', '      Policies:\n        - AWSXRayDaemonWriteAccess\n');
  fs.writeFileSync(file('template.yaml'), template);
  const resources = { Items: { Type: 'AWS::DynamoDB::Table', Properties: {} } };
  fs.writeFileSync(file('sam.json'), JSON.stringify({ Resources: resources }));
  const hint = await cli('switch', ['cdk'], { 'sam-template': 'sam.json' });
  expect(hint.out).toContain("aws-viz generate --yes --accept-diagram '*'");
  expect(hint.out).not.toContain('The diagram has errors');
  fs.writeFileSync(file('cdk.json'), JSON.stringify({ Resources: resources }));
  const flags = { 'sam-template': 'sam.json', 'cdk-template': 'cdk.json' };
  expect(JSON.parse((await cli('switch', ['cdk'], { ...flags, json: true })).out).handEdits).toHaveLength(2);
  const r = await cli('switch', ['cdk'], { ...flags, yes: true });
  expect(r.code).toBe(0);
  expect(r.out).toContain('2 edits made by hand that the CDK app will not have:\n  ! /Resources/Get/Properties/Policies  (changed in template.yaml)\n  ! /Resources/Items/Properties/SSESpecification/KMSMasterKeyId  (added in template.yaml)\n');
  expect(r.out).toContain('who has access');
  const stopped = await cli('generate', [], { yes: true });
  expect(stopped.code).toBe(1);
  expect(stopped.out).toContain('AVZ425');
  expect(fs.existsSync(file('lib/app-stack.ts'))).toBe(false);
  expect((await cli('generate', [], { yes: true, 'accept-diagram': ['*'] })).code).toBe(0);
  expect((await cli('generate', [], { check: true })).code).toBe(0);
});

test('lock --repair says how many resources it really found', async () => {
  draw('Items');
  await cli('generate', [], { yes: true });
  fs.writeFileSync(file('app.drawio'), drawio({ shapes: [{ id: 'f', type: 'function', label: 'Get' }, { id: 't', type: 'table', label: 'Items' }, { id: 'q', type: 'queue', label: 'Jobs' }] }));
  const r = await cli('lock', [], { repair: true });
  expect(r.code).toBe(0);
  expect(r.out).toContain('2 of the 3 resources in the diagram are in the template.');
  expect(r.out).toContain('Not in the template yet: Jobs.');
  // Without a lock file to read, a renamed shape can't be told from a new one.
  draw('Customer Items');
  fs.writeFileSync(file('aws-viz.lock.json'), 'broken');
  const asked = await cli('lock', [], { repair: true });
  expect(asked.code).toBe(1);
  expect(asked.out).toContain('AVZ427');
  expect(fs.readFileSync(file('aws-viz.lock.json'), 'utf-8')).toBe('broken');
});
