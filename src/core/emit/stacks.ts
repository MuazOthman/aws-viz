import type { Config } from '../config.js';
import { Diagnostics } from '../diagnostics.js';
import { AppModel, Container, Resource } from '../model.js';
import { clone, isPlainObject } from '../util.js';
import { dependencyGraph, findCycles } from './graph.js';
import { Template } from './template.js';

/**
 * Splits one template into a parent and nested stacks, one for each box with `aws-viz.kind=stack`.
 * A reference that crosses a stack boundary becomes a parameter of the stack that uses it, and an
 * output of the stack that owns it. Everything else is left exactly as the emitters produced it.
 */
export interface SplitResult {
  root: Template;
  /** File name → template of a nested stack. */
  children: Record<string, Template>;
  /** Logical ID → file it is in. */
  location: Record<string, string>;
  /** Logical ID → logical ID of the nested stack it is in. Not listed: it is in the parent. */
  stack: Record<string, string>;
}

export function stackFileName(rootFile: string, stackId: string): string {
  const dot = rootFile.lastIndexOf('.');
  return dot > 0 ? `${rootFile.slice(0, dot)}.${stackId}${rootFile.slice(dot)}` : `${rootFile}.${stackId}`;
}

/** The stack box a resource is drawn in. Undefined: it belongs to the parent. */
export function stackOf(r: Resource, model: AppModel): Container | undefined {
  const byId = new Map(model.containers.map((c) => [c.id, c]));
  let c = r.containerId ? byId.get(r.containerId) : undefined;
  for (let depth = 0; c && depth < 20; depth++) {
    if (c.kind === 'stack') return c;
    c = c.parentId ? byId.get(c.parentId) : undefined;
  }
  return undefined;
}

interface Reference {
  name: string;
  attribute?: string;
}

/** Calls `visit` for every reference to a logical ID in `names`, and replaces it with what `visit` returns. */
function rewrite(node: unknown, names: Set<string>, visit: (ref: Reference) => string | undefined, insideSub = false): unknown {
  if (Array.isArray(node)) return node.map((x) => rewrite(x, names, visit));
  if (!isPlainObject(node)) return node;
  const keys = Object.keys(node);
  if (keys.length === 1) {
    const [key] = keys;
    const value = node[key];
    if (key === 'Ref' && typeof value === 'string' && names.has(value)) {
      const to = visit({ name: value });
      return to === undefined ? node : { Ref: to };
    }
    if (key === 'Fn::GetAtt') {
      const [name, ...rest] = Array.isArray(value) ? (value as string[]) : String(value).split('.');
      if (names.has(name)) {
        const to = visit({ name, attribute: rest.join('.') });
        return to === undefined ? node : { Ref: to };
      }
      return node;
    }
    if (key === 'Fn::Sub') {
      const replaceIn = (text: string) =>
        text.replace(/\$\{([A-Za-z0-9]+)(?:\.([A-Za-z0-9.]+))?\}/g, (whole, name: string, attribute?: string) => {
          if (!names.has(name)) return whole;
          const to = visit(attribute ? { name, attribute } : { name });
          return to === undefined ? whole : `\${${to}}`;
        });
      if (typeof value === 'string') return { 'Fn::Sub': replaceIn(value) };
      if (Array.isArray(value) && typeof value[0] === 'string') return { 'Fn::Sub': [replaceIn(value[0]), rewrite(value[1], names, visit)] };
      return node;
    }
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node)) {
    if (k === 'DependsOn' && !insideSub) {
      // For a dependency, `visit` returns undefined when it can't be written in this template.
      const list = [...new Set(([] as unknown[]).concat(v).map((x) => (typeof x === 'string' && names.has(x) ? visit({ name: x, attribute: '#depends' }) : x)))].filter((x) => x !== undefined);
      if (list.length > 0) out[k] = Array.isArray(v) ? list : list[0];
      continue;
    }
    out[k] = rewrite(v, names, visit);
  }
  return out;
}

const parameterName = (ref: Reference) => `${ref.name}${(ref.attribute ?? '').replace(/[^A-Za-z0-9]/g, '')}`;
const original = (ref: Reference): unknown => (ref.attribute ? { 'Fn::GetAtt': [ref.name, ref.attribute] } : { Ref: ref.name });

export function splitStacks(template: Template, owners: Record<string, string>, model: AppModel, config: Config, diagnostics: Diagnostics): SplitResult {
  const stacks = model.containers.filter((c) => c.kind === 'stack');
  const result: SplitResult = { root: template, children: {}, location: Object.create(null) as Record<string, string>, stack: Object.create(null) as Record<string, string> };
  const resources = (isPlainObject(template['Resources']) ? template['Resources'] : {}) as Record<string, Record<string, unknown>>;
  for (const name of Object.keys(resources)) result.location[name] = config.template;
  if (stacks.length === 0) return result;

  const byId = new Map(model.resources.map((r) => [r.id, r]));
  const stackIds = new Map<string, string>();
  const taken = new Set(Object.keys(resources));
  // A box that has its ID already keeps it, whatever other boxes are called.
  for (const s of stacks) {
    if (s.stackId === undefined || taken.has(s.stackId)) continue;
    taken.add(s.stackId);
    stackIds.set(s.id, s.stackId);
  }
  for (const s of [...stacks].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    if (stackIds.has(s.id)) continue;
    let id = `${s.logicalId || 'Nested'}Stack`.replace(/StackStack$/, 'Stack');
    for (let n = 2; taken.has(id); n++) id = `${s.logicalId}Stack${n}`;
    taken.add(id);
    stackIds.set(s.id, id);
  }
  const home = new Map<string, string | undefined>(); // logical ID → stack container id (undefined = parent)
  for (const name of Object.keys(resources)) {
    const owner = owners[name] ? byId.get(owners[name]) : undefined;
    home.set(name, owner ? stackOf(owner, model)?.id : undefined);
  }
  const fail = (message: string, hint: string, on: string[]) => {
    const shapes = on.flatMap((n) => (owners[n] ? byId.get(owners[n])?.shapes ?? [] : []));
    diagnostics.add({ code: 'AVZ213', message, hint, shapes });
  };
  // SAM needs an HTTP API, or a bucket that triggers a function directly, in the same template as the function.
  for (const [name, body] of Object.entries(resources)) {
    if (body['Type'] !== 'AWS::Serverless::Function') continue;
    const events = (isPlainObject(body['Properties']) && isPlainObject(body['Properties']['Events']) ? body['Properties']['Events'] : {}) as Record<string, Record<string, unknown>>;
    for (const event of Object.values(events)) {
      const props = (event['Properties'] ?? {}) as Record<string, unknown>;
      const target = event['Type'] === 'HttpApi' ? props['ApiId'] : event['Type'] === 'S3' ? props['Bucket'] : undefined;
      const needed = isPlainObject(target) && typeof target['Ref'] === 'string' ? target['Ref'] : undefined;
      if (!needed || !(needed in resources) || home.get(needed) === home.get(name)) continue;
      if (!owners[needed] && (home.get(needed) === undefined || home.get(needed) === home.get(name)) && !Object.entries(resources).some(([other, b]) => other !== name && home.get(other) !== home.get(name) && JSON.stringify(b).includes(`"Ref":"${needed}"`) && b['Type'] === 'AWS::Serverless::Function')) {
        home.set(needed, home.get(name)); // The shared HTTP API moves in with its functions.
        continue;
      }
      fail(
        event['Type'] === 'HttpApi'
          ? `HTTP routes are handled by functions in different stacks ('${name}' and others), but SAM needs an HTTP API and its functions in one template.`
          : `'${needed}' triggers '${name}', which is in another stack, but SAM needs a bucket and the function it notifies in one template.`,
        event['Type'] === 'HttpApi' ? 'Put all functions behind HTTP routes in the same stack box, or outside any.' : "Put them in the same stack box, or add via=eventbridge to the arrow so the event goes through EventBridge.",
        [name, needed],
      );
    }
  }

  const all = new Set(Object.keys(resources));
  const parameters = (isPlainObject(template['Parameters']) ? template['Parameters'] : {}) as Record<string, unknown>;
  const childParams = new Map<string, Record<string, unknown>>(); // stack id → Parameters
  const childInputs = new Map<string, Record<string, unknown>>(); // stack id → values passed by the parent
  const childOutputs = new Map<string, Record<string, unknown>>();
  const ensure = <T>(map: Map<string, T>, key: string, make: () => T): T => map.get(key) ?? map.set(key, make()).get(key)!;
  /** What the stack `to` (undefined = parent) writes to refer to `ref`, which lives in `from`. */
  const exportFrom = (from: string, ref: Reference): unknown => {
    const name = parameterName(ref);
    ensure(childOutputs, from, (): Record<string, unknown> => ({}))[name] = { Value: original(ref) };
    return { 'Fn::GetAtt': [stackIds.get(from)!, `Outputs.${name}`] };
  };

  const newResources: Record<string, Record<string, unknown>> = {};
  const childResources = new Map<string, Record<string, unknown>>();
  /** Dependencies that cross a boundary, as pairs of names in the parent template. */
  const crossing: Array<[string, string]> = [];
  for (const [name, body] of Object.entries(resources)) {
    const here = home.get(name);
    const rewritten = rewrite(body, all, (ref) => {
      const there = home.get(ref.name);
      if (ref.attribute === '#depends') {
        if (there === here) return ref.name;
        // Between templates, only the parent can put one before the other: a stack as a whole waits, or is waited for.
        crossing.push([here === undefined ? name : stackIds.get(here)!, there === undefined ? ref.name : stackIds.get(there)!]);
        return undefined;
      }
      if (there === here) return undefined;
      if (here === undefined) return undefined; // Parent references are rewritten below, as values rather than names.
      const param = parameterName(ref);
      ensure(childParams, here, (): Record<string, unknown> => ({}))[param] = { Type: 'String' };
      ensure(childInputs, here, (): Record<string, unknown> => ({}))[param] = there === undefined ? original(ref) : exportFrom(there, ref);
      return param;
    }) as Record<string, unknown>;
    if (here === undefined) newResources[name] = rewritten;
    else ensure(childResources, here, (): Record<string, unknown> => ({}))[name] = rewritten;
  }
  // The parent (resources and outputs) refers to things in nested stacks through their outputs.
  const fromParent = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(fromParent);
    if (!isPlainObject(node)) return node;
    const keys = Object.keys(node);
    if (keys.length === 1 && keys[0] === 'Ref' && typeof node['Ref'] === 'string' && home.get(node['Ref']) !== undefined) return exportFrom(home.get(node['Ref'])!, { name: node['Ref'] });
    if (keys.length === 1 && keys[0] === 'Fn::GetAtt') {
      const [name, ...rest] = Array.isArray(node['Fn::GetAtt']) ? (node['Fn::GetAtt'] as string[]) : String(node['Fn::GetAtt']).split('.');
      if (home.get(name) !== undefined) return exportFrom(home.get(name)!, { name, attribute: rest.join('.') });
    }
    if (keys.length === 1 && keys[0] === 'Fn::Sub' && typeof node['Fn::Sub'] === 'string') {
      const variables: Record<string, unknown> = {};
      const text = node['Fn::Sub'].replace(/\$\{([A-Za-z0-9]+)(?:\.([A-Za-z0-9.]+))?\}/g, (whole, name: string, attribute?: string) => {
        if (home.get(name) === undefined) return whole;
        const ref = attribute ? { name, attribute } : { name };
        variables[parameterName(ref)] = exportFrom(home.get(name)!, ref);
        return `\${${parameterName(ref)}}`;
      });
      return Object.keys(variables).length > 0 ? { 'Fn::Sub': [text, variables] } : node;
    }
    return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, fromParent(v)]));
  };
  for (const name of Object.keys(newResources)) newResources[name] = fromParent(newResources[name]) as Record<string, unknown>;
  if (isPlainObject(template['Outputs'])) template['Outputs'] = fromParent(template['Outputs']);

  const fileNames = new Set<string>();
  for (const s of stacks) {
    const id = stackIds.get(s.id)!;
    const body = childResources.get(s.id);
    if (!body) continue; // An empty box creates nothing.
    // Each stack needs a file of its own, also where 'Data' and 'data' are the same file name.
    const short = id.replace(/Stack(\d*)$/, '$1') || id;
    let part = fileNames.has(short.toLowerCase()) ? id : short;
    for (let n = 2; fileNames.has(part.toLowerCase()); n++) part = `${id}${n}`;
    fileNames.add(part.toLowerCase());
    const file = stackFileName(config.template, part);
    const child: Template = { AWSTemplateFormatVersion: '2010-09-09', Transform: 'AWS::Serverless-2016-10-31', Description: `Nested stack '${s.label || id}', generated by aws-viz.` };
    const text = JSON.stringify(body);
    const params: Record<string, unknown> = {};
    const inputs: Record<string, unknown> = { ...(childInputs.get(s.id) ?? {}) };
    // Parameters of the parent that this stack uses are passed down unchanged.
    for (const [p, definition] of Object.entries(parameters)) {
      const usedByGlobals = isPlainObject(template['Globals']) && JSON.stringify(template['Globals']).includes(`"Ref":"${p}"`) && text.includes('AWS::Serverless::Function');
      if (text.includes(`"Ref":"${p}"`) || new RegExp(`\\$\\{${p}\\}`).test(text) || usedByGlobals) {
        params[p] = clone(definition);
        inputs[p] = { Ref: p };
      }
    }
    Object.assign(params, childParams.get(s.id) ?? {});
    if (Object.keys(params).length > 0) child['Parameters'] = params;
    if (isPlainObject(template['Mappings']) && text.includes('Fn::FindInMap')) child['Mappings'] = clone(template['Mappings']);
    else if (isPlainObject(template['Mappings']) && isPlainObject(template['Globals']) && JSON.stringify(template['Globals']).includes('Fn::FindInMap') && text.includes('AWS::Serverless::Function')) child['Mappings'] = clone(template['Mappings']);
    if (isPlainObject(template['Globals']) && text.includes('AWS::Serverless::')) child['Globals'] = clone(template['Globals']);
    child['Resources'] = body;
    if (childOutputs.get(s.id)) child['Outputs'] = childOutputs.get(s.id);
    result.children[file] = child;
    for (const name of Object.keys(body)) {
      result.location[name] = file;
      result.stack[name] = id;
    }
    const application: Record<string, unknown> = { Type: 'AWS::Serverless::Application', Properties: { Location: `./${file.split('/').pop()}`, ...(Object.keys(inputs).length > 0 ? { Parameters: inputs } : {}) } };
    newResources[id] = application;
    s.stackId = id;
    result.location[id] = config.template;
  }
  // Added last, when every reference is known: an order that would be circular can't be asked for.
  const uses = (from: string, to: string, seen = new Set<string>()): boolean => {
    if (from === to) return true;
    if (seen.has(from) || !newResources[from]) return false;
    seen.add(from);
    const text = JSON.stringify(newResources[from]);
    return Object.keys(newResources).some((n) => n !== from && new RegExp(`["{]${n}["}.]`).test(text) && uses(n, to, seen));
  };
  for (const [from, to] of crossing) {
    if (!newResources[from] || !newResources[to] || uses(to, from)) continue;
    const list = ([] as unknown[]).concat(newResources[from]['DependsOn'] ?? []);
    if (!list.includes(to)) newResources[from]['DependsOn'] = [...list, to];
  }
  // Stacks that need each other can't be deployed, whether directly or through other stacks and what is outside any.
  // A loop that is there without the boxes too is reported as AVZ351.
  const unsplit = findCycles(dependencyGraph(resources)).map((loop) => new Set(loop.map((name) => (home.get(name) === undefined ? name : stackIds.get(home.get(name)!)!))));
  const boxes = new Map(stacks.map((s) => [stackIds.get(s.id)!, s]));
  for (const loop of findCycles(dependencyGraph(newResources))) {
    if (unsplit.some((names) => loop.every((name) => names.has(name)))) continue;
    const inLoop = loop.slice(1);
    const named = (name: string) => `'${boxes.get(name)?.label || (owners[name] && byId.get(owners[name])?.label) || name}'`;
    diagnostics.add({
      code: 'AVZ213',
      message:
        inLoop.length === 2 && inLoop.every((name) => boxes.has(name))
          ? `The stacks ${[...inLoop].sort().map(named).join(' and ')} each use something from the other, so neither can be deployed first.`
          : `${loop.map((name) => (boxes.has(name) ? `the stack ${named(name)}` : named(name))).join(' → ').replace(/^t/, 'T')} need each other, so none of them can be deployed first.`,
      hint: 'Move the resources that depend on each other into the same stack box.',
      shapes: inLoop.flatMap((name) => boxes.get(name)?.shapes ?? byId.get(owners[name])?.shapes ?? []),
    });
  }
  template['Resources'] = newResources;
  return result;
}
