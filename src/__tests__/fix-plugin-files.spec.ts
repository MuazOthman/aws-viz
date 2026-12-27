import * as fs from 'fs';
import * as path from 'path';
import * as engine from '../browser.js';
import { defaultCatalog, Plugin } from '../core/kinds/index.js';
import { drawio, memoryProject } from '../testing.js';
import { transpile } from './typescript.js';

const ROOT = path.join(import.meta.dirname, '..', '..');

describe('plugin files in the playground', () => {
  let load: (text: string, file: string) => Promise<Plugin>;

  // The page's own loader, with data: addresses instead of blob: ones, which Node.js can't import.
  beforeAll(() => {
    const code = transpile(fs.readFileSync(path.join(ROOT, 'playground', 'src', 'plugins.ts'), 'utf-8').replace('await import(url)', 'await load(url)')).code;
    let n = 0;
    const PageUrl = Object.assign(class extends URL {}, { createObjectURL: (b: { text: string }) => `data:text/javascript;base64,${Buffer.from(b.text).toString('base64')}#${n++}`, revokeObjectURL: () => undefined });
    const PageBlob = class { text: string; constructor(parts: string[]) { this.text = parts[0]; } };
    const module = { exports: {} as Record<string, any> };
    new Function('exports', 'module', 'require', 'load', 'URL', 'Blob', 'document', code)(module.exports, module, () => engine, (url: string) => import(/* @vite-ignore */ url), PageUrl, PageBlob, { baseURI: 'https://example.com/' });
    load = module.exports['loadPluginText'];
  });

  test.each(['import java.util.Map;', "import { Handler } from 'aws-lambda';", 'export const handler = 1;'])('a CommonJS plugin with the line %s in a template', async (line) => {
    const text = `const t = \`\n${line}\n\`;\nmodule.exports = { name: 'demo', t };`;
    for (const file of ['demo.cjs', 'demo.js']) expect((await load(text, file)).name).toBe('demo');
  });

  test('ES modules, also without the usual spacing', async () => {
    expect((await load("export default { name: 'a' };", 'a.mjs')).name).toBe('a');
    expect((await load("const p={name:'b'};export{p as default}", 'b.js')).name).toBe('b');
  });

  test('the error shown is the one of the right format', async () => {
    await expect(load("const t = `\nimport x\n`;\nrequire('fs');", 'a.js')).rejects.toThrow("it needs 'fs'");
    await expect(load('export default missing;', 'a.js')).rejects.toThrow('missing is not defined');
    await expect(load('module.exports = missing;', 'a.cjs')).rejects.toThrow('missing is not defined');
    await expect(load('export default { nothing: 1 };', 'a.js')).rejects.toThrow('does not export a plugin');
  });

  test.each(['plugin-example', 'plugin-java', 'plugin-serverless-framework'])('%s still loads', async (name) => {
    const text = fs.readFileSync(path.join(ROOT, 'examples', name, 'index.js'), 'utf-8');
    // A data: address can't import the engine; its import becomes the global of this test.
    (globalThis as any).avizEngine = engine;
    expect((await load(text.replace(/^import \{([^}]*)\} from '@muazothman\/aws-viz';$/m, 'const {$1} = globalThis.avizEngine;'), 'index.js')).name).toContain('aws-viz-plugin');
    delete (globalThis as any).avizEngine;
  });
});

test('the Serverless Framework example writes the failure queue of a stream, tags, layers and tracing', async () => {
  const plugin = ((await import(path.join(ROOT, 'examples', 'plugin-serverless-framework', 'index.js'))) as { default: Plugin }).default;
  const xml = drawio({
    shapes: [{ id: 't', type: 'table', label: 'Orders' }, { id: 'f', type: 'function', label: 'Worker', props: { 'tags.team': 'core' } }, { id: 'q', type: 'queue', label: 'Failed' }],
    edges: [{ from: 't', to: 'f', label: 'dlq=Failed;retries=2;partial=true' }],
  });
  const p = memoryProject({ 'app.drawio': xml }, { version: 1, target: 'serverless-framework', lambdaInsightsLayerVersion: 38 }, defaultCatalog([plugin]));
  p.generate();
  const fn = JSON.parse(p.files['serverless.generated.json']).functions.Worker;
  expect(fn.tags).toEqual({ team: 'core' });
  expect(fn.tracing).toBe('Active');
  expect(fn.layers).toEqual([{ 'Fn::Sub': expect.stringContaining(':layer:LambdaInsightsExtension:') }]);
  expect(fn.events[0].stream).toMatchObject({ maximumRetryAttempts: 2, destinations: { onFailure: { arn: { 'Fn::GetAtt': ['Failed', 'Arn'] }, type: 'sqs' } } });
});
