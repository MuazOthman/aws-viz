import type { Diagnostics } from '../diagnostics.js';
import type { AppModel, Resource } from '../model.js';
import { getAt, isPlainObject } from '../util.js';
import { dependencyGraph, findCycles, Reference, referencesIn } from './graph.js';
import type { SamOutput } from './sam.js';

/** The main template, and the nested ones by file. */
export interface TemplateSet {
  root: unknown;
  children: Record<string, unknown>;
}

type Section = Record<string, Record<string, unknown>>;
const section = (template: unknown, name: string): Section => {
  const all = getAt(template, [name]);
  return isPlainObject(all) ? (Object.fromEntries(Object.entries(all).filter(([, x]) => isPlainObject(x))) as Section) : {};
};

/** One template, and how the main one uses it. */
interface Scope {
  /** Logical ID of the nested stack. Undefined for the main template. */
  stack?: string;
  template: unknown;
  inputs: Record<string, unknown>;
  /** Logical ID → name in the graph: the same, unless another template has the ID too. */
  names: Map<string, string>;
}

interface Loops {
  /** Resources that need each other, whatever templates they are in. */
  resources: string[][];
  /** Entries of the main template that need each other only because of what is together in a nested stack. */
  stacks: string[][];
}

/** The loops in templates as CloudFormation would see them. A value that goes from one template to another is followed. */
function loopsIn({ root, children }: TemplateSet): Loops {
  const main: Scope = { template: root, inputs: {}, names: new Map() };
  const nested = new Map<string, Scope>();
  for (const [stack, body] of Object.entries(section(root, 'Resources'))) {
    const location = getAt(body, ['Properties', 'Location']);
    const file = body['Type'] !== 'AWS::Serverless::Application' || typeof location !== 'string' ? undefined : Object.keys(children).find((f) => `./${f.split('/').pop()}` === location);
    const inputs = getAt(body, ['Properties', 'Parameters']);
    if (file !== undefined) nested.set(stack, { stack, template: children[file], inputs: isPlainObject(inputs) ? inputs : {}, names: new Map() });
  }
  const all: Section = {};
  const scopeOf = new Map<string, Scope>();
  for (const scope of [main, ...nested.values()]) {
    for (const [id, body] of Object.entries(section(scope.template, 'Resources'))) {
      if (scope === main && nested.has(id)) continue;
      const name = scopeOf.has(id) ? `${scope.stack}.${id}` : id;
      scope.names.set(id, name);
      scopeOf.set(name, scope);
      all[name] = body;
    }
  }
  const resolve = (scope: Scope, ref: Reference, seen: Set<string>): string[] => {
    const own = scope.names.get(ref.name);
    if (own !== undefined) return [own];
    const step = `${scope.stack ?? ''}|${ref.name}|${ref.attribute ?? ''}`;
    if (seen.has(step)) return [];
    seen.add(step);
    const into = scope === main ? nested.get(ref.name) : undefined;
    const output = /^Outputs\.(.+)$/.exec(ref.attribute ?? '')?.[1];
    // That a whole stack waits for something is a matter between the entries of the main template, below.
    if (into) return output === undefined ? [] : referencesIn(getAt(into.template, ['Outputs', output, 'Value'])).flatMap((r) => resolve(into, r, seen));
    return Object.hasOwn(scope.inputs, ref.name) ? referencesIn(scope.inputs[ref.name]).flatMap((r) => resolve(main, r, seen)) : [];
  };
  const resources = findCycles(dependencyGraph(all, (ref, user) => resolve(scopeOf.get(user)!, ref, new Set())));
  const covered = resources.map((loop) => new Set(loop.map((name) => scopeOf.get(name)!.stack ?? name)));
  const stacks = findCycles(dependencyGraph(section(root, 'Resources'))).filter((loop) => !covered.some((names) => loop.every((name) => names.has(name))));
  return { resources, stacks };
}

/**
 * Resources that need each other can't be created. Only the finished templates show a loop that goes through several
 * arrows. `templates` are what is deployed, with hand edits, so an edit that breaks a loop counts, and so does one that
 * closes it. `drawn` is what the diagram alone asks for.
 */
export function reportLoops(templates: TemplateSet, drawn: TemplateSet, { owners, clashes }: Pick<SamOutput, 'owners' | 'clashes'>, model: AppModel, file: string, diagnostics: Diagnostics): void {
  const byId = new Map(model.resources.map((r) => [r.id, r]));
  const boxes = new Map(model.containers.filter((c) => c.kind === 'stack' && c.stackId !== undefined).map((c) => [c.stackId!, c]));
  const ownerOf = (name: string): Resource | undefined => byId.get(owners[name.slice(name.lastIndexOf('.') + 1)]);
  const found = loopsIn(templates);
  if (found.resources.length + found.stacks.length === 0) return;
  const before = loopsIn(drawn);
  const add = (code: string, loop: string[], known: string[][], message: string, hint: string, shapes: Resource['shapes'], ignored: Record<string, string>) => {
    const byHand = !known.some((other) => loop.every((name) => other.includes(name)));
    const edit = byHand ? { file, hint: `The diagram alone has no such loop: an edit in the template closes it. Take that edit out. Or: ${hint.charAt(0).toLowerCase()}${hint.slice(1)}` } : { hint };
    diagnostics.add({ code, message, ...edit, shapes }, ignored);
  };
  for (const loop of found.resources) {
    // Two resources under one name look like a loop, and are reported already.
    if (loop.some((name) => clashes.includes(name))) continue;
    const drawnAs = loop.map(ownerOf);
    // Nothing aws-viz writes is part of it, so it is not ours to judge.
    if (drawnAs.every((r) => r === undefined)) continue;
    const steps = loop.map((name, i) => (drawnAs[i] ? `'${drawnAs[i].label}'` : name)).filter((x, i, all) => x !== all[i - 1]);
    const inside = new Set(drawnAs.map((r) => r?.id));
    const arrows = model.connections.filter((c) => inside.has(c.from) && inside.has(c.to));
    add(
      'AVZ351',
      loop,
      before.resources,
      steps.length === 1
        ? `${steps[0]} uses itself. Its name would have to be known before it exists, so CloudFormation can't create it.`
        : `${steps.join(' → ')} need each other. Each would have to exist before the other, so CloudFormation can't create them.`,
      'Break the loop with something that stands on its own: send to a queue, topic or event bus, and let that start the next function.',
      [...arrows.flatMap((c) => c.shapes), ...drawnAs.slice(1).flatMap((r) => r?.shapes.slice(0, 1) ?? [])],
      Object.assign({}, ...drawnAs.map((r) => r?.ignored ?? {})) as Record<string, string>,
    );
  }
  // Stacks that need each other can't be deployed, whether directly or through other stacks and what is outside any.
  for (const loop of found.stacks) {
    const inLoop = loop.slice(1);
    if (!inLoop.some((name) => boxes.has(name) || ownerOf(name))) continue;
    const named = (name: string) => `'${boxes.get(name)?.label || ownerOf(name)?.label || name}'`;
    add(
      'AVZ213',
      loop,
      before.stacks,
      inLoop.length === 2 && inLoop.every((name) => boxes.has(name))
        ? `The stacks ${[...inLoop].sort().map(named).join(' and ')} each use something from the other, so neither can be deployed first.`
        : `${loop.map((name) => (boxes.has(name) ? `the stack ${named(name)}` : named(name))).join(' → ').replace(/^t/, 'T')} need each other, so none of them can be deployed first.`,
      'Move the resources that depend on each other into the same stack box.',
      inLoop.flatMap((name) => boxes.get(name)?.shapes ?? ownerOf(name)?.shapes ?? []),
      {},
    );
  }
}
