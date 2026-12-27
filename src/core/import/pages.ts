import type { Catalog } from '../kinds/registry.js';
import { BUCKET, BUS, CLIENT, ENDPOINT, FUNCTION, QUEUE, SCHEDULE, TABLE, TOPIC } from '../kinds/aws/helpers.js';
import { compareStrings, shortHash } from '../util.js';
import { cellId, DrawioEdge, DrawioPage, DrawioShape, EDGE_STYLE, GENERIC_STYLE, LIKELY_EDGE_STYLE, styleForKind } from './drawio-writer.js';
import { layout, LayoutOptions } from './layout.js';
import { GENERIC_KIND, ImportedConnection, ImportedResource, ImportResult } from './types.js';

/** Where a kind likes to sit, left to right, when the arrows leave a choice. */
const RANK: Record<string, number> = { [CLIENT]: 0, [ENDPOINT]: 1, [SCHEDULE]: 1, [BUS]: 2, [TOPIC]: 2, [QUEUE]: 3, [BUCKET]: 3, [FUNCTION]: 4, [TABLE]: 6, [GENERIC_KIND]: 7 };

export const SHAPE_SIZE = { width: 78, height: 78 };
export const GENERIC_SIZE = { width: 180, height: 60 };

export const shapeCellId = (logicalId: string): string => cellId('avz', logicalId);
export const edgeCellId = (c: Pick<ImportedConnection, 'from' | 'to' | 'label'>): string => cellId('avz-e', `${c.from}-${c.to}${c.label === '' ? '' : `-${shortHash(c.label, 6)}`}`);

/** The draw.io shape for an imported resource, at a position. */
export function drawioShape(r: ImportedResource, catalog: Catalog, at: { x: number; y: number }): DrawioShape {
  const kind = catalog.kind(r.kind);
  if (!kind || r.kind === GENERIC_KIND) {
    const shape: DrawioShape = { id: shapeCellId(r.logicalId), label: r.label, style: GENERIC_STYLE, ...at, ...GENERIC_SIZE, properties: r.properties };
    if (r.cfnType !== undefined) shape.sublabel = r.cfnType;
    return shape;
  }
  return { id: shapeCellId(r.logicalId), label: r.label, style: styleForKind(kind), ...at, ...SHAPE_SIZE, properties: r.properties };
}

export function drawioEdge(c: ImportedConnection, fromCell: string, toCell: string): DrawioEdge {
  const edge: DrawioEdge = { id: edgeCellId(c), from: fromCell, to: toCell, label: c.label, style: c.confidence === 'likely' ? LIKELY_EDGE_STYLE : EDGE_STYLE };
  if (c.properties) edge.properties = { ...c.properties };
  // Properties that start with `x-` are kept in the diagram and ignored by the engine.
  if (c.confidence === 'likely') edge.properties = { ...edge.properties, 'x-aws-viz.confidence': 'likely', 'x-aws-viz.evidence': c.evidence.map((e) => e.detail).join('; ') };
  return edge;
}

/** Lays out an import and turns it into pages ready for `writeDrawio`. */
export function importToPages(result: ImportResult, catalog: Catalog, options: LayoutOptions = {}): DrawioPage[] {
  const byId = new Map(result.resources.map((r) => [r.logicalId, r]));
  const placed = layout(
    result.resources.map((r) => ({ id: r.logicalId, label: r.label, rank: RANK[r.kind] ?? 5, ...(r.kind === GENERIC_KIND || !catalog.kind(r.kind) ? GENERIC_SIZE : SHAPE_SIZE) })),
    result.connections.map((c) => ({ from: c.from, to: c.to })),
    options,
  );
  return placed.pages.map((page) => {
    const here = new Set(page.nodes.map((n) => n.id));
    return {
      id: page.id,
      name: page.name,
      shapes: [...page.nodes].sort((a, b) => compareStrings(a.id, b.id)).map((n) => drawioShape(byId.get(n.id)!, catalog, { x: n.x, y: n.y })),
      edges: result.connections.filter((c) => here.has(c.from) && here.has(c.to)).map((c) => drawioEdge(c, shapeCellId(c.from), shapeCellId(c.to))),
    };
  });
}
