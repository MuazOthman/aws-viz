import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AWSViz } from '..';
import { Reader } from '../diagram';
import { Application } from '../diagram/model';
import { parseSimpleFilters } from '../sam-generator/parseSimpleFilters';

const SAMPLES_DIR = path.join(__dirname, '..', '..', 'Sample Files');
const readerOptions = { runtimeColorMapping: { '76608A': 'nodejs12.x' } };

const sampleFiles = fs
  .readdirSync(SAMPLES_DIR)
  .filter((f) => f.endsWith('.drawio') || f.endsWith('.xml'))
  .sort();

/** A stable, plain-data view of an application: components and their connections. */
function describeApp(app: Application) {
  return app.components
    .map((c) => ({
      name: c.name,
      type: c.type,
      properties: c.properties,
      outgoing: c.outboundConnections.map((x) => `${x.label ?? ''} -> ${x.target.name}`).sort(),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function readFilesRecursively(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out[path.relative(root, full).split(path.sep).join('/')] = fs.readFileSync(full, 'utf-8');
    }
  };
  walk(root);
  return out;
}

describe('Reader', () => {
  it.each(sampleFiles)('parses %s into the expected application model', (file) => {
    const app = new Reader(readerOptions).read(path.join(SAMPLES_DIR, file));
    app.compile();
    const described = describeApp(app);
    expect(described.length).toBeGreaterThan(0);
    expect(described).toMatchSnapshot();
  });

  it('reads compressed and uncompressed versions of the same diagram identically', () => {
    const plain = new Reader(readerOptions).read(path.join(SAMPLES_DIR, 'web-app1.xml'));
    const compressed = new Reader(readerOptions).read(path.join(SAMPLES_DIR, 'web-app1-compressed.xml'));
    plain.compile();
    compressed.compile();
    // The two sample files differ only in one function's fill colour (i.e. its runtime), so compare structure only.
    const structure = (app: Application) =>
      describeApp(app).map(({ name, type, outgoing }) => ({ name, type, outgoing }));
    expect(structure(compressed)).toEqual(structure(plain));
  });

  it('decodes HTML entities in labels', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-'));
    const file = path.join(tmp, 'entities.drawio');
    fs.writeFileSync(
      file,
      `<mxfile><diagram id="d" name="Page-1"><mxGraphModel><root>
        <mxCell id="0"/><mxCell id="1" parent="0"/>
        <mxCell id="a" value="Get&lt;br&gt;Items" style="shape=mxgraph.aws4.lambda_function;" vertex="1" parent="1"/>
        <mxCell id="b" value="Items" style="shape=mxgraph.aws4.table;" vertex="1" parent="1"/>
        <mxCell id="e" value="read" edge="1" source="a" target="b" parent="1"/>
      </root></mxGraphModel></diagram></mxfile>`,
    );
    try {
      const app = new Reader().read(file);
      app.compile();
      expect(describeApp(app)).toEqual([
        { name: 'GetItems', type: 'Function', properties: { runtime: undefined }, outgoing: ['read -> Items'] },
        { name: 'Items', type: 'Table', properties: {}, outgoing: [] },
      ]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('keeps the lines of a preformatted edge label as separate event filters', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-'));
    const file = path.join(tmp, 'pre.drawio');
    fs.writeFileSync(
      file,
      `<mxfile><diagram id="d" name="Page-1"><mxGraphModel><root>
        <mxCell id="0"/><mxCell id="1" parent="0"/>
        <mxCell id="a" value="Bus" style="shape=mxgraph.aws4.eventbridge_custom_event_bus_resource;" vertex="1" parent="1"/>
        <mxCell id="b" value="Handler" style="shape=mxgraph.aws4.lambda_function;" vertex="1" parent="1"/>
        <mxCell id="e" edge="1" source="a" target="b" parent="1"/>
        <mxCell id="l" value="&lt;pre&gt;source=aws.s3&#10;detail-type=Object Created&lt;/pre&gt;" style="edgeLabel;" vertex="1" parent="e"/>
      </root></mxGraphModel></diagram></mxfile>`,
    );
    try {
      const app = new Reader().read(file);
      app.compile();
      const label = app.getComponentByName('Bus').outboundConnections[0].label;
      expect(parseSimpleFilters(label)).toEqual({ source: ['aws.s3'], 'detail-type': ['Object Created'] });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('AWSViz end to end', () => {
  it.each(sampleFiles.filter((f) => f.endsWith('.drawio')))('generates the expected workspace for %s', (file) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-'));
    try {
      new AWSViz({ readerOptions }).updateWorkspace(path.join(SAMPLES_DIR, file), tmp);
      expect(readFilesRecursively(tmp)).toMatchSnapshot();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
