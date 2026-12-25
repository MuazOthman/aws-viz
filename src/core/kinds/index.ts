import { withContractSettings } from '../contracts/settings';
import { Catalog, Plugin } from './registry';
import { network } from './aws/network';
import { serverless } from './aws/serverless';
import { appsync } from './aws/appsync';
import { bedrock } from './aws/bedrock';
import { cloudfront } from './aws/cloudfront';
import { cognito } from './aws/cognito';
import { ecs } from './aws/ecs';
import { eventing } from './aws/eventing';
import { kinesis } from './aws/kinesis';
import { secrets } from './aws/secrets';
import { stepFunctions } from './aws/stepfunctions';
import { python } from '../languages/python';
import { typescript } from '../languages/typescript';
import { cdk, sam, terraform } from '../targets';

export * from './registry';
export type * from './hooks';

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
