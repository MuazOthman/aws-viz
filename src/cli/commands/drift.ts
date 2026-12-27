import * as fs from 'fs';
import { applyDiagramEdits } from '../../core/diagram-edit.js';
import { formatDiagnostics } from '../../core/diagnostics.js';
import { DeployedState, detectDrift, DRIFT_ACCEPTED_FILE_NAME, DRIFT_WORKFLOW, DriftReport, formatDriftReport, mergeAccepted, parseAccepted, pruneAccepted, serialiseAccepted } from '../../core/drift/index.js';
import { parseTemplateText } from '../../core/import/index.js';
import { defaultCatalog } from '../../core/kinds/index.js';
import { AwsCliError, CommandRunner, readDeployedState } from '../../node/aws.js';
import { loadConfig, loadPlugins, planProject, readDiagramForEdit, readProjectFile, resolveInside, writeDiagram } from '../../node/project.js';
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
      "CloudFormation's drift detection. Exit code 0 when everything agrees or is accepted, 2 when there is drift.",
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

      let deployed: DeployedState | undefined;
      if (stack !== undefined) {
        const local = readProjectFile(ctx.cwd, templatePath);
        const parsed = local !== undefined ? parseTemplateText(local) : undefined;
        try {
          deployed = await readDeployedState(stack, {
            ...(deps.run ? { run: deps.run } : {}),
            ...(deps.sleep ? { sleep: deps.sleep } : {}),
            ...(parsed && parsed.errors.length === 0 ? { localTemplate: parsed.value } : {}),
            ...(text(ctx.flags['region']) ? { region: text(ctx.flags['region'])! } : {}),
            ...(text(ctx.flags['profile']) ? { profile: text(ctx.flags['profile'])! } : {}),
          });
        } catch (e) {
          if (!(e instanceof AwsCliError)) throw e;
          ctx.err(`${e.message}\n${e.hint ? `${e.hint}\n` : ''}`);
          return EXIT.problems;
        }
      }

      const compute = (): { report: DriftReport; errors: string } => {
        const plan = planProject({ root: ctx.cwd, catalog, ...(ctx.args.length > 0 ? { diagrams: ctx.args } : {}) });
        const stored = parseAccepted(readProjectFile(ctx.cwd, DRIFT_ACCEPTED_FILE_NAME));
        const templateText = readProjectFile(ctx.cwd, templatePath);
        const report = detectDrift({ plan, catalog, templatePath, accepted: stored.accepted, ...(templateText !== undefined ? { templateText } : {}), ...(deployed ? { deployed } : {}) });
        report.notes.push(...stored.problems);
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
          additions.push({ id, valueHash: difference.valueHash, reason });
        }
        const stored = parseAccepted(readProjectFile(ctx.cwd, DRIFT_ACCEPTED_FILE_NAME));
        // Differences that are gone are dropped, unless this run did not look at AWS and they are about AWS.
        const kept = pruneAccepted(stored.accepted, [...report.differences, ...(deployed ? [] : Object.keys(stored.accepted).filter((k) => k.startsWith('aws:') || k.startsWith('deploy:')).map((id) => ({ id })))]);
        fs.writeFileSync(resolveInside(ctx.cwd, DRIFT_ACCEPTED_FILE_NAME), serialiseAccepted(mergeAccepted(kept.accepted, additions)));
        if (!ctx.flags['json']) ctx.out(`Recorded in ${DRIFT_ACCEPTED_FILE_NAME}: ${toAccept.join(', ')}. Commit the file so the decision is reviewed.\n`);
        ({ report, errors } = compute());
      }

      if (ctx.flags['json']) ctx.out(JSON.stringify(report, null, 2) + '\n');
      else ctx.out(formatDriftReport(report));
      if (errors !== '') {
        ctx.err(`The diagram has errors, so the comparison may be incomplete:\n${errors}\n`);
        return EXIT.problems;
      }
      return report.inSync ? EXIT.ok : EXIT.pending;
    },
  };
  return [drift];
}

export const commands: Command[] = driftCommands();
