import type { Config } from '../config';
import { createContext } from '../context';
import type { Diagnostics } from '../diagnostics';
import { buildBlueprint, UNSUPPORTED_CODE } from '../emit/cdk/blueprint';
import type { SamOutput } from '../emit/sam';
import { languageOf, runtimeOf } from '../kinds/aws/helpers';
import type { Catalog } from '../kinds/registry';
import type { AppModel } from '../model';
import { clone } from '../util';
import type { TargetContext, TargetDefinition } from './types';

/** Everything a target may look at. The template is a copy, so a target can take it apart. */
export function createTargetContext(target: TargetDefinition, model: AppModel, config: Config, catalog: Catalog, diagnostics: Diagnostics, sam: SamOutput, read: (path: string) => string | undefined): TargetContext {
  const base = createContext(model, config, catalog, diagnostics);
  return {
    ...base,
    template: clone(sam.template),
    owners: { ...sam.owners },
    blueprint: (options = {}) => buildBlueprint(model, config, catalog, diagnostics, target.title, target.name, options.cloudFormation === true),
    runtimeOf: (fn) => runtimeOf(fn, base),
    languageOf: (fn) => languageOf(fn, base),
    artifactOf(fn) {
      const folder = `${config.handlers.directory}/${fn.logicalId}`;
      return languageOf(fn, base)?.artifact(fn, config) ?? { sam: { codeUri: `${folder}/`, handler: 'handler.handler' }, code: { folder, handler: 'handler.handler' } };
    },
    read,
    unsupported: (message, on, hint) => base.diag(UNSUPPORTED_CODE, message, on, hint),
  };
}
