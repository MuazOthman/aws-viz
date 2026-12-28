import { findDataLoss, TemplateResource } from './data-loss.js';
import type { Catalog } from './kinds/registry.js';
import { isIntrinsic } from './emit/template.js';
import { AppModel, Connection, Container, Grant, OtherChange, Resource, ValueChange } from './model.js';
import { normaliseLabel } from './names.js';
import { compareStrings, deepEqual, isPlainObject, shortenPair, stableStringify } from './util.js';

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
  containers: Array<{ op: 'add' | 'update' | 'remove'; container: Container; details: ValueChange[] }>;
  /** Resources that are in another box than before. Undefined: in none. `drawing`: only plain groups differ, which change nothing but the drawing. */
  moved: Array<{ before: Resource; after: Resource; from?: Container; to?: Container; drawing: boolean }>;
  /** Resources of the template that differ and that no change above explains. Needs `deployed`. */
  template: Array<{ op: 'add' | 'update' | 'remove'; logicalId: string; type: string; details: ValueChange[] }>;
}

const SKIP_SETTINGS = new Set(['cost']);

/** What a version of a project deploys, as far as the model does not say (`Plan.deployed`). */
export interface Deployed {
  /** Logical ID → the nested stack it is in, for those that are in one. Missing if the target has no nested stacks. */
  stacks?: Record<string, string>;
  /** Logical ID → resource, for those that hold data. */
  data: Record<string, TemplateResource & { owner: string }>;
  /** The whole wanted template, before it is split into nested stacks. */
  template?: Record<string, unknown>;
  /** Logical ID in `template` → Resource.id, for what belongs to one resource. */
  owners?: Record<string, string>;
}

/** What two versions deploy, and the catalog that knows their types. */
export interface DeployedPair {
  before: Deployed;
  after: Deployed;
  catalog: Catalog;
}

const envLookup = (v: unknown): string | undefined => {
  const args = isPlainObject(v) ? v['Fn::FindInMap'] : undefined;
  return Array.isArray(args) && args[0] === 'Environments' && typeof args[2] === 'string' ? args[2] : undefined;
};

/** The values that differ between two parts of a template. A lookup by environment is shown as the values it stands for. */
function templateDetails(before: unknown, after: unknown, maps: [unknown, unknown]): Array<ValueChange & { byEnvironment: boolean }> {
  const out: Array<ValueChange & { byEnvironment: boolean }> = [];
  const value = (v: unknown, map: unknown): unknown => {
    const key = envLookup(v);
    if (key === undefined || !isPlainObject(map)) return v;
    return Object.fromEntries(Object.entries(map).map(([name, values]) => [name, isPlainObject(values) ? values[key] : undefined]));
  };
  const nested = (v: unknown): v is Record<string, unknown> => isPlainObject(v) && !isIntrinsic(v);
  const visit = (a: unknown, b: unknown, path: string[]) => {
    if (nested(a) && nested(b)) {
      for (const k of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) visit(a[k], b[k], [...path, k]);
      return;
    }
    const [x, y] = [value(a, maps[0]), value(b, maps[1])];
    if (!deepEqual(x, y)) out.push({ path: path.filter((p, i) => i > 0 || p !== 'Properties').join('.'), before: x, after: y, byEnvironment: envLookup(a) !== undefined || envLookup(b) !== undefined });
  };
  visit(before, after, []);
  return out;
}

/** Compares the templates of two versions, and leaves out what `d` already says. */
function templateChanges(d: ModelDiff, before: AppModel, after: AppModel, deployed: DeployedPair): ModelDiff['template'] {
  const [a, b] = [deployed.before.template, deployed.after.template];
  if (!a || !b) return [];
  const part = (t: Record<string, unknown>, key: string) => (isPlainObject(t[key]) ? t[key] : {}) as Record<string, unknown>;
  const maps: [unknown, unknown] = [part(a, 'Mappings')['Environments'], part(b, 'Mappings')['Environments']];
  const [was, now] = [part(a, 'Resources'), part(b, 'Resources')];
  const ownerOf = (id: string, version: Deployed, model: AppModel) => model.resources.find((r) => r.id === version.owners?.[id]);
  // Shapes that are new, gone or replaced as a whole, and shapes with another change of their own.
  const gone = new Set([...d.removed, ...d.replaced.map((r) => r.before)]);
  const fresh = new Set([...d.added, ...d.replaced.map((r) => r.after)]);
  const touched = new Set<Resource>([...d.changed, ...d.moved.filter((m) => !m.drawing)].flatMap((c) => [c.before, c.after]));
  for (const [list, model] of [[d.connectionsAdded, after], [d.connectionsRemoved, before]] as const) for (const c of list) for (const r of model.resources) if (r.id === c.from || r.id === c.to) touched.add(r);
  const reported = new Set(d.dataLost.map((l) => l.logicalId));
  const typeOf = (body: unknown) => (isPlainObject(body) && typeof body['Type'] === 'string' ? body['Type'] : 'resource');
  const out: ModelDiff['template'] = [];
  for (const id of [...new Set([...Object.keys(was), ...Object.keys(now)])].sort()) {
    if (reported.has(id)) continue;
    const [old, current] = [ownerOf(id, deployed.before, before), ownerOf(id, deployed.after, after)];
    if (!(id in was)) {
      if (!current || !fresh.has(current)) out.push({ op: 'add', logicalId: id, type: typeOf(now[id]), details: [] });
    } else if (!(id in now)) {
      if (!old || !gone.has(old)) out.push({ op: 'remove', logicalId: id, type: typeOf(was[id]), details: [] });
    } else {
      if ((old && gone.has(old)) || (current && fresh.has(current))) continue;
      const known = (old && touched.has(old)) || (current && touched.has(current));
      // What differs by environment comes from the config, never from a shape or an arrow.
      const details = templateDetails(was[id], now[id], maps).filter((x) => !known || x.byEnvironment);
      if (details.length > 0) out.push({ op: 'update', logicalId: id, type: typeOf(now[id]), details: details.map(({ byEnvironment: _, ...x }) => x) });
    }
  }
  if (isPlainObject(a['Globals']) && isPlainObject(b['Globals'])) {
    const details = templateDetails(a['Globals'], b['Globals'], maps).map(({ byEnvironment: _, ...x }) => x);
    if (details.length > 0) out.push({ op: 'update', logicalId: 'Globals', type: 'section of the template', details });
  }
  return out;
}

/**
 * Compares two models of the same diagram, for example the working copy and an earlier commit. Without
 * `deployed`, only a resource whose logical ID changes is reported as replaced.
 */
export function diffModels(before: AppModel, after: AppModel, deployed?: DeployedPair): ModelDiff {
  const diff: ModelDiff = { added: [], removed: [], replaced: [], dataLost: [], relabelled: [], boxesReplaced: [], changed: [], connectionsAdded: [], connectionsRemoved: [], permissions: { added: [], removed: [] }, containers: [], moved: [], template: [] };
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
    if (a.settings['external'] !== undefined) {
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

  // Boxes are paired like resources: by name, then by shape, so a new label is not a new box.
  const boxes = new Map<Container, Container>();
  const boxOf = (m: AppModel, id: string | undefined) => (id === undefined ? undefined : m.containers.find((c) => c.id === id));
  const usedBoxes = new Set<Container>();
  for (const same of [(a: Container, b: Container) => a.logicalId === b.logicalId, (a: Container, b: Container) => cells(a).some((k) => cells(b).includes(k))]) {
    for (const b of after.containers) {
      if (boxes.has(b)) continue;
      const a = before.containers.find((x) => !usedBoxes.has(x) && x.kind === b.kind && same(x, b));
      if (a) {
        boxes.set(b, a);
        usedBoxes.add(a);
      }
    }
  }
  const sameBox = (a: Container | undefined, b: Container | undefined) => (b === undefined ? a === undefined : a !== undefined && boxes.get(b) === a);
  /** The box that decides something: the nearest one that is not a plain group. */
  const effective = (m: AppModel, box: Container | undefined) => {
    for (let depth = 0; box?.kind === 'group' && depth < 20; depth++) box = boxOf(m, box.parentId);
    return box;
  };
  for (const b of after.containers) {
    const a = boxes.get(b);
    if (!a) {
      diff.containers.push({ op: 'add', container: b, details: [] });
      continue;
    }
    const details: ValueChange[] = a.label !== b.label ? [{ path: 'label', before: a.label, after: b.label }] : [];
    const keys = [...new Set([...Object.keys(a.settings), ...Object.keys(b.settings)])].filter((k) => !SKIP_SETTINGS.has(k)).sort();
    for (const k of keys) if (!deepEqual(a.settings[k], b.settings[k])) details.push({ path: k, before: a.settings[k], after: b.settings[k] });
    const [from, to] = [boxOf(before, a.parentId), boxOf(after, b.parentId)];
    if (!sameBox(from, to)) details.push({ path: 'box', before: from?.label, after: to?.label });
    if (details.length > 0) diff.containers.push({ op: 'update', container: b, details });
  }
  for (const a of before.containers) if (!usedBoxes.has(a)) diff.containers.push({ op: 'remove', container: a, details: [] });
  for (const [b, a] of pairs) {
    const [from, to] = [boxOf(before, a.containerId), boxOf(after, b.containerId)];
    const [was, is] = [effective(before, from), effective(after, to)];
    if (!sameBox(was, is)) diff.moved.push({ before: a, after: b, ...(was ? { from: was } : {}), ...(is ? { to: is } : {}), drawing: false });
    else if (!sameBox(from, to)) diff.moved.push({ before: a, after: b, ...(from ? { from } : {}), ...(to ? { to } : {}), drawing: true });
  }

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
  if (deployed) diff.template = templateChanges(diff, before, after, deployed);
  return diff;
}

export function isEmptyDiff(d: ModelDiff): boolean {
  return d.added.length + d.removed.length + d.replaced.length + d.boxesReplaced.length + d.dataLost.length + d.relabelled.length + d.changed.length + d.connectionsAdded.length + d.connectionsRemoved.length + d.containers.length + d.moved.length + d.template.length === 0;
}

/** Boxes and unexplained parts of the template as a list to show. New and removed ones of one type are taken together. */
export function otherChanges(d: ModelDiff, catalog?: Catalog): OtherChange[] {
  const out: OtherChange[] = d.containers.map(({ op, container: c, details }) => ({ op, name: c.label || c.logicalId || '(unnamed)', what: catalog?.kind(c.kind)?.title ?? `${c.kind} box`, details }));
  const groups = new Map<string, OtherChange & { ids: string[] }>();
  for (const t of d.template) {
    if (t.op === 'update') continue;
    const key = `${t.op}|${t.type}`;
    (groups.get(key) ?? groups.set(key, { op: t.op, name: '', what: t.type, details: [], ids: [] }).get(key)!).ids.push(t.logicalId);
  }
  for (const [, { ids, ...g }] of [...groups].sort(([a], [b]) => compareStrings(a, b))) out.push({ ...g, name: `${ids.slice(0, 8).join(', ')}${ids.length > 8 ? ` and ${ids.length - 8} more` : ''}` });
  for (const t of d.template) if (t.op === 'update') out.push({ op: 'update', name: t.logicalId, what: t.type, details: t.details });
  return out;
}

const text = (v: unknown) => JSON.stringify(v) ?? '(none)';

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
  for (const m of d.moved) lines.push(`  ~ ${m.after.label}  box: ${text(m.from?.label)} → ${text(m.to?.label)}`);
  for (const o of otherChanges(d, catalog)) {
    if (o.op !== 'update') lines.push(`  ${o.op === 'add' ? '+' : '-'} ${o.name}  (${o.what})`);
    for (const x of o.details) lines.push(`  ~ ${o.name}  (${o.what})  ${x.path}: ${shortenPair(text(x.before), text(x.after), 200).join(' → ')}`);
  }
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
