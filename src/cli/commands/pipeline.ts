import * as fs from 'fs';
import * as path from 'path';
import { OIDC_TRUST_POLICY, PIPELINE_EXPLANATION, pipelineTemplate } from '../../core/ops/index.js';
import { defaultCatalog } from '../../core/kinds/index.js';
import { FUNCTION, languageOf, runtimeOf } from '../../core/kinds/aws/helpers.js';
import { formatDiagnostics } from '../../core/diagnostics.js';
import { loadConfig, planProject, resolveInside } from '../../node/project.js';
import { Command, EXIT, list } from '../command.js';
import { usesWebpack } from './shared.js';

const pipeline: Command = {
  name: 'pipeline',
  summary: 'Create a deployment workflow for GitHub Actions',
  usage: 'aws-viz pipeline [--environments dev,prod] [--region <name>] [--stack-name <name>] [--plugins] [--print-trust-policy]',
  flags: {
    environments: { type: 'string', value: 'names', doc: 'Environments to deploy to, in order. Defaults to the ones in the config, or dev.' },
    region: { type: 'string', value: 'name', doc: 'AWS region to deploy to.' },
    'stack-name': { type: 'string', value: 'name', doc: 'CloudFormation stack name; the environment name is added to it.' },
    plugins: { type: 'boolean', doc: 'Load the plugins named in the config, here and in the workflow. Plugins run code.' },
    'print-trust-policy': { type: 'boolean', doc: 'Print the IAM trust policy the deployment role needs, and stop.' },
  },
  help: 'The workflow is for target sam, and fits the languages and the template of the project as it is now. It uses short-lived credentials through OpenID Connect: no AWS keys are stored in GitHub. Existing files are never replaced.',
  run(ctx) {
    if (ctx.flags['print-trust-policy']) {
      ctx.out(`${typeof OIDC_TRUST_POLICY === 'string' ? OIDC_TRUST_POLICY : JSON.stringify(OIDC_TRUST_POLICY, null, 2)}\n`);
      return EXIT.ok;
    }
    const { config } = loadConfig(ctx.cwd);
    if (config.target !== 'sam') {
      // Running `sam build` here would fail, or deploy a template left over from before the target changed.
      const command = defaultCatalog().target(config.target)?.deploy;
      ctx.err(`This project has "target": "${config.target}", and 'aws-viz pipeline' writes a workflow for SAM only, so nothing was written.${command ? ` The command that deploys this project is: ${command}` : ''}\n`);
      return EXIT.problems;
    }
    const p = planProject({ root: ctx.cwd, plugins: ctx.flags['plugins'] === true });
    const errors = p.changeSet.diagnostics.filter((d) => d.severity === 'error' && d.code !== 'AVZ402');
    if (errors.length > 0) {
      ctx.err(`The workflow depends on the functions of the diagram, which has errors, so nothing was written.\n${formatDiagnostics(errors)}\n`);
      return EXIT.problems;
    }
    const lookup = { config, catalog: p.catalog };
    const functions = p.model.resources.filter((r) => r.kind === FUNCTION);
    const languages = [...new Set(functions.map((r) => languageOf(r, lookup)))];
    const npm = languages.some((l) => l?.npm) || fs.existsSync(path.join(ctx.cwd, 'package.json'));
    const python = [...new Set(functions.map((r) => /^python(3\.\d+)$/.exec(runtimeOf(r, lookup))?.[1]).filter((v) => v !== undefined))].sort();
    const configured = Object.keys(config.environments);
    const environments = list(ctx.flags['environments']).length > 0 ? list(ctx.flags['environments']) : configured.length > 0 ? configured : ['dev'];
    const files = pipelineTemplate('github', {
      environments,
      template: config.template,
      npm,
      webpack: usesWebpack(p, config),
      python,
      handlersDirectory: config.handlers.directory,
      nestedStacks: Object.keys(p.lock.stacks ?? {}).length > 0,
      plugins: ctx.flags['plugins'] === true,
      ...(typeof ctx.flags['region'] === 'string' ? { region: ctx.flags['region'] } : {}),
      ...(typeof ctx.flags['stack-name'] === 'string' ? { stackName: ctx.flags['stack-name'] } : {}),
    });
    for (const [relative, content] of Object.entries(files)) {
      const full = resolveInside(ctx.cwd, relative);
      if (fs.existsSync(full)) {
        ctx.err(`${relative} already exists, so it was not changed.\n`);
        return EXIT.problems;
      }
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, { flag: 'wx' });
      ctx.out(`Created ${relative}.\n`);
    }
    if (npm && !fs.existsSync(path.join(ctx.cwd, 'package-lock.json'))) ctx.out("The workflow runs 'npm ci', which needs a package-lock.json: run 'npm install' and commit the file.\n");
    if (config.plugins.length > 0 && !ctx.flags['plugins']) ctx.out("The config names plugins, and the workflow checks the files without them. Run this command with --plugins if your files are generated with them.\n");
    const other = languages.filter((l) => l !== undefined && l.name !== 'typescript' && l.name !== 'python').map((l) => l!.title);
    if (other.length > 0) ctx.out(`The workflow does not install the tools for ${other.join(' and ')}. Add a step for them before 'sam build' if the runner does not have them.\n`);
    ctx.out(`\n${PIPELINE_EXPLANATION}\n`);
    return EXIT.ok;
  },
};

export const commands: Command[] = [pipeline];
