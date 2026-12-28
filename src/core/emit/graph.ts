import { isPlainObject } from '../util.js';

/**
 * Which resource of a template needs which other one to exist first. CloudFormation refuses a template in which
 * two resources need each other, so what one arrow can't see is found here, on the finished template.
 */
export type DependencyGraph = Map<string, Set<string>>;

type Resources = Record<string, Record<string, unknown>>;

/** What a template refers to: a logical ID or a parameter, and the attribute that `Fn::GetAtt` asks for. */
export interface Reference {
  name: string;
  attribute?: string;
}

const dotted = (text: string): Reference => {
  const [name, ...rest] = text.split('.');
  return rest.length > 0 ? { name, attribute: rest.join('.') } : { name };
};

function references(node: unknown, found: (ref: Reference) => void): void {
  if (Array.isArray(node)) {
    for (const x of node) references(x, found);
    return;
  }
  if (!isPlainObject(node)) return;
  for (const [key, value] of Object.entries(node)) {
    if (key === 'Ref' && typeof value === 'string') found({ name: value });
    else if (key === 'Fn::GetAtt') found(dotted(Array.isArray(value) ? value.join('.') : String(value)));
    else if (key === 'DependsOn') for (const x of ([] as unknown[]).concat(value)) found({ name: String(x) });
    else {
      const text = key === 'Fn::Sub' ? (Array.isArray(value) ? value[0] : value) : undefined;
      // Names from the list that comes with the text are its own.
      const local = Array.isArray(value) && isPlainObject(value[1]) ? value[1] : {};
      if (typeof text === 'string') for (const m of text.matchAll(/\$\{([A-Za-z0-9]+(?:\.[A-Za-z0-9.]+)?)\}/g)) if (!Object.hasOwn(local, m[1])) found(dotted(m[1]));
      references(value, found);
    }
  }
}

export function referencesIn(node: unknown): Reference[] {
  const out: Reference[] = [];
  references(node, (ref) => out.push(ref));
  return out;
}

/**
 * The graph after the SAM transform, without running it. A function stands for itself and its role. Its events
 * become resources of their own that nothing refers to, except two: a bucket that notifies a function directly,
 * and an HTTP API, both refer to the function.
 * `resolve` says which resources a reference in `user` leads to, where that is not simply the one of that name.
 */
export function dependencyGraph(resources: Resources, resolve: (ref: Reference, user: string) => string[] = (ref) => [ref.name]): DependencyGraph {
  const graph: DependencyGraph = new Map(Object.keys(resources).map((name) => [name, new Set<string>()]));
  const edge = (from: string, to: string) => {
    if (graph.has(to)) graph.get(from)?.add(to);
  };
  for (const [name, body] of Object.entries(resources)) {
    const uses = (node: unknown, found: (to: string) => void) => references(node, (ref) => resolve(ref, name).forEach(found));
    const given = body['Properties'];
    const properties = isPlainObject(given) ? { ...given } : {};
    // With a role of its own, SAM reads no policies.
    if (String(body['Type']).startsWith('AWS::Serverless::') && properties['Role'] !== undefined) delete properties['Policies'];
    if (body['Type'] !== 'AWS::Serverless::Function') {
      uses({ ...body, Properties: isPlainObject(given) ? properties : given }, (to) => edge(name, to));
      continue;
    }
    const { Events, ...others } = properties;
    uses({ ...body, Properties: others }, (to) => edge(name, to));
    for (const event of Object.values(isPlainObject(Events) ? Events : {})) {
      if (!isPlainObject(event) || !isPlainObject(event['Properties'])) continue;
      const source = event['Type'] === 'S3' ? event['Properties']['Bucket'] : event['Type'] === 'HttpApi' ? event['Properties']['ApiId'] : undefined;
      uses(source, (from) => edge(from, name));
    }
  }
  return graph;
}

/** The shortest way from `from` back to itself, as a list that starts and ends with it. */
function loopThrough(graph: DependencyGraph, from: string): string[] | undefined {
  const cameFrom = new Map<string, string>();
  const queue = [from];
  for (let i = 0; i < queue.length; i++) {
    for (const next of [...graph.get(queue[i])!].sort()) {
      if (next === from) {
        const path = [from];
        for (let at: string | undefined = queue[i]; at !== undefined && at !== from; at = cameFrom.get(at)) path.unshift(at);
        return [from, ...path];
      }
      if (cameFrom.has(next)) continue;
      cameFrom.set(next, queue[i]);
      queue.push(next);
    }
  }
  return undefined;
}

/** One loop for each group of resources that need each other, in a stable order. Each starts and ends with the same name. */
export function findCycles(graph: DependencyGraph): string[][] {
  // Whatever nothing in the rest refers to, or refers to nothing in the rest, is in no loop.
  const left = new Map([...graph].map(([name, to]) => [name, new Set(to)]));
  for (let changed = true; changed; ) {
    changed = false;
    const needed = new Set([...left.values()].flatMap((to) => [...to]));
    for (const [name, to] of [...left]) {
      if (needed.has(name) && [...to].some((x) => left.has(x))) continue;
      left.delete(name);
      changed = true;
    }
    for (const to of left.values()) for (const x of to) if (!left.has(x)) to.delete(x);
  }
  const loops: string[][] = [];
  const reported = new Set<string>();
  for (const name of [...left.keys()].sort()) {
    if (reported.has(name)) continue;
    const loop = loopThrough(left, name);
    if (!loop || loop.some((x) => reported.has(x))) continue;
    for (const x of loop) reported.add(x);
    loops.push(loop);
  }
  return loops;
}
