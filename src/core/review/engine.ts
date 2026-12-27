import type { Config } from '../config.js';
import { createContext } from '../context.js';
import { Diagnostics } from '../diagnostics.js';
import type { Catalog, ReviewRule } from '../kinds/registry.js';
import { withoutMissing } from '../managed.js';
import type { AppModel, Connection, Diagnostic, Resource, ShapeRef } from '../model.js';
import { BUILT_IN_RULES } from './codes.js';
import { accept, extendContext, ReviewArea } from './context.js';

export interface ReviewInput {
  model: AppModel;
  config: Config;
  catalog: Catalog;
  /** The wanted SAM template as data, from `emitSam` (`Plan.template`). Template checks are skipped without it. */
  template?: Record<string, unknown>;
  /** template.yaml on disk, parsed with `readYaml(text).value`, to detect hand edits. Anything but an object is ignored. */
  currentTemplate?: unknown;
}

/** Built-in rules, then the rules of plugins. A plugin rule with the code of a built-in rule replaces it. */
export function rulesFor(catalog?: Catalog): ReviewRule[] {
  const extra = catalog?.reviewRules ?? [];
  const replaced = new Set(extra.map((r) => r.code));
  return [...BUILT_IN_RULES.filter((r) => !replaced.has(r.code)), ...extra];
}

/** The area of a finding, from the rule with its code. Undefined for codes that are not review rules. */
export function areaOf(code: string, catalog?: Catalog): ReviewArea | undefined {
  return rulesFor(catalog).find((r) => r.code === code)?.area;
}

const cellOf = (s: ShapeRef) => `${s.file}\u0000${s.pageId}\u0000${s.cellId}`;
const isResource = (x: Resource | Connection): x is Resource => 'logicalId' in x;

/**
 * Reviews the architecture in a model. Pure: reads the model and the templates as data, returns findings.
 *
 * A finding is left out when a shape it is about has `aws-viz.ignore` for its code, or when the config
 * has `rules: { CODE: 'off' }`; `rules` can also change the severity of a code.
 */
export function review(input: ReviewInput): Diagnostic[] {
  const { config, catalog } = input;
  const model = withoutMissing(input.model);
  const diagnostics = new Diagnostics(config.rules);
  const rules = rulesFor(catalog);
  const severities = new Map(rules.map((r) => [r.code, r.severity]));
  const byId = new Map(model.resources.map((r) => [r.id, r]));
  const ctx = extendContext(createContext(model, config, catalog, diagnostics), input.template, input.currentTemplate);

  // Like `createContext().diag`, but the severity comes from the rule, so a rule needs no entry in CODES.
  ctx.diag = (code, message, on, hint, fix) => {
    const only = on.find((x) => x.existing !== undefined);
    if (only) {
      // aws-viz writes nothing for it, so a property on it would change nothing.
      const cells = new Set(on.filter((x) => x.existing !== undefined).flatMap((x) => x.shapes.map(cellOf)));
      if ((fix as Diagnostic['fix'])?.edits.some((e) => e.shape !== undefined && cells.has(cellOf(e.shape)))) fix = undefined;
      const place = `The ${isResource(only) ? 'shape' : 'arrow'} stands for ${only.existing} in the template, which aws-viz leaves as it is: change it there`;
      hint = on.every((x) => x.existing !== undefined) ? `${place}, or ${accept(code, isResource(only) ? 'the shape' : 'either shape')}.` : `${hint !== undefined ? `${hint} ` : ''}${place}.`;
    }
    const shapes: ShapeRef[] = [];
    const ignored: Record<string, string> = {};
    for (const x of on) {
      shapes.push(...x.shapes);
      if (isResource(x)) Object.assign(ignored, x.ignored);
      else Object.assign(ignored, byId.get(x.from)?.ignored ?? {}, byId.get(x.to)?.ignored ?? {});
    }
    const severity = severities.get(code);
    diagnostics.add({ code, message, shapes, ...(severity ? { severity } : {}), ...(hint ? { hint } : {}), ...(fix ? { fix } : {}) }, ignored);
  };

  const builtIn = new Set<ReviewRule>(BUILT_IN_RULES);
  for (const rule of rules) {
    if (config.rules[rule.code] === 'off') continue;
    if (builtIn.has(rule)) {
      rule.check(ctx);
      continue;
    }
    try {
      rule.check(ctx);
    } catch (e) {
      // A plugin rule that fails must not hide the findings of the others.
      diagnostics.add({ code: rule.code, severity: 'warning', message: `The review rule ${rule.code} ('${rule.title}') failed: ${e instanceof Error ? e.message : String(e)}`, hint: 'This rule comes from a plugin. Report the problem to its author.' });
    }
  }
  return diagnostics.items;
}
