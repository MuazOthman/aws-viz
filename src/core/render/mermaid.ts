/** Writes a model as a Mermaid flowchart, for places that draw Mermaid: pull request comments, wikis. */
import type { Catalog } from '../kinds/registry.js';
import type { AppModel, ChangeSet, Container, ResourceOp } from '../model.js';
import { compareStrings } from '../util.js';
import { clip, firstLine, Glyph, glyphOf, indexChanges, kindLabel, OP_SYMBOL } from './shared.js';

export interface MermaidOptions {
  /** Mark resources by what the change set does to them. */
  changeSet?: ChangeSet;
  /** The earlier model, from which removed resources and their arrows are taken. */
  before?: AppModel;
  catalog?: Catalog;
  direction?: 'LR' | 'TB';
}

/** Opening and closing brackets of the node shape for each family of kinds. */
const SHAPES: Record<Glyph, [string, string]> = {
  function: ['([', '])'],
  table: ['[(', ')]'],
  bucket: ['[(', ')]'],
  queue: ['[[', ']]'],
  topic: ['{{', '}}'],
  bus: ['[/', '/]'],
  schedule: ['((', '))'],
  endpoint: ['>', ']'],
  client: ['[/', '\\]'],
  stream: ['[\\', '\\]'],
  generic: ['[', ']'],
};

/** Words Mermaid reads as syntax when they stand where a node ID is expected. */
const RESERVED = new Set(['end', 'graph', 'flowchart', 'subgraph', 'direction', 'class', 'classdef', 'click', 'style', 'linkstyle', 'default', 'call', 'href', 'interpolate', 'o', 'x']);

const PLAIN = /[\p{L}\p{N} .,_\-/:+=~!?()\u2212]/u;

/**
 * Text for the inside of a quoted Mermaid label. Everything except letters, digits and a few harmless
 * signs is written as a Mermaid entity code (`#60;`), so quotes, brackets, pipes, backticks, `#` and HTML
 * in a label stay text.
 */
export function mermaidText(text: string): string {
  let out = '';
  for (const ch of text.normalize('NFC')) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f) || (code >= 0xd800 && code <= 0xdfff) || code === 0x2028 || code === 0x2029) out += ' ';
    else if (PLAIN.test(ch)) out += ch;
    else out += `#${code};`;
  }
  // "+ x", "- x" or "1. x" at the start is a Markdown list, and "# x" a heading, which Mermaid before 11.17 can't draw. With a no-break
  // space it is text. (Writing the sign as an entity doesn't help: those are decoded first.)
  return out.replace(/ +/g, ' ').trim().replace(/^([+-]|#42;|(?:#35;){1,6}|\d+[.)]) /, '$1#160;');
}

function ids(): (wanted: string, prefix: string) => string {
  const used = new Set<string>();
  return (wanted, prefix) => {
    let base = wanted.replace(/[^A-Za-z0-9_]/g, '_');
    if (base === '' || !/^[A-Za-z]/.test(base) || RESERVED.has(base.toLowerCase())) base = `${prefix}_${base}`;
    let id = base;
    for (let i = 2; used.has(id); i++) id = `${base}_${i}`;
    used.add(id);
    return id;
  };
}

const CLASS: Record<ResourceOp, string> = { add: 'added', update: 'changed', relabel: 'changed', remove: 'removed', replace: 'replaced' };

/**
 * A Mermaid `flowchart`: one node per resource, named by its logical ID; one subgraph per container; one
 * edge per connection, labelled with the first line of its label or with its intent.
 */
export function renderMermaid(model: AppModel, options: MermaidOptions = {}): string {
  const direction = options.direction === 'TB' ? 'TB' : 'LR';
  const changes = indexChanges(model, options.changeSet);
  const nextId = ids();
  const lines: string[] = [`flowchart ${direction}`];
  const classes: Record<string, string[]> = { added: [], changed: [], removed: [], replaced: [] };

  interface NodeLine {
    id: string;
    text: string;
    containerId?: string;
  }
  const nodeIds = new Map<string, string>(); // Resource.id → Mermaid ID
  const nodes: NodeLine[] = [];
  const node = (logicalId: string, label: string, kind: string, op: ResourceOp | undefined): string => {
    const id = nextId(logicalId, 'n');
    const [open, close] = SHAPES[glyphOf(kind)];
    const name = clip(label.split(/\r\n?|\n/).join(' ') || logicalId, 60) || '(unnamed)';
    const text = `${op ? `${OP_SYMBOL[op]} ` : ''}${name}`;
    nodes.push({ id, text: `${id}${open}"${mermaidText(text)}<br/>${mermaidText(clip(kindLabel(kind, options.catalog), 40))}"${close}` });
    if (op) classes[CLASS[op]].push(id);
    return id;
  };
  for (const r of [...model.resources].sort((a, b) => compareStrings(a.logicalId, b.logicalId) || compareStrings(a.id, b.id))) {
    if (nodeIds.has(r.id)) continue;
    nodeIds.set(r.id, node(r.logicalId, r.label, r.kind, changes.of(r)?.op));
    if (r.containerId !== undefined) nodes[nodes.length - 1].containerId = r.containerId;
  }
  const removedIds = new Map<string, string>(); // Resource.id in the earlier model → Mermaid ID
  const beforeById = new Map((options.before?.resources ?? []).map((r) => [r.id, r]));
  for (const c of changes.removed) {
    const old = beforeById.get(c.resourceId);
    removedIds.set(c.resourceId, node(old?.logicalId ?? c.logicalId, old?.label ?? c.label, old?.kind ?? c.kind, 'remove'));
  }

  // ---- Containers as nested subgraphs. A container that is its own ancestor is treated as a root.
  const containers = [...model.containers].sort((a, b) => compareStrings(a.id, b.id));
  const containerById = new Map(containers.map((c) => [c.id, c]));
  const parentOf = (c: Container): Container | undefined => {
    const seen = new Set<string>([c.id]);
    for (let p = c.parentId; p !== undefined; p = containerById.get(p)?.parentId) {
      if (seen.has(p) || !containerById.has(p)) return undefined;
      seen.add(p);
    }
    return c.parentId === undefined ? undefined : containerById.get(c.parentId);
  };
  const emitted = new Set<string>();
  const emit = (containerId: string | undefined, depth: number): void => {
    const pad = '  '.repeat(depth);
    for (const x of nodes) if ((x.containerId !== undefined && containerById.has(x.containerId) ? x.containerId : undefined) === containerId) lines.push(`${pad}${x.text}`);
    for (const c of containers) {
      if (emitted.has(c.id) || parentOf(c)?.id !== containerId) continue;
      emitted.add(c.id);
      const label = clip(c.label.split(/\r\n?|\n/).join(' ') || c.logicalId, 60) || '(unnamed)';
      lines.push(`${pad}subgraph ${nextId(c.id, 'g')}["${mermaidText(label)}"]`);
      emit(c.id, depth + 1);
      lines.push(`${pad}end`);
    }
  };
  emit(undefined, 1);

  // ---- Edges.
  const edge = (from: string, to: string, label: string, intent: unknown, removed: boolean): string => {
    const text = mermaidText(clip(firstLine(label) || (typeof intent === 'string' ? intent : ''), 60));
    const arrow = removed ? '-.->' : '-->';
    return `  ${from} ${arrow}${text !== '' ? `|"${text}"|` : ''} ${to}`;
  };
  for (const c of [...model.connections].sort((a, b) => compareStrings(a.id, b.id))) {
    const from = nodeIds.get(c.from);
    const to = nodeIds.get(c.to);
    if (from !== undefined && to !== undefined) lines.push(edge(from, to, c.label, c.intent, false));
  }
  if (options.before && removedIds.size > 0) {
    const liveByName = new Map(model.resources.map((r) => [`${r.kind}\u0000${r.logicalId}`, nodeIds.get(r.id)]));
    const find = (id: string): string | undefined => {
      const old = beforeById.get(id);
      return removedIds.get(id) ?? (old ? liveByName.get(`${old.kind}\u0000${old.logicalId}`) : undefined);
    };
    for (const c of [...options.before.connections].sort((a, b) => compareStrings(a.id, b.id))) {
      if (!removedIds.has(c.from) && !removedIds.has(c.to)) continue;
      const from = find(c.from);
      const to = find(c.to);
      if (from !== undefined && to !== undefined) lines.push(edge(from, to, c.label, c.intent, true));
    }
  }

  // ---- Classes: line style as well as colour, so the marks survive without colour.
  if (options.changeSet) {
    lines.push(
      '  classDef added stroke:#1a7f37,stroke-width:4px',
      '  classDef changed stroke:#9a6700,stroke-width:2px,stroke-dasharray:2 3',
      '  classDef removed stroke:#cf222e,stroke-width:2px,stroke-dasharray:8 5',
      '  classDef replaced stroke:#8250df,stroke-width:4px,stroke-dasharray:10 3 2 3',
    );
    for (const name of ['added', 'changed', 'removed', 'replaced']) if (classes[name].length > 0) lines.push(`  class ${classes[name].join(',')} ${name}`);
  }
  return lines.join('\n') + '\n';
}
