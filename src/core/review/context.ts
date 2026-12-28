import { QUEUE } from '../kinds/aws/helpers.js';
import type { ModelContext, ReviewRule } from '../kinds/registry.js';
import type { Connection, Diagnostic, DiagramEdit, Resource } from '../model.js';
import { getAt, isPlainObject, pathOf } from '../util.js';

export type ReviewArea = ReviewRule['area'];
export type RuleStatus = 'implemented' | 'not-applicable-yet';

/** One CloudFormation resource as data: `{ Type, Properties, DeletionPolicy, ... }`. */
export type TemplateResource = Record<string, unknown>;

/** What a review rule can look at: the model, and the template as data. Never YAML text. */
export interface ReviewContext extends ModelContext {
  /** The template aws-viz wants (from `emitSam`), if it was given. */
  template?: Record<string, unknown>;
  /** The template on disk, parsed, if there is one. It may contain hand edits. */
  currentTemplate?: Record<string, unknown>;
  /** `Resources` of the wanted template; empty when there is none. */
  wanted: Record<string, TemplateResource>;
  /** `Resources` of the template on disk; empty when there is none. */
  onDisk: Record<string, TemplateResource>;
  /** True when at least one template was given, so template checks can run. */
  hasTemplate: boolean;
  /** Logical IDs of both templates, sorted. */
  templateIds: string[];
  /** A resource as it will be deployed: the one on disk if it is there, otherwise the wanted one. */
  templateResource(logicalId: string): TemplateResource | undefined;
  /** A value of a template resource as it will be deployed. Of one on disk, only what is set there counts: a deleted value stays deleted. */
  templateValue(logicalId: string, path: Array<string | number>): unknown;
  /** A value at the top of the template (Globals, Parameters), on disk first. */
  templateRoot(path: Array<string | number>): unknown;
  /** The model resource a template resource belongs to (`OrdersDLQ` and `OrdersPolicy` belong to `Orders`). */
  ownerOf(logicalId: string): Resource | undefined;
  /** What an arrow or shape with `existing` stands for, in the template that will be deployed. */
  existingNode(x: { existing?: string }): Record<string, unknown> | undefined;
  /** True for a queue that another queue or an arrow uses as its dead-letter queue. */
  isDeadLetterTarget(r: Resource): boolean;
}

/** A built-in rule: a `ReviewRule` that may also read the templates, with its implementation status. */
export interface BuiltInRule extends ReviewRule {
  status: RuleStatus;
  check(ctx: ReviewContext): void;
}

export function resourcesOf(template: unknown): Record<string, TemplateResource> {
  const out: Record<string, TemplateResource> = {};
  if (!isPlainObject(template) || !isPlainObject(template['Resources'])) return out;
  for (const [id, body] of Object.entries(template['Resources'])) if (isPlainObject(body)) out[id] = body;
  return out;
}

const OWNED_SUFFIXES = ['DLQ', 'Policy', 'Subscription', 'Stage', 'LogGroup'];

export function extendContext(base: ModelContext, template: unknown, currentTemplate: unknown): ReviewContext {
  const wantedRoot = isPlainObject(template) ? template : undefined;
  const diskRoot = isPlainObject(currentTemplate) ? currentTemplate : undefined;
  const wanted = resourcesOf(wantedRoot);
  const onDisk = resourcesOf(diskRoot);
  const byLogicalId = new Map(base.model.resources.map((r) => [r.logicalId, r]));
  const dlqTargets = new Set<string>();
  const noteDlq = (name: unknown) => {
    if (typeof name !== 'string' || name === '') return;
    const target = base.byName(name, QUEUE);
    if (target) dlqTargets.add(target.id);
  };
  for (const r of base.model.resources) noteDlq(r.settings['dlq']);
  for (const c of base.model.connections) noteDlq(c.options['dlq']);

  const ctx: ReviewContext = {
    ...base,
    wanted,
    onDisk,
    hasTemplate: wantedRoot !== undefined || diskRoot !== undefined,
    templateIds: [...new Set([...Object.keys(wanted), ...Object.keys(onDisk)])].sort(),
    templateResource: (id) => onDisk[id] ?? wanted[id],
    templateValue(id, path) {
      const value = getAt(onDisk[id] ?? wanted[id], path);
      return value === null ? undefined : value;
    },
    templateRoot(path) {
      const mine = getAt(diskRoot, path);
      return mine !== undefined && mine !== null ? mine : getAt(wantedRoot, path);
    },
    ownerOf(id) {
      const exact = byLogicalId.get(id);
      if (exact) return exact;
      for (const suffix of OWNED_SUFFIXES) {
        if (id.endsWith(suffix) && id.length > suffix.length) {
          const owner = byLogicalId.get(id.slice(0, -suffix.length));
          if (owner) return owner;
        }
      }
      return undefined;
    },
    existingNode(x) {
      if (x.existing === undefined) return undefined;
      const node = getAt({ Resources: onDisk }, pathOf(x.existing));
      return isPlainObject(node) ? node : undefined;
    },
    isDeadLetterTarget: (r) => dlqTargets.has(r.id),
  };
  if (wantedRoot) ctx.template = wantedRoot;
  if (diskRoot) ctx.currentTemplate = diskRoot;
  return ctx;
}

// ---------------------------------------------------------------------------------------------
// Small helpers shared by the rules

export const isExternal = (r: Resource): boolean => typeof r.settings['external'] === 'string' && r.settings['external'] !== '';

/** How to accept a finding, for the end of a hint. */
export function accept(code: string, on = 'the shape'): string {
  return `accept it with the property aws-viz.ignore = "${code}: <your reason>" on ${on}`;
}

/** A fix that sets one property on the first shape of a resource or arrow. */
export function setPropertyFix(title: string, on: Resource | Connection, key: string, value: string): Diagnostic['fix'] | undefined {
  const edits: DiagramEdit[] = on.shapes.slice(0, 1).map((shape) => ({ op: 'setProperty' as const, shape, key, value }));
  return edits.length > 0 ? { title, edits } : undefined;
}

/** `'A', 'B' and 'C'` */
export function quoteList(labels: string[]): string {
  const q = labels.map((l) => `'${l}'`);
  if (q.length <= 1) return q.join('');
  return `${q.slice(0, -1).join(', ')} and ${q[q.length - 1]}`;
}

/** At most `max` quoted labels, then `and N more`. */
export function quoteSome(labels: string[], max = 3): string {
  if (labels.length <= max) return quoteList(labels);
  return `${labels.slice(0, max).map((l) => `'${l}'`).join(', ')} and ${labels.length - max} more`;
}

export function asList(v: unknown): unknown[] {
  return v === undefined || v === null ? [] : Array.isArray(v) ? v : [v];
}

/** The model resource with this ID, or undefined: rules must not throw on a model a plugin built badly. */
export function find(ctx: ModelContext, id: string | undefined): Resource | undefined {
  return id === undefined ? undefined : ctx.model.resources.find((r) => r.id === id);
}

/** Strongly connected components of a directed graph, each sorted, in a stable order. */
export function components(nodes: string[], edges: Map<string, string[]>): string[][] {
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const out: string[][] = [];
  let next = 0;
  const visit = (start: string) => {
    // Iterative, so a long chain in a large diagram cannot overflow the stack.
    const work: Array<{ node: string; i: number }> = [{ node: start, i: 0 }];
    index.set(start, next);
    low.set(start, next++);
    stack.push(start);
    onStack.add(start);
    while (work.length > 0) {
      const frame = work[work.length - 1];
      const targets = edges.get(frame.node) ?? [];
      if (frame.i < targets.length) {
        const to = targets[frame.i++];
        if (!index.has(to)) {
          index.set(to, next);
          low.set(to, next++);
          stack.push(to);
          onStack.add(to);
          work.push({ node: to, i: 0 });
        } else if (onStack.has(to)) low.set(frame.node, Math.min(low.get(frame.node)!, index.get(to)!));
        continue;
      }
      work.pop();
      if (work.length > 0) {
        const parent = work[work.length - 1].node;
        low.set(parent, Math.min(low.get(parent)!, low.get(frame.node)!));
      }
      if (low.get(frame.node) === index.get(frame.node)) {
        const component: string[] = [];
        for (;;) {
          const n = stack.pop()!;
          onStack.delete(n);
          component.push(n);
          if (n === frame.node) break;
        }
        out.push(component.sort());
      }
    }
  };
  for (const n of [...nodes].sort()) if (!index.has(n)) visit(n);
  return out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

/** The shortest way from `start` back to itself, staying inside `within`. Empty if there is none. */
export function shortestCycle(start: string, edges: Map<string, string[]>, within: Set<string>): string[] {
  const previous = new Map<string, string>();
  const queue = [start];
  const seen = new Set<string>();
  while (queue.length > 0) {
    const node = queue.shift()!;
    for (const to of edges.get(node) ?? []) {
      if (!within.has(to)) continue;
      if (to === start) {
        const path = [node];
        let at = node;
        while (at !== start) {
          at = previous.get(at)!;
          path.push(at);
        }
        return path.reverse();
      }
      if (seen.has(to)) continue;
      seen.add(to);
      previous.set(to, node);
      queue.push(to);
    }
  }
  return [];
}
