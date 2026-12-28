import { Diagnostic, Severity, ShapeRef } from './model.js';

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
  AVZ210: { severity: 'warning', meaning: 'Runtime is out of support, or will be soon' },
  AVZ211: { severity: 'error', meaning: 'Two shapes ask for the same logical ID' },
  AVZ212: { severity: 'error', meaning: 'Unknown kind in aws-viz.kind' },
  AVZ213: { severity: 'error', meaning: 'This cannot be split across stacks' },
  AVZ214: { severity: 'error', meaning: 'This setting cannot differ by environment' },
  AVZ215: { severity: 'error', meaning: 'Resource must be inside a VPC, with what connects to it' },
  AVZ220: { severity: 'warning', meaning: 'Shapes that were one resource before are now two, because their names differ' },
  AVZ221: { severity: 'warning', meaning: 'Shapes with the same name are different resources, because of their logicalId' },
  AVZ222: { severity: 'warning', meaning: 'Box would be replaced, with everything in it' },
  AVZ223: { severity: 'error', meaning: 'Logical ID belongs to a deployed resource of another type' },
  AVZ224: { severity: 'warning', meaning: 'Boxes with one name are different resources, because they were generated under different names' },
  AVZ230: { severity: 'error', meaning: 'A diagram of this project was left out of the run, so what it added would be removed' },
  AVZ231: { severity: 'warning', meaning: 'An existing event bus is used by the name on its shape' },
  AVZ232: { severity: 'warning', meaning: 'A function keeps the code location of an older project, which does not fit its language' },
  AVZ233: { severity: 'warning', meaning: 'A function on arm64 gets no Lambda Insights layer, because its version is not in the config' },
  AVZ234: { severity: 'warning', meaning: 'Settings for an environment name a resource that is not in the diagram' },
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
  AVZ350: { severity: 'error', meaning: 'A shape needs an arrow it does not have, or has too many of one sort' },
  AVZ351: { severity: 'error', meaning: 'Arrows would create a circular dependency' },
  AVZ352: { severity: 'error', meaning: 'A resource that already exists cannot be configured from the diagram' },
  AVZ353: { severity: 'warning', meaning: 'A policy on a resource that already exists must be added by hand' },
  AVZ354: { severity: 'warning', meaning: 'Workflow has no tasks, so a placeholder definition is generated' },
  AVZ360: { severity: 'warning', meaning: 'Load balancer has no certificate, so traffic is not encrypted' },
  AVZ361: { severity: 'warning', meaning: 'Container image cannot be pulled from inside a VPC without a NAT gateway' },
  AVZ362: { severity: 'error', meaning: 'Notifications of one bucket overlap' },
  AVZ363: { severity: 'warning', meaning: 'Something in a VPC cannot reach a service it uses without a NAT gateway' },
  AVZ364: { severity: 'error', meaning: 'Lambda refuses this batch size or window for a queue' },
  AVZ365: { severity: 'warning', meaning: 'A prefix is plain text, but looks as if it stands for a value' },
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
  AVZ413: { severity: 'warning', meaning: 'Part of the diagram is not supported by the chosen target' },
  AVZ420: { severity: 'info', meaning: 'Something you edited in the template is kept, although the diagram no longer asks for it' },
  AVZ421: { severity: 'warning', meaning: 'Something you edited in the template is removed with the arrow or setting it belongs to' },
  AVZ422: { severity: 'error', meaning: 'A file is not UTF-8 text, so it cannot be edited without damaging it' },
  AVZ423: { severity: 'error', meaning: 'A file of the project exists but could not be read' },
  AVZ424: { severity: 'error', meaning: 'A folder or something else is in the place of a file to write' },
  AVZ425: { severity: 'error', meaning: 'Something in the template that the diagram does not have would be left behind by a change of target' },
  AVZ426: { severity: 'error', meaning: 'A hand edit refers to something that is not in the template its resource moves to' },
  AVZ427: { severity: 'error', meaning: 'A shape may be a resource that is in the template under another name' },
  AVZ428: { severity: 'warning', meaning: 'package.json could not be read, so nothing was added to it' },
  AVZ429: { severity: 'error', meaning: 'A resource to be pruned is still used' },
  AVZ433: { severity: 'error', meaning: 'Two generated files have names that differ only in upper and lower case' },
  AVZ434: { severity: 'warning', meaning: 'SAM template is left over from before the target changed' },
  AVZ445: { severity: 'error', meaning: 'SAM template is from before another target was used' },
  AVZ501: { severity: 'warning', meaning: 'Permission uses a wildcard' },
  AVZ502: { severity: 'warning', meaning: 'Bucket is public' },
  AVZ503: { severity: 'info', meaning: "API route has no authoriser and isn't marked public" },
  AVZ504: { severity: 'warning', meaning: 'CORS allows every origin' },
  AVZ505: { severity: 'warning', meaning: "Data store isn't encrypted with a key you control" },
  AVZ506: { severity: 'warning', meaning: 'Function reads a secret from a plain variable' },
  AVZ507: { severity: 'error', meaning: 'Database reachable from the internet' },
  AVZ508: { severity: 'warning', meaning: "Invoke permission isn't limited to its source" },
  AVZ509: { severity: 'warning', meaning: 'Old TLS version is allowed' },
  AVZ510: { severity: 'warning', meaning: 'A hand edit gives a function more access than its arrows allow' },
  AVZ511: { severity: 'warning', meaning: 'Runtime in the template is out of support, or will be soon' },
  AVZ512: { severity: 'warning', meaning: 'Asynchronous path has no dead-letter queue' },
  AVZ513: { severity: 'warning', meaning: 'Queue visibility timeout leaves no room for retries' },
  AVZ514: { severity: 'warning', meaning: 'API waits for a function longer than API Gateway allows' },
  AVZ515: { severity: 'warning', meaning: 'Functions call each other in a chain or a loop' },
  AVZ516: { severity: 'warning', meaning: 'Event loop: a function can trigger itself through other services' },
  AVZ517: { severity: 'warning', meaning: 'Stream consumer has no failure destination' },
  AVZ518: { severity: 'info', meaning: "Batch consumer doesn't report partial failures" },
  AVZ519: { severity: 'warning', meaning: 'Table has no point-in-time recovery' },
  AVZ520: { severity: 'info', meaning: 'Stateful resource has no deletion protection' },
  AVZ521: { severity: 'warning', meaning: 'FIFO topic or queue is connected to a standard one' },
  AVZ525: { severity: 'warning', meaning: 'The template gives access that no shape shows' },
  AVZ531: { severity: 'info', meaning: 'Logs are kept forever' },
  AVZ532: { severity: 'info', meaning: 'Function could use arm64' },
  AVZ533: { severity: 'info', meaning: 'NAT gateway is used where endpoints would do' },
  AVZ534: { severity: 'warning', meaning: 'Bucket has versioning but no lifecycle rule' },
  AVZ535: { severity: 'warning', meaning: 'Provisioned capacity without scaling' },
  AVZ541: { severity: 'warning', meaning: "Resource isn't connected to anything" },
  AVZ542: { severity: 'warning', meaning: 'Nothing consumes this queue, topic or bus' },
  AVZ543: { severity: 'warning', meaning: 'Function has no trigger' },
  AVZ544: { severity: 'info', meaning: 'Function has too many responsibilities' },
  AVZ601: { severity: 'info', meaning: 'Imported resource has no service definition, so it is a plain box' },
  AVZ602: { severity: 'warning', meaning: 'Arrow is a guess and needs confirming' },
  AVZ603: { severity: 'warning', meaning: 'Something in the template could not be expressed in the diagram' },
  AVZ604: { severity: 'error', meaning: 'Template could not be imported' },
  AVZ605: { severity: 'info', meaning: 'Part of the template is shown in the diagram and left as it is' },
  AVZ606: { severity: 'warning', meaning: 'Arrow or shape stands for something that is not in the template' },
  AVZ607: { severity: 'info', meaning: 'Value of an adopted template is kept, because the diagram has no setting for it' },
  AVZ608: { severity: 'error', meaning: 'Function is not a SAM function, so aws-viz cannot take it over' },
  AVZ609: { severity: 'warning', meaning: 'Function of an adopted template would run other code than it does now' },
  AVZ610: { severity: 'error', meaning: 'Two arrows stand for the same event of the template' },
  AVZ621: { severity: 'error', meaning: 'Schema file does not exist' },
  AVZ622: { severity: 'error', meaning: 'Schema file cannot be used' },
  AVZ623: { severity: 'info', meaning: 'Parts of a schema are not checked by the generated validator' },
  AVZ624: { severity: 'warning', meaning: 'Part of a schema is typed as unknown' },
  AVZ625: { severity: 'info', meaning: 'Two schemas have the same name, so one was renamed' },
  AVZ626: { severity: 'warning', meaning: 'openapi.yaml exists and was not written by aws-viz' },
  AVZ701: { severity: 'warning', meaning: 'Usage value for the cost estimate could not be read' },
  AVZ702: { severity: 'warning', meaning: 'Usage name is not known for this kind' },
  AVZ703: { severity: 'warning', meaning: 'A plugin could not work out a cost' },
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
    const configured = Object.hasOwn(this._rules, d.code) ? this._rules[d.code] : undefined;
    if (configured === 'off') return;
    // Own properties only, so that nothing but a shape can silence a rule.
    if (ignored && Object.hasOwn(ignored, d.code)) return;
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

  /** Takes back what later knowledge shows to be wrong. */
  drop(wrong: (d: Diagnostic) => boolean): void {
    for (let i = this._items.length - 1; i >= 0; i--) if (wrong(this._items[i])) this._items.splice(i, 1);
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

/** For `--strict`: every warning becomes an error. */
export function warningsAsErrors(items: Diagnostic[]): Diagnostic[] {
  return items.map((d) => (d.severity === 'warning' ? { ...d, severity: 'error' as const } : d));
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
