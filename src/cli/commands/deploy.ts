import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { formatChangeSet } from '../../core/format.js';
import { isPlainObject } from '../../core/util.js';
import { loadCatalog, loadConfig, planProject, readProjectFile } from '../../node/project.js';
import { ChangeSetReport, dataTypes, nestedChangeSetRequest, readChangeSet } from '../change-set.js';
import { Command, EXIT } from '../command.js';
import { defaultDeployOptions, hasOption, optionValue, samDeploySettings } from '../sam-options.js';
import { runTool } from '../tools.js';
import { exitCodeFor, pluginsHint, usesWebpack } from './shared.js';

/** How often, and how many times, to ask whether the change set of the nested stacks is ready. */
const POLL_MS = 3000;
const POLLS = 100;

export const deploy: Command = {
  name: 'deploy',
  summary: 'Check files are current, then build and deploy with SAM',
  usage: 'aws-viz deploy [--stack-name name] [--yes] [-- <extra sam deploy arguments>]',
  flags: {
    'stack-name': { type: 'string', value: 'name', doc: 'CloudFormation stack name. Defaults to samconfig.toml.' },
    yes: { type: 'boolean', short: 'y', doc: 'Deploy without asking. Does not allow the loss of data.' },
    'allow-data-loss': { type: 'boolean', doc: 'Go on when something that holds data would or could be replaced or deleted, when it is of a type aws-viz does not know, or when that could not be checked. Without it such a deployment is always refused.' },
    plugins: { type: 'boolean', doc: 'Load the plugins named in the config. Plugins run code.' },
  },
  help:
    'aws-viz never holds credentials: this runs your own SAM CLI and AWS CLI with your profile.\n' +
    'Unless you or samconfig.toml say otherwise, it passes --resolve-s3 and --capabilities CAPABILITY_IAM to sam deploy\n' +
    '(also CAPABILITY_AUTO_EXPAND with nested stacks). Exit code 1 if the deployment fails or is rolled back.',
  async run(ctx) {
    const extra = ctx.args;
    if (hasOption(extra, '--execute-changeset', '--guided', '-g')) {
      ctx.err("'aws-viz deploy' checks the change set before it is executed, so --execute-changeset and --guided can't be used here. To save settings in samconfig.toml, run 'sam deploy --guided' yourself once.\n");
      return EXIT.problems;
    }
    if (hasOption(extra, '--yes', '--allow-data-loss')) {
      ctx.err("--yes and --allow-data-loss are options of 'aws-viz deploy': write them before the '--'.\n");
      return EXIT.problems;
    }
    const config = loadConfig(ctx.cwd).config;
    const loaded = loadCatalog(ctx.cwd, ctx.flags['plugins'] === true);
    const catalog = loaded.catalog;
    if (config.target !== 'sam') {
      const command = catalog.target(config.target)?.deploy;
      ctx.err(`This project has "target": "${config.target}", and 'aws-viz deploy' runs SAM only.${command ? ` Deploy it with: ${command}` : ' Deploy it with the tools of that framework.'}\n`);
      return EXIT.problems;
    }
    const p = planProject({ root: ctx.cwd, catalog, pluginDiagnostics: loaded.diagnostics });
    if (exitCodeFor(p) !== EXIT.ok || p.changeSet.files.length > 0) {
      ctx.out(formatChangeSet(p.changeSet, p.model));
      ctx.err(`The generated files are out of date. Run 'aws-viz generate' first.\n${pluginsHint(ctx, p)}`);
      return exitCodeFor(p) !== EXIT.ok ? exitCodeFor(p) : EXIT.pending;
    }

    // `sam build` looks for esbuild on the PATH, and it is in the project's packages.
    const pathName = Object.keys(ctx.env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
    const env = { ...ctx.env, [pathName]: [ctx.env[pathName], path.join(ctx.cwd, 'node_modules', '.bin')].filter(Boolean).join(path.delimiter) };
    const run = (cmd: string, args: string[], capture = false) => {
      ctx.out(`$ ${cmd} ${args.join(' ')}\n`);
      return runTool(cmd, args, { cwd: ctx.cwd, env, capture });
    };
    // SAM packages what webpack wrote to build/. Without it, the functions would be empty or as they were before.
    if (usesWebpack(p, config) && run('npx', ['--no-install', 'webpack']).status !== 0) {
      ctx.err("The TypeScript functions could not be bundled with webpack, so nothing was deployed. Run 'npm install' if webpack is not installed.\n");
      return EXIT.problems;
    }
    const build = run('sam', ['build', '--template', config.template]);
    if (build.missing) {
      ctx.err('The SAM CLI was not found. Install it from https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/install-sam-cli.html\n');
      return EXIT.problems;
    }
    if (build.status !== 0) return EXIT.problems;

    const configFile = optionValue(extra, '--config-file') ?? ['samconfig.toml', 'samconfig.yaml', 'samconfig.yml'].find((f) => readProjectFile(ctx.cwd, f) !== undefined);
    const samconfig = configFile === undefined ? undefined : readIfExists(path.resolve(ctx.cwd, configFile));
    const settings = samconfig === undefined ? {} : samDeploySettings(configFile!, samconfig, optionValue(extra, '--config-env'));
    const stack = typeof ctx.flags['stack-name'] === 'string' ? ['--stack-name', ctx.flags['stack-name']] : [];
    const nestedStacks = /AWS::Serverless::Application|AWS::CloudFormation::Stack/.test(readProjectFile(ctx.cwd, config.template) ?? '');
    // First create the change set without executing it, so it can be shown and checked.
    const staged = run('sam', ['deploy', '--no-execute-changeset', '--no-fail-on-empty-changeset', ...stack, ...extra, ...defaultDeployOptions(extra, settings, nestedStacks)], true);
    ctx.out(staged.stdout);
    if (staged.status !== 0) return EXIT.problems;
    const arn = /arn:[a-z-]+:cloudformation:[^\s"']+:changeSet\/[^\s"']+/.exec(staged.stdout)?.[0];
    if (!arn) {
      ctx.out('No changes to deploy.\n');
      return EXIT.ok;
    }

    // The change set is where sam made it, so ask there: the region is in its ARN, the profile is the one sam used.
    const profile = optionValue(extra, '--profile') ?? settings['profile'];
    const where = ['--region', arn.split(':')[3], ...(profile !== undefined ? ['--profile', profile] : [])];
    const aws = (args: string[], capture = true) => run('aws', ['cloudformation', ...args, ...where, ...(capture ? ['--output', 'json'] : [])], capture);

    const holdsData = dataTypes(catalog);
    const risks: string[] = [];
    const unchecked: string[] = [];
    const describe = (changeSet: string, within: string): ChangeSetReport => {
      const r = aws(['describe-change-set', '--change-set-name', changeSet]);
      if (r.status === 0) return readChangeSet(r.stdout, holdsData, within);
      return { risks: [], unchecked: [r.missing ? 'the AWS CLI was not found' : 'the AWS CLI could not read the change set'], nested: [], unseen: [] };
    };
    /** Adds what a change set and the ones below it would do. */
    const collect = (report: ChangeSetReport): void => {
      risks.push(...report.risks);
      unchecked.push(...report.unchecked);
      for (const n of report.nested) {
        const child = describe(n.changeSetId, n.logicalId);
        collect(child);
        for (const id of child.unseen) unchecked.push(`the changes inside nested stack ${id} are not described`);
      }
    };
    const root = describe(arn, '');
    collect(root);
    // Nothing can be learned about nested stacks from the change set sam makes, so another one is made to look inside them.
    if (root.unseen.length > 0) {
      const inside = await describeNested(root);
      if (inside === undefined) unchecked.push(...root.unseen.map((id) => `the changes inside nested stack ${id} could not be read`));
      else {
        collect(inside.report);
        inside.remove();
      }
    }

    if (risks.length > 0) ctx.out(`\nThis deployment would affect data:\n${[...new Set(risks)].map((r) => `  ! ${r}`).join('\n')}\n`);
    if (unchecked.length > 0) ctx.out(`\nIt could not be checked whether this deployment deletes data:\n${[...new Set(unchecked)].map((r) => `  ! ${r}`).join('\n')}\n`);
    if (risks.length + unchecked.length > 0 && !ctx.flags['allow-data-loss']) {
      ctx.err('Not deployed. The change set was left in place for you to inspect or delete. If this is what you want, run the command again with --allow-data-loss.\n');
      return EXIT.pending;
    }
    if (!ctx.flags['yes'] && !(ctx.interactive && (await ctx.confirm(risks.length + unchecked.length > 0 ? 'Deploy anyway?' : 'Deploy this change set?')))) {
      ctx.err('Not deployed. Pass --yes to deploy without being asked.\n');
      return EXIT.pending;
    }

    // Whether this creates or updates the stack decides what to wait for: each waiter takes an outcome of the other for success.
    const name = root.stackId ?? stack[1] ?? optionValue(extra, '--stack-name') ?? settings['stack_name'];
    const status = name === undefined ? undefined : stackStatus(aws(['describe-stacks', '--stack-name', name]).stdout);
    if (name === undefined || status === undefined) {
      ctx.err('Not deployed: the state of the stack could not be read, so the result could not be followed. The change set was left in place.\n');
      return EXIT.problems;
    }
    const waiter = status === 'REVIEW_IN_PROGRESS' ? 'stack-create-complete' : 'stack-update-complete';
    if (aws(['execute-change-set', '--change-set-name', arn], false).status !== 0) {
      ctx.err('The change set could not be executed, so nothing was deployed.\n');
      return EXIT.problems;
    }
    if (aws(['wait', waiter, '--stack-name', name], false).status !== 0) {
      ctx.err(`The deployment did not succeed: it failed, was rolled back, or takes longer than the AWS CLI waits. To see why: aws cloudformation describe-stack-events --stack-name ${name} ${where.join(' ')}\n`);
      return EXIT.problems;
    }
    ctx.out('Deployed.\n');
    return EXIT.ok;

    /** Makes a change set that includes nested stacks, reads it, and gives a way to delete it. Undefined if any step fails. */
    async function describeNested(of: ChangeSetReport): Promise<{ report: ChangeSetReport; remove(): void } | undefined> {
      ctx.out('\nThe deployment changes nested stacks. A second change set is made to look inside them; it is never executed.\n');
      const template = parse(aws(['get-template', '--change-set-name', arn!, '--template-stage', 'Original']).stdout);
      const request = of.description && isPlainObject(template) ? nestedChangeSetRequest(of.description, template['TemplateBody'], `aws-viz-look-${Date.now()}`) : undefined;
      if (!request) return undefined;
      // In a file, because it holds a whole template and the parameters.
      const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-deploy-'));
      let id: unknown;
      try {
        const file = path.join(folder, 'request.json');
        fs.writeFileSync(file, JSON.stringify(request), { mode: 0o600 });
        const created = parse(aws(['create-change-set', '--cli-input-json', `file://${file}`]).stdout);
        id = isPlainObject(created) ? created['Id'] : undefined;
      } finally {
        fs.rmSync(folder, { recursive: true, force: true });
      }
      if (typeof id !== 'string') return undefined;
      const changeSet = id;
      const remove = () => void aws(['delete-change-set', '--change-set-name', changeSet]);
      for (let i = 0; i < POLLS; i++) {
        const report = describe(changeSet, '');
        const state = report.description?.['Status'];
        if (state !== 'CREATE_PENDING' && state !== 'CREATE_IN_PROGRESS') {
          // Still unseen here means CloudFormation did not say, so it is not known.
          report.unchecked.push(...report.unseen.map((s) => `the changes inside nested stack ${s} are not described`));
          return { report, remove };
        }
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      }
      remove();
      return undefined;
    }
  },
};

function parse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** The status in the output of `aws cloudformation describe-stacks`. */
function stackStatus(output: string): string | undefined {
  const described = parse(output);
  const first = isPlainObject(described) && Array.isArray(described['Stacks']) ? (described['Stacks'][0] as unknown) : undefined;
  return isPlainObject(first) && typeof first['StackStatus'] === 'string' ? first['StackStatus'] : undefined;
}

function readIfExists(file: string): string | undefined {
  try {
    return fs.readFileSync(file, 'utf-8');
  } catch {
    return undefined;
  }
}
