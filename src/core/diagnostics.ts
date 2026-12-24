import { Diagnostic, Severity, ShapeRef } from './model';

/** Every diagnostic code, with its default severity and a one-line meaning. The docs are generated from this. */
export const CODES: Record<string, { severity: Severity; meaning: string }> = {
  AVZ101: { severity: 'error', meaning: 'File is not a valid draw.io document' },
  AVZ102: { severity: 'error', meaning: 'Page could not be decompressed' },
  AVZ103: { severity: 'error', meaning: 'File exceeds the size limit' },
  AVZ110: { severity: 'warning', meaning: 'Arrow is not attached at one end' },
  AVZ111: { severity: 'info', meaning: 'Arrow touches a shape aws-viz does not manage' },
  AVZ201: { severity: 'warning', meaning: 'AWS shape is not supported' },
  AVZ202: { severity: 'error', meaning: 'Resource has no name' },
  AVZ203: { severity: 'error', meaning: 'Setting is not valid for this kind' },
  AVZ204: { severity: 'error', meaning: 'Same resource has different settings on different pages' },
  AVZ205: { severity: 'warning', meaning: 'Names clashed, so the kind was added' },
  AVZ206: { severity: 'warning', meaning: "Shape is drawn over a container but isn't inside it" },
  AVZ207: { severity: 'error', meaning: 'Property looks like it contains a secret' },
  AVZ208: { severity: 'error', meaning: 'API endpoint is neither an HTTP route nor a WebSocket API' },
  AVZ209: { severity: 'error', meaning: 'aws-viz.ignore needs a rule code and a reason' },
  AVZ210: { severity: 'warning', meaning: 'Runtime is retired or will be soon' },
  AVZ211: { severity: 'error', meaning: 'Two shapes ask for the same logical ID' },
  AVZ212: { severity: 'error', meaning: 'Unknown kind in aws-viz.kind' },
  AVZ301: { severity: 'error', meaning: "These two kinds can't be connected in this direction" },
  AVZ302: { severity: 'error', meaning: 'Label could not be understood' },
  AVZ303: { severity: 'info', meaning: 'Bucket events go through EventBridge to avoid a cycle' },
  AVZ304: { severity: 'warning', meaning: 'Function writes to the bucket that triggers it' },
  AVZ305: { severity: 'error', meaning: 'Event rule has no filter' },
  AVZ306: { severity: 'info', meaning: 'Access defaulted to read and write' },
  AVZ307: { severity: 'error', meaning: 'Several subscriptions between one topic and one target' },
  AVZ308: { severity: 'warning', meaning: 'Schedule has no expression, so a daily default parameter is used' },
  AVZ309: { severity: 'info', meaning: 'WebSocket route defaulted to $default' },
  AVZ310: { severity: 'error', meaning: 'A named resource in an option does not exist' },
  AVZ312: { severity: 'warning', meaning: 'Queue has no dead-letter queue' },
  AVZ313: { severity: 'warning', meaning: "Queue visibility timeout is shorter than its consumer's timeout" },
  AVZ401: { severity: 'error', meaning: 'Files changed since the plan was made' },
  AVZ402: { severity: 'error', meaning: 'You and the diagram changed the same value' },
  AVZ403: { severity: 'error', meaning: 'Stateful resource would be removed' },
  AVZ404: { severity: 'error', meaning: 'Stateful resource would be replaced' },
  AVZ405: { severity: 'warning', meaning: "Lock file doesn't match the project" },
  AVZ406: { severity: 'info', meaning: 'Resource in the template is not in the diagram' },
  AVZ407: { severity: 'info', meaning: 'Resource was matched to the lock file by name' },
  AVZ408: { severity: 'error', meaning: 'template.yaml could not be read' },
  AVZ409: { severity: 'error', meaning: 'A path would be written outside the project folder' },
  AVZ410: { severity: 'warning', meaning: 'Existing handlers use AWS SDK v2, which current runtimes do not include' },
  AVZ411: { severity: 'error', meaning: 'Configuration file is not valid' },
  AVZ412: { severity: 'error', meaning: 'Plugin could not be loaded' },
};

export interface DiagnosticInput {
  code: string;
  message: string;
  hint?: string;
  shapes?: ShapeRef[];
  severity?: Severity;
  fix?: Diagnostic['fix'];
  line?: number;
  file?: string;
}

/** Collects diagnostics through every stage of the pipeline. */
export class Diagnostics {
  private readonly _items: Diagnostic[] = [];
  private readonly _rules: Record<string, string>;

  constructor(rules: Record<string, string> = {}) {
    this._rules = rules;
  }

  add(d: DiagnosticInput, ignored?: Record<string, string>): void {
    const configured = this._rules[d.code];
    if (configured === 'off') return;
    if (ignored && d.code in ignored) return;
    let severity = d.severity ?? CODES[d.code]?.severity ?? 'warning';
    if (configured === 'error' || configured === 'warning' || configured === 'info') severity = configured;
    this._items.push({
      code: d.code,
      severity,
      message: d.message,
      ...(d.hint ? { hint: d.hint } : {}),
      shapes: d.shapes ?? [],
      ...(d.fix ? { fix: d.fix } : {}),
      ...(d.line !== undefined ? { line: d.line } : {}),
      ...(d.file ? { file: d.file } : {}),
    });
  }

  addAll(items: Diagnostic[]): void {
    this._items.push(...items);
  }

  get items(): Diagnostic[] {
    return sortDiagnostics(this._items);
  }

  get hasErrors(): boolean {
    return this._items.some((d) => d.severity === 'error');
  }
}

const ORDER: Record<Severity, number> = { error: 0, warning: 1, info: 2 };

export function sortDiagnostics(items: Diagnostic[]): Diagnostic[] {
  const key = (d: Diagnostic) =>
    `${ORDER[d.severity]}|${d.code}|${d.shapes[0]?.file ?? d.file ?? ''}|${d.shapes[0]?.pageId ?? ''}|${
      d.shapes[0]?.cellId ?? ''
    }|${d.message}`;
  const seen = new Set<string>();
  return [...items]
    .sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0))
    .filter((d) => {
      const k = key(d);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
}

export function describeShape(s: ShapeRef): string {
  return `page "${s.pageName ?? s.pageId}", shape "${s.cellId}"`;
}

export function formatDiagnostic(d: Diagnostic): string {
  const where = d.shapes.length > 0 ? ` (${describeShape(d.shapes[0])})` : d.line !== undefined ? ` (line ${d.line})` : '';
  const hint = d.hint ? `\n            ${d.hint}` : '';
  return `${d.code}  ${d.message}${where}${hint}`;
}

export function countBySeverity(items: Diagnostic[]): Record<Severity, number> {
  const counts: Record<Severity, number> = { error: 0, warning: 0, info: 0 };
  for (const d of items) counts[d.severity]++;
  return counts;
}

/** Text report, grouped by severity. */
export function formatDiagnostics(items: Diagnostic[]): string {
  const sorted = sortDiagnostics(items);
  const lines: string[] = [];
  const titles: Record<Severity, [string, string]> = {
    error: ['error', 'errors'],
    warning: ['warning', 'warnings'],
    info: ['note', 'notes'],
  };
  for (const severity of ['error', 'warning', 'info'] as Severity[]) {
    const group = sorted.filter((d) => d.severity === severity);
    if (group.length === 0) continue;
    lines.push(`  ${group.length} ${titles[severity][group.length === 1 ? 0 : 1]}`);
    for (const d of group) lines.push(`    ${formatDiagnostic(d)}`);
  }
  return lines.join('\n');
}

export function diagnosticsToJson(items: Diagnostic[]): string {
  return JSON.stringify(sortDiagnostics(items), null, 2);
}
