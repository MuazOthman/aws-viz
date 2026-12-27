import * as fs from 'fs';
import * as path from 'path';
import { OIDC_TRUST_POLICY, PIPELINE_EXPLANATION, pipelineTemplate } from '../../core/ops/index.js';
import { loadConfig, resolveInside } from '../../node/project.js';
import { Command, EXIT, list } from '../command.js';

const pipeline: Command = {
  name: 'pipeline',
  summary: 'Create a deployment workflow for GitHub Actions',
  usage: 'aws-viz pipeline [--environments dev,prod] [--region <name>] [--stack-name <name>] [--print-trust-policy]',
  flags: {
    environments: { type: 'string', value: 'names', doc: 'Environments to deploy to, in order. Defaults to the ones in the config, or dev.' },
    region: { type: 'string', value: 'name', doc: 'AWS region to deploy to.' },
    'stack-name': { type: 'string', value: 'name', doc: 'CloudFormation stack name; the environment name is added to it.' },
    'print-trust-policy': { type: 'boolean', doc: 'Print the IAM trust policy the deployment role needs, and stop.' },
  },
  help: 'The workflow uses short-lived credentials through OpenID Connect: no AWS keys are stored in GitHub. Existing files are never replaced.',
  run(ctx) {
    if (ctx.flags['print-trust-policy']) {
      ctx.out(`${typeof OIDC_TRUST_POLICY === 'string' ? OIDC_TRUST_POLICY : JSON.stringify(OIDC_TRUST_POLICY, null, 2)}\n`);
      return EXIT.ok;
    }
    const configured = Object.keys(loadConfig(ctx.cwd).config.environments);
    const environments = list(ctx.flags['environments']).length > 0 ? list(ctx.flags['environments']) : configured.length > 0 ? configured : ['dev'];
    const files = pipelineTemplate('github', {
      environments,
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
    ctx.out(`\n${PIPELINE_EXPLANATION}\n`);
    return EXIT.ok;
  },
};

export const commands: Command[] = [pipeline];
