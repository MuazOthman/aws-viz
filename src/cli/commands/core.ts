import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { upgradeConfig } from '../../core/config.js';
import { applyDiagramEdits } from '../../core/diagram-edit.js';
import { diagnosticsToJson, formatDiagnostics } from '../../core/diagnostics.js';
import { diffModels, formatModelDiff } from '../../core/diff.js';
import { formatChangeSet, summariseDiagnostics } from '../../core/format.js';
import { defaultCatalog } from '../../core/kinds/index.js';
import { LOCK_FILE_NAME } from '../../core/lock.js';
import { toLogicalId } from '../../core/names.js';
import type { Plan } from '../../core/plan.js';
import { applyPlan } from '../../node/apply.js';
import { projectAtCommit } from '../../node/base.js';
import { CONFIG_FILE_NAME, findDiagrams, loadConfig, planProject, ProjectOptions, readProjectFile } from '../../node/project.js';
import { Command, CommandContext, EXIT, FlagSpec, list } from '../command.js';
import { getPattern, listPatterns } from '../../core/patterns/index.js';
import { STARTER_DIAGRAM } from '../starter.js';

const PLAN_FLAGS: Record<string, FlagSpec> = {
  'allow-remove': { type: 'string', multiple: true, value: 'name', doc: 'Allow a stateful resource to be removed or replaced. Repeat for more.' },
  'accept-diagram': { type: 'string', multiple: true, value: 'path', doc: "Where you and the diagram changed the same value, take the diagram's. Also confirms that hand edits are left behind when the target changes. '*' for all." },
  'keep-mine': { type: 'string', multiple: true, value: 'path', doc: "Where you and the diagram changed the same value, keep yours. '*' for all. A path you name is kept even if only the diagram changed it." },
  prune: { type: 'string', multiple: true, value: 'logical-id', doc: 'Delete a resource that is in the template but not in the diagram.' },
  strict: { type: 'boolean', doc: 'Treat warnings as errors.' },
  plugins: { type: 'boolean', doc: 'Load the plugins named in the config. Plugins run code.' },
  json: { type: 'boolean', doc: 'Print machine-readable JSON.' },
  verbose: { type: 'boolean', short: 'v', doc: 'List every file, and every shape that was not used.' },
};

export function projectOptions(ctx: CommandContext): ProjectOptions {
  const o: ProjectOptions = { root: ctx.cwd };
  if (ctx.args.length > 0) o.diagrams = ctx.args;
  if (ctx.flags['allow-remove']) o.allowRemove = list(ctx.flags['allow-remove']);
  if (ctx.flags['accept-diagram']) o.acceptDiagram = list(ctx.flags['accept-diagram']);
  if (ctx.flags['keep-mine']) o.keepMine = list(ctx.flags['keep-mine']);
  if (ctx.flags['prune']) o.prune = list(ctx.flags['prune']);
  if (ctx.flags['strict']) o.strict = true;
  if (ctx.flags['plugins']) o.plugins = true;
  return o;
}

export function exitCodeFor(p: Plan): number {
  if (p.changeSet.diagnostics.some((d) => d.severity === 'error' && d.code !== 'AVZ402')) return EXIT.problems;
  if (p.changeSet.conflicts.length > 0) return EXIT.conflicts;
  return EXIT.ok;
}

function printPlan(ctx: CommandContext, p: Plan): void {
  if (ctx.flags['json']) ctx.out(JSON.stringify(p.changeSet, null, 2) + '\n');
  else ctx.out(formatChangeSet(p.changeSet, p.model, { verbose: ctx.flags['verbose'] === true }));
}

const validate: Command = {
  name: 'validate',
  summary: 'Check the diagram only',
  usage: 'aws-viz validate [diagram...] [--strict] [--verbose] [--json]',
  flags: { strict: PLAN_FLAGS['strict'], verbose: PLAN_FLAGS['verbose'], json: PLAN_FLAGS['json'], plugins: PLAN_FLAGS['plugins'] },
  run(ctx) {
    const p = planProject(projectOptions(ctx));
    const items = p.changeSet.diagnostics.filter((d) => !d.code.startsWith('AVZ4') || d.code === 'AVZ411' || d.code === 'AVZ412');
    if (ctx.flags['json']) ctx.out(diagnosticsToJson(items) + '\n');
    else {
      ctx.out(`${p.changeSet.summary.diagrams.join(', ')}: ${p.model.resources.length} resources, ${p.model.connections.length} connections\n`);
      if (items.length > 0) ctx.out(formatDiagnostics(items) + '\n');
      else ctx.out('  No problems found.\n');
      if (ctx.flags['verbose']) {
        ctx.out(`  ${p.model.stats.shapes} shapes and ${p.model.stats.arrows} arrows read; ${p.model.unused.length} not used\n`);
        for (const u of p.model.unused) ctx.out(`    ${u.what}${u.detail ? `: ${u.detail}` : ''} (page "${u.shape.pageName ?? u.shape.pageId}", shape "${u.shape.cellId}")\n`);
      }
    }
    return items.some((d) => d.severity === 'error') ? EXIT.problems : EXIT.ok;
  },
};

const plan: Command = {
  name: 'plan',
  summary: 'Show what would change',
  usage: 'aws-viz plan [diagram...] [--json]',
  flags: PLAN_FLAGS,
  run(ctx) {
    const p = planProject(projectOptions(ctx));
    printPlan(ctx, p);
    return exitCodeFor(p);
  },
};

const generate: Command = {
  name: 'generate',
  summary: 'Plan, ask, then write',
  usage: 'aws-viz generate [diagram...] [--yes] [--check]',
  flags: {
    ...PLAN_FLAGS,
    yes: { type: 'boolean', short: 'y', doc: 'Write without asking.' },
    check: { type: 'boolean', doc: 'Change nothing, and fail if files are out of date. For CI.' },
  },
  async run(ctx) {
    const p = planProject(projectOptions(ctx));
    const code = exitCodeFor(p);
    const pending = p.changeSet.files.length;
    if (ctx.flags['check']) {
      if (pending > 0 || code !== EXIT.ok) printPlan(ctx, p);
      if (code !== EXIT.ok) return code;
      if (pending > 0) {
        ctx.err(`${pending} file${pending === 1 ? ' is' : 's are'} out of date. Run 'aws-viz generate' and commit the result.\n`);
        return EXIT.pending;
      }
      ctx.out('Everything is up to date.\n');
      return EXIT.ok;
    }
    printPlan(ctx, p);
    if (code !== EXIT.ok) {
      ctx.err(`Nothing was written: ${code === EXIT.conflicts ? 'resolve the conflicts above' : summariseDiagnostics(p.changeSet)}.\n`);
      return code;
    }
    if (pending === 0) {
      ctx.out('Everything is up to date.\n');
      return EXIT.ok;
    }
    if (!ctx.flags['yes']) {
      if (!ctx.interactive) {
        ctx.err('Nothing was written: pass --yes to write without being asked.\n');
        return EXIT.pending;
      }
      if (!(await ctx.confirm(`Write ${pending} file${pending === 1 ? '' : 's'}?`))) {
        ctx.out('Nothing was written.\n');
        return EXIT.pending;
      }
    }
    const result = applyPlan(ctx.cwd, p);
    ctx.out(`Wrote ${result.written.length} file${result.written.length === 1 ? '' : 's'}${result.deleted.length ? `, deleted ${result.deleted.length}` : ''}.\n`);
    return EXIT.ok;
  },
};

const init: Command = {
  name: 'init',
  summary: 'Create a config, a starter diagram and project files',
  usage: 'aws-viz init [--pattern <name>] [--language typescript|python] [--yes]',
  flags: {
    pattern: { type: 'string', value: 'name', doc: "Start from a ready-made architecture instead of the starter diagram. 'aws-viz patterns' lists them." },
    language: { type: 'string', value: 'name', doc: 'typescript (default) or python. For a language from a plugin, set handlers.language in the config.' },
    yes: { type: 'boolean', short: 'y', doc: 'Write without asking.' },
  },
  async run(ctx) {
    const language = String(ctx.flags['language'] ?? 'typescript');
    const languages = defaultCatalog().languages.map((l) => l.name);
    if (!languages.includes(language)) {
      ctx.err(`'${language}' is not a language aws-viz has built in. It has ${languages.join(' and ')}. For a language from a plugin, run init without --language, then set handlers.language and plugins in ${CONFIG_FILE_NAME}.\n`);
      return EXIT.problems;
    }
    const created: string[] = [];
    const existing = findDiagrams(ctx.cwd);
    const diagram = existing[0] ?? 'architecture.drawio';
    const files: Record<string, string> = {};
    let starter = STARTER_DIAGRAM;
    if (ctx.flags['pattern'] !== undefined) {
      const pattern = getPattern(String(ctx.flags['pattern']));
      if (!pattern) {
        ctx.err(`'${String(ctx.flags['pattern'])}' is not a pattern. The patterns are: ${listPatterns().map((p) => p.name).join(', ')}.\n`);
        return EXIT.problems;
      }
      if (existing.length > 0) {
        ctx.err(`This folder already has a diagram (${existing[0]}), so the pattern was not used. To look at it: aws-viz patterns ${pattern.name}\n`);
        return EXIT.problems;
      }
      starter = pattern.diagram;
    }
    if (existing.length === 0) files[diagram] = starter;
    if (!fs.existsSync(path.join(ctx.cwd, CONFIG_FILE_NAME))) {
      files[CONFIG_FILE_NAME] =
        JSON.stringify(
          { $schema: 'https://unpkg.com/@muazothman/aws-viz/schema/config.v1.json', version: 1, diagrams: [diagram], target: 'sam', handlers: { language, directory: 'src/handlers' } },
          null,
          2,
        ) + '\n';
    }
    if (Object.keys(files).length > 0 && !ctx.flags['yes'] && ctx.interactive) {
      if (!(await ctx.confirm(`Create ${Object.keys(files).join(' and ')} in ${ctx.cwd}?`))) {
        ctx.out('Nothing was written.\n');
        return EXIT.pending;
      }
    }
    // Existing files are never replaced.
    for (const [name, content] of Object.entries(files)) {
      fs.writeFileSync(path.join(ctx.cwd, name), content, { flag: 'wx' });
      created.push(name);
    }
    if (created.length > 0) ctx.out(`Created ${created.join(', ')}.\n`);
    const p = planProject({ root: ctx.cwd });
    ctx.out(formatChangeSet(p.changeSet, p.model));
    if (exitCodeFor(p) !== EXIT.ok) return exitCodeFor(p);
    if (p.changeSet.files.length > 0) {
      if (!ctx.flags['yes'] && ctx.interactive && !(await ctx.confirm(`Write ${p.changeSet.files.length} project files?`))) return EXIT.pending;
      applyPlan(ctx.cwd, p);
      ctx.out(`Wrote ${p.changeSet.files.length} files.\n`);
    }
    ctx.out(`\nNext:\n  1. Open ${diagram} in draw.io and draw your system.\n  2. aws-viz plan        to see what would change\n  3. aws-viz generate    to write it\n`);
    return EXIT.ok;
  },
};

function writeLockOnly(ctx: CommandContext, what: string): number {
  const p = planProject({ ...projectOptions(ctx), adoptOnly: true });
  const errors = p.changeSet.diagnostics.filter((d) => d.severity === 'error' && !['AVZ403', 'AVZ404', 'AVZ405'].includes(d.code));
  if (errors.length > 0) {
    ctx.err(formatDiagnostics(errors) + '\n');
    return EXIT.problems;
  }
  fs.writeFileSync(path.join(ctx.cwd, LOCK_FILE_NAME), p.writes[LOCK_FILE_NAME] ?? readProjectFile(ctx.cwd, LOCK_FILE_NAME) ?? '');
  const notes = p.changeSet.diagnostics.filter((d) => ['AVZ406', 'AVZ410', 'AVZ427'].includes(d.code));
  // Shapes that create no resource of their own, such as a route, are not in the template by name.
  const recorded = [...Object.values(p.lock.resources).map((r) => r.generated), ...Object.values(p.lock.stacks ?? {})];
  const drawn = p.model.resources.filter((r) => !p.catalog.kind(r.kind)?.virtual && r.settings['external'] === undefined);
  const pending = drawn.filter((r) => !recorded.some((values) => `/Resources/${r.logicalId}/Type` in values));
  ctx.out(`${what} ${LOCK_FILE_NAME}: ${drawn.length - pending.length} of the ${drawn.length} resources in the diagram ${drawn.length - pending.length === 1 ? 'is' : 'are'} in the template. Nothing else was changed.\n`);
  if (pending.length > 0) ctx.out(`Not in the template yet: ${pending.map((r) => r.logicalId).join(', ')}.\n`);
  if (notes.length > 0) ctx.out(formatDiagnostics(notes) + '\n');
  ctx.out("Run 'aws-viz plan' to see what aws-viz would now correct.\n");
  return EXIT.ok;
}

const adopt: Command = {
  name: 'adopt',
  summary: 'Create a lock file for a project made with 0.0.x',
  usage: 'aws-viz adopt [diagram...]',
  flags: { plugins: PLAN_FLAGS['plugins'] },
  run(ctx) {
    if (fs.existsSync(path.join(ctx.cwd, LOCK_FILE_NAME))) {
      ctx.err(`${LOCK_FILE_NAME} already exists, so this project is already adopted. To rebuild it, run 'aws-viz lock --repair'.\n`);
      return EXIT.problems;
    }
    return writeLockOnly(ctx, 'Created');
  },
};

const lock: Command = {
  name: 'lock',
  summary: 'Rebuild the lock file after a bad merge',
  usage: 'aws-viz lock --repair',
  flags: { repair: { type: 'boolean', doc: 'Rebuild the lock file from the diagram and the template.' }, plugins: PLAN_FLAGS['plugins'] },
  run(ctx) {
    if (!ctx.flags['repair']) {
      ctx.err("Nothing to do. Use 'aws-viz lock --repair' to rebuild the lock file.\n");
      return EXIT.problems;
    }
    return writeLockOnly(ctx, 'Rebuilt');
  },
};

const config: Command = {
  name: 'config',
  summary: 'Upgrade the config file to the current format',
  usage: 'aws-viz config upgrade',
  flags: {},
  run(ctx) {
    if (ctx.args[0] !== 'upgrade') {
      ctx.err("Use 'aws-viz config upgrade'.\n");
      return EXIT.problems;
    }
    const loaded = loadConfig(ctx.cwd);
    if (!loaded.exists || loaded.raw === undefined) {
      ctx.err(`${CONFIG_FILE_NAME} was not found or is not valid JSON.\n`);
      return EXIT.problems;
    }
    const upgraded = upgradeConfig(loaded.raw as Record<string, unknown>);
    if (upgraded === loaded.raw) {
      ctx.out(`${CONFIG_FILE_NAME} is already in the current format.\n`);
      return EXIT.ok;
    }
    fs.writeFileSync(path.join(ctx.cwd, CONFIG_FILE_NAME), JSON.stringify(upgraded, null, 2) + '\n');
    ctx.out(`Rewrote ${CONFIG_FILE_NAME} in the current format.\n`);
    return EXIT.ok;
  },
};

const rename: Command = {
  name: 'rename',
  summary: 'Rename a resource fully, including its deployed name',
  usage: 'aws-viz rename <old> <new> [--yes]',
  flags: { yes: { type: 'boolean', short: 'y', doc: 'Write without asking.' } },
  help: 'Renaming a shape in draw.io only changes its label. This command also changes the name in the template, which makes CloudFormation create a new resource and delete the old one.',
  async run(ctx) {
    const [oldName, newName] = ctx.args;
    if (!oldName || !newName) {
      ctx.err('Usage: aws-viz rename <old> <new>\n');
      return EXIT.problems;
    }
    const newId = toLogicalId(newName);
    if (newId === '') {
      ctx.err(`'${newName}' has no letters or digits.\n`);
      return EXIT.problems;
    }
    const before = planProject({ root: ctx.cwd });
    const target = before.model.resources.find((r) => r.logicalId === oldName || r.label.toLowerCase() === oldName.toLowerCase());
    if (!target) {
      ctx.err(`No resource called '${oldName}' is in the diagram.\n`);
      return EXIT.problems;
    }
    if (before.model.resources.some((r) => r.logicalId === newId)) {
      ctx.err(`'${newId}' is already used by another resource.\n`);
      return EXIT.problems;
    }
    const kind = defaultCatalog().kind(target.kind);
    // Work on copies of the diagrams, so that nothing changes unless the plan is accepted.
    const diagramText: Record<string, string> = {};
    for (const file of [...new Set(target.shapes.map((s) => s.file))]) {
      const text = readProjectFile(ctx.cwd, file);
      if (text === undefined) continue;
      const edits = target.shapes.filter((s) => s.file === file).flatMap((shape) => [
        { op: 'setLabel' as const, shape, value: newName },
        { op: 'setProperty' as const, shape, key: 'logicalId', value: newId },
      ]);
      diagramText[file] = applyDiagramEdits(text, edits, file);
    }
    const preview = planProject({ root: ctx.cwd, diagramText, allowRemove: [target.logicalId] });
    ctx.out(`Renaming '${target.label}' (${target.logicalId}) to '${newName}' (${newId}).\n`);
    if (kind?.stateful) ctx.out(`This is a ${kind.title}: CloudFormation will create an empty '${newId}' and stop managing '${target.logicalId}'. Move the data yourself.\n`);
    ctx.out(formatChangeSet(preview.changeSet, preview.model));
    if (exitCodeFor(preview) !== EXIT.ok) return exitCodeFor(preview);
    if (!ctx.flags['yes']) {
      if (!ctx.interactive) {
        ctx.err('Nothing was written: pass --yes to rename without being asked.\n');
        return EXIT.pending;
      }
      if (!(await ctx.confirm('Rename it?'))) return EXIT.pending;
    }
    for (const [file, text] of Object.entries(diagramText)) fs.writeFileSync(path.join(ctx.cwd, file), text);
    // Your handler moves with the function.
    const handlers = loadConfig(ctx.cwd).config.handlers.directory;
    const oldDir = path.join(ctx.cwd, handlers, target.logicalId);
    const newDir = path.join(ctx.cwd, handlers, newId);
    if (target.kind === 'aws.lambda.function' && fs.existsSync(oldDir) && !fs.existsSync(newDir)) {
      fs.renameSync(oldDir, newDir);
      for (const name of fs.readdirSync(newDir)) {
        const moved = name.replace(new RegExp(`^${target.logicalId}(\\.|$)`), `${newId}$1`);
        const full = path.join(newDir, moved);
        if (moved !== name) fs.renameSync(path.join(newDir, name), full);
        if (fs.statSync(full).isFile() && /\.(ts|py|json)$/.test(moved)) {
          const text = fs.readFileSync(full, 'utf-8');
          const updated = text.split(`generated/${target.logicalId}'`).join(`generated/${newId}'`).split(`./${target.logicalId}'`).join(`./${newId}'`).split(`events/${target.logicalId}.json`).join(`events/${newId}.json`);
          if (updated !== text) fs.writeFileSync(full, updated);
        }
      }
      const oldEvent = path.join(ctx.cwd, 'events', `${target.logicalId}.json`);
      if (fs.existsSync(oldEvent)) fs.renameSync(oldEvent, path.join(ctx.cwd, 'events', `${newId}.json`));
    }
    const after = planProject({ root: ctx.cwd, allowRemove: [target.logicalId] });
    if (after.blocked) {
      ctx.err(formatDiagnostics(after.changeSet.diagnostics.filter((d) => d.severity === 'error')) + '\n');
      return exitCodeFor(after);
    }
    applyPlan(ctx.cwd, after);
    ctx.out(`Renamed. Wrote ${after.changeSet.files.length} files.\n`);
    return EXIT.ok;
  },
};

function git(cwd: string, args: string[]): { ok: boolean; out: string } {
  const r = spawnSync('git', args, { cwd, encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024 });
  return { ok: r.status === 0, out: r.status === 0 ? r.stdout : r.stderr };
}

const diff: Command = {
  name: 'diff',
  summary: 'Compare the diagram with an earlier commit',
  usage: 'aws-viz diff <git-ref> [diagram...] [--json]',
  flags: { json: PLAN_FLAGS['json'] },
  run(ctx) {
    const ref = ctx.args[0];
    if (!ref) {
      ctx.err('Usage: aws-viz diff <git-ref> [diagram...]\n');
      return EXIT.problems;
    }
    const after = planProject({ root: ctx.cwd, ...(ctx.args.length > 1 ? { diagrams: ctx.args.slice(1) } : {}) });
    const prefix = git(ctx.cwd, ['rev-parse', '--show-prefix']);
    if (!prefix.ok) {
      ctx.err('This folder is not in a Git repository.\n');
      return EXIT.problems;
    }
    const before = planProject({ root: ctx.cwd, ...projectAtCommit(ctx.cwd, ref, after.changeSet.summary.diagrams, ctx.args.length > 1), catalog: after.catalog });
    const d = diffModels(before.model, after.model, { before: before.deployed, after: after.deployed, catalog: after.catalog });
    if (ctx.flags['json']) ctx.out(JSON.stringify(d, null, 2) + '\n');
    else ctx.out(`${after.changeSet.summary.diagrams.join(', ')} compared with ${ref}\n\n` + formatModelDiff(d, before.model, after.model, after.catalog));
    return EXIT.ok;
  },
};

const watch: Command = {
  name: 'watch',
  summary: 'Validate and plan on each save',
  usage: 'aws-viz watch [diagram...] [--write]',
  flags: { write: { type: 'boolean', doc: 'Also write the files. Never removes resources.' }, once: { type: 'boolean', doc: 'Run one cycle and exit (for tests).' }, plugins: PLAN_FLAGS['plugins'] },
  async run(ctx) {
    const cycle = () => {
      try {
        const p = planProject({ ...projectOptions(ctx), noRemove: ctx.flags['write'] === true });
        ctx.out(`\n[${p.changeSet.summary.diagrams.join(', ')}]\n` + formatChangeSet(p.changeSet, p.model));
        if (ctx.flags['write'] && !p.blocked && p.changeSet.files.length > 0) {
          applyPlan(ctx.cwd, p);
          ctx.out(`Wrote ${p.changeSet.files.length} files.\n`);
        }
        return p.changeSet.summary.diagrams;
      } catch (e) {
        ctx.err(`${(e as Error).message}\n`);
        return [];
      }
    };
    const diagrams = cycle();
    if (ctx.flags['once']) return EXIT.ok;
    ctx.out('\nWatching for changes. Press Ctrl+C to stop.\n');
    let timer: NodeJS.Timeout | undefined;
    const names = new Set([...diagrams, ...ctx.args, CONFIG_FILE_NAME].map((d) => path.basename(d)));
    fs.watch(ctx.cwd, (_event, filename) => {
      if (!filename || !(names.has(filename.toString()) || /\.(drawio|dio)(\.svg|\.png)?$/.test(filename.toString()))) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(cycle, 200);
    });
    return new Promise<number>(() => undefined);
  },
};

const STATEFUL_CFN = new Set(['AWS::DynamoDB::Table', 'AWS::S3::Bucket', 'AWS::SQS::Queue', 'AWS::RDS::DBCluster', 'AWS::RDS::DBInstance', 'AWS::Kinesis::Stream', 'AWS::Cognito::UserPool', 'AWS::SecretsManager::Secret', 'AWS::Events::EventBus']);

const deploy: Command = {
  name: 'deploy',
  summary: 'Check files are current, then build and deploy with SAM',
  usage: 'aws-viz deploy [--stack-name name] [--yes] [-- <extra sam deploy arguments>]',
  flags: {
    'stack-name': { type: 'string', value: 'name', doc: 'CloudFormation stack name. Defaults to samconfig.toml.' },
    yes: { type: 'boolean', short: 'y', doc: 'Deploy without asking, unless stateful resources would be replaced or deleted.' },
    'allow-data-loss': { type: 'boolean', doc: 'With --yes, also proceed when stateful resources would be replaced or deleted.' },
  },
  help: 'aws-viz never holds credentials: this runs your own SAM CLI and AWS CLI with your profile.',
  async run(ctx) {
    const wanted = loadConfig(ctx.cwd).config.target;
    if (wanted !== 'sam') {
      const command = defaultCatalog().target(wanted)?.deploy;
      ctx.err(`This project has "target": "${wanted}", and 'aws-viz deploy' runs SAM only.${command ? ` Deploy it with: ${command}` : ' Deploy it with the tools of that framework.'}\n`);
      return EXIT.problems;
    }
    const p = planProject({ root: ctx.cwd });
    if (exitCodeFor(p) !== EXIT.ok || p.changeSet.files.length > 0) {
      ctx.out(formatChangeSet(p.changeSet, p.model));
      ctx.err("The generated files are out of date. Run 'aws-viz generate' first.\n");
      return exitCodeFor(p) !== EXIT.ok ? exitCodeFor(p) : EXIT.pending;
    }
    const run = (cmd: string, args: string[], capture = false) => {
      ctx.out(`$ ${cmd} ${args.join(' ')}\n`);
      return spawnSync(cmd, args, { cwd: ctx.cwd, stdio: capture ? ['inherit', 'pipe', 'inherit'] : 'inherit', encoding: 'utf-8', env: ctx.env, shell: process.platform === 'win32' });
    };
    const template = loadConfig(ctx.cwd).config.template;
    const build = run('sam', ['build', '--template', template]);
    if (build.error) {
      ctx.err('The SAM CLI was not found. Install it from https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/install-sam-cli.html\n');
      return EXIT.problems;
    }
    if (build.status !== 0) return EXIT.problems;
    const stack = typeof ctx.flags['stack-name'] === 'string' ? ['--stack-name', ctx.flags['stack-name']] : [];
    const extra = ctx.args;
    // First create the change set without executing it, so it can be shown.
    const staged = run('sam', ['deploy', '--no-execute-changeset', '--no-fail-on-empty-changeset', ...stack, ...extra], true);
    ctx.out(staged.stdout ?? '');
    if (staged.status !== 0) return EXIT.problems;
    const arn = /arn:[a-z-]+:cloudformation:[^\s"']+:changeSet\/[^\s"']+/.exec(staged.stdout ?? '')?.[0];
    if (!arn) {
      ctx.out('No changes to deploy.\n');
      return EXIT.ok;
    }
    const described = run('aws', ['cloudformation', 'describe-change-set', '--change-set-name', arn, '--output', 'json'], true);
    let risky: string[] = [];
    if (described.status === 0) {
      try {
        const changes = (JSON.parse(described.stdout) as { Changes?: Array<{ ResourceChange?: { Action?: string; Replacement?: string; LogicalResourceId?: string; ResourceType?: string } }> }).Changes ?? [];
        risky = changes
          .map((c) => c.ResourceChange ?? {})
          .filter((c) => STATEFUL_CFN.has(c.ResourceType ?? '') && (c.Action === 'Remove' || c.Replacement === 'True'))
          .map((c) => `${c.Action === 'Remove' ? 'DELETE' : 'REPLACE'} ${c.LogicalResourceId} (${c.ResourceType})`);
      } catch {
        risky = [];
      }
    } else ctx.err('The change set could not be read with the AWS CLI, so stateful changes could not be checked.\n');
    if (risky.length > 0) {
      ctx.out(`\nThis deployment would affect data:\n${risky.map((r) => `  ! ${r}`).join('\n')}\n`);
      if (!(ctx.flags['yes'] && ctx.flags['allow-data-loss']) && !(ctx.interactive && (await ctx.confirm('Deploy anyway?')))) {
        ctx.err('Not deployed. The change set was left in place for you to inspect or delete.\n');
        return EXIT.pending;
      }
    } else if (!ctx.flags['yes'] && !(ctx.interactive && (await ctx.confirm('Deploy this change set?')))) {
      ctx.err('Not deployed. Pass --yes to deploy without being asked.\n');
      return EXIT.pending;
    }
    const executed = run('aws', ['cloudformation', 'execute-change-set', '--change-set-name', arn]);
    if (executed.status !== 0) return EXIT.problems;
    const stackName = /stack\/([^/]+)\//.exec(arn)?.[1] ?? '';
    const waited = run('aws', ['cloudformation', 'wait', 'stack-update-complete', '--stack-name', stackName]);
    if (waited.status !== 0) run('aws', ['cloudformation', 'wait', 'stack-create-complete', '--stack-name', stackName]);
    ctx.out('Deployed.\n');
    return EXIT.ok;
  },
};

export const coreCommands: Command[] = [init, adopt, validate, plan, generate, watch, diff, rename, deploy, lock, config];
