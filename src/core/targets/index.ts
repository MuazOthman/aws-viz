import { CDK_GENERATED_STACK, emitCdk } from '../emit/cdk/index.js';
import { emitTerraform } from '../emit/terraform/index.js';
import { ESBUILD } from '../emit/versions.js';
import { FUNCTION } from '../kinds/aws/helpers.js';
import { defineTarget } from './types.js';

export * from './types.js';

/** What `sam build` needs to find the template. SAM looks for template.yaml, .yml and .json by itself. */
export function samBuildArguments(template: string): string[] {
  if (/^(\.\/)?template\.(ya?ml|json)$/.test(template)) return ['build'];
  return ['build', '--template', /^[\w./-]+$/.test(template) ? template : `"${template.replace(/["$`\\]/g, '\\$&')}"`];
}

/**
 * The style of the HTTP API when the lock file has none yet: the one the CDK app has now. For a new app, a project
 * with a SAM template was deployed with it, and keeps its API address only with an OpenAPI document.
 */
function httpApiStyle(stack: string | undefined, template: string | undefined): 'routes' | 'openapi' {
  if (stack?.includes('this.httpApi')) return stack.includes(".addPropertyDeletionOverride('ProtocolType')") ? 'openapi' : 'routes';
  return template !== undefined ? 'openapi' : 'routes';
}

export const sam = defineTarget({
  name: 'sam',
  title: 'AWS SAM',
  stacks: true,
  environments: true,
  mergesTemplate: true,
  deploy: 'aws-viz deploy',
  // The template is merged by the planner, which every target relies on to work out changes.
  emit(ctx) {
    // SAM installs only `dependencies` before it looks for esbuild, so among the devDependencies it would not be found.
    const esbuild = ctx.model.resources.some((r) => r.kind === FUNCTION && ctx.artifactOf(r).sam.metadata?.['BuildMethod'] === 'esbuild');
    return { scripts: { build: ['sam', ...samBuildArguments(ctx.config.template)].join(' ') }, ...(esbuild ? { dependencies: { esbuild: ESBUILD } } : {}) };
  },
});

export const cdk = defineTarget({
  name: 'cdk',
  title: 'AWS CDK (TypeScript)',
  npm: true,
  partial: true,
  deploy: 'npx cdk deploy',
  emit(ctx) {
    const httpApi = ctx.httpApi ?? httpApiStyle(ctx.read(CDK_GENERATED_STACK), ctx.read(ctx.config.template));
    return { ...emitCdk(ctx.model, ctx.config, ctx.catalog, ctx.diagnostics, { httpApi }), httpApi };
  },
});

export const terraform = defineTarget({
  name: 'terraform',
  title: 'Terraform',
  partial: true,
  deploy: 'bash infra/build.sh && terraform -chdir=infra apply',
  emit: (ctx) => emitTerraform(ctx.model, ctx.config, ctx.catalog, ctx.diagnostics),
});
