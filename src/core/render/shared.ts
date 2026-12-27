/** Helpers shared by the SVG, Mermaid and HTML renderers. Pure: text and data in, text out. */
import { Diagnostics } from '../diagnostics.js';
import { DeployedPair, diffModels, otherChanges } from '../diff.js';
import { kindWord } from '../format.js';
import type { Catalog } from '../kinds/registry.js';
import type { AppModel, ChangeSet, Rect, Resource, ResourceChange, ResourceOp, ShapeRef } from '../model.js';
import { parseDrawio } from '../parser/drawio.js';
import { compareStrings } from '../util.js';

/** Characters XML 1.0 does not allow at all, even as character references, and lone surrogates. */
const FORBIDDEN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\uFFFE\uFFFF\uD800-\uDFFF]/gu;

/** Text that is safe as element content and inside a double- or single-quoted attribute, in XML and in HTML. */
export function escapeXml(value: unknown): string {
  return String(value ?? '')
    .replace(FORBIDDEN, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/\r\n?|\n/g, '&#10;')
    .replace(/\t/g, '&#9;');
}

/** Like `escapeXml`, for element content where line breaks should stay as they are (`<pre>`). */
export function escapeText(value: unknown): string {
  return String(value ?? '')
    .replace(FORBIDDEN, '')
    .replace(/\r\n?/g, '\n')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** One line of at most `max` characters, never cutting a character in half. */
export function clip(text: string, max: number): string {
  const chars = Array.from(text.replace(/\s+/g, ' ').trim());
  return chars.length > max ? chars.slice(0, Math.max(1, max - 1)).join('') + '…' : chars.join('');
}

export function firstLine(text: string): string {
  return (
    text
      .split(/\r\n?|\n/)
      .map((l) => l.trim())
      .find((l) => l !== '') ?? ''
  );
}

// ---------------------------------------------------------------------------------------------
// Kinds

/** The drawing families. Each has its own glyph in SVG and its own node shape in Mermaid. */
export type Glyph = 'function' | 'table' | 'bucket' | 'queue' | 'topic' | 'bus' | 'schedule' | 'endpoint' | 'client' | 'stream' | 'generic';

const GLYPH_BY_KIND: Record<string, Glyph> = {
  'aws.lambda.function': 'function',
  'aws.dynamodb.table': 'table',
  'aws.s3.bucket': 'bucket',
  'aws.sqs.queue': 'queue',
  'aws.sns.topic': 'topic',
  'aws.events.bus': 'bus',
  'aws.events.schedule': 'schedule',
  'aws.apigateway.endpoint': 'endpoint',
  client: 'client',
};

const GLYPH_BY_WORD: Array<[RegExp, Glyph]> = [
  [/function|lambda/, 'function'],
  [/bucket/, 'bucket'],
  [/table|database|cluster|\bdb|cache|secret|parameter/, 'table'],
  [/queue/, 'queue'],
  [/topic/, 'topic'],
  [/stream|firehose/, 'stream'],
  [/bus/, 'bus'],
  [/schedule|rule|timer|cron/, 'schedule'],
  [/endpoint|api|gateway|distribution|domain/, 'endpoint'],
  [/client|user|browser|device/, 'client'],
];

/** Picks the glyph for a kind. Kinds from plugins are matched by the words in their name. */
export function glyphOf(kind: string): Glyph {
  const exact = Object.prototype.hasOwnProperty.call(GLYPH_BY_KIND, kind) ? GLYPH_BY_KIND[kind] : undefined;
  if (exact) return exact;
  const lower = kind.toLowerCase();
  for (const [pattern, glyph] of GLYPH_BY_WORD) if (pattern.test(lower)) return glyph;
  return 'generic';
}

/** "function", "table", ... For a kind nobody describes, the last part of its name. */
export function kindLabel(kind: string, catalog?: Catalog): string {
  const word = kindWord(kind, catalog);
  if (word !== kind) return word;
  const last = kind.split('.').filter(Boolean).pop() ?? kind;
  return last === '' ? 'resource' : last;
}

// ---------------------------------------------------------------------------------------------
// Pages

export interface PageRef {
  file: string;
  pageId: string;
  pageName?: string;
}

function allShapes(model: AppModel): ShapeRef[] {
  return [...model.resources.flatMap((r) => r.shapes), ...model.containers.flatMap((c) => c.shapes), ...model.connections.flatMap((c) => c.shapes)];
}

/**
 * Every page the models have shapes on. The model does not record the order of pages in a file, so pages
 * are sorted by file and then by page ID, unless `order` (from `pageOrder`) says how the files have them.
 */
export function listPages(models: Array<AppModel | undefined>, order: PageRef[] = []): PageRef[] {
  const pages = new Map<string, PageRef>();
  const index = new Map<string, number>();
  const key = (p: { file: string; pageId: string }) => `${p.file}\u0000${p.pageId}`;
  for (const model of models) {
    if (!model) continue;
    for (const s of allShapes(model)) {
      const known = pages.get(key(s));
      if (s.pageIndex !== undefined && !index.has(key(s))) index.set(key(s), s.pageIndex);
      if (!known) pages.set(key(s), { file: s.file, pageId: s.pageId, ...(s.pageName !== undefined ? { pageName: s.pageName } : {}) });
      else if (s.pageName !== undefined && (known.pageName === undefined || s.pageName < known.pageName)) known.pageName = s.pageName;
    }
  }
  const rank = new Map<string, number>();
  order.forEach((p, i) => {
    if (!rank.has(key(p))) rank.set(key(p), i);
  });
  // An explicit order wins; otherwise pages keep the order they have in the file.
  const rankOf = (p: PageRef) => rank.get(key(p)) ?? index.get(key(p)) ?? Number.MAX_SAFE_INTEGER;
  return [...pages.values()].sort((a, b) => compareStrings(a.file, b.file) || rankOf(a) - rankOf(b) || compareStrings(a.pageId, b.pageId));
}

/** The pages of diagram files in the order the files have them, for `RenderOptions.pageOrder`. */
export function pageOrder(diagrams: Array<{ file: string; text: string }>): PageRef[] {
  const out: PageRef[] = [];
  for (const d of [...diagrams].sort((a, b) => compareStrings(a.file, b.file))) {
    const pages = [...parseDrawio(d.text, d.file, new Diagnostics()).pages].sort((a, b) => a.index - b.index);
    for (const p of pages) out.push({ file: d.file, pageId: p.id, pageName: p.name });
  }
  return out;
}

/**
 * The page to draw: the one asked for (by ID, or else by name), or the first of `pages`.
 * Undefined when the page asked for does not exist, or when nothing has a shape.
 */
export function choosePage(pages: PageRef[], want: { file?: string; pageId?: string }): PageRef | undefined {
  const inFile = want.file === undefined ? pages : pages.filter((p) => p.file === want.file);
  if (want.pageId === undefined) return inFile[0];
  return inFile.find((p) => p.pageId === want.pageId) ?? inFile.find((p) => p.pageName === want.pageId);
}

export function usableBounds(b: Rect | undefined): b is Rect {
  return b !== undefined && [b.x, b.y, b.width, b.height].every((v) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) < 1e7) && b.width > 0 && b.height > 0;
}

// ---------------------------------------------------------------------------------------------
// Changes

export const OP_ORDER: ResourceOp[] = ['add', 'update', 'relabel', 'remove', 'replace'];
/** Symbols as in the text plan, with a real minus sign for removal. */
export const OP_SYMBOL: Record<ResourceOp, string> = { add: '+', update: '~', relabel: '=', remove: '\u2212', replace: '!' };
export const OP_WORD: Record<ResourceOp, string> = { add: 'added', update: 'changed', relabel: 'relabelled', remove: 'removed', replace: 'replaced' };
const OP_RANK: Record<ResourceOp, number> = { replace: 0, remove: 1, add: 2, update: 3, relabel: 4 };

export function isOp(op: unknown): op is ResourceOp {
  return typeof op === 'string' && Object.prototype.hasOwnProperty.call(OP_RANK, op);
}

export interface ChangeIndex {
  /** The change to show on a resource of the current model, if any. */
  of(r: Resource): ResourceChange | undefined;
  /** Removals of resources that are not in the current model, sorted. */
  removed: ResourceChange[];
}

export function indexChanges(model: AppModel, changeSet: ChangeSet | undefined): ChangeIndex {
  const byId = new Map<string, ResourceChange>();
  const byLogicalId = new Map<string, ResourceChange>();
  const put = (map: Map<string, ResourceChange>, key: string, c: ResourceChange) => {
    const known = map.get(key);
    if (!known || OP_RANK[c.op] < OP_RANK[known.op]) map.set(key, c);
  };
  const changes = (changeSet?.resources ?? []).filter((c) => isOp(c.op));
  const ids = new Set(model.resources.map((r) => r.id));
  const removed: ResourceChange[] = [];
  for (const c of changes) {
    // A removal whose resource is gone is drawn from the earlier model, even if a new resource took its name.
    if (c.op === 'remove' && !ids.has(c.resourceId)) {
      removed.push(c);
      continue;
    }
    put(byId, c.resourceId, c);
    if (c.op !== 'remove') put(byLogicalId, c.logicalId, c);
  }
  removed.sort((a, b) => compareStrings(a.resourceId, b.resourceId) || compareStrings(a.logicalId, b.logicalId));
  const seen = new Set<string>();
  return {
    of: (r) => byId.get(r.id) ?? byLogicalId.get(r.logicalId),
    removed: removed.filter((c) => {
      const key = `${c.resourceId}\u0000${c.logicalId}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }),
  };
}

/**
 * A change set that describes how `after` differs from `before`, for drawing a comparison of two versions
 * of a diagram. Only `resources`, `permissions` and `summary` are filled in: it is not a plan, and it
 * cannot be applied.
 */
export function changeSetFromModels(before: AppModel, after: AppModel, catalog?: Catalog, deployed?: DeployedPair): ChangeSet {
  const d = diffModels(before, after, deployed);
  // A shape with external= only refers to a resource. Nothing is lost when it goes.
  const stateful = (r: Resource) => r.settings['external'] === undefined && (catalog?.kind(r.kind)?.stateful ?? false);
  const entry = (op: ResourceOp, r: Resource): ResourceChange => ({ op, resourceId: r.id, logicalId: r.logicalId, label: r.label, kind: r.kind, stateful: stateful(r), dataLoss: 'none', details: [] });
  const changes = new Map<Resource, ResourceChange>();
  for (const r of d.added) changes.set(r, entry('add', r));
  for (const p of d.relabelled) {
    const c = entry('relabel', p.after);
    c.details.push({ path: 'label', before: p.before.label, after: p.after.label });
    changes.set(p.after, c);
  }
  for (const p of d.changed) {
    const c = changes.get(p.after) ?? entry('update', p.after);
    c.op = 'update';
    for (const s of p.settings) c.details.push({ path: s.key, before: s.before, after: s.after });
    changes.set(p.after, c);
  }
  for (const p of d.moved) {
    if (p.drawing) continue;
    const c = changes.get(p.after) ?? entry('update', p.after);
    if (c.op === 'relabel') c.op = 'update';
    c.details.push({ path: 'box', before: p.from?.label, after: p.to?.label });
    changes.set(p.after, c);
  }
  for (const p of d.replaced) {
    const c = changes.get(p.after) ?? entry('replace', p.after);
    c.op = 'replace';
    c.stateful = stateful(p.before);
    c.note = p.reason;
    changes.set(p.after, c);
  }
  const boxes = d.boxesReplaced.map((p): ResourceChange => ({ op: 'replace', resourceId: p.after.id, logicalId: p.after.stackId ?? p.after.logicalId, label: p.after.label, kind: p.after.kind, stateful: false, dataLoss: 'none', details: [], note: p.reason }));
  // Part of a resource that stays, so it has no shape of its own.
  const lost = d.dataLost.map((l): ResourceChange => ({
    op: l.op,
    resourceId: `${l.owner.id}/${l.logicalId}`,
    logicalId: l.logicalId,
    label: l.logicalId,
    kind: catalog?.kinds.find((k) => k.cfnTypes?.includes(l.type))?.kind ?? l.owner.kind,
    stateful: true,
    dataLoss: 'none',
    details: [],
    note: `part of '${l.owner.label}'; ${l.reason}`,
  }));
  const resources = [...changes.values(), ...boxes, ...lost, ...d.removed.map((r) => entry('remove', r))].sort(
    (a, b) => compareStrings(a.logicalId, b.logicalId) || compareStrings(a.resourceId, b.resourceId) || compareStrings(a.op, b.op),
  );
  const other = otherChanges(d, catalog);
  return {
    resources,
    ...(other.length > 0 ? { other } : {}),
    permissions: { added: d.permissions.added, removed: d.permissions.removed },
    files: [],
    conflicts: [],
    diagnostics: [],
    inputHash: '',
    summary: { resources: after.resources.length, connections: after.connections.length, diagrams: [...new Set(listPages([after]).map((p) => p.file))] },
  };
}
