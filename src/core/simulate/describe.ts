import type { Catalog } from '../kinds/registry.js';
import { BUCKET, BUS, CLIENT, ENDPOINT, FUNCTION, QUEUE, SCHEDULE, TABLE, TOPIC } from '../kinds/aws/helpers.js';
import { kindWord } from '../format.js';
import { AppModel, Connection, Resource } from '../model.js';
import { createGraph, q } from './graph.js';

const filterText = (c: Connection): string => {
  const keys = Object.keys(c.filters).sort();
  return keys.length === 0 ? '' : ` when ${keys.map((k) => `${k} is ${c.filters[k].map((v) => JSON.stringify(v)).join(' or ')}`).join(' and ')}`;
};

/** One plain sentence for one arrow. The same input always gives the same sentence. */
export function describeConnection(c: Connection, from: Resource, to: Resource, catalog?: Catalog): string {
  if (c.existing !== undefined) return `${sentence(c, from, to, catalog, '')} It stands for ${c.existing} in the template, which can be narrower.`;
  return sentence(c, from, to, catalog, ' (no filter is set, so nothing matches)');
}

function sentence(c: Connection, from: Resource, to: Resource, catalog: Catalog | undefined, unfiltered: string): string {
  const words = Array.isArray(c.options['words']) ? (c.options['words'] as unknown[]).map(String) : [];
  const a = q(from.label);
  const b = q(to.label);
  if (to.kind !== FUNCTION) {
    const target = `the ${kindWord(to.kind, catalog)} ${b}`;
    if (from.kind === BUS) return `Events on the bus ${a} are sent to ${target}${filterText(c) || unfiltered}.`;
    if (from.kind === SCHEDULE) return `The schedule ${a}${typeof from.settings['expression'] === 'string' ? ` (${from.settings['expression']})` : ''} sends to ${target}.`;
    if (from.kind === BUCKET) return `${words.length > 0 ? `Events ${words.join(', ')}` : 'New objects'} in the bucket ${a} are announced to ${target}.`;
  }
  switch (`${from.kind}>${to.kind}`) {
    case `${ENDPOINT}>${FUNCTION}`:
      return from.settings['apiType'] === 'websocket'
        ? `A WebSocket message on route ${words[0] ?? '$default'} of ${a} calls the function ${b}.`
        : `An HTTP request to ${a} calls the function ${b} and waits for its answer.`;
    case `${FUNCTION}>${ENDPOINT}`:
      return `The function ${a} sends messages to clients connected to the WebSocket API ${b}.`;
    case `${FUNCTION}>${TABLE}`:
      return `The function ${a} ${c.intent === 'read' ? 'reads from' : c.intent === 'write' ? 'writes to' : 'reads and writes'} the table ${b}.`;
    case `${FUNCTION}>${BUCKET}`:
      return `The function ${a} ${c.intent === 'read' ? 'reads from' : c.intent === 'write' ? 'writes to' : 'reads and writes'} the bucket ${b}${typeof c.options['prefix'] === 'string' ? `, under ${JSON.stringify(c.options['prefix'])} only` : ''}.`;
    case `${FUNCTION}>${QUEUE}`:
      return `The function ${a} sends messages to the queue ${b}.`;
    case `${FUNCTION}>${TOPIC}`:
      return `The function ${a} publishes messages to the topic ${b}.`;
    case `${FUNCTION}>${BUS}`:
      return `The function ${a} puts events on the event bus ${b}.`;
    case `${FUNCTION}>${FUNCTION}`:
      return `The function ${a} invokes the function ${b}${c.options['async'] === true ? ' without waiting for the result' : ' and waits for the result'}.`;
    case `${BUCKET}>${FUNCTION}`: {
      const narrow = [typeof c.options['prefix'] === 'string' ? `keys starting with ${JSON.stringify(c.options['prefix'])}` : '', typeof c.options['suffix'] === 'string' ? `keys ending with ${JSON.stringify(c.options['suffix'])}` : ''].filter(Boolean).join(' and ');
      return `${words.length > 0 ? `Events ${words.join(', ')}` : 'New objects'} in the bucket ${a}${narrow ? ` (${narrow})` : ''} invoke the function ${b}${c.options['via'] === 'eventbridge' ? ', delivered through EventBridge' : ''}.`;
    }
    case `${TABLE}>${FUNCTION}`:
      return `Changes to the table ${a} are streamed to the function ${b} in batches of up to ${String(c.options['batch'] ?? 10)}.`;
    case `${QUEUE}>${FUNCTION}`:
      return `The function ${b} receives messages from the queue ${a} in batches of up to ${String(c.options['batch'] ?? 10)}.`;
    case `${TOPIC}>${FUNCTION}`:
      return `Messages on the topic ${a} invoke the function ${b}${filterText(c)}.`;
    case `${TOPIC}>${QUEUE}`:
      return `Messages on the topic ${a} are copied to the queue ${b}${filterText(c)}.`;
    case `${BUS}>${FUNCTION}`:
      return `Events on the bus ${a} invoke the function ${b}${filterText(c) || unfiltered}.`;
    case `${SCHEDULE}>${FUNCTION}`:
      return `The schedule ${a}${typeof from.settings['expression'] === 'string' ? ` (${from.settings['expression']})` : ''} invokes the function ${b}.`;
    case `${CLIENT}>${ENDPOINT}`:
      return `${a} calls ${b}.`;
    case `${CLIENT}>${BUCKET}`:
      return `${a} uploads objects straight to the bucket ${b}.`;
    default:
      return `The ${kindWord(from.kind, catalog)} ${a} is connected to the ${kindWord(to.kind, catalog)} ${b} (${c.intent}).`;
  }
}

/**
 * A plain-language description of the architecture, built from the model alone: what is there, what
 * triggers what, and which permissions the arrows give. No AI is involved; the same model gives the same text.
 */
export function explainArchitecture(model: AppModel, catalog: Catalog): string {
  const g = createGraph(model, catalog);
  const out: string[] = [];
  const byKind = new Map<string, Resource[]>();
  for (const r of model.resources) (byKind.get(r.kind) ?? byKind.set(r.kind, []).get(r.kind)!).push(r);
  const kinds = [...byKind.keys()].sort();
  out.push(`This application has ${model.resources.length} component${model.resources.length === 1 ? '' : 's'} and ${model.connections.length} connection${model.connections.length === 1 ? '' : 's'}.`);
  out.push('', 'Components');
  if (kinds.length === 0) out.push('  None.');
  for (const kind of kinds) {
    const def = catalog.kind(kind);
    const list = byKind.get(kind)!.slice().sort((a, b) => (a.logicalId < b.logicalId ? -1 : 1));
    out.push(`  ${def?.title ?? kind} (${list.length})${def ? `: ${def.docs.summary}` : ''}`);
    for (const r of list) {
      const notes: string[] = [];
      if (typeof r.settings['external'] === 'string') notes.push('exists already; aws-viz does not create it');
      if (r.existing !== undefined) notes.push('is in the template already; aws-viz only shows it');
      if (def?.stateful) notes.push('holds data');
      if (def?.virtual) notes.push('creates no resource of its own');
      out.push(`    - ${q(r.label)}${r.logicalId !== r.label ? ` (${r.logicalId} in the template)` : ''}${notes.length > 0 ? `: ${notes.join('; ')}` : ''}`);
    }
  }
  const entry = model.resources.filter((r) => g.inc(r).length === 0 && g.out(r).length > 0).sort((a, b) => (a.logicalId < b.logicalId ? -1 : 1));
  out.push('', 'Where things start');
  if (entry.length === 0) out.push('  Nothing has only outgoing arrows.');
  for (const r of entry) out.push(`  - ${q(r.label)} (${kindWord(r.kind, catalog)})`);
  out.push('', 'What triggers what');
  const sentences: string[] = [];
  for (const r of [...model.resources].sort((a, b) => (a.logicalId < b.logicalId ? -1 : 1))) {
    for (const c of g.out(r)) sentences.push(describeConnection(c, r, g.resource(c.to), catalog));
  }
  if (sentences.length === 0) out.push('  Nothing is connected.');
  for (const s of sentences) out.push(`  - ${s}`);
  out.push('', 'Permissions the arrows give');
  const grants: string[] = [];
  for (const c of model.connections) {
    for (const gr of c.grants) {
      const principal = model.resources.find((r) => r.id === gr.principal);
      const target = model.resources.find((r) => r.id === gr.target);
      grants.push(`${q(principal?.label ?? gr.principal)} may ${[...gr.actions].sort().join(', ')} on ${target ? q(target.label) : gr.resources.join(', ')}${gr.scope ? ` (${gr.scope})` : ''}${gr.conditions ? ', with a condition' : ''}.`);
    }
  }
  grants.sort();
  if (grants.length === 0) out.push('  None.');
  for (const s of grants) out.push(`  - ${s}`);
  const isolated = model.resources.filter((r) => g.inc(r).length + g.out(r).length === 0).map((r) => q(r.label)).sort();
  if (isolated.length > 0) out.push('', `Not connected to anything: ${isolated.join(', ')}.`);
  const problems = model.diagnostics.filter((d) => d.severity !== 'info');
  if (problems.length > 0) out.push('', `The diagram has ${problems.length} error${problems.length === 1 ? '' : 's'} or warning${problems.length === 1 ? '' : 's'}; validate it for details.`);
  out.push('', 'This description is generated from the diagram. It says what the diagram wires together, not what the code in each function does.');
  return out.join('\n') + '\n';
}
