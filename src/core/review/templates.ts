import type { Config } from '../config.js';
import type { Plan } from '../plan.js';
import { isPlainObject } from '../util.js';
import { readYaml } from '../yaml/cfn.js';
import { resourcesOf } from './context.js';
import type { ReviewInput } from './engine.js';

/** The main template with the resources of the nested ones, which have files of their own. */
function join(main: Record<string, unknown>, nested: Array<Record<string, unknown>>): Record<string, unknown> {
  return nested.length === 0 ? main : { ...main, Resources: Object.assign({}, resourcesOf(main), ...nested.map(resourcesOf)) };
}

/**
 * The templates `review` looks at: the wanted one, and the one on disk with its hand edits, each together with
 * its nested stacks. `read` reads a file of the project, as for `plan`.
 *
 * A file that is missing or can't be read as YAML is left out (`plan` reports the second as AVZ408), and the wanted
 * version of its resources is reviewed.
 */
export function templatesForReview(p: Pick<Plan, 'catalog' | 'template' | 'stackTemplates'>, config: Config, read: (path: string) => string | undefined): Required<Pick<ReviewInput, 'template'>> & Pick<ReviewInput, 'currentTemplate'> {
  const template = join(p.template, Object.values(p.stackTemplates));
  // Only SAM has a template that people edit. With another target, one that is still there is not what is deployed.
  if (p.catalog.target(config.target)?.mergesTemplate !== true) return { template };
  const parse = (file: string): Record<string, unknown> | undefined => {
    const text = read(file);
    const parsed = text !== undefined && text.trim() !== '' ? readYaml(text) : undefined;
    return parsed && parsed.errors.length === 0 && isPlainObject(parsed.value) ? parsed.value : undefined;
  };
  const main = parse(config.template);
  const nested = Object.keys(p.stackTemplates).sort().map(parse).filter((t) => t !== undefined);
  if (!main && nested.length === 0) return { template };
  return { template, currentTemplate: join(main ?? {}, nested) };
}
