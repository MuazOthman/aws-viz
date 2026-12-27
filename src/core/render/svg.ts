/** Draws a model as a standalone SVG picture, using the positions of the diagram it came from. */
import type { Catalog } from '../kinds/registry.js';
import type { AppModel, ChangeSet, Connection, Diagnostic, Rect, Resource, ResourceOp, Severity, ShapeRef } from '../model.js';
import { compareStrings } from '../util.js';
import { ChangeIndex, choosePage, clip, escapeXml, firstLine, Glyph, glyphOf, indexChanges, kindLabel, listPages, OP_ORDER, OP_SYMBOL, OP_WORD, PageRef, usableBounds } from './shared.js';

export interface RenderOptions {
  /** Draw a page of this diagram file. Default: the first file in sorted order. */
  file?: string;
  /** Draw this page, by ID or else by name. Default: the first page of the file. */
  pageId?: string;
  /**
   * The pages in the order the diagram files have them (see `pageOrder`). The model does not record that
   * order: without this, "the first page" is the one whose ID sorts first.
   */
  pageOrder?: PageRef[];
  /** Mark resources by what the change set does to them, and add a legend. */
  changeSet?: ChangeSet;
  /** The earlier model, from which removed resources are drawn at their old positions. */
  before?: AppModel;
  /** Put a badge on every shape that has a diagnostic. */
  showDiagnostics?: boolean;
  catalog?: Catalog;
  title?: string;
  /** Short text shown in a pill next to a resource, by `Resource.id`: "$12/mo". */
  overlays?: Record<string, string>;
  /** Use this view box instead of the computed one, so that two pictures line up. */
  viewBox?: Rect;
}

const PADDING = 24;
const FONT = 12;
const SMALL = 10;
const LINE = 14;
const GRID = { columns: 5, cellWidth: 170, cellHeight: 150, size: 64 };

// ---------------------------------------------------------------------------------------------
// Small geometry helpers

/** Numbers as short, stable text. */
function n(value: number): string {
  const r = Math.round(value * 100) / 100;
  return Object.is(r, -0) || !Number.isFinite(r) ? '0' : String(r);
}

/** A rough text width: enough to size pills and the view box without measuring fonts. */
function textWidth(text: string, size: number): number {
  let units = 0;
  for (const ch of text) units += (ch.codePointAt(0) ?? 0) > 0x2e7f ? 1 : 0.58;
  return units * size;
}

interface Point {
  x: number;
  y: number;
}

const centre = (r: Rect): Point => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 });
const grow = (r: Rect, by: number): Rect => ({ x: r.x - by, y: r.y - by, width: r.width + 2 * by, height: r.height + 2 * by });
const inside = (r: Rect, p: Point): boolean => p.x >= r.x && p.x <= r.x + r.width && p.y >= r.y && p.y <= r.y + r.height;

/** Where the line from `from` (inside `r`) towards `to` crosses the border of `r`. */
function exitPoint(r: Rect, from: Point, to: Point): Point {
  if (!inside(r, from)) return from;
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  let t = 1;
  if (dx > 0) t = Math.min(t, (r.x + r.width - from.x) / dx);
  if (dx < 0) t = Math.min(t, (r.x - from.x) / dx);
  if (dy > 0) t = Math.min(t, (r.y + r.height - from.y) / dy);
  if (dy < 0) t = Math.min(t, (r.y - from.y) / dy);
  return { x: from.x + dx * t, y: from.y + dy * t };
}

class Extent {
  private minX = Infinity;
  private minY = Infinity;
  private maxX = -Infinity;
  private maxY = -Infinity;
  add(r: Rect): void {
    this.minX = Math.min(this.minX, r.x);
    this.minY = Math.min(this.minY, r.y);
    this.maxX = Math.max(this.maxX, r.x + r.width);
    this.maxY = Math.max(this.maxY, r.y + r.height);
  }
  /** A line of text centred on, starting at or ending at `x`, with its baseline at `y`. */
  text(x: number, y: number, text: string, size: number, anchor: 'start' | 'middle' | 'end' = 'middle'): void {
    const w = textWidth(text, size);
    const left = anchor === 'start' ? x : anchor === 'end' ? x - w : x - w / 2;
    this.add({ x: left, y: y - size, width: w, height: size * 1.3 });
  }
  get empty(): boolean {
    return this.minX === Infinity;
  }
  get rect(): Rect {
    return this.empty ? { x: 0, y: 0, width: 0, height: 0 } : { x: this.minX, y: this.minY, width: this.maxX - this.minX, height: this.maxY - this.minY };
  }
}

// ---------------------------------------------------------------------------------------------
// Glyphs: aws-viz's own plain shapes, drawn in a 48 by 48 box. `l` marks strokes that are not filled.

const GLYPHS: Record<Glyph, string> = {
  function: '<rect x="5" y="8" width="38" height="32" rx="8"/><path class="l" d="M15 18l7 6-7 6M26 31h8"/>',
  table: '<path d="M8 12v24c0 3.3 7.2 6 16 6s16-2.7 16-6V12"/><ellipse cx="24" cy="12" rx="16" ry="6"/><path class="l" d="M8 24c0 3.3 7.2 6 16 6s16-2.7 16-6"/>',
  bucket: '<path d="M7 12l5 27c.4 2 5.6 3.5 12 3.5s11.6-1.5 12-3.5l5-27"/><ellipse cx="24" cy="12" rx="17" ry="5.5"/>',
  queue: '<rect x="4" y="14" width="40" height="20" rx="4"/><path class="l" d="M14 19v10M22 19v10M30 19v10"/>',
  topic: '<path class="l" d="M20 20l14-8M22 24h13M20 28l14 8"/><circle cx="14" cy="24" r="8"/><circle cx="38" cy="10" r="4"/><circle cx="40" cy="24" r="4"/><circle cx="38" cy="38" r="4"/>',
  bus: '<path d="M12 8h24l10 16-10 16H12L2 24z"/><path class="l" d="M11 24h25M30 18l7 6-7 6"/>',
  schedule: '<circle cx="24" cy="24" r="18"/><path class="l" d="M24 13v11l8 5"/>',
  endpoint: '<path d="M8 42V20a16 16 0 0 1 32 0v22z"/><path class="l" d="M15 30h15M25 25l5 5-5 5"/>',
  client: '<rect x="5" y="8" width="38" height="26" rx="3"/><path class="l" d="M17 42h14M24 34v8"/>',
  stream: '<rect x="4" y="10" width="40" height="28" rx="4"/><path class="l" d="M10 20c5-5 9 5 14 0s9 5 14 0M10 29c5-5 9 5 14 0s9 5 14 0"/>',
  generic: '<rect x="7" y="7" width="34" height="34" rx="5"/><circle class="l" cx="24" cy="24" r="5"/>',
};

function glyph(kind: string, box: Rect): string {
  const size = Math.min(box.width, box.height);
  const x = box.x + (box.width - size) / 2;
  const y = box.y + (box.height - size) / 2;
  return `<g class="avz-glyph" transform="translate(${n(x)} ${n(y)}) scale(${n(size / 48)})">${GLYPHS[glyphOf(kind)]}</g>`;
}

// ---------------------------------------------------------------------------------------------
// Style

const STYLE = [
  '.avz{--avz-bg:#ffffff;--avz-ink:#1f2328;--avz-muted:#59636e;--avz-shape:#f6f8fa;--avz-line:#59636e;--avz-group:#8c959f;--avz-group-bg:#f6f8fa;',
  '--avz-add:#1a7f37;--avz-update:#9a6700;--avz-relabel:#0969da;--avz-remove:#cf222e;--avz-replace:#8250df;',
  '--avz-error:#cf222e;--avz-warning:#9a6700;--avz-info:#0969da;--avz-pill:#ddf4ff;',
  "font-family:system-ui,-apple-system,'Segoe UI',Helvetica,Arial,sans-serif;font-size:12px}",
  '@media (prefers-color-scheme:dark){.avz{--avz-bg:#0d1117;--avz-ink:#f0f6fc;--avz-muted:#9198a1;--avz-shape:#212830;--avz-line:#9198a1;--avz-group:#656c76;--avz-group-bg:#151b23;',
  '--avz-add:#3fb950;--avz-update:#d29922;--avz-relabel:#58a6ff;--avz-remove:#f85149;--avz-replace:#ab7df8;',
  '--avz-error:#f85149;--avz-warning:#d29922;--avz-info:#58a6ff;--avz-pill:#121d2f}}',
  '.avz-bg{fill:var(--avz-bg)}',
  '.avz text{fill:var(--avz-ink)}',
  '.avz .avz-muted{fill:var(--avz-muted);font-size:10px}',
  '.avz .avz-label{stroke:var(--avz-bg);stroke-width:3px;paint-order:stroke;stroke-linejoin:round}',
  '.avz-title{font-size:16px;font-weight:600}',
  '.avz-container rect{fill:var(--avz-group-bg);fill-opacity:.5;stroke:var(--avz-group);stroke-width:1.5;stroke-dasharray:7 4}',
  '.avz-glyph{fill:var(--avz-shape);stroke:var(--avz-ink);stroke-width:2;stroke-linejoin:round;stroke-linecap:round}',
  '.avz-glyph .l{fill:none}',
  '.avz-connection path{fill:none;stroke:var(--avz-line);stroke-width:1.5}',
  '.avz-connection polygon{fill:var(--avz-line);stroke:var(--avz-line);stroke-width:1;stroke-linejoin:round}',
  '.avz .avz-connection text{fill:var(--avz-muted);font-size:10px;stroke:var(--avz-bg);stroke-width:3px;paint-order:stroke;stroke-linejoin:round}',
  '.avz-pill rect{fill:var(--avz-pill);stroke:var(--avz-info);stroke-width:1}',
  '.avz-pill text{font-size:10px}',
  '.avz-mark{fill:none;stroke-width:2}',
  '.avz-op-add .avz-mark{stroke:var(--avz-add);stroke-width:3}',
  '.avz-op-update .avz-mark{stroke:var(--avz-update);stroke-dasharray:2 3}',
  '.avz-op-relabel .avz-mark{stroke:var(--avz-relabel);stroke-width:1.5;stroke-dasharray:12 3}',
  '.avz-op-remove .avz-mark{stroke:var(--avz-remove);stroke-dasharray:7 5}',
  '.avz-op-replace .avz-mark{stroke:var(--avz-replace);stroke-width:3;stroke-dasharray:10 3 2 3}',
  '.avz-op-remove .avz-glyph,.avz-op-remove .avz-label{opacity:.55}',
  '.avz-op-remove.avz-connection path{stroke:var(--avz-remove);stroke-dasharray:7 5}',
  '.avz-op-remove.avz-connection polygon{fill:var(--avz-remove);stroke:var(--avz-remove)}',
  '.avz-symbol circle{fill:var(--avz-bg);stroke-width:2}',
  '.avz .avz-symbol text{font-size:13px;font-weight:700}',
  '.avz-op-add .avz-symbol circle{stroke:var(--avz-add)}.avz .avz-op-add .avz-symbol text{fill:var(--avz-add)}',
  '.avz-op-update .avz-symbol circle{stroke:var(--avz-update)}.avz .avz-op-update .avz-symbol text{fill:var(--avz-update)}',
  '.avz-op-relabel .avz-symbol circle{stroke:var(--avz-relabel)}.avz .avz-op-relabel .avz-symbol text{fill:var(--avz-relabel)}',
  '.avz-op-remove .avz-symbol circle{stroke:var(--avz-remove)}.avz .avz-op-remove .avz-symbol text{fill:var(--avz-remove)}',
  '.avz-op-replace .avz-symbol circle{stroke:var(--avz-replace)}.avz .avz-op-replace .avz-symbol text{fill:var(--avz-replace)}',
  '.avz-badge path,.avz-badge circle{stroke:var(--avz-bg);stroke-width:1}',
  '.avz .avz-badge text{fill:var(--avz-bg);font-size:10px;font-weight:700}',
  '.avz-badge-error path{fill:var(--avz-error)}.avz-badge-warning path{fill:var(--avz-warning)}.avz-badge-info circle{fill:var(--avz-info)}',
  '.avz-legend rect.avz-legend-box{fill:var(--avz-bg);stroke:var(--avz-group);stroke-width:1}',
].join('');

// ---------------------------------------------------------------------------------------------
// Scene

interface Node {
  /** Unique in the picture: the resource ID, or a made-up key for a removed resource. */
  key: string;
  resourceId: string;
  kind: string;
  label: string;
  logicalId: string;
  boxes: Rect[];
  op?: ResourceOp;
  diagnostics: Diagnostic[];
}

interface Scene {
  body: string[];
  extent: Extent;
  label: string;
}

const shapeKey = (s: ShapeRef): string => `${s.file}\u0000${s.pageId}\u0000${s.cellId}`;
const byCell = (a: ShapeRef, b: ShapeRef): number => compareStrings(a.cellId, b.cellId);
const SEVERITY_RANK: Record<Severity, number> = { error: 0, warning: 1, info: 2 };
const severityOf = (d: Diagnostic): Severity => (d.severity === 'error' || d.severity === 'warning' ? d.severity : 'info');

function indexDiagnostics(model: AppModel): Map<string, Diagnostic[]> {
  const out = new Map<string, Diagnostic[]>();
  for (const d of model.diagnostics) {
    for (const s of d.shapes ?? []) {
      const key = shapeKey(s);
      const list = out.get(key) ?? [];
      if (!list.includes(d)) list.push(d);
      out.set(key, list);
    }
  }
  return out;
}

function sortedDiagnostics(items: Diagnostic[]): Diagnostic[] {
  const key = (d: Diagnostic) => `${SEVERITY_RANK[severityOf(d)]}|${d.code}|${d.message}`;
  const seen = new Set<string>();
  return [...items]
    .sort((a, b) => compareStrings(key(a), key(b)))
    .filter((d) => (seen.has(key(d)) ? false : (seen.add(key(d)), true)));
}

/** Error: octagon with a cross. Warning: triangle with "!". Note: circle with "i". */
function badge(items: Diagnostic[], at: Point, extent: Extent): string {
  const sorted = sortedDiagnostics(items);
  if (sorted.length === 0) return '';
  const severity = severityOf(sorted[0]);
  const title = sorted.map((d) => `${severityOf(d)} ${d.code}: ${d.message}`).join('\n');
  const { x, y } = at;
  let shape: string;
  let symbol: string;
  if (severity === 'error') {
    const a = 3.7;
    const r = 9;
    shape = `<path d="M${n(x - a)} ${n(y - r)}h${n(2 * a)}l${n(r - a)} ${n(r - a)}v${n(2 * a)}l${n(a - r)} ${n(r - a)}h${n(-2 * a)}l${n(a - r)} ${n(a - r)}v${n(-2 * a)}z"/>`;
    symbol = '\u00d7';
  } else if (severity === 'warning') {
    shape = `<path d="M${n(x)} ${n(y - 10)}l10 18h-20z"/>`;
    symbol = '!';
  } else {
    shape = `<circle cx="${n(x)}" cy="${n(y)}" r="8.5"/>`;
    symbol = 'i';
  }
  extent.add({ x: x - 11, y: y - 11, width: 22, height: 22 });
  const textY = severity === 'warning' ? y + 5.5 : y + 3.5;
  return `<g class="avz-badge avz-badge-${severity}" data-severity="${severity}" data-diagnostics="${sorted.length}"><title>${escapeXml(title)}</title>${shape}<text x="${n(x)}" y="${n(textY)}" text-anchor="middle">${symbol}</text></g>`;
}

function labelLines(label: string, fallback: string): string[] {
  const lines = label
    .split(/\r\n?|\n/)
    .map((l) => clip(l, 30))
    .filter((l) => l !== '');
  if (lines.length === 0) return [clip(fallback, 30) || '(unnamed)'];
  return lines.length > 3 ? [...lines.slice(0, 2), clip(`${lines[2]} …`, 30)] : lines;
}

function onPage(page: PageRef | undefined): (s: ShapeRef) => boolean {
  return (s) => page !== undefined && s.file === page.file && s.pageId === page.pageId;
}

function buildScene(model: AppModel, options: RenderOptions): Scene {
  const pages = listPages([model, options.changeSet ? options.before : undefined], options.pageOrder);
  const page = choosePage(pages, options);
  const here = onPage(page);
  const changes: ChangeIndex = indexChanges(model, options.changeSet);
  const diagnostics = options.showDiagnostics ? indexDiagnostics(model) : new Map<string, Diagnostic[]>();
  const diagnosticsOf = (shapes: ShapeRef[]) => shapes.flatMap((s) => diagnostics.get(shapeKey(s)) ?? []);
  const extent = new Extent();
  const body: string[] = [];

  // ---- Containers, the largest first so that the ones inside are drawn on top.
  const containers = model.containers
    .flatMap((c) =>
      c.shapes
        .filter(here)
        .filter((s) => usableBounds(s.bounds))
        .map((s) => ({ c, s, box: s.bounds as Rect })),
    )
    .sort((a, b) => b.box.width * b.box.height - a.box.width * a.box.height || compareStrings(a.c.id, b.c.id) || byCell(a.s, b.s));
  for (const { c, s, box } of containers) {
    extent.add(box);
    const name = clip(firstLine(c.label) || c.logicalId, 40);
    const word = kindLabel(c.kind, options.catalog);
    const parts = [
      `<g class="avz-container" data-container-id="${escapeXml(c.id)}" data-kind="${escapeXml(c.kind)}">`,
      `<title>${escapeXml(`${c.label || c.logicalId} (${word})`)}</title>`,
      `<rect x="${n(box.x)}" y="${n(box.y)}" width="${n(box.width)}" height="${n(box.height)}" rx="10"/>`,
      `<text x="${n(box.x + 10)}" y="${n(box.y + 17)}">${escapeXml(name)}</text>`,
      `<text class="avz-muted" x="${n(box.x + 10)}" y="${n(box.y + 30)}">${escapeXml(word)}</text>`,
    ];
    extent.text(box.x + 10, box.y + 17, name, FONT, 'start');
    const found = diagnosticsOf([s]);
    if (found.length > 0) parts.push(badge(found, { x: box.x + box.width, y: box.y }, extent));
    parts.push('</g>');
    body.push(parts.join(''));
  }

  // ---- Resources: at their shapes on this page, or in a grid when they have no position.
  const nodes: Node[] = [];
  const homeless: Node[] = [];
  const place = (node: Omit<Node, 'boxes' | 'diagnostics'>, shapes: ShapeRef[]) => {
    const mine = shapes.filter(here).sort(byCell);
    if (shapes.length > 0 && mine.length === 0) return; // It is on other pages only.
    const boxes = mine.filter((s) => usableBounds(s.bounds)).map((s) => s.bounds as Rect);
    const full: Node = { ...node, boxes, diagnostics: diagnosticsOf(mine) };
    nodes.push(full);
    if (boxes.length === 0) homeless.push(full);
  };
  for (const r of [...model.resources].sort((a, b) => compareStrings(a.id, b.id))) {
    const op = changes.of(r)?.op;
    place({ key: r.id, resourceId: r.id, kind: r.kind, label: r.label, logicalId: r.logicalId, ...(op ? { op } : {}) }, r.shapes);
  }
  const beforeById = new Map((options.before?.resources ?? []).map((r) => [r.id, r]));
  const taken = new Set(nodes.map((x) => x.key));
  const removedKeys = new Map<string, string>(); // Resource.id in the earlier model → node key
  for (const c of changes.removed) {
    const old: Resource | undefined = beforeById.get(c.resourceId);
    let key = c.resourceId;
    while (taken.has(key)) key = `${key}:removed`;
    const count = nodes.length;
    place({ key, resourceId: c.resourceId, kind: old?.kind ?? c.kind, label: old?.label ?? c.label, logicalId: old?.logicalId ?? c.logicalId, op: 'remove' }, old?.shapes ?? []);
    if (nodes.length > count) {
      taken.add(key);
      removedKeys.set(c.resourceId, key);
    }
  }
  for (const node of nodes) for (const box of node.boxes) extent.add(box);
  if (homeless.length > 0) {
    const origin = extent.empty ? { x: 0, y: 0 } : { x: extent.rect.x, y: extent.rect.y + extent.rect.height + 70 };
    homeless.forEach((node, i) => {
      node.boxes = [
        {
          x: origin.x + (i % GRID.columns) * GRID.cellWidth + (GRID.cellWidth - GRID.size) / 2,
          y: origin.y + Math.floor(i / GRID.columns) * GRID.cellHeight,
          width: GRID.size,
          height: GRID.size,
        },
      ];
      extent.add(node.boxes[0]);
    });
  }
  const nodeByKey = new Map(nodes.map((x) => [x.key, x]));

  // ---- Connections. Removed ones come from the earlier model when one of their ends was removed.
  interface Edge {
    c: Connection;
    a: Node;
    b: Node;
    removed: boolean;
  }
  const edges: Edge[] = [];
  const edgeIds = new Set<string>();
  for (const c of [...model.connections].sort((x, y) => compareStrings(x.id, y.id))) {
    const a = nodeByKey.get(c.from);
    const b = nodeByKey.get(c.to);
    if (!a || !b || a.op === 'remove' || b.op === 'remove' || edgeIds.has(c.id)) continue;
    edgeIds.add(c.id);
    edges.push({ c, a, b, removed: false });
  }
  if (options.before && removedKeys.size > 0) {
    const liveByName = new Map(nodes.filter((x) => x.op !== 'remove').map((x) => [`${x.kind}\u0000${x.logicalId}`, x]));
    const find = (id: string): Node | undefined => {
      const key = removedKeys.get(id);
      if (key !== undefined) return nodeByKey.get(key);
      const old = beforeById.get(id);
      return old ? liveByName.get(`${old.kind}\u0000${old.logicalId}`) : undefined;
    };
    for (const c of [...options.before.connections].sort((x, y) => compareStrings(x.id, y.id))) {
      if (!removedKeys.has(c.from) && !removedKeys.has(c.to)) continue;
      const a = find(c.from);
      const b = find(c.to);
      if (!a || !b || edgeIds.has(c.id)) continue;
      edgeIds.add(c.id);
      edges.push({ c, a, b, removed: true });
    }
  }
  /** How far from a shape an arrow stops: outside the outline that marks a change. */
  const margin = (node: Node): number => (node.op === 'add' ? 14 : node.op ? 9 : 3);
  const lanes = new Map<string, Edge[]>();
  for (const e of edges) {
    const pair = [e.a.key, e.b.key].sort(compareStrings).join('\u0000');
    lanes.set(pair, [...(lanes.get(pair) ?? []), e]);
  }
  for (const e of edges) {
    const pair = [e.a.key, e.b.key].sort(compareStrings).join('\u0000');
    const lane = lanes.get(pair)!;
    const text = clip(firstLine(e.c.label) || String(e.c.intent ?? ''), 32);
    const title = `${e.a.label || e.a.logicalId} \u2192 ${e.b.label || e.b.logicalId}${e.c.label ? `: ${e.c.label}` : e.c.intent ? `: ${e.c.intent}` : ''}`;
    const parts = [`<g class="avz-connection${e.removed ? ' avz-op-remove' : ''}" data-connection-id="${escapeXml(e.c.id)}"${e.removed ? ' data-change="remove"' : ''}>`, `<title>${escapeXml(title)}</title>`];
    let mid: Point | undefined;
    if (e.a === e.b) {
      const box = e.a.boxes[0];
      const i = lane.indexOf(e);
      const x = box.x + box.width + margin(e.a) + 1;
      const y1 = box.y + box.height * 0.3;
      const y2 = box.y + box.height * 0.7;
      const reach = 26 + i * 14;
      parts.push(`<path d="M${n(x)} ${n(y1)}C${n(x + reach)} ${n(y1 - 8)} ${n(x + reach)} ${n(y2 + 8)} ${n(x + 8)} ${n(y2)}"/>`);
      parts.push(`<polygon points="${n(x)},${n(y2)} ${n(x + 9)},${n(y2 - 4)} ${n(x + 8)},${n(y2 + 5)}"/>`);
      mid = { x: x + reach + 4, y: (y1 + y2) / 2 + 3 };
      extent.add({ x, y: y1 - 8, width: reach, height: y2 - y1 + 16 });
      if (text !== '') {
        parts.push(`<text x="${n(mid.x)}" y="${n(mid.y)}">${escapeXml(text)}</text>`);
        extent.text(mid.x, mid.y, text, SMALL, 'start');
      }
    } else {
      // The closest pair of shapes, when a resource is drawn more than once on the page.
      let best: { p: Rect; q: Rect; d: number } | undefined;
      for (const p of e.a.boxes) {
        for (const q of e.b.boxes) {
          const d = Math.hypot(centre(p).x - centre(q).x, centre(p).y - centre(q).y);
          if (!best || d < best.d) best = { p, q, d };
        }
      }
      const { p, q } = best!;
      // Arrows between the same two resources run side by side. The side is the same for both directions.
      const forward = compareStrings(e.a.key, e.b.key) <= 0;
      const [c1, c2] = forward ? [centre(p), centre(q)] : [centre(q), centre(p)];
      const length = Math.hypot(c2.x - c1.x, c2.y - c1.y);
      const shift = (lane.indexOf(e) - (lane.length - 1) / 2) * 16;
      const normal = length > 0 ? { x: (-(c2.y - c1.y) / length) * shift, y: ((c2.x - c1.x) / length) * shift } : { x: 0, y: 0 };
      const from = { x: centre(p).x + normal.x, y: centre(p).y + normal.y };
      const to = { x: centre(q).x + normal.x, y: centre(q).y + normal.y };
      const start = exitPoint(grow(p, margin(e.a)), from, to);
      const end = exitPoint(grow(q, margin(e.b) + 1), to, from);
      const dx = end.x - start.x;
      const dy = end.y - start.y;
      const visible = Math.hypot(dx, dy);
      // Nothing is drawn when the shapes touch or overlap; the group still records the connection.
      if (visible > 12 && dx * (to.x - from.x) + dy * (to.y - from.y) > 0) {
        const ux = dx / visible;
        const uy = dy / visible;
        const neck = { x: end.x - ux * 9, y: end.y - uy * 9 };
        parts.push(`<path d="M${n(start.x)} ${n(start.y)}L${n(neck.x)} ${n(neck.y)}"/>`);
        parts.push(`<polygon points="${n(end.x)},${n(end.y)} ${n(neck.x - uy * 4.5)},${n(neck.y + ux * 4.5)} ${n(neck.x + uy * 4.5)},${n(neck.y - ux * 4.5)}"/>`);
        // Labels of arrows that run side by side sit at different points along them.
        const along = 0.5 + (lane.indexOf(e) - (lane.length - 1) / 2) * Math.min(0.16, 0.5 / lane.length);
        const t = forward ? along : 1 - along;
        mid = { x: start.x + dx * t, y: start.y + dy * t };
        if (text !== '') {
          parts.push(`<text x="${n(mid.x)}" y="${n(mid.y - 4)}" text-anchor="middle">${escapeXml(text)}</text>`);
          extent.text(mid.x, mid.y - 4, text, SMALL);
        }
      }
    }
    const found = e.removed ? [] : diagnosticsOf(e.c.shapes.filter(here));
    if (found.length > 0) {
      const at = mid ?? centre(e.a.boxes[0]);
      parts.push(badge(found, { x: at.x, y: at.y + 14 }, extent));
    }
    parts.push('</g>');
    body.push(parts.join(''));
  }

  // ---- Resources on top of the arrows.
  for (const node of nodes) {
    const word = kindLabel(node.kind, options.catalog);
    const lines = labelLines(node.label, node.logicalId);
    const symbol = node.op ? OP_SYMBOL[node.op] : '';
    const title = `${node.op ? `${symbol} ${OP_WORD[node.op]}: ` : ''}${node.label || node.logicalId} (${word})`;
    const parts = [
      `<g class="avz-resource${node.op ? ` avz-op-${node.op}` : ''}" data-resource-id="${escapeXml(node.resourceId)}" data-kind="${escapeXml(node.kind)}" data-logical-id="${escapeXml(node.logicalId)}"${node.op ? ` data-change="${node.op}"` : ''}>`,
      `<title>${escapeXml(title)}</title>`,
    ];
    node.boxes.forEach((box, i) => {
      if (node.op) {
        const m = grow(box, 6);
        parts.push(`<rect class="avz-mark" x="${n(m.x)}" y="${n(m.y)}" width="${n(m.width)}" height="${n(m.height)}" rx="8"/>`);
        if (node.op === 'add') {
          const outer = grow(box, 11);
          parts.push(`<rect class="avz-mark" x="${n(outer.x)}" y="${n(outer.y)}" width="${n(outer.width)}" height="${n(outer.height)}" rx="12"/>`);
        }
        extent.add(grow(box, 20));
      }
      parts.push(glyph(node.kind, box));
      const cx = box.x + box.width / 2;
      let y = box.y + box.height + (node.op ? 24 : 15);
      parts.push(`<text class="avz-label" text-anchor="middle">`);
      for (const line of lines) {
        parts.push(`<tspan x="${n(cx)}" y="${n(y)}">${escapeXml(line)}</tspan>`);
        extent.text(cx, y, line, FONT);
        y += LINE;
      }
      parts.push(`<tspan class="avz-muted" x="${n(cx)}" y="${n(y - 1)}">${escapeXml(clip(word, 30))}</tspan></text>`);
      extent.text(cx, y, word, SMALL);
      if (node.op) {
        const sx = box.x - 6;
        const sy = box.y - 6;
        parts.push(`<g class="avz-symbol"><circle cx="${n(sx)}" cy="${n(sy)}" r="9"/><text x="${n(sx)}" y="${n(sy + 4.5)}" text-anchor="middle">${symbol}</text></g>`);
      }
      if (i === 0 && node.diagnostics.length > 0) parts.push(badge(node.diagnostics, { x: box.x + box.width + (node.op ? 6 : 0), y: box.y - (node.op ? 6 : 0) }, extent));
      const overlay = i === 0 && options.overlays && Object.prototype.hasOwnProperty.call(options.overlays, node.resourceId) && node.op !== 'remove' ? clip(String(options.overlays[node.resourceId] ?? ''), 24) : '';
      if (overlay !== '') {
        const w = textWidth(overlay, SMALL) + 14;
        const px = box.x + box.width + (node.op ? 14 : 6);
        const py = box.y + box.height - 18;
        parts.push(`<g class="avz-pill" data-overlay-for="${escapeXml(node.resourceId)}"><rect x="${n(px)}" y="${n(py)}" width="${n(w)}" height="18" rx="9"/><text x="${n(px + w / 2)}" y="${n(py + 12.5)}" text-anchor="middle">${escapeXml(overlay)}</text></g>`);
        extent.add({ x: px, y: py, width: w, height: 18 });
      }
    });
    parts.push('</g>');
    body.push(parts.join(''));
  }

  // ---- Legend for the comparison.
  if (options.changeSet) {
    const counts: Record<string, number> = {};
    for (const node of nodes) if (node.op) counts[node.op] = (counts[node.op] ?? 0) + 1;
    const x = extent.empty ? 0 : extent.rect.x;
    const y = extent.empty ? 0 : extent.rect.y + extent.rect.height + 28;
    const rowHeight = 24;
    const width = 190;
    const height = 30 + OP_ORDER.length * rowHeight;
    const parts = [`<g class="avz-legend">`, `<rect class="avz-legend-box" x="${n(x)}" y="${n(y)}" width="${width}" height="${height}" rx="6"/>`, `<text x="${n(x + 12)}" y="${n(y + 19)}" font-weight="600">Changes</text>`];
    OP_ORDER.forEach((op, i) => {
      const ry = y + 30 + i * rowHeight;
      parts.push(
        `<g class="avz-op-${op}" data-legend="${op}">`,
        `<rect class="avz-mark" x="${n(x + 12)}" y="${n(ry)}" width="30" height="16" rx="4"/>`,
        op === 'add' ? `<rect class="avz-mark" x="${n(x + 16.5)}" y="${n(ry + 4.5)}" width="21" height="7" rx="2"/>` : '',
        `<g class="avz-symbol"><text x="${n(x + 58)}" y="${n(ry + 13)}" text-anchor="middle">${OP_SYMBOL[op]}</text></g>`,
        `<text x="${n(x + 72)}" y="${n(ry + 12.5)}">${OP_WORD[op]}${counts[op] ? ` (${counts[op]})` : ''}</text>`,
        '</g>',
      );
    });
    parts.push('</g>');
    body.push(parts.join(''));
    extent.add({ x, y, width, height });
  }

  // ---- Title, above everything else.
  const title = options.title !== undefined ? clip(options.title, 80) : '';
  if (title !== '') {
    const x = extent.empty ? 0 : extent.rect.x;
    const y = extent.empty ? 16 : extent.rect.y - 18;
    body.unshift(`<text class="avz-title" x="${n(x)}" y="${n(y)}">${escapeXml(title)}</text>`);
    extent.text(x, y, title, 16, 'start');
  }
  const shown = `${nodes.length} resource${nodes.length === 1 ? '' : 's'}, ${edges.length} connection${edges.length === 1 ? '' : 's'}`;
  const where = page ? ` on page ${page.pageName ?? page.pageId}` : '';
  return { body, extent, label: `${title !== '' ? `${title}: ` : 'Architecture diagram: '}${shown}${where}` };
}

function padded(extent: Extent): Rect {
  const r = extent.rect;
  return { x: Math.floor(r.x - PADDING), y: Math.floor(r.y - PADDING), width: Math.max(1, Math.ceil(r.width + 2 * PADDING)), height: Math.max(1, Math.ceil(r.height + 2 * PADDING)) };
}

/** The view box `renderSvg` would use: the drawn content plus padding. */
export function measureSvg(model: AppModel, options: RenderOptions = {}): Rect {
  return padded(buildScene(model, { ...options, viewBox: undefined }).extent);
}

/**
 * Draws one page of the model as a standalone SVG document. All text from the diagram is escaped, and the
 * picture holds no script, no event attribute and no reference to anything outside itself.
 */
export function renderSvg(model: AppModel, options: RenderOptions = {}): string {
  const scene = buildScene(model, options);
  const box = options.viewBox && usableBounds(options.viewBox) ? options.viewBox : padded(scene.extent);
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" class="avz" role="img" viewBox="${n(box.x)} ${n(box.y)} ${n(box.width)} ${n(box.height)}" width="${n(box.width)}" height="${n(box.height)}">`,
    `<title>${escapeXml(scene.label)}</title>`,
    `<style>${STYLE}</style>`,
    `<rect class="avz-bg" x="${n(box.x)}" y="${n(box.y)}" width="${n(box.width)}" height="${n(box.height)}"/>`,
    ...scene.body,
    '</svg>',
    '',
  ].join('\n');
}
