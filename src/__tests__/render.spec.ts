import { XMLParser, XMLValidator } from 'fast-xml-parser';
import type { AppModel, ChangeSet, ResourceChange, ResourceOp } from '../core/model.js';
import { changeSetFromModels, listPages, mermaidText, pageOrder, measureSvg, renderHtmlReport, renderMermaid, renderSvg, REPORT_CSP } from '../core/render/index.js';
import { drawio, memoryProject, TestEdge, TestPage, TestShape } from '../testing.js';

const HOSTILE = ['<script>alert(1)</script>', '" onload="x', `'><img src=x onerror=alert(1)>`, ']]> &amp; &#x3c;b&#x3e; </text></svg>', '"] --> X\nclick A href "javascript:alert(1)"', '`**md**` | pipe #quot; %%{init: {}}%% $$x$$', 'a\u0000b\u000bc\ud800d'];

const SHAPES: TestShape[] = [
  { id: 'g', type: 'box', label: 'Core', props: { 'aws-viz.kind': 'group' }, x: 0, y: 0, width: 620, height: 300 },
  { id: 'c', type: 'client', label: 'Browser', x: -200, y: 60 },
  { id: 'a', type: 'endpoint', label: 'GET /items', x: 40, y: 60, parent: 'g' },
  { id: 'f', type: 'function', label: 'Get Items', x: 240, y: 60, parent: 'g' },
  { id: 't', type: 'table', label: 'Items', x: 440, y: 60, parent: 'g' },
  { id: 'q', type: 'queue', label: 'Jobs', x: 240, y: 400 },
];
const EDGES: TestEdge[] = [
  { id: 'e1', from: 'c', to: 'a' },
  { id: 'e2', from: 'a', to: 'f' },
  { id: 'e3', from: 'f', to: 't', label: 'read' },
  { id: 'e4', from: 'f', to: 'q', label: 'send' },
  { id: 'e5', from: 'q', to: 'f' },
];

function modelOf(pages: TestPage | TestPage[]): AppModel {
  return memoryProject({ 'app.drawio': drawio(pages) }).plan().model;
}
const sample = (): AppModel => modelOf({ shapes: SHAPES, edges: EDGES });
const byLabel = (m: AppModel, label: string) => m.resources.find((r) => r.label === label)!;

interface El {
  name: string;
  attrs: Record<string, string>;
  children: El[];
  text: string;
}

/** Parses SVG or XHTML into a small tree. Throws when the text is not well-formed. */
function parse(xml: string): El {
  const valid = XMLValidator.validate(xml);
  if (valid !== true) throw new Error(`Not well-formed: ${JSON.stringify(valid)}`);
  const raw = new XMLParser({ preserveOrder: true, ignoreAttributes: false, attributeNamePrefix: '', htmlEntities: true, trimValues: false, parseTagValue: false, parseAttributeValue: false }).parse(xml);
  const walk = (nodes: any[], name: string, attrs: Record<string, string>): El => {
    const el: El = { name, attrs, children: [], text: '' };
    for (const node of nodes) {
      const key = Object.keys(node).find((k) => k !== ':@')!;
      if (key === '#text') el.text += String(node[key]);
      else if (Array.isArray(node[key])) {
        const child = walk(node[key], key, node[':@'] ?? {});
        el.children.push(child);
        el.text += child.text;
      }
    }
    return el;
  };
  return walk(raw, '#root', {});
}
const all = (el: El): El[] => [el, ...el.children.flatMap(all)];
const find = (root: El, test: (e: El) => boolean): El[] => all(root).filter(test);
const resourceEl = (root: El, id: string): El[] => find(root, (e) => e.attrs['data-resource-id'] === id);

/** Asserts that nothing in the document can run or load anything. */
function expectInert(root: El, allowScript = 0): void {
  const names = all(root).map((e) => e.name.toLowerCase());
  expect(names.filter((x) => x === 'script')).toHaveLength(allowScript);
  for (const banned of ['foreignobject', 'img', 'image', 'iframe', 'object', 'embed', 'a', 'use', 'link', 'b']) expect(names).not.toContain(banned);
  for (const el of all(root)) {
    for (const [key, value] of Object.entries(el.attrs)) {
      expect(key.toLowerCase()).not.toMatch(/^on|href|^src$/);
      if (key !== 'xmlns') expect(value).not.toMatch(/https?:|javascript:|url\(/i);
    }
  }
}

function changeSet(resources: Array<Partial<ResourceChange> & { op: ResourceOp; resourceId: string }>, model: AppModel): ChangeSet {
  return {
    resources: resources.map((r) => {
      const known = model.resources.find((x) => x.id === r.resourceId);
      return { logicalId: known?.logicalId ?? 'Gone', label: known?.label ?? 'Gone', kind: known?.kind ?? 'aws.s3.bucket', stateful: false, dataLoss: 'none', details: [], ...r };
    }),
    permissions: { added: [], removed: [] },
    files: [],
    conflicts: [],
    diagnostics: [],
    inputHash: '',
    summary: { resources: model.resources.length, connections: model.connections.length, diagrams: ['app.drawio'] },
  };
}

describe('renderSvg', () => {
  it('draws every resource and connection once, with its data attributes', () => {
    const model = sample();
    const root = parse(renderSvg(model));
    expect(model.resources).toHaveLength(5);
    expect(model.connections).toHaveLength(5);
    for (const r of model.resources) {
      const found = resourceEl(root, r.id);
      expect(found).toHaveLength(1);
      expect(found[0].attrs['data-kind']).toBe(r.kind);
      expect(found[0].attrs['data-logical-id']).toBe(r.logicalId);
      expect(found[0].text).toContain(r.label);
    }
    for (const c of model.connections) expect(find(root, (e) => e.attrs['data-connection-id'] === c.id)).toHaveLength(1);
    expect(find(root, (e) => 'data-resource-id' in e.attrs)).toHaveLength(5);
    expect(find(root, (e) => 'data-connection-id' in e.attrs)).toHaveLength(5);
  });

  it('is a standalone picture: namespace, view box around the content, a style block and no legend', () => {
    const svg = renderSvg(sample(), { title: 'Orders' });
    const root = parse(svg).children[0];
    expect(root.name).toBe('svg');
    expect(root.attrs['xmlns']).toBe('http://www.w3.org/2000/svg');
    const [x, y, w, h] = root.attrs['viewBox'].split(' ').map(Number);
    expect(x).toBeLessThan(-200);
    expect(y).toBeLessThan(0);
    expect(x + w).toBeGreaterThan(620);
    expect(y + h).toBeGreaterThan(478);
    expect(measureSvg(sample(), { title: 'Orders' })).toEqual({ x, y, width: w, height: h });
    const style = find(root, (e) => e.name === 'style');
    expect(style).toHaveLength(1);
    expect(style[0].text).toContain('--avz-bg');
    expect(style[0].text).toContain('prefers-color-scheme:dark');
    expect(root.text).toContain('Orders');
    expect(find(root, (e) => e.attrs['class'] === 'avz-legend')).toHaveLength(0);
    expectInert(root);
  });

  it('puts each shape where the diagram has it', () => {
    const model = sample();
    const root = parse(renderSvg(model));
    const glyphAt = (label: string) => find(resourceEl(root, byLabel(model, label).id)[0], (e) => e.attrs['class'] === 'avz-glyph')[0].attrs['transform'];
    expect(glyphAt('Get Items')).toMatch(/^translate\(240 60\) /);
    expect(glyphAt('Jobs')).toMatch(/^translate\(240 400\) /);
    expect(glyphAt('Browser')).toMatch(/^translate\(-200 60\) /);
    const moved = modelOf({ shapes: SHAPES.map((s) => (s.id === 'q' ? { ...s, x: 900, y: 700, width: 96, height: 96 } : s)), edges: EDGES });
    const movedRoot = parse(renderSvg(moved));
    expect(find(resourceEl(movedRoot, byLabel(moved, 'Jobs').id)[0], (e) => e.attrs['class'] === 'avz-glyph')[0].attrs['transform']).toBe('translate(900 700) scale(2)');
  });

  it('draws containers behind the resources, labelled', () => {
    const model = sample();
    const svg = renderSvg(model);
    const root = parse(svg);
    const container = find(root, (e) => e.attrs['data-container-id'] === model.containers[0].id);
    expect(container).toHaveLength(1);
    expect(container[0].text).toContain('Core');
    const rect = find(container[0], (e) => e.name === 'rect')[0].attrs;
    expect([rect['x'], rect['y'], rect['width'], rect['height']]).toEqual(['0', '0', '620', '300']);
    expect(svg.indexOf('data-container-id')).toBeLessThan(svg.indexOf('data-connection-id'));
    expect(svg.indexOf('data-connection-id')).toBeLessThan(svg.indexOf('data-resource-id'));
  });

  it('draws an arrow from the border of one shape to the border of the other, with a head and a label', () => {
    const model = sample();
    const read = model.connections.find((c) => c.label === 'read')!;
    const el = find(parse(renderSvg(model)), (e) => e.attrs['data-connection-id'] === read.id)[0];
    const d = find(el, (e) => e.name === 'path')[0].attrs['d'];
    const [, x1, y1, x2, y2] = /^M(\S+) (\S+)L(\S+) (\S+)$/.exec(d)!.map(Number);
    // Function at x 240..318, table at x 440..518; both centred on y 99.
    expect(x1).toBeGreaterThanOrEqual(318);
    expect(x2).toBeLessThanOrEqual(440);
    expect(x1).toBeLessThan(x2);
    expect(y1).toBe(99);
    expect(y2).toBe(99);
    const head = find(el, (e) => e.name === 'polygon');
    expect(head).toHaveLength(1);
    const tip = head[0].attrs['points'].split(' ')[0].split(',').map(Number);
    expect(tip[0]).toBeGreaterThan(x2);
    expect(tip[0]).toBeLessThanOrEqual(440);
    const label = find(el, (e) => e.name === 'text')[0];
    expect(label.text).toBe('read');
    expect(Number(label.attrs['x'])).toBeGreaterThan(x1);
    expect(Number(label.attrs['x'])).toBeLessThan(x2);
  });

  it('labels an arrow without a label with its intent, and keeps opposite arrows apart', () => {
    const model = sample();
    const root = parse(renderSvg(model));
    const consume = model.connections.find((c) => c.intent === 'consume')!;
    const send = model.connections.find((c) => c.label === 'send')!;
    const pathOf = (id: string) => find(find(root, (e) => e.attrs['data-connection-id'] === id)[0], (e) => e.name === 'path')[0].attrs['d'];
    expect(find(root, (e) => e.attrs['data-connection-id'] === consume.id)[0].text).toContain('consume');
    const xs = [send, consume].map((c) => Number(/^M(\S+) /.exec(pathOf(c.id))![1]));
    expect(Math.abs(xs[0] - xs[1])).toBeGreaterThanOrEqual(10);
  });

  it('draws one page at a time and skips arrows whose ends are on different pages', () => {
    const pages: TestPage[] = [
      { id: 'p1', name: 'Front', shapes: [SHAPES[2], SHAPES[3]].map((s) => ({ ...s, parent: undefined as unknown as string })), edges: [{ id: 'e1', from: 'a', to: 'f' }] },
      { id: 'p2', name: 'Back', shapes: [{ id: 'f2', type: 'function', label: 'Get Items', x: 10, y: 10 }, { id: 't', type: 'table', label: 'Items', x: 300, y: 10 }], edges: [{ id: 'e1', from: 'f2', to: 't', label: 'read' }] },
    ];
    const model = modelOf(pages.map((p) => ({ ...p, shapes: p.shapes.map(({ parent: _parent, ...s }) => s) })));
    expect(model.resources).toHaveLength(3);
    expect(listPages([model]).map((p) => p.pageId)).toEqual(['p1', 'p2']);
    const ids = (svg: string) => find(parse(svg), (e) => 'data-resource-id' in e.attrs).map((e) => e.attrs['data-logical-id']).sort();
    const first = renderSvg(model);
    expect(ids(first)).toEqual(['GETitems', 'GetItems']);
    expect(find(parse(first), (e) => 'data-connection-id' in e.attrs)).toHaveLength(1);
    const second = renderSvg(model, { pageId: 'p2' });
    expect(ids(second)).toEqual(['GetItems', 'Items']);
    expect(second).toContain('translate(10 10)');
    expect(renderSvg(model, { pageId: 'Back' })).toBe(second);
    expect(renderSvg(model, { file: 'app.drawio', pageId: 'p2' })).toBe(second);
    expect(ids(renderSvg(model, { pageId: 'nope' }))).toEqual([]);
  });

  it('takes the first page in the order of the file', () => {
    const text = drawio([
      { id: 'zz', name: 'Overview', shapes: [{ id: 'f', type: 'function', label: 'First', x: 0, y: 0 }] },
      { id: 'aa', name: 'Detail', shapes: [{ id: 'q', type: 'queue', label: 'Second', x: 0, y: 0 }] },
    ]);
    const model = memoryProject({ 'app.drawio': text }).plan().model;
    const order = pageOrder([{ file: 'app.drawio', text }]);
    expect(order.map((p) => p.pageId)).toEqual(['zz', 'aa']);
    // The model records each page's position, so no extra information is needed.
    expect(renderSvg(model)).toContain('data-logical-id="First"');
    expect(renderSvg(model, { pageOrder: order })).toContain('data-logical-id="First"');
    expect(renderSvg(model, { pageOrder: [...order].reverse() })).toContain('data-logical-id="Second"');
    expect(listPages([model], order).map((p) => p.pageName)).toEqual(['Overview', 'Detail']);
  });

  it('lays resources without a position out in a grid', () => {
    const model = sample();
    for (const r of model.resources) for (const s of r.shapes) delete s.bounds;
    for (const c of model.containers) for (const s of c.shapes) delete s.bounds;
    const root = parse(renderSvg(model));
    const places = find(root, (e) => e.attrs['class'] === 'avz-glyph').map((e) => e.attrs['transform']);
    expect(places).toHaveLength(5);
    expect(new Set(places).size).toBe(5);
    expect(find(root, (e) => 'data-connection-id' in e.attrs)).toHaveLength(5);
    const bare: AppModel = { ...model, resources: model.resources.map((r) => ({ ...r, shapes: [] })), containers: [], connections: model.connections.map((c) => ({ ...c, shapes: [] })) };
    expect(find(parse(renderSvg(bare)), (e) => 'data-resource-id' in e.attrs)).toHaveLength(5);
    const odd = sample();
    odd.resources[0].shapes[0].bounds = { x: NaN, y: Infinity, width: -5, height: 0 };
    expect(renderSvg(odd)).not.toMatch(/NaN|Infinity/);
  });

  it('gives each kind its own glyph and falls back for kinds it does not know', () => {
    const model = sample();
    const root = parse(renderSvg(model));
    const drawing = (id: string) => JSON.stringify(find(resourceEl(root, id)[0], (e) => e.attrs['class'] === 'avz-glyph')[0].children.map((c) => [c.name, c.attrs]));
    expect(new Set(model.resources.map((r) => drawing(r.id))).size).toBe(5);
    model.resources[0].kind = 'acme.widget.gizmo';
    model.resources[1].kind = '';
    const unknown = parse(renderSvg(model));
    expect(resourceEl(unknown, model.resources[0].id)[0].text).toContain('gizmo');
    expect(resourceEl(unknown, model.resources[1].id)).toHaveLength(1);
  });

  it('keeps hostile labels as inert text', () => {
    const model = sample();
    model.resources.forEach((r, i) => (r.label = HOSTILE[i % HOSTILE.length]));
    model.connections.forEach((c, i) => (c.label = HOSTILE[(i + 2) % HOSTILE.length]));
    model.containers[0].label = HOSTILE[1];
    model.resources[0].logicalId = '"><script>alert(2)</script>';
    model.resources[1].kind = '" onload="alert(3)';
    model.resources[2].id = `x" onclick="alert(4)`;
    model.diagnostics.push({ code: 'AVZ<1>', severity: 'warning', message: '</title><script>alert(5)</script>', shapes: [model.resources[3].shapes[0]] });
    const cs = changeSet([{ op: 'remove', resourceId: 'gone"><script>', label: '<script>alert(6)</script>', logicalId: '<b>', kind: '<i>' }], model);
    const svg = renderSvg(model, { title: '</title><script>alert(7)</script>', overlays: { [model.resources[4].id]: '<script>$1</script>' }, showDiagnostics: true, changeSet: cs });
    expect(svg).not.toMatch(/<script/i);
    expect(svg).not.toMatch(/<img/i);
    expect(svg).not.toContain('\u0000');
    const root = parse(svg);
    expectInert(root);
    expect(root.text).toContain('<script>alert(1)</script>');
    expect(root.text).toContain('" onload="x');
    expect(resourceEl(root, `x" onclick="alert(4)`)).toHaveLength(1);
    expect(find(root, (e) => e.attrs['data-kind'] === '" onload="alert(3)')).toHaveLength(1);
    expect(find(root, (e) => e.attrs['data-logical-id'] === '"><script>alert(2)</script>')).toHaveLength(1);
    expect(find(root, (e) => 'data-resource-id' in e.attrs)).toHaveLength(6);
  });

  it('marks shapes that have diagnostics, by symbol and shape, only when asked', () => {
    const model = sample();
    const [first, second, third] = model.resources;
    model.diagnostics.push(
      { code: 'AVZ901', severity: 'error', message: 'Broken thing', shapes: [first.shapes[0]] },
      { code: 'AVZ902', severity: 'warning', message: 'Also odd', shapes: [first.shapes[0]] },
      { code: 'AVZ903', severity: 'warning', message: 'Careful here', shapes: [second.shapes[0]] },
      { code: 'AVZ904', severity: 'info', message: 'Just so you know', shapes: [third.shapes[0], model.connections[0].shapes[0]] },
    );
    const before = model.diagnostics.length;
    expect(renderSvg(model)).not.toContain('class="avz-badge ');
    const root = parse(renderSvg(model, { showDiagnostics: true }));
    const badge = (el: El) => find(el, (e) => (e.attrs['class'] ?? '').startsWith('avz-badge '));
    const e1 = badge(resourceEl(root, first.id)[0]);
    expect(e1).toHaveLength(1);
    expect(e1[0].attrs['data-severity']).toBe('error');
    expect(find(e1[0], (e) => e.name === 'title')[0].text).toBe('error AVZ901: Broken thing\nwarning AVZ902: Also odd');
    expect(find(e1[0], (e) => e.name === 'text')[0].text).toBe('\u00d7');
    const e2 = badge(resourceEl(root, second.id)[0])[0];
    expect(e2.attrs['data-severity']).toBe('warning');
    expect(find(e2, (e) => e.name === 'text')[0].text).toBe('!');
    const e3 = badge(resourceEl(root, third.id)[0])[0];
    expect(find(e3, (e) => e.name === 'text')[0].text).toBe('i');
    // Three severities, three outlines.
    const outline = (el: El) => el.children.filter((c) => c.name !== 'title' && c.name !== 'text').map((c) => `${c.name}:${(c.attrs['d'] ?? '').replace(/[-\d. ]/g, '')}`)[0];
    expect(new Set([e1[0], e2, e3].map(outline)).size).toBe(3);
    expect(badge(find(root, (e) => e.attrs['data-connection-id'] === model.connections[0].id)[0])).toHaveLength(1);
    expect(model.diagnostics).toHaveLength(before);
  });

  it('shows overlays in a pill next to the resource', () => {
    const model = sample();
    const target = byLabel(model, 'Items');
    const root = parse(renderSvg(model, { overlays: { [target.id]: '$12/mo', unknown: 'x' } }));
    const pills = find(root, (e) => e.attrs['class'] === 'avz-pill');
    expect(pills).toHaveLength(1);
    expect(pills[0].text).toBe('$12/mo');
    expect(find(resourceEl(root, target.id)[0], (e) => e.attrs['class'] === 'avz-pill')).toHaveLength(1);
    expect(Number(find(pills[0], (e) => e.name === 'rect')[0].attrs['x'])).toBeGreaterThanOrEqual(518);
  });

  describe('with a change set', () => {
    const SYMBOLS: Record<ResourceOp, string> = { add: '+', update: '~', relabel: '=', remove: '\u2212', replace: '!' };

    function diffed() {
      const model = sample();
      const [a, b, c, d, e] = model.resources;
      const cs = changeSet(
        [
          { op: 'add', resourceId: a.id },
          { op: 'update', resourceId: b.id },
          { op: 'relabel', resourceId: c.id },
          { op: 'replace', resourceId: d.id },
          { op: 'remove', resourceId: 'r_gone', label: 'Old Files', logicalId: 'OldFiles' },
        ],
        model,
      );
      return { model, cs, ops: { add: a.id, update: b.id, relabel: c.id, replace: d.id, remove: 'r_gone' } as Record<ResourceOp, string>, untouched: e };
    }

    it('marks each operation with its own symbol and its own line style', () => {
      const { model, cs, ops, untouched } = diffed();
      const svg = renderSvg(model, { changeSet: cs });
      const root = parse(svg);
      const style = find(root, (e) => e.name === 'style')[0].text;
      const lines = new Set<string>();
      for (const op of Object.keys(ops) as ResourceOp[]) {
        const el = resourceEl(root, ops[op]);
        expect(el).toHaveLength(1);
        expect(el[0].attrs['data-change']).toBe(op);
        expect(el[0].attrs['class']).toContain(`avz-op-${op}`);
        const symbol = find(el[0], (e) => e.attrs['class'] === 'avz-symbol');
        expect(symbol).toHaveLength(1);
        expect(symbol[0].text).toBe(SYMBOLS[op]);
        const marks = find(el[0], (e) => e.attrs['class'] === 'avz-mark').length;
        // The line style is in the style sheet; colour is never the only difference.
        const rule = new RegExp(`\\.avz-op-${op} \\.avz-mark\\{([^}]*)\\}`).exec(style)![1].replace(/stroke:var\([^)]*\);?/, '');
        lines.add(`${marks}|${rule}`);
      }
      expect(lines.size).toBe(5);
      expect(resourceEl(root, ops.add).flatMap((e) => find(e, (x) => x.attrs['class'] === 'avz-mark'))).toHaveLength(2);
      expect(style).toMatch(/\.avz-op-remove \.avz-mark\{[^}]*stroke-dasharray/);
      const plain = resourceEl(root, untouched.id)[0];
      expect(plain.attrs['data-change']).toBeUndefined();
      expect(find(plain, (e) => e.attrs['class'] === 'avz-symbol')).toHaveLength(0);
      expect(resourceEl(root, 'r_gone')[0].text).toContain('Old Files');
    });

    it('adds a legend that names every operation', () => {
      const { model, cs } = diffed();
      const root = parse(renderSvg(model, { changeSet: cs }));
      const legend = find(root, (e) => e.attrs['class'] === 'avz-legend');
      expect(legend).toHaveLength(1);
      const rows = find(legend[0], (e) => 'data-legend' in e.attrs);
      expect(rows.map((r) => r.attrs['data-legend'])).toEqual(['add', 'update', 'relabel', 'remove', 'replace']);
      expect(rows.map((r) => r.text)).toEqual(['+added (1)', '~changed (1)', '=relabelled (1)', '\u2212removed (1)', '!replaced (1)']);
      const [, y, , h] = root.children[0].attrs['viewBox'].split(' ').map(Number);
      const box = find(legend[0], (e) => e.name === 'rect')[0].attrs;
      expect(Number(box['y']) + Number(box['height'])).toBeLessThanOrEqual(y + h);
    });

    it('draws removed resources and their arrows from the earlier model, where they were', () => {
      const before = modelOf({
        shapes: [SHAPES[2], SHAPES[3], { id: 'b', type: 'bucket', label: 'Old Files', x: 700, y: 500 }].map(({ parent: _parent, ...s }) => s),
        edges: [{ id: 'e2', from: 'a', to: 'f' }, { id: 'e9', from: 'f', to: 'b', label: 'write' }],
      });
      const after = sample();
      const cs = changeSetFromModels(before, after);
      expect(cs.resources.map((r) => `${r.op} ${r.logicalId}`)).toEqual(['add Browser', 'add Items', 'add Jobs', 'remove OldFiles']);
      const gone = before.resources.find((r) => r.label === 'Old Files')!;
      const root = parse(renderSvg(after, { changeSet: cs, before }));
      const el = resourceEl(root, gone.id);
      expect(el).toHaveLength(1);
      expect(el[0].attrs['data-change']).toBe('remove');
      expect(find(el[0], (e) => e.attrs['class'] === 'avz-glyph')[0].attrs['transform']).toMatch(/^translate\(700 500\)/);
      const write = before.connections.find((c) => c.label === 'write')!;
      const arrow = find(root, (e) => e.attrs['data-connection-id'] === write.id);
      expect(arrow).toHaveLength(1);
      expect(arrow[0].attrs['data-change']).toBe('remove');
      expect(find(root, (e) => 'data-resource-id' in e.attrs)).toHaveLength(6);
      // Without the earlier model the removed resource is still shown, in the grid.
      expect(resourceEl(parse(renderSvg(after, { changeSet: cs })), gone.id)).toHaveLength(1);
    });

    it('describes relabels and setting changes when comparing two models', () => {
      const before = modelOf({ shapes: [{ id: 'f', type: 'function', label: 'Get Items', x: 0, y: 0 }, { id: 't', type: 'table', label: 'Items', x: 200, y: 0 }], edges: [{ id: 'e1', from: 'f', to: 't', label: 'read' }] });
      const after = modelOf({ shapes: [{ id: 'f', type: 'function', label: 'Get Items', x: 0, y: 0, props: { memory: '512' } }, { id: 't', type: 'table', label: 'Items', x: 200, y: 0 }], edges: [{ id: 'e1', from: 'f', to: 't', label: 'write' }] });
      const cs = changeSetFromModels(before, after);
      expect(cs.resources.map((r) => `${r.op} ${r.logicalId}`)).toEqual(['update GetItems']);
      expect(cs.resources[0].details.map((d) => d.path)).toEqual(['memory']);
      expect(cs.permissions.added.length).toBeGreaterThan(0);
      expect(cs.permissions.removed.length).toBeGreaterThan(0);
    });
  });

  it('does not depend on the order of shapes and arrows in the diagram', () => {
    const forward = sample();
    const backward = modelOf({ shapes: [SHAPES[0], ...SHAPES.slice(1).reverse()], edges: [...EDGES].reverse() });
    expect(renderSvg(backward, { showDiagnostics: true })).toBe(renderSvg(forward, { showDiagnostics: true }));
    expect(renderMermaid(backward)).toBe(renderMermaid(forward));
    expect(renderHtmlReport({ model: backward })).toBe(renderHtmlReport({ model: forward }));
    const shuffled: AppModel = { ...forward, resources: [...forward.resources].reverse(), connections: [...forward.connections].reverse(), containers: [...forward.containers].reverse() };
    expect(renderSvg(shuffled)).toBe(renderSvg(forward));
    expect(renderMermaid(shuffled)).toBe(renderMermaid(forward));
    expect(renderSvg(forward)).toBe(renderSvg(forward));
  });
});

describe('renderMermaid', () => {
  const NODE = /^\s*([A-Za-z][A-Za-z0-9_]*)(\(\[|\[\(|\[\[|\{\{|\[\/|\(\(|>|\[\\|\[)"([^"]*)"(\]\)|\)\]|\]\]|\}\}|\/\]|\)\)|\]|\\\])$/;
  const EDGE = /^\s*([A-Za-z][A-Za-z0-9_]*) (-->|-\.->)(?:\|"([^"]*)"\|)? ([A-Za-z][A-Za-z0-9_]*)$/;
  const SUBGRAPH = /^\s*subgraph ([A-Za-z][A-Za-z0-9_]*)\["([^"]*)"\]$/;
  const SAFE_TEXT = /^(?:[\p{L}\p{N} .,_\-/:+=~!?()\u2212]|#\d+;|<br\/>)*$/u;

  /** Every line must be one of the few forms the renderer writes, with only harmless text in quotes. */
  function expectWellFormed(text: string): { nodes: string[]; edges: string[][] } {
    const lines = text.trimEnd().split('\n');
    expect(lines[0]).toMatch(/^flowchart (LR|TB)$/);
    const nodes: string[] = [];
    const edges: string[][] = [];
    let depth = 0;
    for (const line of lines.slice(1)) {
      const node = NODE.exec(line);
      const edge = EDGE.exec(line);
      const sub = SUBGRAPH.exec(line);
      if (node) {
        expect(node[3]).toMatch(SAFE_TEXT);
        nodes.push(node[1]);
      } else if (edge) {
        expect(edge[3] ?? '').toMatch(SAFE_TEXT);
        edges.push([edge[1], edge[4], edge[3] ?? '']);
      } else if (sub) {
        expect(sub[2]).toMatch(SAFE_TEXT);
        depth++;
      } else if (/^\s*end$/.test(line)) depth--;
      else expect(line).toMatch(/^ {2}(classDef (added|changed|removed|replaced) [a-z0-9#:,\- ]+|class [A-Za-z0-9_,]+ (added|changed|removed|replaced))$/);
    }
    expect(depth).toBe(0);
    expect(new Set(nodes).size).toBe(nodes.length);
    for (const [from, to] of edges) {
      expect(nodes).toContain(from);
      expect(nodes).toContain(to);
    }
    return { nodes, edges };
  }

  it('writes one node per resource, named by logical ID, with a shape per kind', () => {
    const model = sample();
    const text = renderMermaid(model);
    const { nodes, edges } = expectWellFormed(text);
    expect(nodes.sort()).toEqual(model.resources.map((r) => r.logicalId).sort());
    expect(text).toContain('GetItems(["Get Items<br/>function"])');
    expect(text).toContain('Items[("Items<br/>table")]');
    expect(text).toContain('Jobs[["Jobs<br/>queue"]]');
    expect(text).toMatch(/^flowchart LR\n/);
    expect(renderMermaid(model, { direction: 'TB' })).toMatch(/^flowchart TB\n/);
    expect(edges).toHaveLength(5);
    expect(edges).toContainEqual(['GetItems', 'Items', 'read']);
    expect(edges).toContainEqual(['Jobs', 'GetItems', 'consume']);
  });

  it('puts the resources of a container in a subgraph', () => {
    const model = sample();
    const lines = renderMermaid(model).split('\n');
    const start = lines.findIndex((l) => /subgraph \w+\["Core"\]/.test(l));
    const end = lines.findIndex((l, i) => i > start && l.trim() === 'end');
    const inside = lines.slice(start + 1, end).map((l) => /^\s*(\w+)/.exec(l)![1]).sort();
    expect(inside).toEqual(['GETitems', 'GetItems', 'Items']);
    model.containers.push({ ...model.containers[0], id: 'g_outer', label: 'Outer', shapes: [] });
    model.containers[0].parentId = 'g_outer';
    const nested = renderMermaid(model);
    expectWellFormed(nested);
    expect(nested.indexOf('"Outer"')).toBeLessThan(nested.indexOf('"Core"'));
    model.containers[1].parentId = model.containers[0].id; // A loop must not hang or lose resources.
    expect(expectWellFormed(renderMermaid(model)).nodes).toHaveLength(5);
  });

  it('uses the first line of an arrow label', () => {
    const model = sample();
    model.connections.find((c) => c.label === 'read')!.label = 'read\nbatch=10';
    expect(expectWellFormed(renderMermaid(model)).edges).toContainEqual(['GetItems', 'Items', 'read']);
  });

  it('keeps hostile labels inside the node text', () => {
    const model = sample();
    model.resources.forEach((r, i) => (r.label = HOSTILE[i % HOSTILE.length]));
    model.connections.forEach((c, i) => (c.label = HOSTILE[(i + 3) % HOSTILE.length]));
    model.containers[0].label = HOSTILE[4];
    model.resources[0].logicalId = 'end';
    model.resources[1].logicalId = '1"]; click A';
    model.resources[2].logicalId = 'subgraph';
    model.resources[3].logicalId = 'a-b';
    model.resources[4].logicalId = 'a_b';
    model.resources[1].kind = 'x"] --> y';
    const cs = changeSet([{ op: 'remove', resourceId: 'gone', label: '"]\nend\nsubgraph x', logicalId: 'class' }], model);
    const text = renderMermaid(model, { changeSet: cs });
    const { nodes } = expectWellFormed(text);
    expect(nodes).toHaveLength(6);
    expect(text).not.toMatch(/<script|<img|`|%%|\$\$/);
    expect(text).toContain('#60;script#62;alert(1)#60;/script#62;');
    expect(nodes).toEqual(expect.arrayContaining(['n_end', 'n_subgraph', 'n_class', 'a_b', 'a_b_2']));
  });

  it('escapes everything that means something to Mermaid', () => {
    expect(mermaidText('a "b" [c] {d} |e| `f` #g; <h> & \\ ; % $ @ * \' ^')).toBe('a #34;b#34; #91;c#93; #123;d#125; #124;e#124; #96;f#96; #35;g#59; #60;h#62; #38; #92; #59; #37; #36; #64; #42; #39; #94;');
    expect(mermaidText('Größe 東京 x\u0000y\nz')).toBe('Größe 東京 x y z');
    expect(mermaidText('😀')).toBe('#128512;');
  });

  it('marks changes with a class and a symbol', () => {
    const model = sample();
    const [a, b, c, d] = model.resources;
    const cs = changeSet(
      [
        { op: 'add', resourceId: a.id },
        { op: 'update', resourceId: b.id },
        { op: 'relabel', resourceId: c.id },
        { op: 'replace', resourceId: d.id },
        { op: 'remove', resourceId: 'r_gone', label: 'Old Files', logicalId: 'OldFiles' },
      ],
      model,
    );
    const text = renderMermaid(model, { changeSet: cs });
    expectWellFormed(text);
    // A no-break space: "+ " would start a Markdown list, which Mermaid before 11.17 can't draw.
    expect(text).toContain(`"+#160;${a.label}<br/>`);
    expect(text).toContain(`"~ ${b.label}<br/>`);
    expect(text).toContain(`"= ${c.label}<br/>`);
    expect(text).toContain(`"! ${d.label}<br/>`);
    expect(text).toContain('OldFiles[("\u2212 Old Files<br/>bucket")]');
    for (const name of ['added', 'changed', 'removed', 'replaced']) expect(text).toMatch(new RegExp(`^  classDef ${name} `, 'm'));
    expect(text).toContain(`  class ${a.logicalId} added`);
    expect(text).toContain('  class OldFiles removed');
    expect(text).toMatch(new RegExp(`^  class (${b.logicalId},${c.logicalId}|${c.logicalId},${b.logicalId}) changed$`, 'm'));
    expect(text).toContain(`  class ${d.logicalId} replaced`);
    expect(renderMermaid(model)).not.toContain('classDef');
  });
});

describe('renderHtmlReport', () => {
  const urls = (html: string) => html.replace(/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, '').match(/https?:\/\/|\/\/[a-z]/gi) ?? [];

  function full() {
    const before = modelOf({ shapes: [{ id: 'f', type: 'function', label: 'Get Items', x: 240, y: 60 }, { id: 'b', type: 'bucket', label: 'Old Files', x: 700, y: 500 }], edges: [{ id: 'e9', from: 'f', to: 'b', label: 'write' }] });
    const model = sample();
    const cs = changeSetFromModels(before, model);
    return { before, model, cs };
  }

  it('is one well-formed file that asks the network for nothing', () => {
    const { before, model, cs } = full();
    const html = renderHtmlReport({
      title: 'Orders service',
      model,
      before,
      changeSet: cs,
      planText: '  + Items   table\n  - OldFiles',
      review: [{ code: 'SEC001', severity: 'warning', message: 'Bucket is public', hint: 'Block public access' }],
      cost: { summary: 'About $12 a month', rows: [{ name: 'Items', low: '$1', medium: '$5', high: '$40', note: 'on demand' }], assumptions: ['1M requests a month'], priceDate: '2026-01-01' },
    });
    expect(html.startsWith('<!DOCTYPE html>\n<html lang="en">')).toBe(true);
    const root = parse(html);
    expect(urls(html)).toEqual([]);
    const metas = find(root, (e) => e.name === 'meta');
    const csp = metas.filter((m) => m.attrs['http-equiv'] === 'Content-Security-Policy');
    expect(csp).toHaveLength(1);
    expect(csp[0].attrs['content']).toBe("default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:");
    expect(REPORT_CSP).toBe(csp[0].attrs['content']);
    // The policy comes before anything that could load.
    expect(html.indexOf('Content-Security-Policy')).toBeLessThan(html.indexOf('<style'));
    expectInert(root, 1);
    expect(find(root, (e) => e.name === 'script')[0].attrs).toEqual({});
    expect(find(root, (e) => e.name === 'title')[0].text).toBe('Orders service');
    for (const text of ['Orders service', '+ Items   table', 'Bucket is public', 'Block public access', 'SEC001', 'About $12 a month', 'on demand', '1M requests a month', '2026-01-01', 'dynamodb:GetItem', 's3:PutObject']) expect(root.text).toContain(text);
    expect(find(root, (e) => e.name === 'pre')[0].text).toBe('  + Items   table\n  - OldFiles');
  });

  it('compares before and after with a slider, in pictures that share one frame', () => {
    const { before, model, cs } = full();
    const root = parse(renderHtmlReport({ model, before, changeSet: cs }));
    const svgs = find(root, (e) => e.name === 'svg');
    expect(svgs).toHaveLength(2);
    expect(svgs[0].attrs['viewBox']).toBe(svgs[1].attrs['viewBox']);
    expect(find(root, (e) => e.name === 'input' && e.attrs['type'] === 'range')).toHaveLength(1);
    const after = find(root, (e) => e.attrs['class'] === 'pane after')[0];
    const earlier = find(root, (e) => e.attrs['class'] === 'pane before')[0];
    expect(find(after, (e) => e.attrs['data-change'] === 'add').length).toBe(4);
    expect(find(after, (e) => e.attrs['data-change'] === 'remove' && 'data-resource-id' in e.attrs)).toHaveLength(1);
    expect(find(earlier, (e) => 'data-change' in e.attrs)).toHaveLength(0);
    expect(find(earlier, (e) => 'data-resource-id' in e.attrs)).toHaveLength(2);
    const alone = parse(renderHtmlReport({ model }));
    expect(find(alone, (e) => e.name === 'svg')).toHaveLength(1);
    expect(find(alone, (e) => e.name === 'input')).toHaveLength(0);
    for (const id of ['plan', 'permissions', 'cost', 'findings']) expect(find(alone, (e) => e.attrs['id'] === id)).toHaveLength(0);
  });

  it('lists permission changes with who, what and on what', () => {
    const { before, model, cs } = full();
    const root = parse(renderHtmlReport({ model, before, changeSet: cs }));
    const section = find(root, (e) => e.attrs['id'] === 'permissions')[0];
    const rows = find(section, (e) => e.name === 'tr' && (e.attrs['class'] === 'added' || e.attrs['class'] === 'removed'));
    expect(rows.filter((r) => r.attrs['class'] === 'added')).toHaveLength(cs.permissions.added.length);
    expect(rows.filter((r) => r.attrs['class'] === 'removed')).toHaveLength(cs.permissions.removed.length);
    const removed = rows.find((r) => r.attrs['class'] === 'removed')!;
    expect(removed.children[0].text).toBe('\u2212');
    expect(removed.children[1].text).toBe('GetItems');
    expect(removed.text).toContain('OldFiles');
    expect(removed.text).toContain('${OldFiles.Arn}');
    const none = parse(renderHtmlReport({ model, changeSet: changeSet([], model) }));
    expect(find(none, (e) => e.attrs['id'] === 'permissions')[0].text).toContain('No permission changes.');
  });

  it('keeps hostile text inert everywhere', () => {
    const { before, model, cs } = full();
    model.resources.forEach((r, i) => (r.label = HOSTILE[i % HOSTILE.length]));
    model.connections.forEach((c, i) => (c.label = HOSTILE[(i + 1) % HOSTILE.length]));
    model.resources[0].logicalId = '</td><script>alert(8)</script>';
    const bad = '</pre></style></script><script src="https://evil.example/x.js"></script><img src="http://evil.example/p.png" onerror="alert(9)">';
    cs.permissions.added.push({ principal: bad, actions: [bad], resources: [bad], target: bad, scope: bad, conditions: { [bad]: bad } });
    const html = renderHtmlReport({
      title: bad,
      model,
      before,
      changeSet: cs,
      planText: `${bad}\n]]>\u0000`,
      review: [{ code: bad, severity: bad, message: bad, hint: bad }],
      cost: { summary: bad, rows: [{ name: bad, low: bad, medium: bad, high: bad, note: bad }], assumptions: [bad], priceDate: bad },
    });
    expect(html.match(/<script/g)).toHaveLength(1);
    expect(html).not.toMatch(/<img|<\/pre><\/style>/);
    expect(html).not.toContain('\u0000');
    const root = parse(html);
    expectInert(root, 1);
    expect(root.text).toContain('<script>alert(1)</script>');
    expect(root.text).toContain(bad);
    // The only addresses left are text, never markup.
    expect(html.replace(/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, '').match(/https?:\/\//g)!.length).toBeGreaterThan(0);
    for (const m of html.matchAll(/https?:\/\/evil\.example[^ ]*/g)) expect(html.slice(m.index! - 6, m.index!)).toBe('&quot;');
  });
});
