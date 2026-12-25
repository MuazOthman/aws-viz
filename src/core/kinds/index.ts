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

export * from './registry';

/** The services built into aws-viz. */
export const builtInPlugins: Plugin[] = [serverless, network, stepFunctions, cognito, cloudfront, kinesis, appsync, secrets, eventing, bedrock, ecs];

export function defaultCatalog(extra: Plugin[] = []): Catalog {
  const catalog = new Catalog();
  for (const p of builtInPlugins) catalog.register(p);
  for (const p of extra) catalog.register(p);
  // Shapes and arrows that carry events accept schema=<file>, for generated types and validators.
  return withContractSettings(catalog);
}
