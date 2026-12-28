import * as fs from 'fs';
import { applyDiagramEdits } from '../../core/diagram-edit.js';
import { formatDiagnostics } from '../../core/diagnostics.js';
import { acceptanceKey, DeployedState, detectDrift, DRIFT_ACCEPTED_FILE_NAME, DRIFT_WORKFLOW, DriftReport, formatDriftReport, isAboutStack, mergeAccepted, parseAccepted, pruneAccepted, serialiseAccepted } from '../../core/drift/index.js';
import { parseTemplateText } from '../../core/import/index.js';
import { Diagnostics } from '../../core/diagnostics.js';
import { defaultCatalog } from '../../core/kinds/index.js';
import { LOCK_FILE_NAME, parseLock, recordedDiagrams } from '../../core/lock.js';
import { AwsCliError, CommandRunner, readDeployedState } from '../../node/aws.js';
import { diagramPath, loadConfig, loadPlugins, planProject, readDiagramForEdit, readProjectFile, resolveInside, writeDiagram } from '../../node/project.js';
import { Command, EXIT, list } from '../command.js';

const text = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

/** The drift command. The command runner and the wait between polls can be replaced, so tests never call AWS. */
export function driftCommands(deps: { run?: CommandRunner; sleep?: (ms: number) => Promise<void> } = {}): Command[] {
  const drift: Command = {
    name: 'drift',
    summary: 'Compare the diagram, the code and the deployed stack',
    usage: 'aws-viz drift [diagram...] [--stack <name>] [--json] [--accept <id> --reason <text>] [--print-workflow]',
    help:
      'Reports where the diagram, the template and (with --stack) the deployed stack disagree, and which of them\n' +
      'is the odd one out. Nothing in AWS is changed: the stack is read with your own AWS CLI and profile, using\n' +
      "CloudFormation's drift detection. Exit code 0 when everything agrees or is accepted, 2 when there is drift,\n" +
      '1 when the stack could not be checked completely.',
    flags: {
      stack: { type: 'string', value: 'name', doc: 'Also compare with this deployed stack, using the AWS CLI.' },
      json: { type: 'boolean', doc: 'Print machine-readable JSON.' },
      accept: { type: 'string', multiple: true, value: 'id', doc: `Accept a difference. Needs --reason. Written to ${DRIFT_ACCEPTED_FILE_NAME}.` },
      reason: { type: 'string', value: 'text', doc: 'Why the difference is accepted.' },
      apply: { type: 'string', multiple: true, value: 'id', doc: 'Write the setting that expresses a hand edit onto its shape in the diagram.' },
      region: { type: 'string', value: 'name', doc: 'AWS region, with --stack.' },
      profile: { type: 'string', value: 'name', doc: 'AWS CLI profile, with --stack.' },
      plugins: { type: 'boolean', doc: 'Load the plugins named in the config. Plugins run code.' },
      'print-workflow': { type: 'boolean', doc: 'Print a GitHub Actions workflow that runs this check on a schedule, and stop.' },
    },
    async run(ctx) {
      if (ctx.flags['print-workflow']) {
        ctx.out(DRIFT_WORKFLOW);
        return EXIT.ok;
      }
      const loaded = loadConfig(ctx.cwd);
      const usePlugins = ctx.flags['plugins'] === true;
      const catalog = defaultCatalog(loadPlugins(ctx.cwd, loaded.config.plugins, usePlugins).plugins);
      const templatePath = loaded.config.template;
      const stack = text(ctx.flags['stack']);
      // CDK and Terraform write files of their own. A template that is still there is left over from before the switch.
      const merges = catalog.target(loaded.config.target)?.mergesTemplate === true;
      const nestedTexts: Record<string, string> = {};
      for (const file of Object.keys((merges && parseLock(readProjectFile(ctx.cwd, LOCK_FILE_NAME), new Diagnostics())?.stacks) || {})) {
        const content = readProjectFile(ctx.cwd, file);
        if (content !== undefined) nestedTexts[file] = content;
      }

      let deployed: DeployedState | undefined;
      if (stack !== undefined) {
        const local = merges ? readProjectFile(ctx.cwd, templatePath) : undefined;
        const parsed = local !== undefined ? parseTemplateText(local) : undefined;
        try {
          deployed = await readDeployedState(stack, {
            ...(deps.run ? { run: deps.run } : {}),
            ...(deps.sleep ? { sleep: deps.sleep } : {}),
            ...(parsed && parsed.errors.length === 0 ? { localTemplate: parsed.value } : {}),
            nestedTemplates: Object.fromEntries(Object.entries(nestedTexts).map(([f, t]) => [f, parseTemplateText(t)] as const).filter(([, p]) => p.errors.length === 0).map(([f, p]) => [f, p.value])),
            ...(text(ctx.flags['region']) ? { region: text(ctx.flags['region'])! } : {}),
            ...(text(ctx.flags['profile']) ? { profile: text(ctx.flags['profile'])! } : {}),
          });
        } catch (e) {
          if (!(e instanceof AwsCliError)) throw e;
          ctx.err(`${e.message}\n${e.hint ? `${e.hint}\n` : ''}`);
          return EXIT.problems;
        }
      }

      // The template comes from all diagrams of the project. What only the others draw was not removed from anything.
      const named = ctx.args.map((file) => diagramPath(ctx.cwd, file));
      const recorded = named.length > 0 ? parseLock(readProjectFile(ctx.cwd, LOCK_FILE_NAME), new Diagnostics()) : undefined;
      const others = (recorded ? recordedDiagrams(recorded) : []).filter((file) => !named.includes(file) && readProjectFile(ctx.cwd, file) !== undefined);
      const compute = (): { report: DriftReport; errors: string } => {
        const plan = planProject({ root: ctx.cwd, catalog, ...(ctx.args.length > 0 ? { diagrams: [...named, ...others] } : {}) });
        const stored = parseAccepted(readProjectFile(ctx.cwd, DRIFT_ACCEPTED_FILE_NAME));
        const templateText = readProjectFile(ctx.cwd, templatePath);
        const report = detectDrift({ plan, catalog, templatePath, nestedTexts, mergesTemplate: merges, accepted: stored.accepted, ...(templateText !== undefined ? { templateText } : {}), ...(deployed ? { deployed } : {}) });
        report.notes.push(...stored.problems);
        if (others.length > 0) report.notes.push(`${others.join(', ')} ${others.length === 1 ? 'was' : 'were'} read too, because the template is made from every diagram of the project.`);
        // Conflicts are drift, and are in the report. Other errors mean the diagram itself needs fixing first.
        const errors = plan.changeSet.diagnostics.filter((d) => d.severity === 'error' && d.code !== 'AVZ402');
        return { report, errors: errors.length > 0 ? formatDiagnostics(errors) : '' };
      };
      let { report, errors } = compute();

      const toApply = list(ctx.flags['apply']);
      if (toApply.length > 0) {
        for (const id of toApply) {
          const edits = report.differences.find((d) => d.id === id)?.choices.find((c) => c.edits)?.edits;
          if (!edits || edits.length === 0) {
            ctx.err(`'${id}' is not a difference that a setting on a shape can express. Run 'aws-viz drift' for the choices.\n`);
            return EXIT.problems;
          }
          const file = edits[0].shape!.file;
          const before = readDiagramForEdit(ctx.cwd, file);
          if (before === undefined) {
            ctx.err(`'${file}' could not be read.\n`);
            return EXIT.problems;
          }
          writeDiagram(resolveInside(ctx.cwd, file), applyDiagramEdits(before, edits, file));
          if (!ctx.flags['json']) ctx.out(`Set ${edits.map((e) => `${e.key}=${e.value}`).join(', ')} in ${file}.\n`);
        }
        ({ report, errors } = compute());
      }

      const toAccept = list(ctx.flags['accept']);
      if (toAccept.length > 0) {
        const reason = text(ctx.flags['reason']);
        if (reason === undefined || reason.trim() === '') {
          ctx.err('--accept needs --reason <text>: say why the difference is fine, for whoever reads the file next.\n');
          return EXIT.problems;
        }
        const additions: Array<{ id: string; valueHash: string; reason: string }> = [];
        for (const id of toAccept) {
          const difference = report.differences.find((d) => d.id === id);
          if (!difference) {
            ctx.err(`'${id}' is not one of the differences found. Run 'aws-viz drift' to list them.\n`);
            return EXIT.problems;
          }
          additions.push({ id: acceptanceKey(id, deployed), valueHash: difference.valueHash, reason });
        }
        const stored = parseAccepted(readProjectFile(ctx.cwd, DRIFT_ACCEPTED_FILE_NAME));
        // Differences that are gone are dropped. What was accepted for a stack is only dropped by a complete look at that stack.
        const mine = acceptanceKey('aws:', deployed).slice('aws:'.length);
        const looked = (key: string) => !isAboutStack(key) || (deployed !== undefined && report.complete && key.endsWith(mine));
        const kept = pruneAccepted(stored.accepted, [...report.differences.map((d) => ({ id: acceptanceKey(d.id, deployed) })), ...Object.keys(stored.accepted).filter((k) => !looked(k)).map((id) => ({ id }))]);
        fs.writeFileSync(resolveInside(ctx.cwd, DRIFT_ACCEPTED_FILE_NAME), serialiseAccepted(mergeAccepted(kept.accepted, additions)));
        if (!ctx.flags['json']) ctx.out(`Recorded in ${DRIFT_ACCEPTED_FILE_NAME}: ${toAccept.join(', ')}. Commit the file so the decision is reviewed.\n`);
        if (kept.removed.length > 0 && !ctx.flags['json']) ctx.out(`Dropped, because the difference is gone: ${kept.removed.join(', ')}.\n`);
        ({ report, errors } = compute());
      }

      if (ctx.flags['json']) ctx.out(JSON.stringify(report, null, 2) + '\n');
      else ctx.out(formatDriftReport(report));
      if (errors !== '') {
        ctx.err(`The diagram has errors, so the comparison may be incomplete:\n${errors}\n`);
        return EXIT.problems;
      }
      if (report.inSync) return EXIT.ok;
      // Nothing found is not the same as agreement when part of the check failed.
      return report.summary.open > 0 ? EXIT.pending : EXIT.problems;
    },
  };
  return [drift];
}

export const commands: Command[] = driftCommands();
