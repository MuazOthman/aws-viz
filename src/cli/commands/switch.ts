import * as fs from 'fs';
import * as path from 'path';
import { formatDiagnostics } from '../../core/diagnostics.js';
import { checkSwitch, SwitchReport } from '../../core/emit/cdk/index.js';
import { parseTemplateText } from '../../core/import/index.js';
import { HandEdit, touchesAccess } from '../../core/hand-edits.js';
import { isPlainObject } from '../../core/util.js';
import { AwsCliError, awsCli, CommandRunner, getStackTemplate } from '../../node/aws.js';
import type { Plan } from '../../core/plan.js';
import { CONFIG_FILE_NAME, loadConfig, planProject, ProjectError, readProjectFile, resolveInside } from '../../node/project.js';
import { Command, CommandContext, EXIT } from '../command.js';

const text = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

/** The one permission `aws-viz switch --stack` needs. It only reads. */
export const SWITCH_POLICY = {
  Version: '2012-10-17',
  Statement: [{ Sid: 'AwsVizSwitch', Effect: 'Allow', Action: ['cloudformation:GetTemplate'], Resource: '*' }],
} as const;

/**
 * `getStackTemplate` asks for the template as submitted first, and for the processed one only when that
 * fails. The switch needs the processed one (after the SAM transform), so the first request is answered
 * here, without calling AWS, as "not available".
 */
function processedOnly(run: CommandRunner): CommandRunner {
  return (command, args) => {
    const stage = args.indexOf('--template-stage');
    if (stage >= 0 && args[stage + 1] === 'Original') return Promise.resolve({ code: 1, stdout: '', stderr: 'aws-viz switch reads the processed template only.' });
    return run(command, args);
  };
}

function readTemplateFile(ctx: CommandContext, file: string, flag: string): unknown {
  // The file is only read, so it may be anywhere: a synthesised template is often in another folder.
  const full = path.resolve(ctx.cwd, file);
  let content: string;
  try {
    content = fs.readFileSync(full, 'utf-8');
  } catch {
    throw new ProjectError(`'${file}' (given with ${flag}) could not be read.`);
  }
  const parsed = parseTemplateText(content);
  if (parsed.errors.length > 0 || !isPlainObject(parsed.value)) throw new ProjectError(`'${file}' (given with ${flag}) is not a template: ${parsed.errors[0] ?? 'it is not an object'}.`);
  if (!isPlainObject(parsed.value['Resources'])) throw new ProjectError(`'${file}' (given with ${flag}) has no Resources section, so it is not a CloudFormation template.`);
  return parsed.value;
}

/** Templates that `cdk synth` left in cdk.out, as paths relative to the project folder. */
function synthesised(cwd: string): string[] {
  try {
    return fs
      .readdirSync(path.join(cwd, 'cdk.out'))
      .filter((f) => f.endsWith('.template.json'))
      .sort()
      .map((f) => `cdk.out/${f}`);
  } catch {
    return [];
  }
}

function hasSamResources(template: unknown): boolean {
  if (!isPlainObject(template)) return false;
  if (template['Transform'] !== undefined) return true;
  const resources = isPlainObject(template['Resources']) ? Object.values(template['Resources']) : [];
  return resources.some((r) => isPlainObject(r) && typeof r['Type'] === 'string' && r['Type'].startsWith('AWS::Serverless::'));
}

export function formatSwitchReport(report: SwitchReport): string {
  const out: string[] = [];
  out.push(`Kept (same logical ID, same type): ${report.kept.length}`);
  for (const id of report.kept) out.push(`  = ${id}`);
  out.push(`Deleted, or deleted and created again: ${report.replaced.length}`);
  for (const r of report.replaced) {
    const why = r.reason === 'removed' ? 'not in the CDK template' : r.reason === 'type-changed' ? `becomes ${r.newType ?? 'another type'}` : r.reason;
    out.push(`  ${r.stateful ? '!' : '-'} ${r.logicalId}  (${r.type}; ${why})${r.stateful ? '  HOLDS DATA' : ''}`);
  }
  out.push(`Added (only in the CDK template): ${report.added.length}`);
  for (const r of report.added) out.push(`  + ${r.logicalId}  (${r.type})`);
  if (report.risks.length > 0) {
    out.push('Risks to check before you deploy:');
    for (const risk of report.risks) out.push(`  ~ ${risk}`);
  }
  return out.join('\n') + '\n';
}

/** Sets `"target": "cdk"` in the text of the config file, keeping the other keys, their order and the indentation. */
export function setTargetInConfig(before: string | undefined): string {
  if (before === undefined || before.trim() === '') return `${JSON.stringify({ version: 1, target: 'cdk' }, null, 2)}\n`;
  const raw = JSON.parse(before) as unknown;
  if (!isPlainObject(raw)) throw new ProjectError(`${CONFIG_FILE_NAME} is not a JSON object, so the target can't be set in it.`);
  // When the key is there once, only its value is replaced, so the rest of the file stays byte for byte.
  const matches = [...before.matchAll(/("target"\s*:\s*)"(?:[^"\\]|\\.)*"/g)];
  if (matches.length === 1 && typeof raw['target'] === 'string') {
    const edited = before.replace(matches[0][0], `${matches[0][1]}"cdk"`);
    const check = JSON.parse(edited) as Record<string, unknown>;
    if (check['target'] === 'cdk') return edited;
  }
  const indent = /^([ \t]+)"/m.exec(before)?.[1] ?? '  ';
  return `${JSON.stringify({ ...raw, target: 'cdk' }, null, indent)}${before.endsWith('\n') ? '\n' : ''}`;
}

/** The switch command. The command runner can be replaced, so tests never call AWS. */
export function switchCommands(deps: { run?: CommandRunner } = {}): Command[] {
  const command: Command = {
    name: 'switch',
    summary: 'Move a project from SAM to CDK, after checking that no data is lost',
    usage: 'aws-viz switch cdk [--stack <name>] [--sam-template <processed.json>] [--cdk-template <synthesised.json>] [--yes]',
    help:
      'Compares the template your stack runs on now (after the SAM transform) with the template CDK synthesises\n' +
      'for the same diagram, and lists what CloudFormation would keep, replace and add. If a resource that holds\n' +
      'data (a table, a bucket, a queue, ...) would be replaced, it stops and changes nothing. A nested stack counts as\n' +
      'holding data, because its own template is not read. Otherwise, after you\n' +
      `confirm, it sets "target": "cdk" in ${CONFIG_FILE_NAME}. Nothing in AWS is changed: with --stack, the template\n` +
      'is read with your own AWS CLI and profile (cloudformation:GetTemplate).',
    flags: {
      stack: { type: 'string', value: 'name', doc: 'Read the processed template of this deployed stack, using the AWS CLI.' },
      'sam-template': { type: 'string', value: 'file', doc: 'The processed template as a file, instead of --stack.' },
      'cdk-template': { type: 'string', value: 'file', doc: 'The template CDK synthesised. Defaults to the one in cdk.out.' },
      yes: { type: 'boolean', short: 'y', doc: 'Do not ask before changing the config.' },
      json: { type: 'boolean', doc: 'Print the comparison as JSON. Changes the config only with --yes.' },
      region: { type: 'string', value: 'name', doc: 'AWS region, with --stack.' },
      profile: { type: 'string', value: 'name', doc: 'AWS CLI profile, with --stack.' },
      plugins: { type: 'boolean', doc: 'Load the plugins named in the config. Plugins run code.' },
      'print-policy': { type: 'boolean', doc: 'Print the read-only IAM policy that --stack needs, and stop.' },
    },
    async run(ctx) {
      if (ctx.flags['print-policy']) {
        ctx.out(JSON.stringify(SWITCH_POLICY, null, 2) + '\n');
        return EXIT.ok;
      }
      if (ctx.args[0] !== 'cdk' || ctx.args.length !== 1) {
        ctx.err(`${ctx.args[0] === undefined ? 'Say what to switch to' : `'${ctx.args.join(' ')}' is not something aws-viz can switch to`}. The only switch is to CDK: aws-viz switch cdk\n`);
        return EXIT.problems;
      }
      const loaded = loadConfig(ctx.cwd);
      if (loaded.diagnostics.some((d) => d.severity === 'error')) {
        ctx.err(`${formatDiagnostics(loaded.diagnostics)}\n`);
        return EXIT.problems;
      }
      if (loaded.config.target === 'cdk') {
        ctx.out(`This project already has "target": "cdk" in ${CONFIG_FILE_NAME}. Nothing to do.\n`);
        return EXIT.ok;
      }
      if (loaded.config.target !== 'sam') {
        ctx.err(`This project has "target": "${loaded.config.target}". 'aws-viz switch cdk' checks a move from SAM to CDK only.\n`);
        return EXIT.problems;
      }
      const stack = text(ctx.flags['stack']);
      const samFile = text(ctx.flags['sam-template']);
      const cdkFile = text(ctx.flags['cdk-template']);
      if (stack !== undefined && samFile !== undefined) {
        ctx.err('Give --stack or --sam-template, not both.\n');
        return EXIT.problems;
      }

      // ---- 1. What is deployed now --------------------------------------------------------------
      const missing: string[] = [];
      let sam: unknown;
      let samSource = '';
      if (samFile !== undefined) {
        sam = readTemplateFile(ctx, samFile, '--sam-template');
        samSource = samFile;
        if (hasSamResources(sam)) {
          ctx.err(
            `'${samFile}' is the template as it was written, with SAM resources (AWS::Serverless::...) in it. The check needs the processed template: what CloudFormation holds after the SAM transform.\n` +
              'Get it with:\n  aws cloudformation get-template --stack-name <name> --template-stage Processed --query TemplateBody --output json > processed.json\nor let aws-viz fetch it: aws-viz switch cdk --stack <name>\n',
          );
          return EXIT.problems;
        }
      } else if (stack !== undefined) {
        try {
          const fetched = await getStackTemplate(stack, { run: processedOnly(deps.run ?? awsCli), ...(text(ctx.flags['region']) ? { region: text(ctx.flags['region'])! } : {}), ...(text(ctx.flags['profile']) ? { profile: text(ctx.flags['profile'])! } : {}) });
          sam = fetched.template;
          samSource = `stack '${stack}' (processed template)`;
        } catch (e) {
          if (!(e instanceof AwsCliError)) throw e;
          ctx.err(`${e.message}\n${e.hint && !/import --print-policy/.test(e.hint) ? `${e.hint}\n` : ''}${/import --print-policy/.test(e.hint ?? '') ? "Your AWS identity lacks a permission. 'aws-viz switch --print-policy' prints the read-only policy this needs.\n" : ''}`);
          return EXIT.problems;
        }
      } else {
        missing.push(
          'The template your stack runs on now. Name the deployed stack, and aws-viz reads its processed template with your AWS CLI:\n' +
            '    aws-viz switch cdk --stack <name>\n' +
            '  or save it yourself and pass the file:\n' +
            '    aws cloudformation get-template --stack-name <name> --template-stage Processed --query TemplateBody --output json > processed.json\n' +
            '    aws-viz switch cdk --sam-template processed.json',
        );
      }

      // ---- 2. What CDK would deploy -------------------------------------------------------------
      // Planning with the CDK target shows whether the diagram can be written as a CDK app at all, and which
      // hand edits in the SAM template the app would not have.
      let planned: Plan | undefined;
      let planProblem = '';
      try {
        planned = planProject({ root: ctx.cwd, plugins: ctx.flags['plugins'] === true, config: { ...loaded.config, target: 'cdk' } });
      } catch (e) {
        if (!(e instanceof ProjectError)) throw e;
        planProblem = e.message;
      }
      const edits: HandEdit[] = planned?.leftBehind ?? [];
      let cdk: unknown;
      let cdkSource = '';
      if (cdkFile !== undefined) {
        cdk = readTemplateFile(ctx, cdkFile, '--cdk-template');
        cdkSource = cdkFile;
      } else {
        const found = synthesised(ctx.cwd);
        if (found.length === 1) {
          cdk = readTemplateFile(ctx, found[0], 'cdk.out');
          cdkSource = found[0];
        } else if (found.length > 1) {
          missing.push(`The template CDK synthesised. cdk.out has ${found.length}: ${found.join(', ')}. Say which one with --cdk-template <file>.`);
        } else {
          const errors = planned?.changeSet.diagnostics.filter((d) => d.severity === 'error' && d.code !== 'AVZ425') ?? [];
          const problems = planProblem !== '' ? `\n  ${planProblem}` : errors.length > 0 ? `\n  The diagram has errors with the CDK target. Fix these first:\n${formatDiagnostics(errors)}` : '';
          const name = stack ?? '<name>';
          missing.push(
            'The template CDK synthesises for this diagram. aws-viz does not install or run CDK for you. Produce it in a copy of the project, so this one stays as it is:\n' +
              '    cp -R . ../cdk-check && cd ../cdk-check\n' +
              `    (in ${CONFIG_FILE_NAME} of the copy, set "target": "cdk")\n` +
              `    aws-viz generate --yes${edits.length > 0 ? " --accept-diagram '*'" : ''}\n` +
              '    npm install\n' +
              `    npx cdk synth -c stackName=${name} --no-staging --quiet\n` +
              '  Then, back in this folder:\n' +
              `    aws-viz switch cdk ${stack !== undefined ? `--stack ${stack}` : samFile !== undefined ? `--sam-template ${samFile}` : '--stack <name>'} --cdk-template ../cdk-check/cdk.out/${name}.template.json${problems}`,
          );
        }
      }
      if (missing.length > 0) {
        ctx.err(`The check compares two templates, and ${missing.length === 2 ? 'both are' : 'one is'} missing. Nothing was changed.\n\n${missing.map((m, i) => `${i + 1}. ${m}`).join('\n\n')}\n`);
        return EXIT.problems;
      }

      // ---- 3. Compare ---------------------------------------------------------------------------
      const report = checkSwitch(sam, cdk);
      if (report.kept.length === 0 && report.replaced.length > 0) {
        report.risks.push('No logical ID is the same in both templates. Check that they are for the same application and stack.');
      }
      const json = ctx.flags['json'] === true;
      const result = (switched: boolean): void => {
        if (json) ctx.out(JSON.stringify({ sam: samSource, cdk: cdkSource, ...report, handEdits: edits, switched }, null, 2) + '\n');
      };
      if (!json) {
        ctx.out(`Compared ${samSource} with ${cdkSource}.\n\n`);
        ctx.out(formatSwitchReport(report));
        ctx.out(`\n${report.message}\n`);
        if (planProblem !== '') ctx.out(`\nHand edits in ${loaded.config.template} could not be looked for: ${planProblem}\n`);
        if (edits.length > 0) {
          ctx.out(
            // Without a lock file the template is somebody's own, and nothing in it is an edit.
            `\nThe SAM template ${planned?.adopted ? `says ${edits.length === 1 ? 'something' : `${edits.length} things`} that the diagram does not, and` : `has ${edits.length === 1 ? 'an edit' : `${edits.length} edits`} made by hand`} that the CDK app will not have:\n${edits.map((e) => `  ! ${e.path}  (${planned?.adopted && e.change === 'changed' ? 'different' : e.change} in ${e.file})`).join('\n')}\n` +
              (edits.some(touchesAccess) ? 'Some of them decide who has access. Without them, what you deploy may be open to everyone.\n' : '') +
              "Make the same changes in lib/app-stack.ts before you deploy. The next 'aws-viz generate' stops until you confirm them with --accept-diagram.\n",
          );
        }
      }
      if (report.blocked) {
        result(false);
        const nested = report.replaced.filter((r) => r.stateful && r.type === 'AWS::CloudFormation::Stack');
        ctx.err(
          (json ? `${report.message}\n` : '') +
            `The switch was stopped, and ${CONFIG_FILE_NAME} was not changed.\n` +
            'To go on, make the CDK template keep the logical ID, the type and the listed properties of every resource marked HOLDS DATA ' +
            "(in lib/app-stack.ts, 'overrideLogicalId' sets a logical ID), synthesise again, and run this check again.\n" +
            (nested.length > 0
              ? `A nested stack (${nested.map((r) => r.logicalId).join(', ')}) can't be kept that way. Look at what is in it: ` +
                `aws cloudformation list-stack-resources --stack-name <its name or ARN>. If nothing there holds data you need, or you have moved it, set "target": "cdk" in ${CONFIG_FILE_NAME} yourself.\n`
              : ''),
        );
        return EXIT.problems;
      }

      // ---- 4. Switch ----------------------------------------------------------------------------
      if (!ctx.flags['yes'] && !(!json && ctx.interactive && (await ctx.confirm(`Set "target": "cdk" in ${CONFIG_FILE_NAME}?`)))) {
        result(false);
        if (!json) ctx.out(`${CONFIG_FILE_NAME} was not changed. Run the command again with --yes, or answer yes, to switch.\n`);
        return EXIT.ok;
      }
      const full = resolveInside(ctx.cwd, CONFIG_FILE_NAME);
      const before = fs.existsSync(full) ? fs.readFileSync(full, 'utf-8') : undefined;
      fs.writeFileSync(full, setTargetInConfig(before));
      result(true);
      if (!json) {
        ctx.out(
          `${before === undefined ? 'Created' : 'Updated'} ${CONFIG_FILE_NAME}: "target": "cdk".\n` +
            "Next: run 'aws-viz generate' to write the CDK app. Before you deploy, look at the change set CloudFormation makes ('npx cdk diff'): this check compares logical IDs, types and the properties that can't change in place, not every property.\n" +
            (readProjectFile(ctx.cwd, loaded.config.template) !== undefined
              ? `${loaded.config.template} stays in the project, but it is left over now: aws-viz no longer updates it, and drift no longer compares it.\n`
              : ''),
        );
      }
      return EXIT.ok;
    },
  };
  return [command];
}

export const commands: Command[] = switchCommands();
