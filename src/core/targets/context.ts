import type { Config } from '../config.js';
import { createContext } from '../context.js';
import type { Diagnostics } from '../diagnostics.js';
import { buildBlueprint, UNSUPPORTED_CODE } from '../emit/cdk/blueprint.js';
import type { SamOutput } from '../emit/sam.js';
import { languageOf, runtimeOf } from '../kinds/aws/helpers.js';
import type { Catalog } from '../kinds/registry.js';
import { managedModel } from '../managed.js';
import type { AppModel } from '../model.js';
import { clone } from '../util.js';
import type { TargetContext, TargetDefinition } from './types.js';

/** Everything a target may look at. The template is a copy, so a target can take it apart. */
export function createTargetContext(target: TargetDefinition, whole: AppModel, config: Config, catalog: Catalog, diagnostics: Diagnostics, sam: SamOutput, read: (path: string) => string | undefined, httpApi?: TargetContext['httpApi']): TargetContext {
  const model = managedModel(whole);
  const base = createContext(model, config, catalog, diagnostics);
  return {
    ...base,
    template: clone(sam.template),
    owners: Object.assign(Object.create(null) as Record<string, string>, sam.owners),
    blueprint: (options = {}) => buildBlueprint(model, config, catalog, diagnostics, target.title, target.name, options.cloudFormation === true),
    runtimeOf: (fn) => runtimeOf(fn, base),
    languageOf: (fn) => languageOf(fn, base),
    artifactOf(fn) {
      const folder = `${config.handlers.directory}/${fn.logicalId}`;
      return languageOf(fn, base)?.artifact(fn, config) ?? { sam: { codeUri: `${folder}/`, handler: 'handler.handler' }, code: { folder, handler: 'handler.handler' } };
    },
    read,
    ...(httpApi ? { httpApi } : {}),
    unsupported: (message, on, hint) => base.diag(UNSUPPORTED_CODE, message, on, hint),
  };
}
