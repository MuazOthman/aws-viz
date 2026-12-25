import * as fs from 'fs';
import * as path from 'path';
import type { Config } from '../core/config';
import { CODES, countBySeverity } from '../core/diagnostics';
import { formatChangeSet } from '../core/format';
import { Catalog, defaultCatalog } from '../core/kinds';
import { Diagnostics } from '../core/diagnostics';
import type { ChangeSet, Diagnostic, ResourceChange } from '../core/model';
import type { Plan } from '../core/plan';
import { checkCapacity, explainArchitecture, formatCapacity, formatFailure, formatWalk, LIMITS, SimulationError, walkEvent, walkFailure, WalkInput } from '../core/simulate';
import { isPlainObject, sha256, stableStringify } from '../core/util';
import { readYaml } from '../core/yaml/cfn';
import { applyPlan } from '../node/apply';
import { CONFIG_FILE_NAME, loadConfig, planProject, ProjectCatalog, ProjectError, readProjectFile, resolveInside } from '../node/project';
import { describeConventions, listServices } from './conventions';

/** An error whose message is meant for the assistant: it becomes a tool result with `isError`. */
export class ToolError extends Error {
  constructor(message: string, readonly hint?: string) {
    super(message);
    this.name = 'ToolError';
  }
}

export interface ToolContext {
  /** The project folder. Every path a tool takes is confined to it. */
  cwd: string;
  /** When true the write tools are not offered and cannot be called. */
  readOnly: boolean;
  catalog: Catalog;
  /** What was loaded when the server started. Plugins are never loaded later, whatever the config says by then. */
  plugins?: ProjectCatalog;
}

export interface ToolResult {
  /** One text block per entry. */
  text: string[];
  isError?: boolean;
}

export interface Tool {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** True for tools that change files. */
  write: boolean;
  run(args: Record<string, unknown>, ctx: ToolContext): ToolResult;
}

const DIAGRAM_PATH = {
  type: 'string',
  description: 'A diagram file, relative to the project folder (for example "app.drawio"). Defaults to the diagrams named in aws-viz.config.json, then to every diagram in the folder. Paths outside the project folder are refused.',
};

const schema = (properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> => ({
  type: 'object',
  properties,
  ...(required.length > 0 ? { required } : {}),
  additionalProperties: false,
});

const json = (value: unknown): string => JSON.stringify(value, null, 2);

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key];
  return typeof v === 'string' && v.trim() !== '' ? v : undefined;
}

/** A project-relative path in POSIX form, checked to be inside the project folder. */
function inside(ctx: ToolContext, relative: string): string {
  const posix = relative.split(path.sep).join('/');
  resolveInside(ctx.cwd, posix);
  return posix;
}

/**
 * What to say about plugins. They were loaded, or not, when the server started. An assistant can edit the
 * config, so a name added since then is reported and not loaded: that takes a restart by a person.
 */
function pluginDiagnostics(ctx: ToolContext): Diagnostic[] {
  if (!ctx.plugins) return [];
  const { names, trusted, diagnostics } = ctx.plugins;
  const now = loadConfig(ctx.cwd).config.plugins;
  const out = new Diagnostics();
  const hint = trusted ? 'Ask the user to restart the aws-viz MCP server.' : 'Plugins run code. The user can turn them on by adding --plugins to the arguments of the aws-viz MCP server.';
  for (const name of now.filter((n) => !names.includes(n))) {
    out.add({ code: 'AVZ412', severity: 'warning', file: CONFIG_FILE_NAME, message: `Plugin '${name}' was not loaded, because ${trusted ? 'it was added to the config after the server started' : 'plugins are off'}.`, hint });
  }
  if (trusted) {
    for (const name of names.filter((n) => !now.includes(n))) {
      out.add({ code: 'AVZ412', severity: 'warning', file: CONFIG_FILE_NAME, message: `Plugin '${name}' is no longer in the config, but is in use until the server restarts.`, hint });
    }
  }
  return [...diagnostics.filter((d) => now.some((n) => d.message.startsWith(`Plugin '${n}' `))).map((d) => (trusted ? d : { ...d, hint })), ...out.items];
}

/** Plans the project with the catalog of the server. Stateful removals are never allowed from here. */
function planOf(ctx: ToolContext, args: Record<string, unknown>, diagramText?: Record<string, string>): Plan {
  const file = optionalString(args, 'path');
  const diagrams = file !== undefined ? [inside(ctx, file)] : diagramText ? Object.keys(diagramText) : undefined;
  return planProject({ root: ctx.cwd, catalog: ctx.catalog, pluginDiagnostics: pluginDiagnostics(ctx), ...(diagrams ? { diagrams } : {}), ...(diagramText ? { diagramText } : {}) });
}

function diagnosticJson(d: Diagnostic): Record<string, unknown> {
  return {
    code: d.code,
    severity: d.severity,
    message: d.message,
    ...(d.hint ? { hint: d.hint } : {}),
    ...(CODES[d.code] ? { meaning: CODES[d.code].meaning } : {}),
    shapes: d.shapes.map((s) => ({ file: s.file, page: s.pageName ?? s.pageId, pageId: s.pageId, cellId: s.cellId })),
    ...(d.fix ? { fix: d.fix } : {}),
    ...(d.file ? { file: d.file } : {}),
    ...(d.line !== undefined ? { line: d.line } : {}),
  };
}

/** The change set without file contents, which can be large; sizes are given instead. */
function changeSetJson(cs: ChangeSet): Record<string, unknown> {
  return {
    ...cs,
    files: cs.files.map(({ before, after, ...f }) => ({ ...f, ...(before !== undefined ? { bytesBefore: before.length } : {}), ...(after !== undefined ? { bytesAfter: after.length } : {}) })),
    diagnostics: cs.diagnostics.map(diagnosticJson),
  };
}

/** Removals and replacements of resources that hold data. The MCP server never applies these. */
export function statefulRemovals(plan: Plan): ResourceChange[] {
  return plan.changeSet.resources.filter((r) => (r.op === 'remove' || r.op === 'replace') && r.stateful && r.dataLoss !== 'none');
}

function refusalForStateful(plan: Plan): string | undefined {
  const removed = statefulRemovals(plan);
  const flagged = plan.changeSet.diagnostics.filter((d) => d.code === 'AVZ403' || d.code === 'AVZ404');
  if (removed.length === 0 && flagged.length === 0) return undefined;
  const names = [...new Set(removed.map((r) => r.logicalId))];
  return (
    `Refused: this plan would remove or replace ${names.length > 0 ? names.map((n) => `'${n}'`).join(', ') : 'a resource'}, which hold${names.length === 1 ? 's' : ''} data. ` +
    'An assistant is never allowed to do that through this server. Tell the user what would be removed and why; if they want it, they must run the command themselves in a terminal: ' +
    `aws-viz generate${names.map((n) => ` --allow-remove ${n}`).join('')}\n` +
    'Otherwise put the shape back in the diagram (with the same name) and plan again.'
  );
}

/** Loads a part of aws-viz that may be missing from a build, with a clear error instead of a crash. */
function optionalModule<T>(what: string, load: () => unknown, check: (m: Record<string, unknown>) => boolean): T {
  let mod: unknown;
  try {
    mod = load();
  } catch {
    throw new ToolError(`${what} is not available in this build of aws-viz.`);
  }
  if (!isPlainObject(mod) && typeof mod !== 'object') throw new ToolError(`${what} is not available in this build of aws-viz.`);
  if (!check(mod as Record<string, unknown>)) throw new ToolError(`${what} is not available in this build of aws-viz.`);
  return mod as T;
}

interface ReviewModule {
  review(input: { model: Plan['model']; config: Config; catalog: Catalog; template?: Record<string, unknown>; currentTemplate?: unknown }): Diagnostic[];
  formatReview?(findings: Diagnostic[], catalog?: Catalog): string;
}
interface CostModule {
  estimateCost(model: Plan['model'], options: { catalog: Catalog; region?: string }): unknown;
  formatCost?(estimate: unknown): string;
}
interface ImportModule {
  importToDrawio(templateText: string, options: { catalog: Catalog; file?: string }): unknown;
}

/* eslint-disable @typescript-eslint/no-require-imports */
const loadReview = (): ReviewModule => optionalModule<ReviewModule>('The review', () => require('../core/review'), (m) => typeof m['review'] === 'function');
const loadCost = (): CostModule => optionalModule<CostModule>('The cost estimate', () => require('../core/cost'), (m) => typeof m['estimateCost'] === 'function');
const loadImport = (): ImportModule => optionalModule<ImportModule>('Importing a template', () => require('../core/import'), (m) => typeof m['importToDrawio'] === 'function');
/* eslint-enable @typescript-eslint/no-require-imports */

const SIMULATION_NOTE = "It models AWS's documented behaviour from the diagram; it does not run the user's code and reads nothing from their AWS account. Say so when you report the result.";

function limitsSummary(): string {
  const l = LIMITS;
  return `Lambda ${l.lambdaAccountConcurrency.value.toLocaleString('en-US')} concurrent executions, API Gateway ${l.apiGatewayAccountRps.value.toLocaleString('en-US')} requests/second, SQS FIFO ${l.sqsFifoPerAction.value} calls/second, and region-dependent SNS and EventBridge limits`;
}

/** Builds the tools. Descriptions take their lists from the catalog, so they follow it. */
export function createTools(catalog: Catalog = defaultCatalog()): Tool[] {
  const kindTitles = catalog.kinds.map((k) => k.title).join(', ');
  const kindIds = catalog.kinds.map((k) => k.kind);

  const read: Tool[] = [
    {
      name: 'describe_conventions',
      title: 'How to draw for aws-viz',
      write: false,
      description: `Returns the drawing rules aws-viz applies, generated from its catalog: the exact draw.io style string of every supported shape (${kindTitles}), the arrow direction rule, every allowed arrow with its options, the label grammar, the properties of each shape, and a complete small example. Read this before drawing or editing a diagram.`,
      inputSchema: schema({}),
      run: (_args, ctx) => ({ text: [describeConventions(ctx.catalog)] }),
    },
    {
      name: 'list_services',
      title: 'Supported services and connections',
      write: false,
      description: 'Returns the catalog as JSON: every kind of shape with its draw.io styles, settings (type, range, default, example) and whether it holds data, and every allowed connection with its verbs, options and what it creates. Use it to look up the exact name and allowed values of a setting or option.',
      inputSchema: schema({ kind: { type: 'string', enum: kindIds, description: 'Return only this kind and the connections that touch it.' } }),
      run: (args, ctx) => ({ text: [json(listServices(ctx.catalog, optionalString(args, 'kind')))] }),
    },
    {
      name: 'validate_diagram',
      title: 'Check a diagram',
      write: false,
      description:
        'Checks a draw.io diagram and returns JSON: whether it is valid, the resources it defines, and every diagnostic with its code (AVZnnn), severity, message, hint, the shapes it is about (file, page, cell ID) and, where there is one, a ready-made fix. Give `diagram` to check XML text you have just written (nothing is saved), or `path` to check a file in the project, or neither to check the project\'s diagrams. With both, the text is checked as if it were saved at that path. Changes nothing. A diagram is ready when `valid` is true; warnings should still be read to the user.',
      inputSchema: schema({
        diagram: { type: 'string', description: 'The full text of a .drawio file (an <mxfile> document).' },
        path: DIAGRAM_PATH,
      }),
      run(args, ctx) {
        const text = optionalString(args, 'diagram');
        const p = text !== undefined ? planOf(ctx, args, { [inside(ctx, optionalString(args, 'path') ?? 'diagram.drawio')]: text }) : planOf(ctx, args);
        // Problems of the project files (conflicts, the lock file) belong to `plan`, not to the diagram.
        const items = p.changeSet.diagnostics.filter((d) => !d.code.startsWith('AVZ4') || d.code === 'AVZ411' || d.code === 'AVZ412');
        const counts = countBySeverity(items);
        return {
          text: [
            json({
              valid: counts.error === 0,
              counts,
              diagrams: p.changeSet.summary.diagrams,
              resources: p.model.resources.map((r) => ({ name: r.label, logicalId: r.logicalId, kind: r.kind })),
              connections: p.model.connections.length,
              diagnostics: items.map(diagnosticJson),
              notUsed: p.model.unused.map((u) => ({ what: u.what, ...(u.detail ? { detail: u.detail } : {}), page: u.shape.pageName ?? u.shape.pageId, cellId: u.shape.cellId })),
              next: counts.error > 0 ? 'Fix every error in the diagram, then validate again.' : 'No errors. Call plan to see what would change, and show it to the user.',
            }),
          ],
        };
      },
    },
    {
      name: 'plan',
      title: 'Show what would change',
      write: false,
      description:
        'Plans the project from its diagrams and returns, without writing anything: the plan as text (resources added, changed and removed, permissions, files), then JSON with the change set (file contents left out), whether it is `blocked`, and its `inputHash`. Show the plan text to the user. `generate` needs that `inputHash` as `confirm_hash` to apply exactly this plan.',
      inputSchema: schema({ path: DIAGRAM_PATH }),
      run(args, ctx) {
        const p = planOf(ctx, args);
        const refusal = refusalForStateful(p);
        const text = formatChangeSet(p.changeSet, p.model, { verbose: true });
        return {
          text: [
            `${text}\ninputHash: ${p.changeSet.inputHash}\n${refusal ? `\n${refusal}\n` : p.blocked ? '\nThis plan is blocked by the errors or conflicts above, so it cannot be applied.\n' : ''}`,
            json({ inputHash: p.changeSet.inputHash, blocked: p.blocked || refusal !== undefined, pendingFiles: p.changeSet.files.length, changeSet: changeSetJson(p.changeSet) }),
          ],
        };
      },
    },
    {
      name: 'review',
      title: 'Review the architecture',
      write: false,
      description: 'Runs the aws-viz review rules (security, reliability, cost, clarity) over the project and returns the findings as text and as JSON diagnostics with codes, the shapes concerned and hints. Changes nothing.',
      inputSchema: schema({ path: DIAGRAM_PATH }),
      run(args, ctx) {
        const mod = loadReview();
        const p = planOf(ctx, args);
        const config = loadConfig(ctx.cwd).config;
        const onDisk = readProjectFile(ctx.cwd, config.template);
        let currentTemplate: unknown;
        try {
          currentTemplate = onDisk !== undefined ? readYaml(onDisk).value : undefined;
        } catch {
          currentTemplate = undefined;
        }
        const findings = mod.review({ model: p.model, config, catalog: ctx.catalog, template: p.template, ...(currentTemplate !== undefined ? { currentTemplate } : {}) });
        const text = typeof mod.formatReview === 'function' ? mod.formatReview(findings, ctx.catalog) : `${findings.length} finding${findings.length === 1 ? '' : 's'}.`;
        return { text: [text, json({ counts: countBySeverity(findings), findings: findings.map(diagnosticJson) })] };
      },
    },
    {
      name: 'estimate_cost',
      title: 'Estimate the monthly cost',
      write: false,
      description: 'Estimates the monthly AWS cost of the architecture from the diagram and the expected usage written on its shapes (cost.* properties), using the price data that ships with aws-viz. Returns text and JSON. An estimate, not a quote: read its assumptions and exclusions to the user. Changes nothing.',
      inputSchema: schema({ path: DIAGRAM_PATH, region: { type: 'string', description: 'AWS region whose prices to use, for example "eu-west-1". Defaults to us-east-1.' } }),
      run(args, ctx) {
        const mod = loadCost();
        const p = planOf(ctx, args);
        const region = optionalString(args, 'region');
        const estimate = mod.estimateCost(p.model, { catalog: ctx.catalog, ...(region ? { region } : {}) });
        return { text: [...(typeof mod.formatCost === 'function' ? [mod.formatCost(estimate)] : []), json(estimate)] };
      },
    },
    {
      name: 'explain_architecture',
      title: 'Describe the architecture in plain language',
      write: false,
      description: 'Returns a plain-language description built directly from the diagram: the components by kind, where events enter, what triggers what (one sentence per arrow, with filters), and the permissions each arrow gives. Deterministic: the same diagram always gives the same text, and no AI is involved in the tool. It describes the wiring, not what the code in each function does.',
      inputSchema: schema({ path: DIAGRAM_PATH }),
      run: (args, ctx) => ({ text: [explainArchitecture(planOf(ctx, args).model, ctx.catalog)] }),
    },
    {
      name: 'simulate_event',
      title: 'Follow one event through the diagram',
      write: false,
      description: `Starts at one resource and follows the arrows: which triggers fire, which filters match (EventBridge patterns, SNS filter policies, S3 prefix and suffix, HTTP and WebSocket routes), how each hop is delivered and retried, and where cycles are. A function is a black box, assumed to perform each outgoing arrow once unless \`assume\` says otherwise. ${SIMULATION_NOTE}`,
      inputSchema: schema(
        {
          start: { type: 'string', description: 'Name or logical ID of the resource where the event enters.' },
          event: { type: 'object', description: 'The event. Endpoint: {method, path, body} or {routeKey}. Bus: {source, "detail-type", detail}. Topic: {message, attributes}. Bucket: {key, eventName}. Queue: {body}.', additionalProperties: true },
          assume: { type: 'object', description: 'What a function does, by logical ID: { "PlaceOrder": { "emits": [{ "to": "Orders Bus", "event": {...} }] } } or { "Ship": { "fails": true } }.', additionalProperties: true },
          path: DIAGRAM_PATH,
        },
        ['start'],
      ),
      run(args, ctx) {
        const input: WalkInput = { start: String(args['start']) };
        if (isPlainObject(args['event'])) input.event = args['event'];
        if (isPlainObject(args['assume'])) input.assume = args['assume'] as WalkInput['assume'];
        const walk = walkEvent(planOf(ctx, args).model, ctx.catalog, input);
        return { text: [formatWalk(walk, ctx.catalog), json(walk)] };
      },
    },
    {
      name: 'simulate_failure',
      title: 'Break one component and see what happens',
      write: false,
      description: `Breaks one component (a function that always throws; a table, queue, topic, bus or bucket that is unavailable) and reports, for every path that leads to it, what is retried, what is kept (dead-letter queues, retention) and what is lost, citing the rule applied and marking each number as a documented default or as read from the diagram. ${SIMULATION_NOTE}`,
      inputSchema: schema({ break: { type: 'string', description: 'Name or logical ID of the component that fails.' }, path: DIAGRAM_PATH }, ['break']),
      run(args, ctx) {
        const report = walkFailure(planOf(ctx, args).model, ctx.catalog, { break: String(args['break']) });
        return { text: [formatFailure(report, ctx.catalog), json(report)] };
      },
    },
    {
      name: 'simulate_capacity',
      title: 'Check request rates against documented limits',
      write: false,
      description: `Carries request rates along the arrows and reports which documented AWS limit is reached first (${limitsSummary()}). Limits are documented defaults that can be raised, some differ by region, and none is read from the user's account. ${SIMULATION_NOTE}`,
      inputSchema: schema(
        { rates: { type: 'object', description: 'Resource name or logical ID → rate, for example { "POST /orders": "500/second" }. Periods: second, minute, hour, day, month.', additionalProperties: { type: 'string' } }, path: DIAGRAM_PATH },
        ['rates'],
      ),
      run(args, ctx) {
        const rates: Record<string, string> = {};
        for (const [k, v] of Object.entries(isPlainObject(args['rates']) ? args['rates'] : {})) rates[k] = String(v);
        const report = checkCapacity(planOf(ctx, args).model, ctx.catalog, { rates });
        return { text: [formatCapacity(report, ctx.catalog), json(report)] };
      },
    },
  ];

  const write: Tool[] = [
    {
      name: 'generate',
      title: 'Write the planned changes',
      write: true,
      description:
        'Writes the files of a plan (template.yaml, handlers, lock file). Two steps, so that nothing is applied that nobody saw. First call it without `confirm_hash`: it only plans, and returns the plan and its `inputHash`. Show that plan to the user and ask them to approve it. Then call it again with `confirm_hash` set to that `inputHash`: it plans again, refuses if anything changed since ("files changed since the plan"), and otherwise writes. It never removes or replaces a resource that holds data (tables, buckets, queues): such a plan is refused and the user must run the aws-viz command line themselves.',
      inputSchema: schema({
        path: DIAGRAM_PATH,
        confirm_hash: { type: 'string', description: 'The inputHash of the plan the user approved. Leave out to get the plan without writing.' },
      }),
      run(args, ctx) {
        const p = planOf(ctx, args);
        const hash = p.changeSet.inputHash;
        const planText = formatChangeSet(p.changeSet, p.model, { verbose: true });
        const refusal = refusalForStateful(p);
        if (refusal) return { text: [`${planText}\n${refusal}`], isError: true };
        if (p.blocked) return { text: [`${planText}\nNothing was written: the plan has errors or conflicts. Fix the diagram (see validate_diagram), or ask the user to resolve the conflicts on the command line.`], isError: true };
        const pending = p.changeSet.files.length;
        const confirm = optionalString(args, 'confirm_hash');
        if (pending === 0) return { text: [`${planText}\nEverything is up to date. Nothing to write.`] };
        if (confirm === undefined) {
          return {
            text: [
              `${planText}\ninputHash: ${hash}\n\nNothing was written. Show this plan to the user. When they approve it, call generate again with confirm_hash set to the inputHash above.`,
              json({ written: false, inputHash: hash, pendingFiles: pending, files: p.changeSet.files.map((f) => ({ path: f.path, op: f.op, owner: f.owner })) }),
            ],
          };
        }
        if (confirm !== hash) {
          return {
            text: [`${planText}\ninputHash: ${hash}\n\nRefused: files changed since the plan (confirm_hash does not match). Nothing was written. This is the current plan; show it to the user again and use its inputHash only once they approve.`],
            isError: true,
          };
        }
        const result = applyPlan(ctx.cwd, p);
        return {
          text: [
            `Wrote ${result.written.length} file${result.written.length === 1 ? '' : 's'}${result.deleted.length > 0 ? ` and deleted ${result.deleted.length}` : ''}.\n${result.written.map((f) => `  ${f}`).join('\n')}\n`,
            json({ written: true, inputHash: hash, files: result.written, deleted: result.deleted }),
          ],
        };
      },
    },
    {
      name: 'import_template',
      title: 'Draw a diagram from an existing template',
      write: true,
      description:
        'Reads a SAM or CloudFormation template in the project and writes a new .drawio diagram of it. It only ever creates that one new file and never overwrites anything. Two steps, like generate: call it without `confirm_hash` to see what would be written and get a `confirmHash`; show that to the user; call it again with `confirm_hash` to write. Refused if the template changed in between or the output file exists.',
      inputSchema: schema(
        {
          output: { type: 'string', description: 'Name of the new diagram, relative to the project folder. Must end in .drawio and must not exist.' },
          template_path: { type: 'string', description: 'The template to read, relative to the project folder. Defaults to the template named in the config (template.yaml).' },
          confirm_hash: { type: 'string', description: 'The confirmHash returned by the first call, once the user has approved.' },
        },
        ['output'],
      ),
      run(args, ctx) {
        const mod = loadImport();
        const config = loadConfig(ctx.cwd).config;
        const templatePath = inside(ctx, optionalString(args, 'template_path') ?? config.template);
        const output = inside(ctx, String(args['output']));
        if (!output.toLowerCase().endsWith('.drawio')) throw new ToolError(`The output '${output}' must end in .drawio.`);
        if (readProjectFile(ctx.cwd, output) !== undefined) throw new ToolError(`'${output}' already exists. import_template never overwrites a file; choose another name.`);
        // Anything at that path (a folder, a broken link) also counts as existing.
        if (fs.existsSync(resolveInside(ctx.cwd, output))) throw new ToolError(`'${output}' already exists. import_template never overwrites; choose another name.`);
        const template = readProjectFile(ctx.cwd, templatePath);
        if (template === undefined) throw new ToolError(`The template '${templatePath}' does not exist in the project folder.`);
        const imported = mod.importToDrawio(template, { catalog: ctx.catalog, file: templatePath });
        const drawio = typeof imported === 'string' ? imported : isPlainObject(imported) && typeof imported['drawio'] === 'string' ? imported['drawio'] : undefined;
        if (drawio === undefined) throw new ToolError('Importing a template is not available in this build of aws-viz.');
        const result = isPlainObject(imported) && isPlainObject(imported['result']) ? imported['result'] : {};
        const notes = (Array.isArray(result['notes']) ? result['notes'] : []) as Diagnostic[];
        const summary = {
          template: templatePath,
          output,
          bytes: drawio.length,
          resources: Array.isArray(result['resources']) ? result['resources'].length : undefined,
          connections: Array.isArray(result['connections']) ? result['connections'].length : undefined,
          notes: notes.filter((n) => isPlainObject(n) && Array.isArray(n.shapes)).map(diagnosticJson),
        };
        if (notes.some((n) => n?.severity === 'error')) return { text: [`Nothing was written: the template could not be imported.\n${json(summary)}`], isError: true };
        const confirmHash = sha256(stableStringify({ template: sha256(template), output, drawio: sha256(drawio) }));
        const confirm = optionalString(args, 'confirm_hash');
        if (confirm === undefined) {
          return { text: [`This would create '${output}' (${drawio.length} characters) from '${templatePath}'. Nothing was written.\nShow this to the user. When they approve, call import_template again with the same arguments and confirm_hash set to the confirmHash below.`, json({ written: false, confirmHash, ...summary })] };
        }
        if (confirm !== confirmHash) {
          return { text: [`Refused: files changed since the plan (confirm_hash does not match). Nothing was written.\n${json({ written: false, confirmHash, ...summary })}`], isError: true };
        }
        // Written by the same safe writer as every other file: it checks again that the template is unchanged and the output is still absent.
        const pseudo = { blocked: false, inputs: { [templatePath]: sha256(template), [output]: null }, writes: { [output]: drawio }, deletes: [] } as unknown as Plan;
        const applied = applyPlan(ctx.cwd, pseudo);
        return { text: [`Wrote ${applied.written.join(', ')}. Validate it with validate_diagram; shapes the importer was unsure about are listed in the notes.`, json({ written: true, confirmHash, ...summary })] };
      },
    },
  ];
  return [...read, ...write];
}

/** Checks arguments against a tool's schema: required keys, no unknown keys, and the basic type of each value. */
export function checkArguments(tool: Tool, args: Record<string, unknown>): string | undefined {
  const properties = (tool.inputSchema['properties'] ?? {}) as Record<string, { type?: string | string[]; enum?: unknown[] }>;
  const required = (tool.inputSchema['required'] ?? []) as string[];
  for (const key of required) if (args[key] === undefined || args[key] === null) return `'${key}' is required.`;
  for (const [key, value] of Object.entries(args)) {
    const spec = properties[key];
    if (!spec) return `'${key}' is not an argument of ${tool.name}. Arguments: ${Object.keys(properties).join(', ') || 'none'}.`;
    if (value === undefined || value === null) continue;
    const types = Array.isArray(spec.type) ? spec.type : spec.type ? [spec.type] : [];
    const actual = Array.isArray(value) ? 'array' : isPlainObject(value) ? 'object' : typeof value;
    if (types.length > 0 && !types.includes(actual) && !(actual === 'number' && types.includes('integer') && Number.isInteger(value))) return `'${key}' must be ${types.join(' or ')}, not ${actual}.`;
    if (spec.enum && !spec.enum.includes(value)) return `'${key}' must be one of: ${spec.enum.join(', ')}.`;
  }
  return undefined;
}

/** Runs a tool and turns every expected failure into a result the assistant can act on. */
export function runTool(tool: Tool, args: Record<string, unknown>, ctx: ToolContext): ToolResult {
  const problem = checkArguments(tool, args);
  if (problem) return { text: [`Invalid arguments: ${problem}`], isError: true };
  try {
    return tool.run(args, ctx);
  } catch (e) {
    if (e instanceof ToolError || e instanceof ProjectError || e instanceof SimulationError) {
      return { text: [`${e.message}${e.hint ? `\n${e.hint}` : ''}`], isError: true };
    }
    return { text: [`aws-viz failed unexpectedly while running ${tool.name}: ${e instanceof Error ? e.message : String(e)}`], isError: true };
  }
}
