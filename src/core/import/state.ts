import type { Catalog } from '../kinds/registry.js';
import type { Diagnostic, Severity } from '../model.js';
import { compareStrings, isPlainObject, pointerOf } from '../util.js';
import { Evidence, GENERIC_KIND, IMPORT_CODES, ImportedConnection, ImportedResource, ImportResult, RawResource } from './types.js';

export interface Reference {
  /** Logical ID, parameter name or pseudo parameter. */
  id: string;
  attribute?: string;
}

/** Every `Ref`, `Fn::GetAtt` and `${...}` inside a value, in the order they appear. */
export function referencesIn(value: unknown, out: Reference[] = [], depth = 0): Reference[] {
  if (depth > 50) return out;
  if (Array.isArray(value)) {
    for (const v of value) referencesIn(v, out, depth + 1);
    return out;
  }
  if (!isPlainObject(value)) return out;
  const keys = Object.keys(value);
  if (keys.length === 1) {
    const inner = value[keys[0]];
    if (keys[0] === 'Ref' && typeof inner === 'string') {
      out.push({ id: inner });
      return out;
    }
    if (keys[0] === 'Fn::GetAtt') {
      if (typeof inner === 'string') {
        const dot = inner.indexOf('.');
        out.push(dot > 0 ? { id: inner.slice(0, dot), attribute: inner.slice(dot + 1) } : { id: inner });
        return out;
      }
      if (Array.isArray(inner) && typeof inner[0] === 'string') {
        out.push(typeof inner[1] === 'string' ? { id: inner[0], attribute: inner[1] } : { id: inner[0] });
        return out;
      }
    }
    if (keys[0] === 'Fn::Sub') {
      const text = typeof inner === 'string' ? inner : Array.isArray(inner) && typeof inner[0] === 'string' ? inner[0] : undefined;
      const local = Array.isArray(inner) && isPlainObject(inner[1]) ? inner[1] : {};
      if (text !== undefined) {
        for (const m of text.matchAll(/\$\{([^!${}][^${}]*)\}/g)) {
          const name = m[1].trim();
          const dot = name.indexOf('.');
          const id = dot > 0 ? name.slice(0, dot) : name;
          if (Object.prototype.hasOwnProperty.call(local, id)) continue;
          out.push(dot > 0 ? { id, attribute: name.slice(dot + 1) } : { id });
        }
      }
      if (Array.isArray(inner)) referencesIn(inner[1], out, depth + 1);
      return out;
    }
  }
  for (const k of keys) referencesIn(value[k], out, depth + 1);
  return out;
}

/** The text of an `Fn::Sub`, or the equivalent for `Ref`, `Fn::GetAtt` and `Fn::Join`. Undefined for anything else. */
export function subText(value: unknown, depth = 0): string | undefined {
  if (depth > 20) return undefined;
  if (typeof value === 'string') return value;
  if (!isPlainObject(value)) return undefined;
  const keys = Object.keys(value);
  if (keys.length !== 1) return undefined;
  const inner = value[keys[0]];
  if (keys[0] === 'Ref' && typeof inner === 'string') return `\${${inner}}`;
  if (keys[0] === 'Fn::GetAtt') {
    if (typeof inner === 'string') return `\${${inner}}`;
    if (Array.isArray(inner) && inner.every((x) => typeof x === 'string')) return `\${${inner.join('.')}}`;
  }
  if (keys[0] === 'Fn::Sub') {
    if (typeof inner === 'string') return inner;
    if (Array.isArray(inner) && typeof inner[0] === 'string') {
      const local = isPlainObject(inner[1]) ? inner[1] : {};
      // A name that is given a value here is written as that value.
      return inner[0].replace(/\$\{([^!${}][^${}]*)\}/g, (whole, name: string) => {
        const key = name.trim();
        return (Object.prototype.hasOwnProperty.call(local, key) ? subText(local[key], depth + 1) : undefined) ?? whole;
      });
    }
  }
  if (keys[0] === 'Fn::Join' && Array.isArray(inner) && typeof inner[0] === 'string' && Array.isArray(inner[1])) {
    const parts = inner[1].map((x) => subText(x, depth + 1));
    if (parts.every((x) => x !== undefined)) return parts.join(inner[0]);
  }
  return undefined;
}

export const asList = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]);

/** A value that needs quotes to survive the label parser is quoted; one that can't be quoted is refused. */
export function labelValue(value: string): string | undefined {
  if (value === '' || /[\r\n]/.test(value)) return undefined;
  if (!/[;,"'()[\]{}=]/.test(value) && value === value.trim()) return value;
  if (!value.includes('"')) return `"${value}"`;
  if (!value.includes("'")) return `'${value}'`;
  return undefined;
}

export interface LabelParts {
  /** Verb, route key or event names. */
  words: string[];
  pairs: Array<[string, string]>;
}

export function labelText(parts: LabelParts): string {
  return [...parts.words, ...parts.pairs.map(([k, v]) => `${k}=${v}`)].join('\n');
}

/** One statement of a function's permissions. */
export interface Allowed {
  actions: string[];
  /** ARNs as `Fn::Sub` text, or the logical ID of the resource that a SAM policy template is about. */
  resources: string[] | { all: string };
  condition?: unknown;
}

/** What the importer has worked out so far. Shared by the resource pass and the connection passes. */
export class ImportState {
  readonly raw = new Map<string, RawResource>();
  readonly shapes = new Map<string, ImportedResource>();
  /** Pointer of a trigger → what it says that the diagram has no words for. See keep.ts. */
  readonly limits = new Map<string, string[]>();
  /** Function → what its policies allow, as far as they are part of the template. */
  readonly allowed = new Map<string, Allowed[]>();
  /** Helper resource → the shape or arrow that stands for it. */
  readonly foldedInto = new Map<string, string>();
  /** Logical ID in the template → the shape that represents it. */
  readonly shapeOf = new Map<string, string>();
  readonly connections: ImportedConnection[] = [];
  readonly notes: Diagnostic[] = [];

  constructor(readonly catalog: Catalog, readonly template: Record<string, unknown>, readonly file: string | undefined, readonly fromState = false) {}

  /** What happens to something a note says is not in the diagram: "They stay" → "They stay in the template as they are." */
  leftAlone(what: string): string {
    return this.fromState ? 'What aws-viz generates will not have this.' : `${what} in the template as ${what.startsWith('It ') ? 'it is' : 'they are'}.`;
  }

  note(code: string, severity: Severity, message: string, hint?: string): void {
    const d: Diagnostic = { code, severity, message, shapes: [] };
    if (hint) d.hint = hint;
    if (this.file) d.file = this.file;
    this.notes.push(d);
  }

  notImported(message: string, hint?: string): void {
    this.note(IMPORT_CODES.notImported, 'warning', message, hint);
  }

  limit(at: string, ...reasons: string[]): void {
    if (reasons.length === 0) return;
    const list = this.limits.get(at) ?? this.limits.set(at, []).get(at)!;
    for (const x of reasons) if (!list.includes(x)) list.push(x);
  }

  addShape(shape: ImportedResource, represents?: string): ImportedResource {
    this.shapes.set(shape.logicalId, shape);
    if (represents !== undefined) this.shapeOf.set(represents, shape.logicalId);
    return shape;
  }

  /** A name for a shape that no resource of the template and no other shape uses. */
  freeName(wanted: string): string {
    let name = wanted;
    for (let i = 2; this.shapes.has(name) || this.raw.has(name); i++) name = `${wanted}${i}`;
    return name;
  }

  /** Records that a helper resource is represented by a shape or an arrow. */
  fold(helper: string, into: ImportedResource | ImportedConnection | undefined): void {
    if (!this.raw.has(helper) || this.shapeOf.has(helper)) return;
    if (!this.foldedInto.has(helper)) this.foldedInto.set(helper, into ? ('logicalId' in into ? into.logicalId : `${into.from}>${into.to}`) : '');
    if (into && !into.folded.includes(helper)) into.folded.push(helper);
  }

  isFolded(id: string): boolean {
    return this.foldedInto.has(id);
  }

  /** The shape a reference leads to, if it leads to one. */
  shapeFor(id: string | undefined): ImportedResource | undefined {
    if (id === undefined) return undefined;
    // A helper resource leads to the shape that stands for it.
    const shapeId = this.shapeOf.get(id) ?? this.foldedInto.get(id);
    return shapeId === undefined ? undefined : this.shapes.get(shapeId);
  }

  /** The first shape referenced anywhere inside a value. */
  target(value: unknown): ImportedResource | undefined {
    for (const ref of referencesIn(value)) {
      const s = this.shapeFor(ref.id);
      if (s) return s;
    }
    return undefined;
  }

  kindOf(id: string): string | undefined {
    return this.shapes.get(id)?.kind;
  }

  /** True when aws-viz can draw an arrow between two shapes: there is a rule, or one end is a generic box. */
  canConnect(from: ImportedResource, to: ImportedResource): boolean {
    if (from.kind === GENERIC_KIND || to.kind === GENERIC_KIND) return true;
    return this.catalog.rule(from.kind, to.kind) !== undefined;
  }

  /**
   * Adds an arrow, or adds evidence to the arrow with the same ends and label.
   * Returns undefined, with a note, when aws-viz has no such arrow.
   */
  connect(from: ImportedResource, to: ImportedResource, label: string, evidence: Evidence): ImportedConnection | undefined {
    if (from.logicalId === to.logicalId) return undefined;
    if (!this.canConnect(from, to)) {
      this.notImported(
        `'${from.label}' is connected to '${to.label}' (${evidence.detail}), but aws-viz has no arrow from a ${this.catalog.kind(from.kind)?.title ?? from.kind} to a ${this.catalog.kind(to.kind)?.title ?? to.kind}, so none was drawn.`,
      );
      return undefined;
    }
    let c = this.connections.find((x) => x.from === from.logicalId && x.to === to.logicalId && x.label === label);
    if (!c) {
      c = { from: from.logicalId, to: to.logicalId, label, evidence: [], confidence: 'likely', folded: [] };
      this.connections.push(c);
    }
    this.addEvidence(c, evidence);
    return c;
  }

  addEvidence(c: ImportedConnection, evidence: Evidence): void {
    if (!c.evidence.some((e) => e.kind === evidence.kind && e.pointer === evidence.pointer)) c.evidence.push(evidence);
    if (evidence.kind === 'event' || evidence.kind === 'subscription' || evidence.kind === 'policy') c.confidence = 'certain';
  }

  between(from: string, to: string): ImportedConnection[] {
    return this.connections.filter((c) => c.from === from && c.to === to);
  }

  result(): ImportResult {
    const resources = [...this.shapes.values()].sort((a, b) => compareStrings(a.logicalId, b.logicalId));
    for (const r of resources) r.folded.sort();
    const connections = [...this.connections].sort((a, b) => compareStrings(a.from, b.from) || compareStrings(a.to, b.to) || compareStrings(a.label, b.label));
    for (const c of connections) {
      c.folded.sort();
      c.evidence.sort((a, b) => compareStrings(a.pointer, b.pointer) || compareStrings(a.kind, b.kind));
    }
    const order: Record<Severity, number> = { error: 0, warning: 1, info: 2 };
    const notes = [...this.notes].sort((a, b) => order[a.severity] - order[b.severity] || compareStrings(a.code, b.code) || compareStrings(a.message, b.message));
    return { resources, connections, notes };
  }
}

export const pointer = (...path: Array<string | number>): string => pointerOf(path);
