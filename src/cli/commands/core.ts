import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { upgradeConfig } from '../../core/config.js';
import { applyDiagramEdits } from '../../core/diagram-edit.js';
import { diagnosticsToJson, formatDiagnostics } from '../../core/diagnostics.js';
import { diffModels, formatModelDiff } from '../../core/diff.js';
import { formatChangeSet, summariseDiagnostics } from '../../core/format.js';
import { defaultCatalog } from '../../core/kinds/index.js';
import { ENDPOINT, FUNCTION } from '../../core/kinds/aws/helpers.js';
import { LOCK_FILE_NAME } from '../../core/lock.js';
import type { Resource } from '../../core/model.js';
import { toLogicalId } from '../../core/names.js';
import type { Plan } from '../../core/plan.js';
import { applyPlan } from '../../node/apply.js';
import { projectAtCommit } from '../../node/base.js';
import { CONFIG_FILE_NAME, findDiagrams, loadCatalog, loadConfig, planProject, ProjectOptions, readDiagram, readProjectFile, resolveInside, toPosix, writeDiagram } from '../../node/project.js';
import { Command, CommandContext, EXIT, FlagSpec, list } from '../command.js';
import { getPattern, listPatterns } from '../../core/patterns/index.js';
import { STARTER_DIAGRAM } from '../starter.js';
import { watchFiles } from '../watch.js';
import { deploy } from './deploy.js';
import { exitCodeFor, pluginsHint } from './shared.js';

export { exitCodeFor };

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
    const items = p.changeSet.diagnostics.filter((d) => !(d.code.startsWith('AVZ4') || d.code === 'AVZ230') || d.code === 'AVZ411' || d.code === 'AVZ412');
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
    // With --json, standard output holds the plan and nothing else.
    const say = (text: string) => (ctx.flags['json'] ? ctx.err(text) : ctx.out(text));
    if (ctx.flags['check']) {
      if (pending > 0 || code !== EXIT.ok || ctx.flags['json']) printPlan(ctx, p);
      if (code !== EXIT.ok) return code;
      if (pending > 0) {
        ctx.err(`${pending} file${pending === 1 ? ' is' : 's are'} out of date. Run 'aws-viz generate' and commit the result.\n`);
        return EXIT.pending;
      }
      say('Everything is up to date.\n');
      return EXIT.ok;
    }
    printPlan(ctx, p);
    if (code !== EXIT.ok) {
      ctx.err(`Nothing was written: ${code === EXIT.conflicts ? 'resolve the conflicts above' : summariseDiagnostics(p.changeSet)}.\n`);
      return code;
    }
    if (pending === 0) {
      say('Everything is up to date.\n');
      return EXIT.ok;
    }
    if (!ctx.flags['yes']) {
      if (!ctx.interactive) {
        ctx.err('Nothing was written: pass --yes to write without being asked.\n');
        return EXIT.pending;
      }
      if (!(await ctx.confirm(`Write ${pending} file${pending === 1 ? '' : 's'}?`))) {
        say('Nothing was written.\n');
        return EXIT.pending;
      }
    }
    const result = applyPlan(ctx.cwd, p);
    say(`Wrote ${result.written.length} file${result.written.length === 1 ? '' : 's'}${result.deleted.length ? `, deleted ${result.deleted.length}` : ''}.\n`);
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
    const hasConfig = fs.existsSync(path.join(ctx.cwd, CONFIG_FILE_NAME));
    const found = findDiagrams(ctx.cwd);
    // An existing config says which diagrams belong to the project; they can be in other folders.
    const configured = loadConfig(ctx.cwd).config.diagrams.filter((d) => readProjectFile(ctx.cwd, d) !== undefined);
    const existing = configured.length > 0 ? configured : found;
    const diagrams = existing.length > 0 ? existing : ['architecture.drawio'];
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
    if (existing.length === 0) files[diagrams[0]] = starter;
    if (!hasConfig) {
      files[CONFIG_FILE_NAME] =
        JSON.stringify(
          { $schema: 'https://unpkg.com/@muazothman/aws-viz/schema/config.v1.json', version: 1, diagrams, target: 'sam', handlers: { language, directory: 'src/handlers' } },
          null,
          2,
        ) + '\n';
    }
    const skipped = found.filter((d) => !diagrams.includes(d));
    if (hasConfig && configured.length > 0 && skipped.length > 0) ctx.out(`Not used, because "diagrams" in ${CONFIG_FILE_NAME} does not list ${skipped.length === 1 ? 'it' : 'them'}: ${skipped.join(', ')}.\n`);

    // Plan with the new files as if they were there, so that nothing is written if a diagram has a problem.
    const p = planProject({ root: ctx.cwd, diagramText: files, read: (f) => files[f] ?? readProjectFile(ctx.cwd, f) });
    ctx.out(formatChangeSet(p.changeSet, p.model));
    const names = Object.keys(files);
    const pending = p.changeSet.files.length;
    if (exitCodeFor(p) !== EXIT.ok) {
      ctx.err(`Nothing was written.\n${pluginsHint(ctx, p)}`);
      return exitCodeFor(p);
    }
    if (names.length + pending > 0 && !ctx.flags['yes']) {
      if (!ctx.interactive) {
        ctx.err('Nothing was written: pass --yes to write without being asked.\n');
        return EXIT.pending;
      }
      const what = [names.length > 0 ? `Create ${names.join(' and ')}` : '', pending > 0 ? `write ${pending} project file${pending === 1 ? '' : 's'}` : ''].filter(Boolean).join(' and ');
      if (!(await ctx.confirm(`${what[0].toUpperCase()}${what.slice(1)} in ${ctx.cwd}?`))) {
        ctx.out('Nothing was written.\n');
        return EXIT.pending;
      }
    }
    // Existing files are never replaced.
    for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(ctx.cwd, name), content, { flag: 'wx' });
    if (names.length > 0) ctx.out(`Created ${names.join(', ')}.\n`);
    if (pending > 0) {
      applyPlan(ctx.cwd, p);
      ctx.out(`Wrote ${pending} files.\n`);
    }
    ctx.out(`\nNext:\n  1. Open ${diagrams.join(' or ')} in draw.io and draw your system.\n  2. npx @muazothman/aws-viz plan        to see what would change\n  3. npx @muazothman/aws-viz generate    to write it\n`);
    return EXIT.ok;
  },
};

/** Whether the routes of an HTTP endpoint are in the template: it is an event of each function its arrows lead to. Undefined if it has none. */
function hasRoute(p: Plan, r: Resource, recorded: Array<Record<string, unknown>>): boolean | undefined {
  const functions = p.model.connections.filter((c) => c.from === r.id).flatMap((c) => p.model.resources.filter((x) => x.id === c.to && x.kind === FUNCTION).map((fn) => ({ fn, event: c.eventName ?? `${r.logicalId}Api` })));
  if (functions.length === 0) return undefined;
  return functions.every(({ fn, event }) => recorded.some((values) => Object.keys(values).some((k) => k.startsWith(`/Resources/${fn.logicalId}/Properties/Events/${event}/`))));
}

function writeLockOnly(ctx: CommandContext, what: string, repair = false): number {
  const p = planProject({ ...projectOptions(ctx), adoptOnly: true, repair });
  const errors = p.changeSet.diagnostics.filter((d) => d.severity === 'error' && !['AVZ403', 'AVZ404', 'AVZ405'].includes(d.code));
  if (errors.length > 0) {
    ctx.err(formatDiagnostics(errors) + '\n');
    return EXIT.problems;
  }
  fs.writeFileSync(path.join(ctx.cwd, LOCK_FILE_NAME), p.writes[LOCK_FILE_NAME] ?? readProjectFile(ctx.cwd, LOCK_FILE_NAME) ?? '');
  const notes = p.changeSet.diagnostics.filter((d) => ['AVZ406', 'AVZ410', 'AVZ427'].includes(d.code));
  // Shapes that create no resource of their own, such as a route, are not in the template by name.
  const recorded = [...Object.values(p.lock.resources).map((r) => r.generated), ...Object.values(p.lock.stacks ?? {})];
  const isRoute = (r: Resource) => r.kind === ENDPOINT && r.settings['apiType'] === 'http';
  const drawn = p.model.resources.filter((r) => !p.catalog.kind(r.kind)?.virtual && r.settings['external'] === undefined && r.existing === undefined && !(isRoute(r) && hasRoute(p, r, recorded) === undefined));
  const pending = drawn.filter((r) => (isRoute(r) ? !hasRoute(p, r, recorded) : !recorded.some((values) => `/Resources/${r.logicalId}/Type` in values) && !Object.hasOwn(p.lock.kept ?? {}, `/Resources/${r.logicalId}/Type`)));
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
    return writeLockOnly(ctx, 'Rebuilt', true);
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
  flags: { yes: { type: 'boolean', short: 'y', doc: 'Write without asking.' }, plugins: PLAN_FLAGS['plugins'] },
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
    const { catalog, diagnostics: pluginDiagnostics } = loadCatalog(ctx.cwd, ctx.flags['plugins'] === true);
    const planWith = (more: Partial<ProjectOptions> = {}) => planProject({ root: ctx.cwd, catalog, pluginDiagnostics, ...more });
    const before = planWith();
    const target = before.model.resources.find((r) => r.logicalId === oldName || r.label.toLowerCase() === oldName.toLowerCase());
    if (!target) {
      ctx.err(`No resource called '${oldName}' is in the diagram.\n`);
      return EXIT.problems;
    }
    if (target.existing !== undefined) {
      ctx.err(`'${target.label}' only shows ${target.existing}, which aws-viz leaves as it is. Rename it in the template, and set the property logicalId on the shape.\n`);
      return EXIT.problems;
    }
    if (before.model.resources.some((r) => r.logicalId === newId)) {
      ctx.err(`'${newId}' is already used by another resource.\n`);
      return EXIT.problems;
    }
    // Without its plugins, a project that needs them would be written differently, and the files of the plugin deleted.
    const hint = pluginsHint(ctx, before);
    if (hint !== '' && before.changeSet.files.length > 0) {
      ctx.err(`Nothing was renamed: the generated files don't match the diagram. ${hint}Otherwise run 'aws-viz generate' first.\n`);
      return EXIT.problems;
    }
    // Your handler moves with the function.
    const move = target.kind === 'aws.lambda.function' ? handlerMove(ctx.cwd, loadConfig(ctx.cwd).config.handlers.directory, target.logicalId, newId) : undefined;
    if (move && move.inTheWay.length > 0) {
      ctx.err(`Nothing was renamed: ${move.inTheWay.join(' and ')} already exist${move.inTheWay.length === 1 ? 's' : ''}, so '${newId}' would use that code instead of yours. Move or delete ${move.inTheWay.length === 1 ? 'it' : 'them'} first, or choose another name.\n`);
      return EXIT.problems;
    }
    // Work on copies of the diagrams, so that nothing changes unless the plan is accepted.
    const preparePlan = () => {
      const diagramText: Record<string, string> = {};
      for (const file of [...new Set(target.shapes.map((s) => s.file))]) {
        const edits = target.shapes.filter((s) => s.file === file).flatMap((shape) => [
          { op: 'setLabel' as const, shape, value: newName },
          { op: 'setProperty' as const, shape, key: 'logicalId', value: newId },
        ]);
        diagramText[file] = applyDiagramEdits(readDiagram(resolveInside(ctx.cwd, file)), edits, file);
      }
      return { diagramText, plan: planWith({ diagramText, allowRemove: [target.logicalId] }) };
    };
    const preview = preparePlan();
    ctx.out(`Renaming '${target.label}' (${target.logicalId}) to '${newName}' (${newId}).\n`);
    const kind = catalog.kind(target.kind);
    if (kind?.stateful) ctx.out(`This is a ${kind.title}: CloudFormation will create an empty '${newId}' and stop managing '${target.logicalId}'. Move the data yourself.\n`);
    ctx.out(formatChangeSet(preview.plan.changeSet, preview.plan.model));
    if (exitCodeFor(preview.plan) !== EXIT.ok) return exitCodeFor(preview.plan);
    if (!ctx.flags['yes']) {
      if (!ctx.interactive) {
        ctx.err('Nothing was written: pass --yes to rename without being asked.\n');
        return EXIT.pending;
      }
      if (!(await ctx.confirm('Rename it?'))) {
        ctx.out('Nothing was written.\n');
        return EXIT.pending;
      }
      // The question can stay open for long. What was shown must still be what is written.
      let now: ReturnType<typeof preparePlan> | undefined;
      try {
        now = preparePlan();
      } catch {
        now = undefined;
      }
      if (now?.plan.changeSet.inputHash !== preview.plan.changeSet.inputHash) {
        ctx.err('Nothing was written: a file of the project changed since the plan was made. Run the command again.\n');
        return EXIT.problems;
      }
    }
    // Each step says how to take it back, so that a rename that fails half way leaves the project as it was.
    const undo: Array<() => void> = [];
    const takeBack = () => {
      const failed = undo.reverse().filter((step) => {
        try {
          step();
          return false;
        } catch {
          return true; // Go on with the rest.
        }
      });
      if (failed.length > 0) ctx.err("Part of the rename could not be taken back. Check the diagram and the function's folder, for example with 'git status'.\n");
    };
    let after: ReturnType<typeof planWith>;
    try {
      for (const [file, text] of Object.entries(preview.diagramText)) {
        const full = resolveInside(ctx.cwd, file);
        const old = fs.readFileSync(full);
        undo.push(() => fs.writeFileSync(full, old));
        writeDiagram(full, text);
      }
      move?.run(undo);
      after = planWith({ allowRemove: [target.logicalId] });
      if (after.blocked) {
        takeBack();
        ctx.err(formatDiagnostics(after.changeSet.diagnostics.filter((d) => d.severity === 'error')) + '\n');
        return exitCodeFor(after);
      }
      applyPlan(ctx.cwd, after);
    } catch (e) {
      takeBack();
      throw e;
    }
    ctx.out(`Renamed. Wrote ${after.changeSet.files.length} files.\n`);
    const pictures = Object.keys(preview.diagramText).filter((f) => /\.(svg|png)$/i.test(f));
    if (pictures.length > 0) ctx.out(`The picture in ${pictures.join(' and ')} still shows the old name until you save it in draw.io.\n`);
    return EXIT.ok;
  },
};

/** Moves a function's handler folder and sample event to a new name, and updates what refers to them. `run` adds how to take each step back. */
function handlerMove(cwd: string, handlers: string, oldId: string, newId: string): { inTheWay: string[]; run(undo: Array<() => void>): void } {
  const [oldDir, newDir] = [oldId, newId].map((id) => path.join(cwd, handlers, id));
  const [oldEvent, newEvent] = [oldId, newId].map((id) => path.join(cwd, 'events', `${id}.json`));
  // Where upper and lower case are the same, a name that differs only in case is the file itself.
  const taken = (to: string, from: string) => fs.existsSync(to) && !(fs.existsSync(from) && fs.realpathSync.native(to) === fs.realpathSync.native(from));
  const renamed = (name: string) => name.replace(new RegExp(`^${oldId}(\\.|$)`), `${newId}$1`);
  const inTheWay = [[newDir, oldDir], [newEvent, oldEvent]].filter(([to, from]) => taken(to, from)).map(([to]) => to);
  if (fs.existsSync(oldDir)) {
    for (const name of fs.readdirSync(oldDir)) if (renamed(name) !== name && taken(path.join(oldDir, renamed(name)), path.join(oldDir, name))) inTheWay.push(path.join(oldDir, renamed(name)));
  }
  const moveFile = (from: string, to: string, undo: Array<() => void>) => {
    fs.renameSync(from, to);
    undo.push(() => fs.renameSync(to, from));
  };
  const update = (dir: string, undo: Array<() => void>) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory() && entry.name !== 'node_modules') update(full, undo);
      if (!entry.isFile() || !/\.([cm]?[jt]sx?|py|json)$/.test(entry.name)) continue;
      const text = fs.readFileSync(full, 'utf-8');
      const updated = text
        .replace(new RegExp(`((?:\\bgenerated|["'\`]\\.)/)${oldId}(?=(?:\\.[cm]?[jt]s)?["'\`])`, 'g'), `$1${newId}`)
        // The Python starter test builds the path of the event from its parts.
        .replace(new RegExp(`(\\bevents/|["'])${oldId}\\.json(?!\\w)`, 'g'), `$1${newId}.json`);
      if (updated === text) continue;
      const old = fs.readFileSync(full);
      undo.push(() => fs.writeFileSync(full, old));
      fs.writeFileSync(full, updated);
    }
  };
  return {
    inTheWay: inTheWay.map((f) => toPosix(path.relative(cwd, f))),
    run(undo) {
      if (fs.existsSync(oldDir)) {
        moveFile(oldDir, newDir, undo);
        for (const name of fs.readdirSync(newDir)) if (renamed(name) !== name) moveFile(path.join(newDir, name), path.join(newDir, renamed(name)), undo);
        update(newDir, undo);
      }
      if (fs.existsSync(oldEvent)) moveFile(oldEvent, newEvent, undo);
    },
  };
}

function git(cwd: string, args: string[]): { ok: boolean; out: string } {
  const r = spawnSync('git', args, { cwd, encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024 });
  return { ok: r.status === 0, out: r.status === 0 ? r.stdout : r.stderr };
}

const diff: Command = {
  name: 'diff',
  summary: 'Compare the diagram with an earlier commit',
  usage: 'aws-viz diff <git-ref> [diagram...] [--json]',
  flags: { json: PLAN_FLAGS['json'], plugins: PLAN_FLAGS['plugins'] },
  run(ctx) {
    const ref = ctx.args[0];
    if (!ref) {
      ctx.err('Usage: aws-viz diff <git-ref> [diagram...]\n');
      return EXIT.problems;
    }
    const after = planProject({ root: ctx.cwd, plugins: ctx.flags['plugins'] === true, ...(ctx.args.length > 1 ? { diagrams: ctx.args.slice(1) } : {}) });
    const prefix = git(ctx.cwd, ['rev-parse', '--show-prefix']);
    if (!prefix.ok) {
      ctx.err('This folder is not in a Git repository.\n');
      return EXIT.problems;
    }
    const before = planProject({ root: ctx.cwd, ...projectAtCommit(ctx.cwd, ref, after.changeSet.summary.diagrams, ctx.args.length > 1), catalog: after.catalog });
    // Without a plugin its resources are in neither version, so a change to them would not show.
    const plugins = after.changeSet.diagnostics.filter((d) => d.code === 'AVZ412');
    if (plugins.length > 0) ctx.err(formatDiagnostics(plugins) + '\n');
    if (plugins.some((d) => d.severity === 'error')) return EXIT.problems;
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
    let diagrams = cycle();
    if (ctx.flags['once']) return EXIT.ok;
    ctx.out('\nWatching for changes. Press Ctrl+C to stop.\n');
    let timer: NodeJS.Timeout | undefined;
    // Asked again after each change, because the config can name other diagrams by then.
    const files = () => [CONFIG_FILE_NAME, ...diagrams, ...ctx.args, ...loadConfig(ctx.cwd).config.diagrams, ...findDiagrams(ctx.cwd)];
    const watching = watchFiles(ctx.cwd, files, () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        const read = cycle();
        if (read.length > 0) diagrams = read;
        watching.refresh();
      }, 200);
    });
    return new Promise<number>(() => undefined);
  },
};

export const coreCommands: Command[] = [init, adopt, validate, plan, generate, watch, diff, rename, deploy, lock, config];
