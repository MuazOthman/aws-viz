import type { Config } from './config.js';
import { Diagnostics } from './diagnostics.js';
import type { Catalog, EmitContext, KindDefinition, ModelContext } from './kinds/registry.js';
import { AppModel, Connection, Diagnostic, Resource, ShapeRef } from './model.js';
import { normaliseLabel } from './names.js';
import type { TemplateBuilder } from './emit/template.js';

function isResource(x: Resource | Connection): x is Resource {
  return 'logicalId' in x;
}

/** Turns an Fn::Sub string into the simplest CloudFormation value that means the same. */
export function subToCfn(text: string): unknown {
  if (!text.includes('${')) return text;
  const ref = /^\$\{([A-Za-z0-9:]+)\}$/.exec(text);
  if (ref) return { Ref: ref[1] };
  const att = /^\$\{([A-Za-z0-9]+)\.([A-Za-z0-9.]+)\}$/.exec(text);
  if (att) return { 'Fn::GetAtt': [att[1], att[2]] };
  return { 'Fn::Sub': text };
}

export function createContext(model: AppModel, config: Config, catalog: Catalog, diagnostics: Diagnostics): ModelContext {
  const byId = new Map(model.resources.map((r) => [r.id, r]));
  const out = new Map<string, Connection[]>();
  const inc = new Map<string, Connection[]>();
  for (const c of model.connections) {
    (out.get(c.from) ?? out.set(c.from, []).get(c.from)!).push(c);
    (inc.get(c.to) ?? inc.set(c.to, []).get(c.to)!).push(c);
  }
  const kindOf = (r: Resource): KindDefinition => {
    const k = catalog.kind(r.kind);
    if (!k) throw new Error(`Unknown kind ${r.kind}`);
    return k;
  };
  const external = (r: Resource): string | undefined => {
    const e = r.settings['external'];
    return typeof e === 'string' && e !== '' ? e : undefined;
  };
  const ctx: ModelContext = {
    model,
    config,
    catalog,
    diagnostics,
    resource(id) {
      const r = byId.get(id);
      if (!r) throw new Error(`Unknown resource ${id}`);
      return r;
    },
    outgoing: (r) => out.get(r.id) ?? [],
    incoming: (r) => inc.get(r.id) ?? [],
    kindOf,
    byName(name, kind) {
      const n = normaliseLabel(name);
      const resources = kind === undefined ? model.resources : model.resources.filter((r) => r.kind === kind);
      return resources.find((r) => r.logicalId === name) ?? resources.find((r) => normaliseLabel(r.label) === n);
    },
    container: (id) => (id === undefined ? undefined : model.containers.find((c) => c.id === id)),
    refSub(r) {
      const e = external(r);
      if (e !== undefined && kindOf(r).externalRef) return kindOf(r).externalRef!(e, r);
      if (e !== undefined) return e.startsWith('arn:') ? e.slice(Math.max(e.lastIndexOf(':'), e.lastIndexOf('/')) + 1) : e;
      return kindOf(r).refSub?.(r) ?? `\${${r.logicalId}}`;
    },
    arnSub(r) {
      const e = external(r);
      if (e !== undefined && e.startsWith('arn:')) return e;
      if (e !== undefined && kindOf(r).externalArn) return kindOf(r).externalArn!(e, r);
      return kindOf(r).arnSub?.(r) ?? `\${${r.logicalId}.Arn}`;
    },
    diag(code, message, on, hint, fix) {
      const shapes: ShapeRef[] = [];
      const ignored: Record<string, string> = {};
      for (const x of on) {
        shapes.push(...x.shapes);
        if (isResource(x)) Object.assign(ignored, x.ignored);
        else {
          Object.assign(ignored, byId.get(x.from)?.ignored ?? {}, byId.get(x.to)?.ignored ?? {});
        }
      }
      const d: Parameters<Diagnostics['add']>[0] = { code, message, shapes };
      if (hint) d.hint = hint;
      if (fix) d.fix = fix as Diagnostic['fix'];
      diagnostics.add(d, ignored);
    },
  };
  return ctx;
}

export function createEmitContext(base: ModelContext, t: TemplateBuilder): EmitContext {
  return {
    ...base,
    t,
    ref: (r) => subToCfn(base.refSub(r)),
    arn: (r) => subToCfn(base.arnSub(r)),
    sub: subToCfn,
  };
}
