/** The pull request comment: one Markdown text that shows what a change to the diagram does. */
import { kindWord } from '../format.js';
import type { Catalog } from '../kinds/registry.js';
import type { AppModel, ChangeSet, Diagnostic, Grant, ResourceChange, Severity, ValueChange } from '../model.js';
import { renderMermaid } from '../render/mermaid.js';
import { OP_SYMBOL } from '../render/shared.js';
import { sha256, shortenPair } from '../util.js';
import { permissionDiff, permissionDiffMarkdown } from '../review/permissions.js';
import { codeFence, escapeInline, GITHUB_COMMENT_LIMIT, hardenMarkdown, safeUrl, stripInvisible, utf8Length } from './escape.js';

/** First line of every comment. The comment that has it is updated; a second one is never posted. */
export const COMMENT_MARKER = '<!-- aws-viz-report -->';

/** Longest ID that is written out in a marker. */
const MAX_ID = 200;

/**
 * The marker of the report with this ID, such as the folder of the project: each has a comment of its own. Without
 * an ID it is `COMMENT_MARKER`. The ID is written so that it can't end the HTML comment, and two IDs never get one marker.
 */
export function commentMarker(id?: string): string {
  const name = (id ?? '').trim();
  if (name === '' || name === '.') return COMMENT_MARKER;
  let safe = '';
  for (const ch of name) {
    // A lone surrogate has no UTF-8 form.
    const c = /[\ud800-\udfff]/.test(ch) && ch.length === 1 ? '\ufffd' : ch;
    safe += c === '-' && safe.endsWith('-') ? '%2D' : /[A-Za-z0-9._/-]/.test(c) ? c : encodeURIComponent(c).replace(/[!'()*]/g, (x) => `%${x.charCodeAt(0).toString(16).toUpperCase()}`);
  }
  return `<!-- aws-viz-report: ${safe.length > MAX_ID ? `sha256/${sha256(name)}` : safe} -->`;
}

/** Default size of a comment in UTF-8 bytes: under GitHub's limit of 65,536 characters, with room to spare. */
export const DEFAULT_COMMENT_SIZE = 60000;

export interface PrCommentInput {
  model: AppModel;
  /** The model at the base of the pull request. */
  before?: AppModel;
  /** How `model` differs from `before` (`changeSetFromModels`), or a plan's change set. */
  changeSet: ChangeSet;
  planText: string;
  /** Findings now: diagnostics of the diagram and of the review. Leave out to show no findings section. */
  review?: Diagnostic[];
  /** Findings at the base. Without it every finding counts as new. */
  reviewBefore?: Diagnostic[];
  /** The output of `costMarkdown`. It is taken as Markdown, not escaped again: never pass other text. */
  costMarkdown?: string;
  catalog: Catalog;
  /** Address of the workflow run, where the HTML report is kept as an artifact. */
  runUrl?: string;
  /** Generated files that `aws-viz generate` would change: the pull request did not commit them. */
  pendingFiles?: string[];
  /** Which of several reports on one pull request this is, such as the folder of the project. It is in the marker and the heading. */
  id?: string;
  /** Access that hand edits of the templates give, now and at the base (`accessByHand`). */
  byHand?: { before?: Grant[]; after?: Grant[] };
  /** Largest size of the comment in UTF-8 bytes. Default 60,000; never more than 65,536. */
  maxLength?: number;
}

export interface ReportSummary {
  added: number;
  changed: number;
  removed: number;
  replaced: number;
  statefulRemovals: string[];
  /** Changed boxes, and changes of the template that no shape or arrow stands for. */
  other: number;
  permissionChanges: number;
  /** Findings that are not at the base. Undefined when no findings were given. */
  newFindings?: number;
  existingFindings?: number;
  errors: number;
  warnings: number;
  pendingFiles: number;
  /** The one line at the top of the comment. */
  text: string;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const findingKey = (d: Diagnostic) => `${d.code}\u0000${d.message}`;

/** Findings that are in `now` and not in `before`, compared by code and message. */
export function splitFindings(now: Diagnostic[], before: Diagnostic[] | undefined): { fresh: Diagnostic[]; existing: Diagnostic[] } {
  if (before === undefined) return { fresh: [...now], existing: [] };
  const known = new Set(before.map(findingKey));
  return { fresh: now.filter((d) => !known.has(findingKey(d))), existing: now.filter((d) => known.has(findingKey(d))) };
}

/** The numbers behind the summary line. Also used for `result.json` and the check. */
export function summarise(input: Pick<PrCommentInput, 'model' | 'before' | 'changeSet' | 'review' | 'reviewBefore' | 'pendingFiles' | 'byHand'>): ReportSummary {
  const ops = input.changeSet.resources;
  const count = (...wanted: string[]) => ops.filter((r) => wanted.includes(r.op)).length;
  const permissions = permissionDiff(input.before, input.model, input.byHand);
  const findings = input.review ? splitFindings(input.review, input.reviewBefore) : undefined;
  const s: ReportSummary = {
    added: count('add'),
    changed: count('update', 'relabel'),
    removed: count('remove'),
    replaced: count('replace'),
    statefulRemovals: ops.filter((r) => r.stateful && (r.op === 'remove' || r.op === 'replace')).map((r) => r.logicalId),
    other: input.changeSet.other?.length ?? 0,
    permissionChanges: permissions.added.length + permissions.widened.length + permissions.removed.length,
    ...(findings ? { newFindings: findings.fresh.length, existingFindings: findings.existing.length } : {}),
    errors: (input.review ?? []).filter((d) => d.severity === 'error').length,
    warnings: (input.review ?? []).filter((d) => d.severity === 'warning').length,
    pendingFiles: input.pendingFiles?.length ?? 0,
    text: '',
  };
  const parts: string[] = [];
  const resources = [s.added ? `${s.added} added` : '', s.changed ? `${s.changed} changed` : '', s.removed ? `${s.removed} removed` : '', s.replaced ? `${s.replaced} replaced` : '', s.other ? plural(s.other, 'other change', 'other changes') : ''].filter(Boolean);
  parts.push(resources.length > 0 ? resources.join(', ') : 'no resource changes');
  if (s.statefulRemovals.length > 0) parts.push(`${plural(s.statefulRemovals.length, 'stateful resource', 'stateful resources')} removed or replaced`);
  parts.push(s.permissionChanges > 0 ? plural(s.permissionChanges, 'permission change', 'permission changes') : 'no permission changes');
  if (s.newFindings !== undefined) parts.push(s.newFindings > 0 ? plural(s.newFindings, input.reviewBefore ? 'new finding' : 'finding', input.reviewBefore ? 'new findings' : 'findings') : input.reviewBefore ? 'no new findings' : 'no findings');
  if (s.pendingFiles > 0) parts.push('generated files out of date');
  s.text = parts.join(' · ');
  return s;
}

// ---------------------------------------------------------------------------------------------
// Sections that can be shortened

interface Section {
  /** Lines always shown. The first is the heading. */
  head: string[];
  /** Lines that can be left out from the end: table rows, lines of the plan. */
  rows: string[];
  /** Lines that close what `head` opened. */
  tail: string[];
  /** All or nothing: a diagram cut short would not draw. */
  atomic?: boolean;
  /** A shorter form, used before the section is left out. */
  compact?: string;
  noun: [string, string];
}

/** A row longer than this is left out rather than shown. */
const MAX_ROW = 4000;

function sectionText(s: Section, limit: number, note: string): { text: string; minimal: boolean } {
  const usable = s.rows.filter((r) => utf8Length(r) <= MAX_ROW);
  const skipped = s.rows.length - usable.length;
  const build = (kept: string[], hidden: number) =>
    [...s.head, ...kept, ...s.tail, ...(hidden > 0 ? ['', `_${plural(hidden, s.noun[0], s.noun[1])} not shown here. ${note}_`] : [])].join('\n');
  const full = build(usable, skipped);
  if (utf8Length(full) <= limit) return { text: full, minimal: false };
  if (s.atomic) return { text: [s.head[0], '', `_Too large to show here. ${note}_`].join('\n'), minimal: true };
  // Rows are dropped from the end until the section fits.
  let size = utf8Length(build([], s.rows.length)) + 12;
  let keep = 0;
  while (keep < usable.length && size + utf8Length(usable[keep]) + 1 <= limit) size += utf8Length(usable[keep++]) + 1;
  return { text: build(usable.slice(0, keep), s.rows.length - keep), minimal: keep === 0 };
}

// ---------------------------------------------------------------------------------------------
// The sections

const cell = (text: unknown, max = 120) => escapeInline(typeof text === 'string' ? text : JSON.stringify(text) ?? '(none)', max);

/** One changed value. The part that differs is always shown: two ARNs of one account start the same. */
function describeValue(d: ValueChange): string {
  const text = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v) ?? '(none)').replace(/\s+/g, ' ').trim();
  const [before, after] = shortenPair(text(d.before), text(d.after), 60);
  return `${cell(d.path, 60)}&#58; ${cell(before, 100)} → ${cell(after, 100)}`;
}

function describeChange(r: ResourceChange): string {
  const stateful = r.stateful ? ' **Stateful: its data can be lost.**' : '';
  switch (r.op) {
    case 'add':
      return 'new';
    case 'remove':
      return `removed.${stateful}${r.note ? ` ${cell(r.note)}` : ''}`;
    case 'replace':
      return `replaced.${stateful}${r.note ? ` ${cell(r.note)}` : ''}`;
    case 'relabel': {
      const was = r.details.find((d) => d.path === 'label');
      return was ? `label was ${cell(was.before, 60)}` : r.note ? cell(r.note) : 'label changed';
    }
    default: {
      const shown = r.details.slice(0, 4).map((d) => (d.path === 'label' ? `label was ${cell(d.before, 60)}` : describeValue(d)));
      if (r.details.length > shown.length) shown.push(`${r.details.length - shown.length} more`);
      return shown.length > 0 ? shown.join('; ') : r.note ? cell(r.note) : 'changed';
    }
  }
}

function resourceSection(input: PrCommentInput): Section {
  const changes = input.changeSet.resources;
  const head = ['### Resource changes', ''];
  const other = (input.changeSet.other ?? []).map((o) => {
    const shown = o.details.slice(0, 4).map(describeValue);
    if (o.details.length > shown.length) shown.push(`${o.details.length - shown.length} more`);
    return `| ${OP_SYMBOL[o.op] ?? '?'} | ${cell(o.name, 200)} | ${cell(o.what, 60)} | ${o.op === 'add' ? 'new' : o.op === 'remove' ? 'removed' : shown.join('; ')} |`;
  });
  if (changes.length + other.length === 0) return { head: [...head, 'No resource changes.'], rows: [], tail: [], noun: ['row', 'rows'] };
  return {
    head: [...head, '| | Resource | Kind | Change |', '|---|---|---|---|'],
    rows: [...changes.map((r) => `| ${OP_SYMBOL[r.op] ?? '?'} | ${cell(r.logicalId, 80)}${r.label !== r.logicalId ? ` (${cell(r.label, 80)})` : ''} | ${cell(kindWord(r.kind, input.catalog), 40)} | ${describeChange(r)} |`), ...other],
    tail: [],
    noun: ['row', 'rows'],
  };
}

function planSection(input: PrCommentInput): Section | undefined {
  const text = stripInvisible(input.planText).replace(/\t/g, '  ').replace(/\s+$/, '');
  if (text === '') return undefined;
  const lines = text.split('\n').map((l) => (l.length > 300 ? `${Array.from(l).slice(0, 299).join('')}…` : l));
  const fence = codeFence(lines);
  return { head: ['<details><summary>Plan as text</summary>', '', fence.open], rows: fence.lines, tail: [fence.close, '', '</details>'], noun: ['line', 'lines'] };
}

function diagramSection(input: PrCommentInput): Section {
  const mermaid = renderMermaid(input.model, { changeSet: input.changeSet, catalog: input.catalog, ...(input.before ? { before: input.before } : {}) }).replace(/\s+$/, '');
  // `renderMermaid` writes backticks as entity codes. If that ever changes, show no diagram rather than a broken comment.
  const inert = !/`{3,}|~{3,}/.test(mermaid) && stripInvisible(mermaid) === mermaid;
  const head = ['### Diagram', ''];
  if (!inert) return { head: [...head, '_The diagram could not be shown safely._'], rows: [], tail: [], noun: ['line', 'lines'] };
  const legend = input.before ? ['', '<sub>+ added &nbsp; ~ changed &nbsp; − removed (dashed) &nbsp; ! replaced. Unmarked resources are as before.</sub>'] : [];
  return { head: [...head, '```mermaid', mermaid, '```', ...legend], rows: [], tail: [], atomic: true, noun: ['line', 'lines'] };
}

/** Splits Markdown made elsewhere into the lines before its table rows, the rows, and the lines after. */
function tableSection(markdown: string, noun: [string, string]): Section {
  const lines = markdown.replace(/\s+$/, '').split('\n');
  const divider = lines.findIndex((l) => /^\|[\s:|-]+\|$/.test(l));
  if (divider < 0) return { head: lines, rows: [], tail: [], atomic: true, noun };
  let end = divider + 1;
  while (end < lines.length && lines[end].startsWith('|')) end++;
  return { head: lines.slice(0, divider + 1), rows: lines.slice(divider + 1, end), tail: lines.slice(end), noun };
}

const SEVERITY_WORD: Record<Severity, string> = { error: 'Error', warning: 'Warning', info: 'Note' };
const SEVERITY_RANK: Record<Severity, number> = { error: 0, warning: 1, info: 2 };

function findingsSection(input: PrCommentInput): Section | undefined {
  if (!input.review) return undefined;
  const { fresh, existing } = splitFindings(input.review, input.reviewBefore);
  const compared = input.reviewBefore !== undefined;
  const head = [compared ? '### New findings' : '### Findings', ''];
  const rest = compared ? (existing.length > 0 ? `${plural(existing.length, 'finding was', 'findings were')} already there before this change and ${existing.length === 1 ? 'is' : 'are'} not listed.` : 'There were no findings before this change.') : '';
  if (fresh.length === 0) return { head: [...head, compared ? `No new findings. ${rest}` : 'No findings.'], rows: [], tail: [], noun: ['finding', 'findings'] };
  const sorted = fresh
    .map((d, i) => ({ d, i }))
    .sort((a, b) => (SEVERITY_RANK[a.d.severity] ?? 3) - (SEVERITY_RANK[b.d.severity] ?? 3) || (a.d.code < b.d.code ? -1 : a.d.code > b.d.code ? 1 : 0) || a.i - b.i)
    .map((x) => x.d);
  return {
    head: [...head, `${plural(fresh.length, compared ? 'new finding' : 'finding', compared ? 'new findings' : 'findings')}.${rest ? ` ${rest}` : ''}`, '', '| Severity | Code | Finding |', '|---|---|---|'],
    rows: sorted.map((d) => `| ${SEVERITY_WORD[d.severity] ?? cell(String(d.severity), 20)} | ${cell(d.code, 20)} | ${cell(d.message, 400)}${d.hint ? `<br><sub>${cell(d.hint, 300)}</sub>` : ''} |`),
    tail: [],
    noun: ['finding', 'findings'],
  };
}

function pendingSection(files: string[] | undefined): Section | undefined {
  if (!files || files.length === 0) return undefined;
  return {
    head: ['### Generated files out of date', '', `${plural(files.length, 'generated file does', 'generated files do')} not match the diagram. Run \`aws-viz generate\` and commit the result.`, ''],
    rows: files.slice(0, 50).map((f) => `- ${cell(f, 200)}`),
    tail: files.length > 50 ? [`- and ${files.length - 50} more`] : [],
    noun: ['file', 'files'],
  };
}

/**
 * Builds the comment. Everything that comes from the diagram is escaped or fenced, and the result is
 * never longer than `maxLength`: the largest sections are cut first, with a note that says where the
 * whole report is.
 */
export function buildPrComment(input: PrCommentInput): string {
  const limit = Math.max(2000, Math.min(input.maxLength ?? DEFAULT_COMMENT_SIZE, GITHUB_COMMENT_LIMIT));
  const summary = summarise(input);
  const url = safeUrl(input.runUrl);
  const note = url ? `The whole report is the file report.html in the artifacts of [the workflow run](${url}).` : 'The whole report is the file report.html in the artifacts of the workflow run.';

  const cost = input.costMarkdown !== undefined && input.costMarkdown.trim() !== '' ? hardenMarkdown(input.costMarkdown, { html: true }).replace(/\s+$/, '') : undefined;
  const costSection: Section | undefined =
    cost === undefined
      ? undefined
      : { head: cost.split('\n'), rows: [], tail: [], atomic: true, compact: cost.replace(/\n*<details>[\s\S]*?<\/details>\n*/g, '\n\n').replace(/\s+$/, ''), noun: ['line', 'lines'] };

  const sections: Section[] = [
    diagramSection(input),
    resourceSection(input),
    planSection(input),
    tableSection(hardenMarkdown(permissionDiffMarkdown(permissionDiff(input.before, input.model, input.byHand))), ['permission', 'permissions']),
    costSection,
    findingsSection(input),
    pendingSection(input.pendingFiles),
  ].filter((s): s is Section => s !== undefined);

  const marker = commentMarker(input.id);
  const top = [marker, `## aws-viz report${marker === COMMENT_MARKER ? '' : `&#58; ${cell(input.id, 100)}`}`, '', `**${summary.text}**`].join('\n');
  const foot = url ? `<sub>Made by aws-viz. [Workflow run and full report](${url}).</sub>` : '<sub>Made by aws-viz. The full report is in the artifacts of the workflow run.</sub>';
  const join = (texts: string[]) => [top, ...texts, foot].join('\n\n') + '\n';

  const texts = sections.map((s) => sectionText(s, Number.MAX_SAFE_INTEGER, note));
  const done = new Set<number>();
  for (let guard = 0; guard < sections.length * 4 + 4; guard++) {
    const over = utf8Length(join(texts.map((t) => t.text))) - limit;
    if (over <= 0) break;
    // The largest section that can still be cut gives up what is needed, or all it can.
    let pick = -1;
    for (let i = 0; i < texts.length; i++) if (!done.has(i) && (pick < 0 || utf8Length(texts[i].text) > utf8Length(texts[pick].text))) pick = i;
    if (pick < 0) break;
    const size = utf8Length(texts[pick].text);
    const compact = sections[pick].compact;
    if (compact !== undefined && utf8Length(compact) < size) {
      texts[pick] = { text: compact, minimal: false };
      continue;
    }
    const next = sectionText(sections[pick], Math.max(0, size - over), note);
    if (next.minimal || utf8Length(next.text) >= size) done.add(pick);
    if (utf8Length(next.text) < size) texts[pick] = next;
  }
  const out = join(texts.map((t) => t.text));
  if (utf8Length(out) <= limit) return out;
  return [top, `_The report is too large to show here. ${note}_`, foot].join('\n\n') + '\n';
}
