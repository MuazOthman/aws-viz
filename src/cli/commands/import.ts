import * as fs from 'fs';
import * as path from 'path';
import { Diagnostics, formatDiagnostics } from '../../core/diagnostics.js';
import { IMPORT_CODES, importToPages, importTemplate, ImportResult, parseTemplateText, updateDiagram, writeDrawio } from '../../core/import/index.js';
import { importTerraformState } from '../../core/import/terraform-state.js';
import { defaultCatalog } from '../../core/kinds/index.js';
import { LOCK_FILE_NAME, LockFile, parseLock } from '../../core/lock.js';
import { getAt, isPlainObject } from '../../core/util.js';
import { AwsCliError, CommandRunner, DRIFT_POLICY_NOTE, getStackTemplate, IMPORT_POLICY } from '../../node/aws.js';
import { loadConfig, loadPlugins, ProjectError, readForEdit, readProjectFile, resolveInside, toPosix } from '../../node/project.js';
import { Command, CommandContext, EXIT } from '../command.js';

export const DEFAULT_IMPORT_OUTPUT = 'architecture.drawio';

const text = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

function describe(ctx: CommandContext, result: ImportResult, source: string, catalog: ReturnType<typeof defaultCatalog>): void {
  const managed = result.resources.filter((r) => r.managed);
  const generic = result.resources.filter((r) => !r.managed);
  const likely = result.connections.filter((c) => c.confidence === 'likely');
  ctx.out(`Imported from ${source}: ${managed.length} resource${managed.length === 1 ? '' : 's'}, ${result.connections.length} arrow${result.connections.length === 1 ? '' : 's'}${generic.length > 0 ? `, ${generic.length} plain box${generic.length === 1 ? '' : 'es'}` : ''}\n`);
  for (const r of managed) ctx.out(`  + ${r.label}  (${catalog.kind(r.kind)?.title ?? r.kind})${r.folded.length > 0 ? `  with ${r.folded.join(', ')}` : ''}\n`);
  for (const c of result.connections.filter((x) => x.confidence === 'certain')) ctx.out(`  + ${c.from} → ${c.to}${c.label ? `  [${c.label.replace(/\n/g, '; ')}]` : ''}\n`);
  if (generic.length > 0) {
    ctx.out('\nShown as plain boxes, because aws-viz has no shape for them. aws-viz does not manage these:\n');
    for (const r of generic) ctx.out(`  ? ${r.label}  (${r.cfnType ?? 'unknown type'})\n`);
  }
  if (likely.length > 0) {
    ctx.out('\nArrows to confirm. They are drawn dashed, because the evidence for them is weak:\n');
    for (const c of likely) ctx.out(`  ? ${c.from} → ${c.to}  (${c.evidence.map((e) => e.detail).join('; ')})\n`);
  }
  const other = result.notes.filter((n) => n.code !== IMPORT_CODES.generic && n.code !== IMPORT_CODES.likely);
  if (other.length > 0) ctx.out(`\n${formatDiagnostics(other)}\n`);
}

/** The templates of nested stacks that are files of the project: those aws-viz wrote, and those the template names. */
function nestedTemplates(cwd: string, template: unknown, templateFile: string, lock: LockFile | undefined): Record<string, unknown> {
  const resources = getAt(template, ['Resources']);
  const named = (isPlainObject(resources) ? Object.values(resources) : [])
    .map((r) => getAt(r, ['Properties', 'Location']) ?? getAt(r, ['Properties', 'TemplateURL']))
    .filter((x): x is string => typeof x === 'string' && !/^[a-z0-9]+:\/\//i.test(x))
    .map((x) => toPosix(path.join(path.dirname(templateFile), x)));
  const out: Record<string, unknown> = {};
  for (const file of new Set([...Object.keys(lock?.stacks ?? {}), ...named])) {
    const content = readProjectFile(cwd, file);
    const parsed = content === undefined ? undefined : parseTemplateText(content);
    if (parsed && parsed.errors.length === 0) out[file] = parsed.value;
  }
  return out;
}

/** The import command. The command runner can be replaced, so tests never call AWS. */
export function importCommands(deps: { run?: CommandRunner } = {}): Command[] {
  const importCommand: Command = {
    name: 'import',
    summary: 'Draw a diagram from a template or a deployed stack',
    usage: 'aws-viz import [--template <file>] [--stack <name>] [--terraform-state <file> [--env-values]] [--out <file.drawio>] [--update <existing.drawio>] [--json]',
    help:
      'Reads a SAM or CloudFormation template and writes a draw.io diagram of it. Resources aws-viz has no shape\n' +
      'for become plain boxes; arrows with weak evidence are dashed. With --stack, the template is fetched with\n' +
      "your own AWS CLI and profile; aws-viz handles no credentials. 'aws-viz import --print-policy' prints the\n" +
      'read-only IAM policy that needs.',
    flags: {
      template: { type: 'string', value: 'file', doc: 'Template to read. Defaults to the template of the project.' },
      stack: { type: 'string', value: 'name', doc: 'Read the template of a deployed stack, using the AWS CLI.' },
      'terraform-state': { type: 'string', value: 'file', doc: "Read Terraform state instead: terraform.tfstate, or the output of 'terraform show -json'." },
      'env-values': { type: 'boolean', doc: 'With --terraform-state: copy the values of environment variables too, except those that look like a secret. Without it, only their names are listed.' },
      out: { type: 'string', value: 'file', doc: `Diagram to write. Defaults to ${DEFAULT_IMPORT_OUTPUT}.` },
      update: { type: 'string', value: 'file', doc: 'Update this diagram instead: add what is missing, mark what no longer matches, move nothing.' },
      force: { type: 'boolean', doc: 'Replace the --out file if it exists.' },
      json: { type: 'boolean', doc: 'Print machine-readable JSON.' },
      region: { type: 'string', value: 'name', doc: 'AWS region, with --stack.' },
      profile: { type: 'string', value: 'name', doc: 'AWS CLI profile, with --stack.' },
      plugins: { type: 'boolean', doc: 'Load the plugins named in the config. Plugins run code.' },
      'print-policy': { type: 'boolean', doc: 'Print the read-only IAM policy that --stack needs, and stop.' },
    },
    async run(ctx) {
      if (ctx.flags['print-policy']) {
        ctx.out(JSON.stringify(IMPORT_POLICY, null, 2) + '\n');
        ctx.err(`${DRIFT_POLICY_NOTE}\n`);
        return EXIT.ok;
      }
      const loaded = loadConfig(ctx.cwd);
      const plugins = loadPlugins(ctx.cwd, loaded.config.plugins, ctx.flags['plugins'] === true);
      if (plugins.diagnostics.length > 0) ctx.err(`${formatDiagnostics(plugins.diagnostics)}\n`);
      const catalog = defaultCatalog(plugins.plugins);
      const stack = text(ctx.flags['stack']);
      const templateFile = text(ctx.flags['template']) ?? loaded.config.template;
      if (stack !== undefined && text(ctx.flags['template']) !== undefined) {
        ctx.err('Give --template or --stack, not both.\n');
        return EXIT.problems;
      }

      const stateFile = text(ctx.flags['terraform-state']);
      if (stateFile !== undefined && (stack !== undefined || text(ctx.flags['template']) !== undefined || text(ctx.flags['update']) !== undefined)) {
        ctx.err('Give --terraform-state on its own, not with --template, --stack or --update.\n');
        return EXIT.problems;
      }

      if (ctx.flags['env-values'] && stateFile === undefined) {
        ctx.err('--env-values is for --terraform-state. A template keeps its variables, so nothing needs copying.\n');
        return EXIT.problems;
      }

      let template: unknown;
      let source: string;
      let fromState: ImportResult | undefined;
      if (stateFile !== undefined) {
        const content = readProjectFile(ctx.cwd, stateFile);
        if (content === undefined) throw new ProjectError(`'${stateFile}' does not exist in ${ctx.cwd}.`, "In the Terraform folder, run 'terraform show -json > state.json' (or 'terraform state pull > state.json'), and name that file.");
        let state: unknown;
        try {
          state = JSON.parse(content) as unknown;
        } catch (e) {
          ctx.err(`${stateFile} is not JSON: ${(e as Error).message}\n`);
          return EXIT.problems;
        }
        fromState = importTerraformState(state, { catalog, file: stateFile, copyEnvironment: ctx.flags['env-values'] === true });
        source = stateFile;
      } else if (stack !== undefined) {
        try {
          const fetched = await getStackTemplate(stack, { ...(deps.run ? { run: deps.run } : {}), ...(text(ctx.flags['region']) ? { region: text(ctx.flags['region'])! } : {}), ...(text(ctx.flags['profile']) ? { profile: text(ctx.flags['profile'])! } : {}) });
          template = fetched.template;
          source = `stack '${stack}' (${fetched.stage.toLowerCase()} template)`;
        } catch (e) {
          if (!(e instanceof AwsCliError)) throw e;
          ctx.err(`${e.message}\n${e.hint ? `${e.hint}\n` : ''}`);
          return EXIT.problems;
        }
      } else {
        const content = readProjectFile(ctx.cwd, templateFile);
        if (content === undefined) throw new ProjectError(`'${templateFile}' does not exist in ${ctx.cwd}.`, 'Name a template with --template, or a deployed stack with --stack.');
        const parsed = parseTemplateText(content);
        if (parsed.errors.length > 0) {
          ctx.err(`${templateFile} could not be read: ${parsed.errors[0]}\n`);
          return EXIT.problems;
        }
        template = parsed.value;
        source = templateFile;
      }

      const existing = text(ctx.flags['update']);
      if (existing !== undefined) {
        // Pictures are refused by what reads them, with a better message.
        const before = existing.toLowerCase().endsWith('.png') ? readProjectFile(ctx.cwd, existing) : readForEdit(ctx.cwd, existing);
        if (before === undefined) throw new ProjectError(`'${existing}' does not exist in ${ctx.cwd}.`);
        // The lock file knows shapes by the path of the diagram as plan writes it.
        const file = toPosix(path.relative(ctx.cwd, path.resolve(ctx.cwd, existing)));
        const problems = new Diagnostics();
        const lock = parseLock(readProjectFile(ctx.cwd, LOCK_FILE_NAME), problems);
        if (problems.items.length > 0) ctx.err(`${formatDiagnostics(problems.items)}\n`);
        const nested = stack === undefined ? nestedTemplates(ctx.cwd, template, templateFile, lock) : undefined;
        const updated = updateDiagram(before, template, { catalog, file, templateFile: source, ...(lock ? { lock } : {}), ...(nested ? { nested } : {}) });
        if (updated.notes.some((n) => n.severity === 'error')) {
          ctx.err(`${formatDiagnostics(updated.notes.filter((n) => n.severity === 'error'))}\n`);
          return EXIT.problems;
        }
        const target = text(ctx.flags['out']) ?? existing;
        const full = resolveInside(ctx.cwd, target);
        if (target !== existing && fs.existsSync(full) && !ctx.flags['force']) {
          ctx.err(`'${target}' already exists. Pass --force to replace it.\n`);
          return EXIT.problems;
        }
        const changed = updated.drawio !== before;
        if (changed || target !== existing) {
          fs.mkdirSync(path.dirname(full), { recursive: true });
          fs.writeFileSync(full, updated.drawio);
        }
        if (ctx.flags['json']) {
          ctx.out(JSON.stringify({ source, diagram: target, changed, added: updated.added, addedArrows: updated.addedArrows, unmatched: updated.unmatched, notes: updated.notes }, null, 2) + '\n');
          return EXIT.ok;
        }
        ctx.out(`${changed ? 'Updated' : 'Nothing to change in'} ${target} from ${source}. Existing shapes were not moved.\n`);
        for (const id of updated.added) ctx.out(`  + ${id}\n`);
        for (const a of updated.addedArrows) ctx.out(`  + ${a.replace(' -> ', ' → ')}\n`);
        if (updated.unmatched.length > 0) {
          ctx.out('\nNo longer in the template. These shapes were marked with a dashed red outline, not deleted:\n');
          for (const id of updated.unmatched) ctx.out(`  ? ${id}\n`);
        }
        const other = updated.notes.filter((n) => n.code !== IMPORT_CODES.generic && n.code !== IMPORT_CODES.likely);
        if (other.length > 0) ctx.out(`\n${formatDiagnostics(other)}\n`);
        return EXIT.ok;
      }

      const result = fromState ?? importTemplate(template, { catalog, file: source });
      if (result.notes.some((n) => n.severity === 'error')) {
        ctx.err(`${formatDiagnostics(result.notes.filter((n) => n.severity === 'error'))}\n`);
        return EXIT.problems;
      }
      const out = text(ctx.flags['out']) ?? DEFAULT_IMPORT_OUTPUT;
      const full = resolveInside(ctx.cwd, out);
      if (fs.existsSync(full) && !ctx.flags['force']) {
        ctx.err(`'${out}' already exists, and import never replaces a diagram unasked.\nUpdate it in place with --update ${out}, write somewhere else with --out, or pass --force to replace it.\n`);
        return EXIT.problems;
      }
      const drawio = writeDrawio(importToPages(result, catalog));
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, drawio, ctx.flags['force'] ? {} : { flag: 'wx' });
      if (ctx.flags['json']) {
        ctx.out(JSON.stringify({ source, diagram: out, resources: result.resources, connections: result.connections, notes: result.notes }, null, 2) + '\n');
        return EXIT.ok;
      }
      describe(ctx, result, source, catalog);
      ctx.out(`\nWrote ${out}. Open it in draw.io to check it, then run 'aws-viz plan ${out}' to see what aws-viz would generate from it.\n`);
      return EXIT.ok;
    },
  };
  return [importCommand];
}

export const commands: Command[] = importCommands();
