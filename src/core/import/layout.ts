import { compareStrings } from '../util.js';

/**
 * A small layered layout, written for aws-viz so that importing needs no layout library.
 * Flow runs left to right: things that start work on the left, functions in the middle, stores on the right.
 */

export interface LayoutNode {
  id: string;
  width: number;
  height: number;
  /** Lower numbers are preferred as starting points when a cycle has to be cut. */
  rank?: number;
  /** Shown as the page name when this node is the busiest of its page. */
  label?: string;
}

export interface LayoutEdge {
  from: string;
  to: string;
}

export interface LayoutOptions {
  /** Distance between the left edges of two columns. */
  columnWidth?: number;
  /** Distance between the top edges of two rows. */
  rowHeight?: number;
  margin?: number;
  /** With more shapes than this, each connected group gets its own page. */
  pageLimit?: number;
  /** Columns used when shapes without arrows are packed together. */
  packColumns?: number;
}

export interface PlacedNode {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  layer: number;
}

export interface LayoutPage {
  id: string;
  name: string;
  nodes: PlacedNode[];
}

export interface LayoutResult {
  pages: LayoutPage[];
}

export const LAYOUT_DEFAULTS = { columnWidth: 280, rowHeight: 170, margin: 40, pageLimit: 25, packColumns: 5 };

interface Component {
  nodes: LayoutNode[];
  edges: LayoutEdge[];
}

function components(nodes: LayoutNode[], edges: LayoutEdge[]): Component[] {
  const parent = new Map(nodes.map((n) => [n.id, n.id]));
  const find = (x: string): string => {
    let root = x;
    while (parent.get(root) !== root) root = parent.get(root)!;
    parent.set(x, root);
    return root;
  };
  for (const e of edges) {
    const a = find(e.from);
    const b = find(e.to);
    if (a !== b) parent.set(a < b ? b : a, a < b ? a : b);
  }
  const groups = new Map<string, Component>();
  for (const n of nodes) {
    const root = find(n.id);
    (groups.get(root) ?? groups.set(root, { nodes: [], edges: [] }).get(root)!).nodes.push(n);
  }
  for (const e of edges) groups.get(find(e.from))!.edges.push(e);
  // Largest first; ties by the first name, so the order never depends on the input order.
  return [...groups.values()].sort((a, b) => b.nodes.length - a.nodes.length || compareStrings(a.nodes[0].id, b.nodes[0].id));
}

interface Layered {
  /** Node IDs by layer, in display order. */
  layers: string[][];
}

function layer(c: Component): Layered {
  const ids = c.nodes.map((n) => n.id);
  const rank = new Map(c.nodes.map((n) => [n.id, n.rank ?? 5]));
  const out = new Map<string, string[]>(ids.map((id) => [id, []]));
  const incoming = new Map<string, number>(ids.map((id) => [id, 0]));
  for (const e of c.edges) {
    if (out.get(e.from)!.includes(e.to)) continue;
    out.get(e.from)!.push(e.to);
    incoming.set(e.to, incoming.get(e.to)! + 1);
  }
  for (const list of out.values()) list.sort(compareStrings);

  // ---- Cut cycles: a depth-first walk from the natural starting points; arrows that lead back are turned round.
  const order = [...ids].sort((a, b) => Number(incoming.get(a)! > 0) - Number(incoming.get(b)! > 0) || rank.get(a)! - rank.get(b)! || compareStrings(a, b));
  const state = new Map<string, 0 | 1 | 2>();
  const dag = new Map<string, string[]>(ids.map((id) => [id, []]));
  const visit = (start: string) => {
    const stack: Array<{ id: string; next: number }> = [{ id: start, next: 0 }];
    state.set(start, 1);
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      const targets = out.get(top.id)!;
      if (top.next >= targets.length) {
        state.set(top.id, 2);
        stack.pop();
        continue;
      }
      const to = targets[top.next++];
      if (state.get(to) === 1) {
        if (!dag.get(to)!.includes(top.id)) dag.get(to)!.push(top.id);
        continue;
      }
      if (!dag.get(top.id)!.includes(to)) dag.get(top.id)!.push(to);
      if (state.get(to) === undefined) {
        state.set(to, 1);
        stack.push({ id: to, next: 0 });
      }
    }
  };
  for (const id of order) if (state.get(id) === undefined) visit(id);

  // ---- Layers: the longest path from a starting point.
  const preds = new Map<string, string[]>(ids.map((id) => [id, []]));
  for (const [from, list] of dag) for (const to of list) preds.get(to)!.push(from);
  const level = new Map<string, number>();
  const remaining = new Map(ids.map((id) => [id, preds.get(id)!.length]));
  const queue = ids.filter((id) => remaining.get(id) === 0).sort(compareStrings);
  for (const id of queue) level.set(id, 0);
  for (let i = 0; i < queue.length; i++) {
    const id = queue[i];
    for (const to of dag.get(id)!) {
      level.set(to, Math.max(level.get(to) ?? 0, level.get(id)! + 1));
      remaining.set(to, remaining.get(to)! - 1);
      if (remaining.get(to) === 0) queue.push(to);
    }
  }
  // A starting point sits just before the first thing it leads to, not at the far left.
  for (const id of ids) {
    const next = dag.get(id)!;
    if (preds.get(id)!.length === 0 && next.length > 0) level.set(id, Math.min(...next.map((t) => level.get(t)!)) - 1);
  }
  const lowest = Math.min(...ids.map((id) => level.get(id) ?? 0));
  const layers: string[][] = [];
  for (const id of [...ids].sort(compareStrings)) {
    const l = (level.get(id) ?? 0) - lowest;
    (layers[l] ??= []).push(id);
  }
  for (let i = 0; i < layers.length; i++) layers[i] ??= [];

  // ---- Order inside layers: a few sweeps that move each node to the average position of its neighbours.
  const neighbours = new Map<string, string[]>(ids.map((id) => [id, []]));
  for (const [from, list] of dag) {
    for (const to of list) {
      neighbours.get(from)!.push(to);
      neighbours.get(to)!.push(from);
    }
  }
  const position = new Map<string, number>();
  const index = () => layers.forEach((l) => l.forEach((id, i) => position.set(id, i)));
  const layerOf = new Map<string, number>();
  layers.forEach((l, i) => l.forEach((id) => layerOf.set(id, i)));
  index();
  const sweep = (target: number, towards: -1 | 1) => {
    const bary = new Map<string, number>();
    for (const id of layers[target]) {
      const near = neighbours.get(id)!.filter((n) => (towards === -1 ? layerOf.get(n)! < target : layerOf.get(n)! > target));
      bary.set(id, near.length === 0 ? position.get(id)! : near.reduce((sum, n) => sum + position.get(n)!, 0) / near.length);
    }
    layers[target].sort((a, b) => bary.get(a)! - bary.get(b)! || compareStrings(a, b));
    layers[target].forEach((id, i) => position.set(id, i));
  };
  for (let round = 0; round < 4; round++) {
    for (let i = 1; i < layers.length; i++) sweep(i, -1);
    for (let i = layers.length - 2; i >= 0; i--) sweep(i, 1);
  }
  return { layers };
}

/**
 * Places nodes on a grid. The same input always gives the same positions, and no two shapes overlap:
 * each shape has a grid cell to itself.
 */
export function layout(nodes: LayoutNode[], edges: LayoutEdge[], options: LayoutOptions = {}): LayoutResult {
  const o = { ...LAYOUT_DEFAULTS, ...options };
  const byId = new Map<string, LayoutNode>();
  for (const n of [...nodes].sort((a, b) => compareStrings(a.id, b.id))) if (!byId.has(n.id)) byId.set(n.id, n);
  const sorted = [...byId.values()];
  const widest = Math.max(0, ...sorted.map((n) => n.width));
  const tallest = Math.max(0, ...sorted.map((n) => n.height));
  const column = Math.max(o.columnWidth, widest + 100);
  const row = Math.max(o.rowHeight, tallest + 90);
  const usable = edges
    .filter((e) => e.from !== e.to && byId.has(e.from) && byId.has(e.to))
    .sort((a, b) => compareStrings(a.from, b.from) || compareStrings(a.to, b.to));
  const groups = components(sorted, usable);
  const split = sorted.length > o.pageLimit;

  const place = (id: string, col: number, line: number, top: number, layerIndex: number): PlacedNode => {
    const n = byId.get(id)!;
    return { id, x: Math.round(o.margin + col * column + (column - n.width) / 2), y: Math.round(top + line * row + (row - n.height) / 2), width: n.width, height: n.height, layer: layerIndex };
  };
  /** Lays out one connected group, starting at `top`. Returns the nodes and the height used. */
  const flow = (c: Component, top: number): { placed: PlacedNode[]; height: number } => {
    const { layers } = layer(c);
    const rows = Math.max(...layers.map((l) => l.length));
    const placed: PlacedNode[] = [];
    layers.forEach((ids, col) => {
      // Short columns are centred against the tallest one.
      const offset = (rows - ids.length) / 2;
      ids.forEach((id, i) => placed.push(place(id, col, i + offset, top, col)));
    });
    return { placed, height: rows * row };
  };
  const pack = (list: LayoutNode[], top: number): { placed: PlacedNode[]; height: number } => {
    const placed = list.map((n, i) => place(n.id, i % o.packColumns, Math.floor(i / o.packColumns), top, 0));
    return { placed, height: Math.ceil(list.length / o.packColumns) * row };
  };

  const connected = groups.filter((g) => g.nodes.length >= 2);
  const single = groups.filter((g) => g.nodes.length < 2).map((g) => g.nodes[0]);
  const pages: LayoutPage[] = [];
  const names = new Set<string>();
  const pageName = (wanted: string): string => {
    let name = wanted;
    for (let i = 2; names.has(name); i++) name = `${wanted} ${i}`;
    names.add(name);
    return name;
  };
  if (!split) {
    const placed: PlacedNode[] = [];
    let top = o.margin;
    for (const g of connected) {
      const r = flow(g, top);
      placed.push(...r.placed);
      top += r.height;
    }
    if (single.length > 0) placed.push(...pack(single, top).placed);
    pages.push({ id: 'page-1', name: pageName('Overview'), nodes: placed });
    return { pages };
  }
  for (const g of connected) {
    const degree = new Map<string, number>();
    for (const e of g.edges) {
      degree.set(e.from, (degree.get(e.from) ?? 0) + 1);
      degree.set(e.to, (degree.get(e.to) ?? 0) + 1);
    }
    const busiest = [...g.nodes].sort((a, b) => (degree.get(b.id) ?? 0) - (degree.get(a.id) ?? 0) || compareStrings(a.id, b.id))[0];
    pages.push({ id: `page-${pages.length + 1}`, name: pageName(busiest.label ?? busiest.id), nodes: flow(g, o.margin).placed });
  }
  if (single.length > 0) pages.push({ id: `page-${pages.length + 1}`, name: pageName('Not connected'), nodes: pack(single, o.margin).placed });
  if (pages.length === 0) pages.push({ id: 'page-1', name: pageName('Overview'), nodes: [] });
  return { pages };
}
