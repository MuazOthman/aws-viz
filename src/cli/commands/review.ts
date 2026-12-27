import { countBySeverity, sortDiagnostics } from '../../core/diagnostics.js';
import { defaultCatalog } from '../../core/kinds/index.js';
import { areaOf, formatReview, review } from '../../core/review/index.js';
import { readYaml } from '../../core/yaml/cfn.js';
import { loadConfig, loadPlugins, planProject, ProjectOptions, readProjectFile } from '../../node/project.js';
import { Command, EXIT } from '../command.js';

const reviewCommand: Command = {
  name: 'review',
  summary: 'Review the architecture: security, reliability, cost and clarity',
  usage: 'aws-viz review [diagram...] [--json] [--strict]',
  flags: {
    json: { type: 'boolean', doc: 'Print machine-readable JSON.' },
    strict: { type: 'boolean', doc: 'Fail on warnings as well as errors.' },
    plugins: { type: 'boolean', doc: 'Load the plugins named in the config, and their review rules. Plugins run code.' },
  },
  help:
    'Checks the diagram, and the template next to it, against the rules AVZ501 to AVZ544. Nothing is written.\n' +
    'Accept a finding on one shape with the property aws-viz.ignore = "AVZ519: test data only" (a reason is required),\n' +
    'or for the whole project with "rules": { "AVZ519": "off" } in aws-viz.config.json.\n' +
    'Exit code 1 if a finding is an error, or a warning with --strict; otherwise 0.',
  run(ctx) {
    const loaded = loadConfig(ctx.cwd);
    const config = loaded.config;
    const plugins = loadPlugins(ctx.cwd, config.plugins, ctx.flags['plugins'] === true);
    const catalog = defaultCatalog(plugins.plugins);
    const options: ProjectOptions = { root: ctx.cwd, config, catalog };
    if (ctx.args.length > 0) options.diagrams = ctx.args;
    const p = planProject(options);

    const text = readProjectFile(ctx.cwd, config.template);
    const current = text !== undefined && text.trim() !== '' ? readYaml(text) : undefined;
    // A template that cannot be read is reported by `plan` (AVZ408); the review then uses the wanted template only.
    const currentTemplate = current && current.errors.length === 0 ? current.value : undefined;

    const findings = review({ model: p.model, config, catalog, template: p.template, currentTemplate });
    const counts = countBySeverity(findings);
    const setup = [...loaded.diagnostics, ...plugins.diagnostics];
    const diagramErrors = [...setup, ...p.model.diagnostics].filter((d) => d.severity === 'error' && !(d.code.startsWith('AVZ4') && d.code !== 'AVZ411' && d.code !== 'AVZ412'));
    const failed = counts.error > 0 || (ctx.flags['strict'] === true && counts.warning > 0);

    if (ctx.flags['json']) {
      ctx.out(
        JSON.stringify(
          {
            diagrams: p.changeSet.summary.diagrams,
            counts,
            findings: sortDiagnostics(findings).map((d) => ({ ...d, area: areaOf(d.code, catalog) ?? 'other' })),
            diagramErrors: diagramErrors.length,
          },
          null,
          2,
        ) + '\n',
      );
    } else {
      ctx.out(`${p.changeSet.summary.diagrams.join(', ')}: ${p.model.resources.length} resources, ${p.model.connections.length} connections\n\n`);
      ctx.out(formatReview(findings, catalog));
      if (diagramErrors.length > 0) {
        ctx.err(`The diagram has ${diagramErrors.length} error${diagramErrors.length === 1 ? '' : 's'}, so the review may be incomplete. Run 'aws-viz validate' to see ${diagramErrors.length === 1 ? 'it' : 'them'}.\n`);
      }
    }
    return failed ? EXIT.problems : EXIT.ok;
  },
};

export const commands: Command[] = [reviewCommand];
