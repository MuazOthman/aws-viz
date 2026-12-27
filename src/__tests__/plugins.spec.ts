import { createRequire } from 'module';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { drawio } from '../testing.js';
import { planProject } from '../node/project.js';
import { review } from '../core/review/index.js';
import { defaultCatalog } from '../core/kinds/index.js';
import { normaliseConfig } from '../core/config.js';

const require = createRequire(import.meta.url);

const example = path.join(import.meta.dirname, '..', '..', 'examples', 'plugin-example');
let root: string;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-plugin-')));
  // Install the example the way npm would: as a package in node_modules, outside the main package.
  fs.mkdirSync(path.join(root, 'node_modules'));
  fs.cpSync(example, path.join(root, 'node_modules', 'aws-viz-plugin-example'), { recursive: true });
  fs.writeFileSync(path.join(root, 'aws-viz.config.json'), JSON.stringify({ version: 1, plugins: ['aws-viz-plugin-example'] }));
  fs.writeFileSync(
    path.join(root, 'app.drawio'),
    drawio({
      shapes: [{ id: 'f', type: 'function', label: 'Find Address' }, { id: 'p', type: 'box', label: 'Places', props: { 'aws-viz.kind': 'example.location.placeindex', provider: 'Here' } }, { id: 'u', type: 'box', label: 'Unused', props: { 'aws-viz.kind': 'example.location.placeindex' } }],
      edges: [{ from: 'f', to: 'p' }],
    }),
  );
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('plugins (E-06)', () => {
  test('plugins are not loaded unless asked, and that is reported', () => {
    const p = planProject({ root });
    expect(p.changeSet.diagnostics.map((d) => d.code)).toEqual(expect.arrayContaining(['AVZ412', 'AVZ212']));
    expect(p.model.resources.map((r) => r.logicalId)).toEqual(['FindAddress']);
  });

  test('the example plugin adds a kind, a connection with exact permissions, and handler support', () => {
    const p = planProject({ root, plugins: true });
    expect(p.blocked).toBe(false);
    const t = p.writes['template.yaml'];
    expect(t).toContain('Type: AWS::Location::PlaceIndex');
    expect(t).toContain('DataSource: Here');
    expect(t).toContain('geo:SearchPlaceIndexForText');
    expect(t).toContain('PlacesIndexName: !Ref Places');
    expect(p.writes['src/generated/FindAddress.ts']).toContain("import { LocationClient } from '@aws-sdk/client-location';");
    expect(JSON.parse(p.writes['package.json']).dependencies['@aws-sdk/client-location']).toBeDefined();
  });

  test('its review rule runs with the built-in ones', () => {
    const p = planProject({ root, plugins: true });
    const catalog = defaultCatalog([require(path.join(root, 'node_modules', 'aws-viz-plugin-example'))]);
    const findings = review({ model: p.model, config: normaliseConfig(undefined), catalog, template: p.template });
    expect(findings.find((d) => d.code === 'EXAMPLE001')?.message).toContain("'Unused'");
  });

  test('a plugin that is missing is an error, not a crash', () => {
    fs.writeFileSync(path.join(root, 'aws-viz.config.json'), JSON.stringify({ version: 1, plugins: ['does-not-exist'] }));
    const p = planProject({ root, plugins: true });
    expect(p.blocked).toBe(true);
    expect(p.changeSet.diagnostics.find((d) => d.code === 'AVZ412')?.message).toContain('does-not-exist');
  });
});
