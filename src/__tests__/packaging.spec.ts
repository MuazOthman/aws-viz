/** The package is made of ES modules, and must still fit into one CommonJS file: the VS Code extension ships it that way. */
import * as fs from 'fs';
import { createRequire } from 'module';
import * as os from 'os';
import * as path from 'path';
import { build } from 'esbuild';

const root = path.join(import.meta.dirname, '..', '..');

describe('as one CommonJS file', () => {
  let dir: string;
  beforeAll(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-bundle-')));
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('the library bundles without top-level await or import.meta, and works', async () => {
    const outfile = path.join(dir, 'library.cjs');
    // esbuild fails on top-level await here, and warns about import.meta, which would be empty.
    const result = await build({ entryPoints: [path.join(root, 'src', 'index.ts')], bundle: true, platform: 'node', format: 'cjs', target: 'node22', outfile, logLevel: 'silent' });
    expect(result.warnings.map((w) => w.text)).toEqual([]);
    expect(fs.readFileSync(outfile, 'utf-8')).not.toContain('import_meta');

    // Plugins are loaded from the project, in either module format.
    fs.writeFileSync(path.join(dir, 'aws-viz.config.json'), JSON.stringify({ version: 1, diagrams: ['app.drawio'], plugins: ['./commonjs.cjs', './module.mjs', './missing.mjs'] }));
    fs.writeFileSync(path.join(dir, 'commonjs.cjs'), "module.exports = { name: 'commonjs' };");
    fs.writeFileSync(path.join(dir, 'module.mjs'), "export default { name: 'module' };");
    fs.copyFileSync(path.join(root, 'Sample Files', 's3-lambda.drawio'), path.join(dir, 'app.drawio'));
    const library = createRequire(import.meta.url)(outfile) as typeof import('../index.js');
    const plan = library.planProject({ root: dir, plugins: true });
    expect(plan.writes['template.yaml']).toContain('AWS::Serverless::Function');
    const problems = plan.changeSet.diagnostics.filter((d) => d.code === 'AVZ412').map((d) => d.message);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('./missing.mjs');
  }, 60_000);
});
