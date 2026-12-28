import { withContractSettings } from '../contracts/settings.js';
import { Catalog, Plugin } from './registry.js';
import { network } from './aws/network.js';
import { serverless } from './aws/serverless.js';
import { appsync } from './aws/appsync.js';
import { bedrock } from './aws/bedrock.js';
import { cloudfront } from './aws/cloudfront.js';
import { cognito } from './aws/cognito.js';
import { ecs } from './aws/ecs.js';
import { eventing } from './aws/eventing.js';
import { kinesis } from './aws/kinesis.js';
import { secrets } from './aws/secrets.js';
import { stepFunctions } from './aws/stepfunctions.js';
import { python } from '../languages/python.js';
import { typescript } from '../languages/typescript.js';
import { cdk, sam, terraform } from '../targets/index.js';

export * from './registry.js';
export type * from './hooks.js';

/** The languages and frameworks built into aws-viz. They use the same definitions a plugin does. */
export const builtInOutputs: Plugin = { name: 'aws-viz-outputs', languages: [typescript, python], targets: [sam, cdk, terraform] };

/** Everything built into aws-viz. */
export const builtInPlugins: Plugin[] = [builtInOutputs, serverless, network, stepFunctions, cognito, cloudfront, kinesis, appsync, secrets, eventing, bedrock, ecs];

export function defaultCatalog(extra: Plugin[] = []): Catalog {
  const catalog = new Catalog();
  for (const p of builtInPlugins) catalog.register(p);
  for (const p of extra) catalog.register(p);
  // Shapes and arrows that carry events accept schema=<file>, for generated types and validators.
  return withContractSettings(catalog);
}

/**
 * Adds the built-in languages and frameworks a catalog lacks, and replaces nothing it already has.
 * A catalog put together by hand, from kinds only, can then still be planned.
 */
export function withBuiltInOutputs(catalog: Catalog): Catalog {
  for (const l of builtInOutputs.languages ?? []) if (!catalog.language(l.name)) catalog.addLanguage(l);
  for (const t of builtInOutputs.targets ?? []) if (!catalog.target(t.name)) catalog.addTarget(t);
  return catalog;
}
