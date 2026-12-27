import { buildModel, EXISTING_PROPERTY, UNMATCHED_PROPERTY } from '../build.js';
import { normaliseConfig } from '../config.js';
import { applyDiagramEdits } from '../diagram-edit.js';
import { Diagnostics } from '../diagnostics.js';
import type { Catalog } from '../kinds/registry.js';
import { CLIENT } from '../kinds/aws/helpers.js';
import type { LockFile } from '../lock.js';
import type { Diagnostic, DiagramEdit, Rect, Resource } from '../model.js';
import { normaliseLabel, toLogicalId } from '../names.js';
import { Page, parseDrawio } from '../parser/drawio.js';
import { compareStrings, pathOf } from '../util.js';
import { edgeXml, escapeAttribute, shapeXml } from './drawio-writer.js';
import { drawioEdge, drawioShape, GENERIC_SIZE, shapeCellId, SHAPE_SIZE } from './pages.js';
import { importTemplate } from './template.js';
import { GENERIC_KIND, IMPORT_CODES, ImportedResource, ImportResult } from './types.js';

/** Added to the style of a marked shape: a dashed red outline and a red label. */
export const UNMATCHED_STYLE = 'dashed=1;strokeColor=#FF0000;strokeWidth=2;labelBorderColor=#FF0000;fontColor=#FF0000;';

export interface UpdateOptions {
  catalog: Catalog;
  /** Name of the diagram file, used in shape references. */
  file?: string;
  /** Name of the template file, used in notes. */
  templateFile?: string;
  /** The lock file of the project. A shape keeps its name in the template when its label changes, and only this says so. */
  lock?: LockFile;
  /** Templates of nested stacks, by file name. Without them, shapes in stack boxes are not looked for. */
  nested?: Record<string, unknown>;
}

export interface UpdateResult {
  drawio: string;
  /** Logical IDs of the shapes that were added. */
  added: string[];
  /** Logical IDs (or labels) of the shapes that match nothing in the template and were marked. */
  unmatched: string[];
  /** Arrows that were added, as `From -> To`. */
  addedArrows: string[];
  /** What could not be done, and notes from reading the template. */
  notes: Diagnostic[];
  imported: ImportResult;
}

const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

interface PageRange {
  start: number;
  end: number;
}

/** The range of each page in the text, in the order the parser numbers them. */
function pageRanges(text: string): PageRange[] {
  const opens = [...text.matchAll(/<diagram\b[^>]*>/g)];
  if (opens.length === 0) return [{ start: 0, end: text.length }];
  return opens.map((m) => {
    const close = text.indexOf('</diagram>', m.index!);
    return { start: m.index!, end: close < 0 ? text.length : close };
  });
}

/** Adds to, or removes from, the style of one cell. Nothing else in the cell changes. */
function restyle(text: string, range: PageRange, id: string, change: (style: string) => string): string {
  const re = new RegExp(`<(mxCell|object|UserObject)\\b[^>]*\\sid="${escRe(escapeAttribute(id))}"[^>]*>`, 'g');
  re.lastIndex = range.start;
  const m = re.exec(text);
  if (!m || m.index >= range.end) return text;
  let tagStart = m.index;
  let tag = m[0];
  if (m[1] !== 'mxCell') {
    const inner = /<mxCell\b[^>]*>/g;
    inner.lastIndex = m.index + m[0].length;
    const found = inner.exec(text);
    if (!found) return text;
    tagStart = found.index;
    tag = found[0];
  }
  const style = /\sstyle="([^"]*)"/.exec(tag);
  const next = style ? tag.replace(/(\sstyle=")[^"]*(")/, (_all, a: string, b: string) => `${a}${change(style[1])}${b}`) : tag.replace(/\s*(\/?)>$/, (_all, slash: string) => ` style="${change('')}"${slash ? ' /' : ''}>`);
  return text.slice(0, tagStart) + next + text.slice(tagStart + tag.length);
}

/** The layer new cells go on. draw.io calls the first one `1`, but a file made elsewhere can call it anything. */
function layerOf(page: Page): string {
  const root = page.cells.find((c) => c.type === 'other' && c.parentId === undefined);
  const layers = page.cells.filter((c) => c.type === 'other' && root !== undefined && c.parentId === root.id);
  const open = layers.filter((c) => c.style['locked'] !== '1');
  const list = open.length > 0 ? open : layers;
  return (list.find((c) => c.id === '1') ?? list[0] ?? root)?.id ?? '1';
}

const overlaps = (a: Rect, b: Rect, gap: number): boolean => a.x < b.x + b.width + gap && b.x < a.x + a.width + gap && a.y < b.y + b.height + gap && b.y < a.y + a.height + gap;

/**
 * Brings an existing diagram up to date with a template. Existing shapes keep their place; resources the
 * diagram lacks are added next to what they connect to; shapes the template no longer has are marked.
 */
export function updateDiagram(existingDrawioText: string, templateData: unknown, options: UpdateOptions): UpdateResult {
  const { catalog } = options;
  const file = options.file ?? 'diagram.drawio';
  if (/^.?PNG\r?\n/.test(existingDrawioText) || (/<svg[\s>]/.test(existingDrawioText) && !/<mxfile[\s>]|<mxGraphModel[\s>]/.test(existingDrawioText.slice(0, existingDrawioText.search(/<svg[\s>]/))))) {
    // The diagram inside could be changed, but the picture around it would still show the old one.
    const message = `'${file}' is a picture with a diagram inside, which can't be updated: the picture would no longer match.`;
    const problem: Diagnostic = { code: IMPORT_CODES.unreadable, severity: 'error', message, hint: 'Save the diagram as a .drawio file in draw.io, and update that.', shapes: [], file };
    return { drawio: existingDrawioText, added: [], unmatched: [], addedArrows: [], notes: [problem], imported: { resources: [], connections: [], notes: [problem] } };
  }
  // Compressed pages are stored uncompressed, as every other edit of a diagram does.
  let text = applyDiagramEdits(existingDrawioText, [], file);
  const imported = importTemplate(templateData, options.templateFile !== undefined ? { catalog, file: options.templateFile } : { catalog });
  const notes: Diagnostic[] = [...imported.notes];
  const result = (drawio: string, added: string[] = [], unmatched: string[] = [], addedArrows: string[] = []): UpdateResult => ({ drawio, added, unmatched, addedArrows, notes, imported });
  if (imported.notes.some((n) => n.severity === 'error')) return result(text);

  const diagnostics = new Diagnostics();
  const parsed = parseDrawio(text, file, diagnostics);
  if (parsed.pages.length === 0) {
    notes.push(...diagnostics.items.filter((d) => d.severity === 'error'));
    return result(text);
  }
  const model = buildModel({ diagrams: [parsed], config: normaliseConfig(undefined), catalog, diagnostics: new Diagnostics(), ...(options.lock ? { lock: options.lock } : {}) });

  // ---- 1. Match what the template has against what the diagram shows -----------------------------
  interface Existing {
    name: string;
    kind: string;
    shapes: Array<{ pageId: string; cellId: string; bounds?: Rect }>;
    marked: boolean;
    exempt: boolean;
    /** Inside a stack box: the template of that stack has it, not the main one. */
    nested: boolean;
  }
  const inStack = (r: Resource): boolean => {
    let at = model.containers.find((c) => c.id === r.containerId);
    for (let depth = 0; at && depth < 20; depth++) {
      if (at.kind === 'stack') return true;
      const parent = at.parentId;
      at = model.containers.find((c) => c.id === parent);
    }
    return false;
  };
  const existing: Existing[] = model.resources.map((r: Resource) => ({
    name: r.logicalId,
    kind: r.kind,
    shapes: r.shapes.map((s) => ({ pageId: s.pageId, cellId: s.cellId, ...(s.bounds ? { bounds: s.bounds } : {}) })),
    marked: false,
    // A client leaves no trace in a template, and an external resource is not in it by definition.
    exempt: r.kind === CLIENT || (typeof r.settings['external'] === 'string' && r.settings['external'] !== ''),
    nested: inStack(r),
  }));
  for (const page of parsed.pages) {
    for (const cell of page.cells) {
      if (cell.properties[UNMATCHED_PROPERTY] === 'true') {
        for (const e of existing) if (e.shapes.some((s) => s.pageId === page.id && s.cellId === cell.id)) e.marked = true;
      }
      const recognised = cell.properties['aws-viz.kind'] ?? catalog.recognise(cell.style).kind;
      if (cell.type === 'vertex' && cell.properties[EXISTING_PROPERTY] && recognised !== undefined) {
        // Shown and not managed, so it is not in the model.
        const name = cell.properties['logicalId'] ?? (catalog.kind(recognised)?.nameOf?.(cell.label) || toLogicalId(cell.label));
        existing.push({ name, kind: recognised, shapes: [{ pageId: page.id, cellId: cell.id, ...(cell.bounds ? { bounds: cell.bounds } : {}) }], marked: cell.properties[UNMATCHED_PROPERTY] === 'true', exempt: false, nested: false });
        continue;
      }
      if (cell.type !== 'vertex' || cell.properties['aws-viz.cfnType'] === undefined || catalog.recognise(cell.style).kind !== undefined || cell.properties['aws-viz.kind'] !== undefined) continue;
      existing.push({ name: cell.label.split('\n')[0].trim(), kind: GENERIC_KIND, shapes: [{ pageId: page.id, cellId: cell.id, ...(cell.bounds ? { bounds: cell.bounds } : {}) }], marked: cell.properties[UNMATCHED_PROPERTY] === 'true', exempt: false, nested: false });
    }
  }
  const matchOf = new Map<string, Existing>();
  const taken = new Set<Existing>();
  const sortedImports = [...imported.resources].sort((a, b) => compareStrings(a.logicalId, b.logicalId));
  const tryMatch = (test: (r: ImportedResource, e: Existing) => boolean) => {
    for (const r of sortedImports) {
      if (matchOf.has(r.logicalId)) continue;
      const e = existing.find((x) => !taken.has(x) && x.kind === r.kind && test(r, x));
      if (e) {
        matchOf.set(r.logicalId, e);
        taken.add(e);
      }
    }
  };
  tryMatch((r, e) => e.name === r.logicalId);
  tryMatch((r, e) => normaliseLabel(e.name) === normaliseLabel(r.logicalId));
  // The stand-in for browser uploads matches any client that is already drawn.
  tryMatch((r) => r.kind === CLIENT);

  // Shapes in stack boxes are looked for in the templates of the stacks.
  const inBoxes = existing.filter((e) => e.nested && !taken.has(e) && !e.exempt);
  if (options.nested && Object.keys(options.nested).length > 0) {
    const missing: string[] = [];
    for (const nestedFile of Object.keys(options.nested).sort()) {
      for (const r of importTemplate(options.nested[nestedFile], { catalog, file: nestedFile }).resources) {
        const e = existing.find((x) => !taken.has(x) && x.kind === r.kind && normaliseLabel(x.name) === normaliseLabel(r.logicalId));
        if (e) taken.add(e);
        else if (r.managed && r.cfnType !== undefined) missing.push(`${r.logicalId} (${nestedFile})`);
      }
    }
    if (missing.length > 0) notes.push({ code: IMPORT_CODES.notImported, severity: 'warning', message: `These are in the templates of nested stacks and not in the diagram: ${missing.join(', ')}. They were not added, because only the main template is drawn.`, hint: 'Draw them inside the box of their stack.', shapes: [] });
  } else if (inBoxes.length > 0) {
    for (const e of inBoxes) e.exempt = true;
    notes.push({ code: IMPORT_CODES.notImported, severity: 'info', message: `Shapes in stack boxes were not compared, because the templates of those stacks were not read: ${inBoxes.map((e) => e.name).sort(compareStrings).join(', ')}.`, shapes: [] });
  }
  /** Resources that need no box of their own: a stack that is drawn as a box, and helpers aws-viz wrote for the drawing. */
  const written = new Set<string>();
  for (const c of model.containers) if (c.kind === 'stack') written.add(`${c.logicalId || 'Nested'}Stack`.replace(/StackStack$/, 'Stack'));
  const drawnIds = new Set(model.resources.map((r) => r.id));
  const records = [options.lock?.shared.generated ?? {}, ...Object.entries(options.lock?.resources ?? {}).filter(([id]) => drawnIds.has(id)).map(([, r]) => r.generated)];
  for (const values of records) for (const p of Object.keys(values)) if (pathOf(p)[0] === 'Resources') written.add(pathOf(p)[1]);

  // ---- 2. Mark shapes that match nothing; clear marks that no longer apply ---------------------------
  const ranges = () => pageRanges(text);
  const pageIndex = new Map(parsed.pages.map((p, i) => [p.id, i]));
  const edits: DiagramEdit[] = [];
  const restyles: Array<{ pageId: string; cellId: string; mark: boolean }> = [];
  const unmatched: string[] = [];
  for (const e of existing) {
    const lost = !taken.has(e) && !e.exempt;
    if (lost) unmatched.push(e.name);
    if (lost === e.marked) continue;
    for (const s of e.shapes) {
      edits.push({ op: 'setProperty', shape: { file, pageId: s.pageId, cellId: s.cellId }, key: UNMATCHED_PROPERTY, ...(lost ? { value: 'true' } : {}) });
      restyles.push({ pageId: s.pageId, cellId: s.cellId, mark: lost });
    }
  }
  if (edits.length > 0) text = applyDiagramEdits(text, edits, file);
  for (const r of restyles) {
    const range = ranges()[pageIndex.get(r.pageId) ?? 0];
    text = restyle(text, range, r.cellId, (style) => {
      const clean = style.split(UNMATCHED_STYLE).join('');
      return r.mark ? `${clean}${clean === '' || clean.endsWith(';') ? '' : ';'}${UNMATCHED_STYLE}` : clean;
    });
  }

  // ---- 3. Place new shapes next to what they connect to ------------------------------------------
  const occupied = new Map<string, Rect[]>();
  const ids = new Map<string, Set<string>>();
  for (const page of parsed.pages) {
    occupied.set(page.id, page.cells.filter((c) => c.type === 'vertex' && c.bounds && c.bounds.width > 0).map((c) => c.bounds!));
    ids.set(page.id, new Set(page.cells.map((c) => c.id)));
  }
  /** Where each imported resource can be found: page and cell, for arrows; bounds, for neighbours. */
  const located = new Map<string, Array<{ pageId: string; cellId: string; bounds?: Rect }>>();
  for (const [id, e] of matchOf) located.set(id, e.shapes);
  const neighbours = new Map<string, string[]>();
  for (const c of imported.connections) {
    (neighbours.get(c.from) ?? neighbours.set(c.from, []).get(c.from)!).push(c.to);
    (neighbours.get(c.to) ?? neighbours.set(c.to, []).get(c.to)!).push(c.from);
  }
  const insertions = new Map<string, string[]>();
  const layers = new Map(parsed.pages.map((p) => [p.id, layerOf(p)]));
  const added: string[] = [];
  const firstPage = parsed.pages[0].id;
  const freeSpot = (pageId: string, start: { x: number; y: number }, size: { width: number; height: number }): Rect => {
    const rects = occupied.get(pageId)!;
    const rect = { x: start.x, y: start.y, ...size };
    // Step down until nothing is in the way; the search always ends below the lowest shape.
    for (let i = 0; i < 10000 && rects.some((r) => overlaps(rect, r, 30)); i++) rect.y += 20;
    return rect;
  };
  const add = (r: ImportedResource, pageId: string, start: { x: number; y: number }) => {
    const size = r.kind === GENERIC_KIND || !catalog.kind(r.kind) ? GENERIC_SIZE : SHAPE_SIZE;
    const rect = freeSpot(pageId, start, size);
    const shape = drawioShape(r, catalog, rect);
    const used = ids.get(pageId)!;
    for (let i = 2; used.has(shape.id); i++) shape.id = `${shapeCellId(r.logicalId)}-${i}`;
    used.add(shape.id);
    occupied.get(pageId)!.push(rect);
    located.set(r.logicalId, [{ pageId, cellId: shape.id, bounds: rect }]);
    (insertions.get(pageId) ?? insertions.set(pageId, []).get(pageId)!).push(shapeXml(shape, layers.get(pageId)));
    added.push(r.logicalId);
  };
  let pending = sortedImports.filter((r) => !matchOf.has(r.logicalId) && !(r.kind === GENERIC_KIND && written.has(r.logicalId)));
  while (pending.length > 0) {
    const next = pending.find((r) => (neighbours.get(r.logicalId) ?? []).some((n) => located.get(n)?.some((s) => s.bounds)));
    if (!next) break;
    const anchorId = [...(neighbours.get(next.logicalId) ?? [])].sort(compareStrings).find((n) => located.get(n)?.some((s) => s.bounds))!;
    const anchor = located.get(anchorId)!.find((s) => s.bounds)!;
    add(next, anchor.pageId, { x: anchor.bounds!.x + anchor.bounds!.width + 140, y: anchor.bounds!.y });
    pending = pending.filter((r) => r !== next);
  }
  // Nothing to stand next to: a row below everything on the first page.
  if (pending.length > 0) {
    const rects = occupied.get(firstPage)!;
    const left = rects.length > 0 ? Math.min(...rects.map((r) => r.x)) : 40;
    let x = left;
    const y = rects.length > 0 ? Math.max(...rects.map((r) => r.y + r.height)) + 100 : 40;
    for (const r of pending) {
      add(r, firstPage, { x, y });
      x += 260;
    }
  }

  // ---- 4. Arrows the diagram lacks -------------------------------------------------------------
  // Read from the page, not from the model: arrows that only show something, or are not confirmed, are drawn too.
  const nameAt = new Map(existing.flatMap((e) => e.shapes.map((s) => [`${s.pageId}\u0000${s.cellId}`, e.name] as const)));
  const drawn = new Set(parsed.pages.flatMap((p) => p.cells.filter((c) => c.type === 'edge').map((c) => `${nameAt.get(`${p.id}\u0000${c.sourceId}`)}\u0000${nameAt.get(`${p.id}\u0000${c.targetId}`)}`)));
  const existingName = (id: string) => matchOf.get(id)?.name ?? id;
  const addedArrows: string[] = [];
  for (const c of imported.connections) {
    if (drawn.has(`${existingName(c.from)}\u0000${existingName(c.to)}`)) continue;
    const from = located.get(c.from) ?? [];
    const to = located.get(c.to) ?? [];
    if (from.length === 0 || to.length === 0) continue; // One end was left out above.
    const pair = from.flatMap((f) => to.filter((t) => t.pageId === f.pageId).map((t) => ({ f, t })))[0];
    if (!pair) {
      notes.push({ code: 'AVZ603', severity: 'warning', message: `The arrow '${c.from}' → '${c.to}' was not added, because the two shapes are on different pages.`, shapes: [] });
      continue;
    }
    const edge = drawioEdge(c, pair.f.cellId, pair.t.cellId);
    const used = ids.get(pair.f.pageId)!;
    const baseId = edge.id;
    for (let i = 2; used.has(edge.id); i++) edge.id = `${baseId}-${i}`;
    used.add(edge.id);
    (insertions.get(pair.f.pageId) ?? insertions.set(pair.f.pageId, []).get(pair.f.pageId)!).push(edgeXml(edge, layers.get(pair.f.pageId)));
    addedArrows.push(`${c.from} -> ${c.to}`);
  }

  // ---- 5. Write the new cells at the end of their page --------------------------------------------
  // Later pages first, so earlier positions stay valid.
  for (const page of [...parsed.pages].reverse()) {
    const cells = insertions.get(page.id);
    if (!cells || cells.length === 0) continue;
    const range = ranges()[pageIndex.get(page.id) ?? 0];
    const close = text.lastIndexOf('</root>', range.end);
    if (close < range.start) {
      notes.push({ code: 'AVZ603', severity: 'warning', message: `Page "${page.name}" has no <root> element, so nothing could be added to it.`, shapes: [] });
      continue;
    }
    text = `${text.slice(0, close)}${cells.map((c) => c.trimStart()).join('\n')}\n${text.slice(close)}`;
  }
  return result(text, added.sort(compareStrings), unmatched.sort(compareStrings), addedArrows.sort(compareStrings));
}
