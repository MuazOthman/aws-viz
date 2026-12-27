import { findDataLoss, TemplateResource } from './data-loss.js';
import type { Catalog } from './kinds/registry.js';
import { AppModel, Connection, Container, Grant, Resource } from './model.js';
import { normaliseLabel } from './names.js';
import { deepEqual, stableStringify } from './util.js';

export interface ModelDiff {
  added: Resource[];
  removed: Resource[];
  /** The same shape, but CloudFormation deletes the resource and creates a new, empty one. */
  replaced: Array<{ before: Resource; after: Resource; reason: string }>;
  /** Resources with data that `owner` (still in the diagram) no longer creates, or creates again, such as a dead-letter queue. */
  dataLost: Array<{ logicalId: string; type: string; op: 'remove' | 'replace'; owner: Resource; reason: string }>;
  relabelled: Array<{ before: Resource; after: Resource }>;
  /** Boxes that create a VPC or a nested stack, and create a new one now: everything in them is created anew. */
  boxesReplaced: Array<{ before: Container; after: Container; reason: string }>;
  changed: Array<{ before: Resource; after: Resource; settings: Array<{ key: string; before: unknown; after: unknown }> }>;
  connectionsAdded: Connection[];
  connectionsRemoved: Connection[];
  permissions: { added: Grant[]; removed: Grant[] };
}

const SKIP_SETTINGS = new Set(['cost']);

/** What a version of a project deploys, as far as the model does not say (`Plan.deployed`). */
export interface Deployed {
  /** Logical ID → the nested stack it is in, for those that are in one. Missing if the target has no nested stacks. */
  stacks?: Record<string, string>;
  /** Logical ID → resource, for those that hold data. */
  data: Record<string, TemplateResource & { owner: string }>;
}

/** What two versions deploy, and the catalog that knows their types. */
export interface DeployedPair {
  before: Deployed;
  after: Deployed;
  catalog: Catalog;
}

/**
 * Compares two models of the same diagram, for example the working copy and an earlier commit. Without
 * `deployed`, only a resource whose logical ID changes is reported as replaced.
 */
export function diffModels(before: AppModel, after: AppModel, deployed?: DeployedPair): ModelDiff {
  const diff: ModelDiff = { added: [], removed: [], replaced: [], dataLost: [], relabelled: [], boxesReplaced: [], changed: [], connectionsAdded: [], connectionsRemoved: [], permissions: { added: [], removed: [] } };
  // Resources are paired by logical ID first, then by a shared shape, so renames are seen as renames.
  const pairs = new Map<Resource, Resource>();
  const usedBefore = new Set<Resource>();
  const pair = (a: Resource, b: Resource) => {
    pairs.set(b, a);
    usedBefore.add(a);
  };
  const shapeKeys = (r: Resource) => r.shapes.map((s) => `${s.file}|${s.pageId}|${s.cellId}`);
  for (const b of after.resources) {
    const a = before.resources.find((x) => !usedBefore.has(x) && x.kind === b.kind && x.logicalId === b.logicalId);
    if (a) pair(a, b);
  }
  for (const b of after.resources) {
    if (pairs.has(b)) continue;
    const keys = new Set(shapeKeys(b));
    const a = before.resources.find((x) => !usedBefore.has(x) && x.kind === b.kind && shapeKeys(x).some((k) => keys.has(k)));
    if (a) pair(a, b);
  }
  const losses = deployed ? findDataLoss(deployed.before.data, deployed.after.data, deployed.catalog) : [];
  const stacks = { before: deployed?.before.stacks, after: deployed?.after.stacks };
  for (const b of after.resources) {
    const a = pairs.get(b);
    if (!a) {
      diff.added.push(b);
      continue;
    }
    const place = (s: string | undefined) => (s ? `the stack ${s}` : 'the main stack');
    const [from, to] = [stacks.before?.[a.logicalId], stacks.after?.[b.logicalId]];
    // One that exists outside the project (external=) is only referred to.
    if (a.settings['external'] !== undefined && b.settings['external'] !== undefined) {
      // Nothing to replace.
    } else if (a.logicalId !== b.logicalId) diff.replaced.push({ before: a, after: b, reason: `its logical ID changes from ${a.logicalId} to ${b.logicalId}` });
    else if (stacks.before && stacks.after && from !== to) diff.replaced.push({ before: a, after: b, reason: `it moves from ${place(from)} to ${place(to)}` });
    if (!diff.replaced.some((r) => r.after === b)) {
      for (const loss of losses.filter((l) => deployed!.before.data[l.logicalId].owner === a.id)) {
        if (loss.logicalId === a.logicalId && loss.op === 'replace') diff.replaced.push({ before: a, after: b, reason: loss.reason });
        else diff.dataLost.push({ logicalId: loss.logicalId, type: loss.type, op: loss.op, owner: b, reason: loss.reason });
      }
    }
    if (normaliseLabel(a.label) !== normaliseLabel(b.label) || a.label !== b.label) diff.relabelled.push({ before: a, after: b });
    const keys = [...new Set([...Object.keys(a.settings), ...Object.keys(b.settings)])].filter((k) => !SKIP_SETTINGS.has(k)).sort();
    const settings = keys.filter((k) => !deepEqual(a.settings[k], b.settings[k])).map((key) => ({ key, before: a.settings[key], after: b.settings[key] }));
    if (settings.length > 0) diff.changed.push({ before: a, after: b, settings });
  }
  const cells = (c: Container) => c.shapes.map((s) => `${s.file}|${s.pageId}|${s.cellId}`);
  const seen = new Set<string>();
  for (const b of after.containers) {
    const a = before.containers.find((x) => x.kind === b.kind && cells(x).some((k) => cells(b).includes(k)));
    if (!a || (b.kind !== 'stack' && !deployed?.catalog.kind(b.kind)?.emitContainer)) continue;
    // One that exists outside the project creates nothing.
    if (a.settings['external'] !== undefined || b.settings['external'] !== undefined) continue;
    const [from, to] = b.kind === 'stack' ? [a.stackId, b.stackId] : [a.logicalId, b.logicalId];
    // A VPC drawn on several pages is one VPC.
    if (from === undefined || to === undefined || from === to || seen.has(`${from}|${to}`)) continue;
    seen.add(`${from}|${to}`);
    diff.boxesReplaced.push({ before: a, after: b, reason: `its logical ID changes from ${from} to ${to}, so everything in it is created anew` });
  }
  diff.removed = before.resources.filter((a) => !usedBefore.has(a));

  const name = (m: AppModel) => new Map(m.resources.map((r) => [r.id, r.logicalId]));
  const nb = name(before);
  const na = name(after);
  // Connections are compared by the names they join, which survive a redraw.
  const key = (c: Connection, names: Map<string, string>) => stableStringify([names.get(c.from), names.get(c.to), c.intent, c.options, c.filters]);
  const beforeKeys = new Set(before.connections.map((c) => key(c, nb)));
  const afterKeys = new Set(after.connections.map((c) => key(c, na)));
  diff.connectionsAdded = after.connections.filter((c) => !beforeKeys.has(key(c, na)));
  diff.connectionsRemoved = before.connections.filter((c) => !afterKeys.has(key(c, nb)));
  const gkey = (g: Grant, names: Map<string, string>) => stableStringify([names.get(g.principal), g.actions, g.resources, g.conditions ?? null]);
  const gb = before.connections.flatMap((c) => c.grants);
  const ga = after.connections.flatMap((c) => c.grants);
  const gbKeys = new Set(gb.map((g) => gkey(g, nb)));
  const gaKeys = new Set(ga.map((g) => gkey(g, na)));
  diff.permissions.added = ga.filter((g) => !gbKeys.has(gkey(g, na)));
  diff.permissions.removed = gb.filter((g) => !gaKeys.has(gkey(g, nb)));
  return diff;
}

export function isEmptyDiff(d: ModelDiff): boolean {
  return d.added.length + d.removed.length + d.replaced.length + d.boxesReplaced.length + d.dataLost.length + d.relabelled.length + d.changed.length + d.connectionsAdded.length + d.connectionsRemoved.length === 0;
}

export function formatModelDiff(d: ModelDiff, before: AppModel, after: AppModel, catalog: Catalog): string {
  const lines: string[] = [];
  const title = (r: Resource) => catalog.kind(r.kind)?.title ?? r.kind;
  for (const r of d.added) lines.push(`  + ${r.label}  (${title(r)})`);
  for (const r of d.removed) lines.push(`  - ${r.label}  (${title(r)})`);
  for (const r of d.replaced) lines.push(`  ! ${r.after.label}  (${title(r.after)}) is replaced: ${r.reason}`);
  for (const r of d.boxesReplaced) lines.push(`  ! ${r.after.label}  (${r.after.kind === 'stack' ? 'Stack' : catalog.kind(r.after.kind)?.title ?? r.after.kind}) is replaced: ${r.reason}`);
  for (const r of d.dataLost) lines.push(`  ! ${r.logicalId}  (${r.type}, part of ${r.owner.label}) is ${r.op === 'replace' ? 'replaced' : 'removed'}: ${r.reason}`);
  for (const r of d.relabelled) lines.push(`  = ${r.before.label} is now "${r.after.label}"  (${title(r.after)})`);
  for (const r of d.changed) for (const s of r.settings) lines.push(`  ~ ${r.after.label}  ${s.key}: ${JSON.stringify(s.before) ?? '(none)'} → ${JSON.stringify(s.after) ?? '(none)'}`);
  const label = (m: AppModel, id: string) => m.resources.find((r) => r.id === id)?.label ?? id;
  const arrow = (m: AppModel, c: Connection) => `${label(m, c.from)} → ${label(m, c.to)}${c.label ? `  [${c.label.replace(/\n/g, '; ')}]` : ''}`;
  for (const c of d.connectionsAdded) lines.push(`  + ${arrow(after, c)}`);
  for (const c of d.connectionsRemoved) lines.push(`  - ${arrow(before, c)}`);
  if (d.permissions.added.length + d.permissions.removed.length > 0) {
    lines.push('', '  Permissions');
    for (const g of d.permissions.added) lines.push(`  + ${label(after, g.principal)}  ${g.actions.join(', ')}${g.target ? `   on ${label(after, g.target)}${g.scope ? `/${g.scope}` : ''}` : ''}`);
    for (const g of d.permissions.removed) lines.push(`  - ${label(before, g.principal)}  ${g.actions.join(', ')}${g.target ? `   on ${label(before, g.target)}${g.scope ? `/${g.scope}` : ''}` : ''}`);
  }
  if (lines.length === 0) lines.push('  No differences.');
  return lines.join('\n') + '\n';
}
