import type { AppModel, Grant, Resource } from '../model.js';
import { shortenPair, stableStringify } from '../util.js';
import { isWildcardAction, isWildcardResource } from './rules/security.js';

export type Risk = 'low' | 'medium' | 'high';

/** One permission: what a principal may do to a target. */
export interface PermissionRow {
  /** Label of the principal as the diagram shows it. */
  principal: string;
  /** Logical ID of the principal in the template. */
  principalId: string;
  /** For `added` and `widened`: every action now allowed. For `removed`: the actions taken away. Sorted. */
  actions: string[];
  /** Only on `widened` rows: the actions that are new, on at least one of the resources. */
  addedActions?: string[];
  /** Resource ARNs that actions the principal keeps now reach, and the ones they no longer reach. */
  addedResources?: string[];
  removedResources?: string[];
  /** Conditions on actions the principal keeps, as JSON, when they differ. 'none' for access without a condition. */
  conditionsBefore?: string[];
  conditionsAfter?: string[];
  /** Label of the target, or the resource ARNs when the grant names no target. */
  target: string;
  targetId?: string;
  /** Narrowing within the target, for example `out/*`. */
  scope?: string;
  /** Resource ARNs in `Fn::Sub` form. */
  resources: string[];
  /** Judged on `addedActions` for widened rows, otherwise on `actions`. */
  risk: Risk;
}

export interface PermissionDiff {
  added: PermissionRow[];
  removed: PermissionRow[];
  widened: PermissionRow[];
}

const READ = /^(Get|BatchGet|List|Describe|Query|Scan|ConditionCheck|Select|Head|Receive|Search|Lookup|View)/;
/** Deleting data inside a resource is a write; deleting the resource itself, or changing who may use it, is high. */
const DATA_DELETE = /^(DeleteItem|DeleteObject|DeleteObjectVersion|DeleteMessage|DeleteMessageBatch|BatchWriteItem)$/;
const HIGH = /^(Delete|Remove|Purge|Terminate|Destroy|Put\w*Policy|Set\w*Policy|Attach|Detach|Create\w*(Role|User|Policy|Key|Grant)|Update\w*Policy|PassRole|AssumeRole)/;
const HIGH_SERVICES = new Set(['iam', 'kms', 'sts', 'organizations']);

/**
 * How much a permission matters to a reviewer:
 * high: a wildcard action or resource, IAM, KMS or STS, deleting a resource or changing its policy;
 * medium: writing, sending, publishing, invoking, or deleting data inside a resource;
 * low: reading only.
 */
export function riskOf(actions: string[], resources: string[]): Risk {
  // A policy that is only named: what it allows can't be seen here.
  if (actions.some((a) => a.startsWith('policy '))) return 'high';
  if (actions.some(isWildcardAction) || resources.some(isWildcardResource)) return 'high';
  let risk: Risk = 'low';
  for (const action of actions) {
    const colon = action.indexOf(':');
    const service = colon > 0 ? action.slice(0, colon).toLowerCase() : '';
    const name = colon > 0 ? action.slice(colon + 1) : action;
    if (name.includes('*') && !READ.test(name)) return 'high';
    if (HIGH_SERVICES.has(service)) return 'high';
    if (DATA_DELETE.test(name)) risk = 'medium';
    else if (HIGH.test(name)) return 'high';
    else if (!READ.test(name)) risk = 'medium';
  }
  return risk;
}

interface Entry {
  row: Omit<PermissionRow, 'risk'>;
  actions: Set<string>;
  resources: Set<string>;
  /** Every action on every resource, with its conditions: what is really allowed. */
  allowed: Map<string, Allowed>;
}

interface Allowed {
  action: string;
  resource: string;
  condition: string;
}

const NO_CONDITION = 'none';
const allowedKey = (a: Allowed) => JSON.stringify([a.action, a.resource, a.condition]);

/** What `a` allows and `b` doesn't. Access without a condition covers the same access with one. */
function beyond(a: Entry, b: Entry): Allowed[] {
  return [...a.allowed].filter(([key, x]) => !b.allowed.has(key) && !b.allowed.has(allowedKey({ ...x, condition: NO_CONDITION }))).map(([, x]) => x);
}

function collect(model: AppModel | undefined, more: Grant[] = []): Map<string, Entry> {
  const out = new Map<string, Entry>();
  if (!model) return out;
  const byId = new Map<string, Resource>(model.resources.map((r) => [r.id, r]));
  for (const grants of [...model.connections.map((c) => c.grants as Grant[]), more]) {
    for (const g of grants) {
      const principal = byId.get(g.principal);
      const target = g.target !== undefined ? byId.get(g.target) : undefined;
      const principalId = principal?.logicalId ?? g.principal;
      const targetKey = target?.logicalId ?? [...g.resources].sort().join(' ');
      const key = JSON.stringify([principalId, targetKey, g.scope ?? '']);
      let entry = out.get(key);
      if (!entry) {
        entry = {
          row: {
            principal: principal?.label ?? g.principal,
            principalId,
            actions: [],
            target: target?.label ?? ([...g.resources].sort().join(', ') || '(nothing)'),
            ...(target ? { targetId: target.logicalId } : {}),
            ...(g.scope ? { scope: g.scope } : {}),
            resources: [],
          },
          actions: new Set(),
          resources: new Set(),
          allowed: new Map(),
        };
        out.set(key, entry);
      }
      g.actions.forEach((a) => entry!.actions.add(a));
      g.resources.forEach((r) => entry!.resources.add(r));
      const condition = g.conditions && Object.keys(g.conditions).length > 0 ? stableStringify(g.conditions) : NO_CONDITION;
      for (const action of g.actions) {
        for (const resource of g.resources) {
          const a = { action, resource, condition };
          entry.allowed.set(allowedKey(a), a);
        }
      }
    }
  }
  return out;
}

const RISK_ORDER: Record<Risk, number> = { high: 0, medium: 1, low: 2 };

function sortRows(rows: PermissionRow[]): PermissionRow[] {
  const key = (r: PermissionRow) => `${RISK_ORDER[r.risk]}|${r.principalId}|${r.targetId ?? r.target}|${r.scope ?? ''}`;
  return rows.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}

/**
 * Compares the permissions two models grant. Permissions are matched by the logical IDs of the
 * principal and the target (and the scope), so a changed label is not a change.
 *
 * - `added`: a principal can reach a target it could not reach before.
 * - `widened`: same principal and target, with actions it did not have (`addedActions`), or with other resources
 *   or fewer conditions than before: an arrow to an existing table can be pointed at another one.
 * - `removed`: the principal lost the target, or lost some actions on it (`actions` lists what was lost).
 *
 * With `before` undefined, every permission is `added`. `byHand` holds what the templates allow beyond the arrows
 * (`accessByHand`).
 */
export function permissionDiff(before: AppModel | undefined, after: AppModel, byHand: { before?: Grant[]; after?: Grant[] } = {}): PermissionDiff {
  const was = collect(before, byHand.before);
  const now = collect(after, byHand.after);
  const diff: PermissionDiff = { added: [], removed: [], widened: [] };
  const row = (e: Entry, actions: string[], extra: Partial<PermissionRow> = {}): PermissionRow => {
    const resources = [...e.resources].sort();
    return { ...e.row, actions: [...actions].sort(), resources, ...extra, risk: riskOf(extra.addedActions ?? actions, resources) };
  };
  for (const [key, entry] of now) {
    const old = was.get(key);
    if (!old) {
      diff.added.push(row(entry, [...entry.actions]));
      continue;
    }
    const names = (list: Allowed[], pick: (a: Allowed) => string) => [...new Set(list.map(pick))].sort();
    const [gained, lost] = [beyond(entry, old), beyond(old, entry)];
    // For actions there before and after, what matters is where, and under which conditions.
    const [keptGained, keptLost] = [gained.filter((a) => old.actions.has(a.action)), lost.filter((a) => entry.actions.has(a.action))];
    const where = (list: Allowed[], other: Entry) => names(list.filter((a) => ![...other.allowed.values()].some((x) => x.action === a.action && x.resource === a.resource)), (a) => a.resource);
    const [addedResources, removedResources] = [where(keptGained, old), where(keptLost, entry)];
    const under = (e: Entry, list: Allowed[]) => names([...e.allowed.values()].filter((x) => list.some((a) => a.action === x.action && a.resource === x.resource)), (a) => a.condition);
    const sameResource = [...keptGained, ...keptLost].filter((a) => !addedResources.includes(a.resource) && !removedResources.includes(a.resource));
    const other: Partial<PermissionRow> = {
      ...(addedResources.length > 0 ? { addedResources } : {}),
      ...(removedResources.length > 0 ? { removedResources } : {}),
      ...(sameResource.length > 0 ? { conditionsBefore: under(old, sameResource), conditionsAfter: under(entry, sameResource) } : {}),
    };
    const newActions = names(gained, (a) => a.action);
    const lostActions = names(lost, (a) => a.action).filter((a) => !entry.actions.has(a));
    if (gained.length > 0) diff.widened.push(row(entry, [...entry.actions], { addedActions: newActions, ...other }));
    // What was lost of the actions that stay is on the widened row, next to what came instead.
    if (gained.length === 0 && keptLost.length > 0) diff.removed.push(row(old, names(lost, (a) => a.action), other));
    else if (lostActions.length > 0) diff.removed.push(row(old, lostActions));
  }
  for (const [key, entry] of was) if (!now.has(key)) diff.removed.push(row(entry, [...entry.actions]));
  sortRows(diff.added);
  sortRows(diff.removed);
  sortRows(diff.widened);
  return diff;
}

export function isEmptyPermissionDiff(diff: PermissionDiff): boolean {
  return diff.added.length === 0 && diff.removed.length === 0 && diff.widened.length === 0;
}

const targetText = (r: PermissionRow) => `${r.target}${r.scope ? ` (${r.scope})` : ''}`;

/** Labels come from diagrams: keep them on one line and free of control characters. */
function oneLine(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim();
}

/** What else is different on a row, after its actions: the resources and the conditions. */
function differences(r: PermissionRow, max: number): string {
  const change = (before: string[] | undefined, after: string[] | undefined, word: string): string => {
    if (!before && !after) return '';
    if (!before) return `${word} ${after!.join(', ')}`;
    if (!after) return `no longer ${word} ${before.join(', ')}`;
    return `${word} ${shortenPair(after.join(', '), before.join(', '), max).join(' instead of ')}`;
  };
  const parts = [change(r.removedResources, r.addedResources, 'on'), change(r.conditionsBefore, r.conditionsAfter, 'with the condition')].filter((t) => t !== '');
  return parts.length > 0 ? `; ${parts.join('; ')}` : '';
}

/** Plain text, for a terminal. */
export function formatPermissionDiff(diff: PermissionDiff): string {
  if (isEmptyPermissionDiff(diff)) return 'Permissions: no changes.\n';
  const lines = [`Permissions: ${diff.added.length} added, ${diff.widened.length} widened, ${diff.removed.length} removed`];
  const section = (title: string, mark: string, rows: PermissionRow[], actions: (r: PermissionRow) => string) => {
    if (rows.length === 0) return;
    lines.push(`  ${title}`);
    for (const r of rows) {
      lines.push(`    ${mark} [${r.risk}] ${oneLine(r.principal)} (${oneLine(r.principalId)}) → ${oneLine(targetText(r))}`);
      lines.push(`        ${oneLine(actions(r))}`);
    }
  };
  section('Added', '+', diff.added, (r) => r.actions.join(', '));
  section('Widened', '~', diff.widened, (r) => `new: ${(r.addedActions ?? []).join(', ')}; now: ${r.actions.join(', ')}${differences(r, 300)}`);
  section('Removed', '-', diff.removed, (r) => `${r.actions.join(', ')}${differences(r, 300)}`);
  return lines.join('\n') + '\n';
}

/**
 * Makes untrusted text safe inside a Markdown table cell: no HTML, no table breaks, no code spans,
 * no links, images or emphasis, no @mentions, and always one line.
 */
export function escapeMarkdown(text: string): string {
  return oneLine(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/[\\`|*_~[\](){}#!]/g, (ch) => `\\${ch}`)
    .replace(/@/g, '&#64;')
    .replace(/(https?|ftp|mailto|www)(:|\.)/gi, (_m, scheme: string, sep: string) => `${scheme}${sep === ':' ? '&#58;' : '&#46;'}`);
}

/** A Markdown table for a pull request comment. Every value is escaped. */
export function permissionDiffMarkdown(diff: PermissionDiff): string {
  if (isEmptyPermissionDiff(diff)) return '### Permission changes\n\nNo permission changes.\n';
  const lines = [
    '### Permission changes',
    '',
    `${diff.added.length} added, ${diff.widened.length} widened, ${diff.removed.length} removed.`,
    '',
    '| Change | Risk | Principal | Target | Actions |',
    '|---|---|---|---|---|',
  ];
  const cell = (r: PermissionRow, change: string, actions: string[]) =>
    `| ${change} | ${r.risk} | ${escapeMarkdown(r.principal)} (${escapeMarkdown(r.principalId)}) | ${escapeMarkdown(targetText(r))} | ${actions.map(escapeMarkdown).join(', ')}${escapeMarkdown(differences(r, 200))} |`;
  for (const r of diff.added) lines.push(cell(r, 'Added', r.actions));
  for (const r of diff.widened) lines.push(cell(r, 'Widened', r.addedActions ?? []));
  for (const r of diff.removed) lines.push(cell(r, 'Removed', r.actions));
  return lines.join('\n') + '\n';
}
