/** Whether the check on a pull request passes, and the annotations GitHub shows next to it. */
import type { ChangeSet, Diagnostic } from '../model.js';
import { stripInvisible } from './escape.js';

export type FailOn = 'errors' | 'warnings' | 'new-findings' | 'stale' | 'stateful-removal';
export const FAIL_ON: FailOn[] = ['errors', 'warnings', 'new-findings', 'stale', 'stateful-removal'];
/** What fails the check when nothing else is configured. */
export const DEFAULT_FAIL_ON: FailOn[] = ['errors', 'stale', 'stateful-removal'];
/** The label that approves the removal of stateful resources. `allow-remove:<LogicalId>` approves one. */
export const DEFAULT_APPROVAL_LABEL = 'allow-remove';

export interface CheckPolicy {
  /** Default: errors, stale, stateful-removal. An empty list never fails. */
  failOn?: FailOn[];
  /** Default 'allow-remove'. The label alone approves every removal; `<label>:<LogicalId>` approves one resource. */
  approvalLabel?: string;
}

export interface CheckInput {
  /** How the diagram differs from the base of the pull request. */
  changeSet: ChangeSet;
  /** Every diagnostic and review finding of the diagram as it is now. */
  diagnostics: Diagnostic[];
  /** Findings that were not there at the base. Needed for `new-findings`. */
  newFindings?: Diagnostic[];
  /** Generated files that are not up to date. */
  pendingFiles?: string[];
  /** Names of the labels on the pull request. */
  labels?: string[];
}

export interface CheckResult {
  conclusion: 'success' | 'failure';
  /** One sentence per reason to fail. Empty on success. */
  reasons: string[];
}

/** Reads `--fail-on a,b`. 'none' means never fail. Returns the names it does not know as `unknown`. */
export function parseFailOn(values: string[]): { failOn: FailOn[]; unknown: string[] } {
  const wanted = values.map((v) => v.trim().toLowerCase()).filter((v) => v !== '');
  const failOn = FAIL_ON.filter((f) => wanted.includes(f));
  return { failOn, unknown: wanted.filter((v) => v !== 'none' && !(FAIL_ON as string[]).includes(v)) };
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const plainName = (text: string) => stripInvisible(text).replace(/[^A-Za-z0-9_. -]/g, '?').slice(0, 80);

/** Stateful resources the change removes or replaces, and which of them the labels approve. */
export function statefulRemovals(changeSet: ChangeSet, labels: string[] = [], approvalLabel = DEFAULT_APPROVAL_LABEL): { approved: string[]; unapproved: string[] } {
  const norm = (s: string) => s.trim().toLowerCase();
  const have = new Set(labels.map(norm));
  const generic = have.has(norm(approvalLabel));
  const approved: string[] = [];
  const unapproved: string[] = [];
  for (const r of changeSet.resources) {
    if (!r.stateful || (r.op !== 'remove' && r.op !== 'replace')) continue;
    const ok = generic || have.has(norm(`${approvalLabel}:${r.logicalId}`)) || have.has(norm(`${approvalLabel}: ${r.logicalId}`));
    (ok ? approved : unapproved).push(r.logicalId);
  }
  return { approved, unapproved };
}

/**
 * Decides the check. By default it fails on an error, on generated files that are out of date, and when a
 * stateful resource (a table, a bucket, a queue) is removed or replaced without an approval label on the
 * pull request.
 */
export function decideCheck(input: CheckInput, policy: CheckPolicy = {}): CheckResult {
  const failOn = new Set<FailOn>(policy.failOn ?? DEFAULT_FAIL_ON);
  const label = policy.approvalLabel && policy.approvalLabel.trim() !== '' ? policy.approvalLabel.trim() : DEFAULT_APPROVAL_LABEL;
  const reasons: string[] = [];
  const errors = input.diagnostics.filter((d) => d.severity === 'error').length;
  const warnings = input.diagnostics.filter((d) => d.severity === 'warning').length;
  if (failOn.has('errors') && errors > 0) reasons.push(`The diagram has ${plural(errors, 'error', 'errors')}.`);
  if (failOn.has('warnings') && warnings > 0) reasons.push(`The diagram has ${plural(warnings, 'warning', 'warnings')}.`);
  const fresh = input.newFindings?.length ?? 0;
  if (failOn.has('new-findings') && fresh > 0) reasons.push(`This change adds ${plural(fresh, 'finding', 'findings')}.`);
  const pending = input.pendingFiles?.length ?? 0;
  if (failOn.has('stale') && pending > 0) reasons.push(`${plural(pending, 'generated file is', 'generated files are')} out of date. Run 'aws-viz generate' and commit the result.`);
  if (failOn.has('stateful-removal')) {
    const { unapproved } = statefulRemovals(input.changeSet, input.labels, label);
    if (unapproved.length > 0) {
      const names = unapproved.slice(0, 10).map(plainName).join(', ') + (unapproved.length > 10 ? ` and ${unapproved.length - 10} more` : '');
      reasons.push(
        `${plural(unapproved.length, 'stateful resource is', 'stateful resources are')} removed or replaced without approval: ${names}. ` +
          `To approve, add the label '${plainName(label)}' to the pull request, or '${plainName(label)}:<LogicalId>' for one resource.`,
      );
    }
  }
  return { conclusion: reasons.length > 0 ? 'failure' : 'success', reasons };
}

// ---------------------------------------------------------------------------------------------
// Annotations

export interface Annotation {
  /** File the annotation is on, relative to the root of the repository. Empty when there is none. */
  path: string;
  line: number;
  level: 'error' | 'warning' | 'notice';
  title: string;
  message: string;
}

const LEVEL = { error: 'error', warning: 'warning', info: 'notice' } as const;
const RANK = { error: 0, warning: 1, notice: 2 } as const;

/**
 * One annotation per diagnostic, errors first. A draw.io file has no meaningful lines, so a finding on a
 * shape points at line 1 of its diagram and names the page and the shape in the message.
 * `pathPrefix` is the project folder relative to the repository root, for example `services/api/`.
 */
export function annotations(diagnostics: Diagnostic[], options: { pathPrefix?: string } = {}): Annotation[] {
  const prefix = (options.pathPrefix ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
  const dir = prefix === '' || prefix.endsWith('/') ? prefix : `${prefix}/`;
  return diagnostics
    .map((d, index) => {
      const shape = d.shapes[0];
      const file = d.file ?? shape?.file ?? '';
      const where = shape ? ` (page "${shape.pageName ?? shape.pageId}", shape "${shape.cellId}")` : '';
      const a: Annotation = {
        path: file === '' ? '' : `${dir}${file}`,
        line: typeof d.line === 'number' && Number.isInteger(d.line) && d.line > 0 ? d.line : 1,
        level: LEVEL[d.severity] ?? 'notice',
        title: `aws-viz ${d.code}`,
        message: `${d.message}${where}${d.hint ? `\n${d.hint}` : ''}`,
      };
      return { a, index };
    })
    .sort((x, y) => RANK[x.a.level] - RANK[y.a.level] || x.index - y.index)
    .map((x) => x.a);
}

/** Escaping of the text of a workflow command, as GitHub documents it. */
export function escapeCommandData(text: string): string {
  return stripInvisible(text).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

/** Escaping of a property of a workflow command (`file=`, `title=`). */
export function escapeCommandProperty(text: string): string {
  return escapeCommandData(text).replace(/:/g, '%3A').replace(/,/g, '%2C');
}

/** GitHub shows at most 10 errors, 10 warnings and 10 notices of one step; more than this is noise in the log. */
export const MAX_ANNOTATIONS = 30;

/**
 * GitHub workflow commands, one line each: `::error file=app.drawio,line=1,title=aws-viz AVZ101::message`.
 * Line breaks, `%`, and in properties `:` and `,` are encoded, so text from a diagram cannot end the line
 * and start a command of its own.
 */
export function formatAnnotations(items: Annotation[], max = MAX_ANNOTATIONS): string {
  const lines = items.slice(0, Math.max(0, max)).map((a) => {
    const level = a.level === 'error' || a.level === 'warning' ? a.level : 'notice';
    const props = [...(a.path !== '' ? [`file=${escapeCommandProperty(a.path)}`, `line=${Number.isInteger(a.line) && a.line > 0 ? a.line : 1}`] : []), `title=${escapeCommandProperty(a.title.slice(0, 200))}`];
    return `::${level} ${props.join(',')}::${escapeCommandData(a.message.slice(0, 2000))}`;
  });
  if (items.length > lines.length) lines.push(`::notice title=aws-viz::${items.length - lines.length} more findings are in the report.`);
  return lines.length > 0 ? lines.join('\n') + '\n' : '';
}

/** A line for the log that can never be read as a workflow command: fixed first words, no line breaks. */
export function logLine(text: string): string {
  return `aws-viz: ${stripInvisible(text).replace(/\s*\n\s*/g, ' ')}\n`;
}
