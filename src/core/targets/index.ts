import { emitCdk } from '../emit/cdk/index.js';
import { emitTerraform } from '../emit/terraform/index.js';
import { defineTarget } from './types.js';

export * from './types.js';

export const sam = defineTarget({
  name: 'sam',
  title: 'AWS SAM',
  stacks: true,
  environments: true,
  mergesTemplate: true,
  deploy: 'aws-viz deploy',
  // The template is merged by the planner, which every target relies on to work out changes.
  emit: () => ({ scripts: { build: 'sam build' } }),
});

export const cdk = defineTarget({
  name: 'cdk',
  title: 'AWS CDK (TypeScript)',
  npm: true,
  deploy: 'npx cdk deploy',
  // Keeping the HTTP API as an OpenAPI body means a project that was deployed with SAM keeps its API address.
  emit: (ctx) => emitCdk(ctx.model, ctx.config, ctx.catalog, ctx.diagnostics, { httpApi: ctx.read(ctx.config.template) !== undefined ? 'openapi' : 'routes' }),
});

export const terraform = defineTarget({
  name: 'terraform',
  title: 'Terraform',
  deploy: 'bash infra/build.sh && terraform -chdir=infra apply',
  emit: (ctx) => emitTerraform(ctx.model, ctx.config, ctx.catalog, ctx.diagnostics),
});
