import * as fs from 'fs';
import * as path from 'path';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import * as pako from 'pako';
import { buildModel } from '../core/build.js';
import { normaliseConfig } from '../core/config.js';
import { Diagnostics } from '../core/diagnostics.js';
import { defaultCatalog } from '../core/kinds/index.js';
import { buildShapeLibrary, drawioFile, DrawEdge, DrawShape, entryXml, LibraryEntry, shapeLibraryEntries, styleForKind } from '../core/library/index.js';
import type { AppModel, Diagnostic } from '../core/model.js';
import { parseDrawio, parseStyle } from '../core/parser/drawio.js';
import { validateSettings } from '../core/settings.js';

const catalog = defaultCatalog();
const entries = shapeLibraryEntries(catalog);
const text = buildShapeLibrary(catalog);
const FILE = path.join(import.meta.dirname, '..', '..', 'shape-library', 'aws-viz.xml');

/** Reads the file the way draw.io does: the text of the element is JSON. */
function readLibrary(xml: string): Array<{ xml: string; w: number; h: number; title: string; aspect: string }> {
  expect(XMLValidator.validate(xml)).toBe(true);
  const doc = new XMLParser({ ignoreAttributes: false, trimValues: false }).parse(xml) as { mxlibrary: { '#text': string } | string };
  const content = typeof doc.mxlibrary === 'string' ? doc.mxlibrary : doc.mxlibrary['#text'];
  return JSON.parse(content);
}

function build(shapes: DrawShape[], edges: DrawEdge[]): { model: AppModel; diagnostics: Diagnostic[] } {
  const diagnostics = new Diagnostics();
  const file = drawioFile([{ id: 'page', name: 'Page', shapes, edges }]);
  const model = buildModel({ diagrams: [parseDrawio(file, 'pasted.drawio', diagnostics)], config: normaliseConfig(undefined), catalog, diagnostics });
  return { model, diagnostics: diagnostics.items };
}

/** The cells of an entry as they are after pasting: draw.io gives each a new ID. */
function pasted(entry: LibraryEntry, prefix: string): { shapes: DrawShape[]; edges: DrawEdge[] } {
  const id = (x: string) => `${prefix}${x}`;
  return {
    shapes: entry.shapes.map((s, i) => ({ ...s, id: id(s.id), x: (s.x ?? 0) + (s.parent ? 0 : 400), y: (s.y ?? 0) + (s.parent ? 0 : 40 + i), ...(s.parent ? { parent: id(s.parent) } : {}) })),
    edges: entry.edges.map((e) => ({ ...e, id: id(e.id) })),
  };
}

const kindEntry = (kind: string): LibraryEntry => {
  // A queue that something consumes should have a dead-letter queue, so the recipe with one is used for arrows.
  const preferred = kind === 'aws.sqs.queue' ? entries.find((e) => e.title === 'Queue with dead-letter queue') : undefined;
  const found = preferred ?? entries.find((e) => e.kind === kind && e.shapes.length === 1);
  if (!found) throw new Error(`The library has no entry for ${kind}.`);
  return found;
};

/** The entry in a page, with what it says it needs drawn around it. */
function withNeeds(entry: LibraryEntry): { shapes: DrawShape[]; edges: DrawEdge[]; allowed: string[] } {
  const main = pasted(entry, 'm');
  const shapes = [...main.shapes];
  const edges = [...main.edges];
  const allowed: string[] = [];
  let parent: string | undefined;
  for (const need of entry.needs ?? []) {
    if ('inside' in need) {
      const box = pasted(kindEntry(need.inside), 'box').shapes[0];
      shapes.unshift({ ...box, x: 0, y: 0, width: 1200, height: 600 });
      parent = box.id;
    }
    if ('setting' in need) allowed.push(need.code);
  }
  (entry.needs ?? []).forEach((need, i) => {
    const other = 'arrowTo' in need ? need.arrowTo : 'arrowFrom' in need ? need.arrowFrom : undefined;
    if (other === undefined) return;
    const neighbour = { ...pasted(kindEntry(other), `n${i}`).shapes[0], x: 40 + i * 120, y: 300 };
    shapes.push(neighbour);
    edges.push({ id: `arrow${i}`, style: 'edgeStyle=orthogonalEdgeStyle;html=1;', ...('arrowTo' in need ? { from: main.shapes[0].id, to: neighbour.id } : { from: neighbour.id, to: main.shapes[0].id }) });
  });
  if (parent !== undefined) for (const s of shapes) if (s.id !== parent && s.parent === undefined) s.parent = parent;
  return { shapes, edges, allowed };
}

describe('the draw.io shape library', () => {
  it('is the documented format: JSON inside <mxlibrary>, each entry with the XML of a graph model', () => {
    expect(text.startsWith('<mxlibrary title="aws-viz">[')).toBe(true);
    expect(text.endsWith(']</mxlibrary>\n')).toBe(true);
    const read = readLibrary(text);
    expect(read).toHaveLength(entries.length);
    read.forEach((item, i) => {
      expect(Object.keys(item)).toEqual(['xml', 'w', 'h', 'title', 'aspect']);
      expect(item.title).toBe(entries[i].title);
      expect(item.aspect).toBe('fixed');
      expect(Number.isFinite(item.w) && Number.isFinite(item.h) && item.w > 0 && item.h >= 0).toBe(true);
      // draw.io takes an entry that starts with "<" as plain XML.
      expect(item.xml.startsWith('<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>')).toBe(true);
      expect(XMLValidator.validate(item.xml)).toBe(true);
      expect(item.xml).toBe(entryXml(entries[i]));
    });
    expect(new Set(read.map((r) => r.title)).size).toBe(read.length);
  });

  it('can also be written compressed, the way draw.io stores entries', () => {
    const read = readLibrary(buildShapeLibrary(catalog, { compressed: true }));
    read.forEach((item, i) => {
      expect(item.xml.startsWith('<')).toBe(false);
      const bytes = Uint8Array.from(atob(item.xml), (c) => c.charCodeAt(0));
      expect(decodeURIComponent(pako.inflateRaw(bytes, { toText: true }))).toBe(entryXml(entries[i]));
    });
  });

  it('has one entry for every kind in the catalog, drawn with the first shape the kind declares', () => {
    const kinds = catalog.kinds.filter((k) => k.shapes.length > 0);
    expect(entries.slice(0, kinds.length).map((e) => e.kind)).toEqual(kinds.map((k) => k.kind));
    for (const kind of kinds) {
      const entry = entries.find((e) => e.kind === kind.kind)!;
      expect(entry.title).toBe(kind.title);
      expect(entry.shapes[0].style).toBe(styleForKind(kind));
      expect(catalog.recognise(parseStyle(entry.shapes[0].style))).toEqual({ kind: kind.kind });
    }
    // The styles of the original kinds are the ones the sample diagrams use.
    const sample = fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'Sample Files', 's3-lambda.drawio'), 'utf-8');
    for (const kind of ['aws.lambda.function', 'aws.s3.bucket']) expect(sample).toContain(`style="${styleForKind(catalog.kind(kind)!)}"`);
  });

  it('has the recipes and the arrows', () => {
    const titles = entries.map((e) => e.title);
    for (const title of ['Queue with dead-letter queue', 'FIFO queue', 'Table with TTL and point-in-time recovery', 'Function (arm64, 512 MB)', 'Schedule every 5 minutes', 'Private bucket', 'VPC', 'VPC with a function inside', 'Read-only access', 'Write-only access', 'Queue consumer with partial failures', 'Filtered event rule']) {
      expect(titles).toContain(title);
    }
    const props = (title: string) => entries.find((e) => e.title === title)!.shapes[0].props;
    expect(props('Queue with dead-letter queue')).toMatchObject({ dlq: 'true' });
    expect(props('FIFO queue')).toMatchObject({ fifo: 'true' });
    expect(props('Table with TTL and point-in-time recovery')).toMatchObject({ ttl: 'expiresAt', pitr: 'true' });
    expect(props('Function (arm64, 512 MB)')).toMatchObject({ architecture: 'arm64', memory: '512' });
    expect(props('Schedule every 5 minutes')).toMatchObject({ expression: 'rate(5 minutes)' });
    expect(props('Private bucket')).toMatchObject({ public: 'false' });
    const label = (title: string) => entries.find((e) => e.title === title)!.edges[0].label;
    expect(label('Read-only access')).toBe('read');
    expect(label('Write-only access')).toBe('write');
    expect(label('Queue consumer with partial failures')).toBe('batch=10; partial=true');
    expect(label('Filtered event rule')).toBe('source=orders; detail-type=OrderPlaced');
  });

  it('gives every shape properties that "Edit Data" shows, and never an empty one', () => {
    for (const entry of entries.filter((e) => e.kind !== undefined)) {
      for (const shape of entry.shapes) {
        const kind = catalog.kind(catalog.recognise(parseStyle(shape.style)).kind!)!;
        for (const [name, value] of Object.entries(shape.props ?? {})) {
          expect([entry.title, name, name in kind.settings]).toEqual([entry.title, name, true]);
          // An empty property is not "unset" to aws-viz: it is an invalid or an empty value.
          expect(value).not.toBe('');
        }
        if (shape.props) expect(entryXml(entry)).toContain('<object label=');
      }
    }
    // Every setting a kind gives a default for is there to be edited.
    const table = entries.find((e) => e.kind === 'aws.dynamodb.table')!.shapes[0].props!;
    expect(table).toEqual({ partitionKey: 'PK', sortKey: 'SK', billing: 'on-demand', streamView: 'NEW_AND_OLD_IMAGES' });
  });

  describe.each(entries.filter((e) => e.kind !== undefined).map((e) => [e.title, e] as [string, LibraryEntry]))('%s', (_title, entry) => {
    it('is read as the intended kind with the intended settings when pasted alone', () => {
      const { shapes, edges } = pasted(entry, 'p');
      const { model, diagnostics } = build(shapes, edges);
      const kind = catalog.kind(entry.kind!)!;
      const found = kind.container ? model.containers.find((c) => c.kind === kind.kind) : model.resources.find((r) => r.kind === kind.kind);
      expect(found).toBeDefined();
      expect(found!.label).toBe(entry.shapes[0].label);
      const wanted = validateSettings(kind.settings, entry.shapes[0].props ?? {});
      expect(wanted.problems).toEqual([]);
      expect(found!.settings).toMatchObject(wanted.values);
      expect(model.unused).toEqual([]);
      expect(model.resources.length + model.containers.length).toBe(entry.shapes.length);
      // Alone, the only complaints are about what the entry says it still needs.
      const codes = diagnostics.map((d) => `${d.code} ${d.message}`);
      if (!entry.needs) expect(codes).toEqual([]);
      else expect(codes.length).toBeGreaterThan(0);
    });

    it('raises no diagnostics once it has what it needs', () => {
      const { shapes, edges, allowed } = withNeeds(entry);
      const { model, diagnostics } = build(shapes, edges);
      expect(diagnostics.filter((d) => !allowed.includes(d.code)).map((d) => `${d.code} ${d.message}`)).toEqual([]);
      expect(diagnostics.map((d) => d.code).sort()).toEqual([...allowed].sort());
      expect(model.unused).toEqual([]);
    });
  });

  describe.each(entries.filter((e) => e.arrow !== undefined).map((e) => [e.title, e] as [string, LibraryEntry]))('%s', (_title, entry) => {
    it('is read as the intended arrow, without diagnostics, when its ends are attached', () => {
      const from = pasted(kindEntry(entry.arrow!.from), 'a').shapes[0];
      const to = pasted(kindEntry(entry.arrow!.to), 'b').shapes[0];
      const { ends: _ends, ...edge } = pasted(entry, 'e').edges[0];
      const { model, diagnostics } = build([from, { ...to, x: 700 }], [{ ...edge, from: from.id, to: to.id }]);
      expect(diagnostics.map((d) => `${d.code} ${d.message}`)).toEqual([]);
      expect(model.connections).toHaveLength(1);
      const c = model.connections[0];
      expect(c.label).toBe(entry.arrow!.label);
      expect([model.resources.find((r) => r.id === c.from)!.kind, model.resources.find((r) => r.id === c.to)!.kind]).toEqual([entry.arrow!.from, entry.arrow!.to]);
      const expected: Record<string, unknown> = {
        'Read-only access': { intent: 'read', verb: 'read' },
        'Write-only access': { intent: 'write', verb: 'write' },
        'Queue consumer with partial failures': { options: { batch: 10, partial: true } },
        'Filtered event rule': { filters: { source: ['orders'], 'detail-type': ['OrderPlaced'] } },
        'Bucket trigger for a folder': { options: { prefix: 'uploads/' } },
      };
      expect(c).toMatchObject(expected[entry.title] as object);
    });

    it('is reported as unattached, not misread, when it is dropped on empty space', () => {
      const { model, diagnostics } = build([], pasted(entry, 'e').edges);
      expect(diagnostics.map((d) => d.code)).toEqual(['AVZ110']);
      expect(model.connections).toEqual([]);
    });
  });

  it('is committed as shape-library/aws-viz.xml, equal to what the catalog gives now', () => {
    // If this fails after adding or changing a kind, run: node scripts/build-shape-library.js
    expect(fs.readFileSync(FILE, 'utf-8')).toBe(text);
  });

  it('is the same every time', () => {
    expect(buildShapeLibrary(defaultCatalog())).toBe(text);
  });
});
