import { Catalog, Plugin } from './registry';
import { serverless } from './aws/serverless';

export * from './registry';

/** The services built into aws-viz. */
export const builtInPlugins: Plugin[] = [serverless];

export function defaultCatalog(extra: Plugin[] = []): Catalog {
  const catalog = new Catalog();
  for (const p of builtInPlugins) catalog.register(p);
  for (const p of extra) catalog.register(p);
  return catalog;
}
