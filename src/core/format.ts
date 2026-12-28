import { countBySeverity, formatDiagnostics } from './diagnostics.js';
import type { Catalog } from './kinds/registry.js';
import { AppModel, ChangeSet, Grant, ResourceChange, SharedChange, ValueChange } from './model.js';
import { pathOf, pointerOf } from './util.js';

const SYMBOL: Record<string, string> = { add: '+', update: '~', relabel: '=', remove: '-', replace: '!' };

const KIND_WORDS: Record<string, string> = {
  'aws.lambda.function': 'function',
  'aws.dynamodb.table': 'table',
  'aws.s3.bucket': 'bucket',
  'aws.sqs.queue': 'queue',
  'aws.sns.topic': 'topic',
  'aws.events.bus': 'event bus',
  'aws.events.schedule': 'schedule',
  'aws.apigateway.endpoint': 'endpoint',
  client: 'client',
};

export function kindWord(kind: string, catalog?: Catalog): string {
  return KIND_WORDS[kind] ?? catalog?.kind(kind)?.title.toLowerCase() ?? kind.slice(kind.lastIndexOf('.') + 1);
}

function short(v: unknown): string {
  if (v === undefined) return '(none)';
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s.length > 60 ? `${s.slice(0, 57)}...` : s;
}

/** Both values, cut around the first difference if they are long and start the same. */
function shortPair(before: unknown, after: unknown): string {
  const [a, b] = [short(before), short(after)];
  if (a !== b) return `${a} → ${b}`;
  const [x, y] = [before, after].map((v) => (typeof v === 'string' ? v : (JSON.stringify(v) ?? '')));
  let i = 0;
  while (i < x.length && x[i] === y[i]) i++;
  const cut = (s: string) => `...${s.slice(Math.max(0, i - 15), i + 42)}${s.length > i + 42 ? '...' : ''}`;
  return `${cut(x)} → ${cut(y)}`;
}

function describeDetail(d: ValueChange, logicalId?: string): string {
  const path = pathOf(d.path);
  if (path[0] === 'Resources' && path.length === 2) {
    // The whole resource: a part of a shape that goes, or a shape that moves to another template.
    return d.note === 'resource removed' ? `- ${path[1]}: removed${d.file ? ` from ${d.file}` : ''}` : `${path[1] === logicalId ? '' : `${path[1]}: `}${d.note ?? 'changed'}`;
  }
  const name = path.slice(path[0] === 'Resources' ? 2 : 0).filter((p) => p !== 'Properties').join('.');
  if (d.note === 'list item added') return `+ ${name}: ${short(d.after)}`;
  if (d.note === 'list item removed') return `- ${name}: ${short(d.before)}`;
  if (d.before === undefined) return `+ ${name}: ${short(d.after)}`;
  if (d.after === undefined) return `- ${name}`;
  return `${name} ${shortPair(d.before, d.after)}${d.note ? ` (${d.note})` : ''}`;
}

function describeResource(r: ResourceChange): string[] {
  switch (r.op) {
    case 'add':
      return ['new'];
    case 'relabel':
      return [r.note ?? 'label changed; deployed name unchanged'];
    case 'remove':
      if (r.note) return [r.note];
      if (r.kind === 'aws.lambda.function') return ['removed; your handler file is kept'];
      if (!r.stateful || r.dataLoss === 'none') return ['removed'];
      return r.dataLoss === 'orphaned'
        ? ['REMOVED. The deployed resource is kept but no longer managed.', `Confirm with --allow-remove ${r.logicalId}`]
        : ['REMOVED. Its data is deleted on the next deployment.', `Confirm with --allow-remove ${r.logicalId}`];
    case 'replace':
      return [`${r.inPlace ? 'LOSES ITS VALUE' : 'REPLACED'}: ${r.note ?? 'a new resource takes its place'}`, ...(r.stateful ? [`Confirm with --allow-remove ${r.logicalId}`] : [])];
    case 'update': {
      const lines = r.details.filter((d) => !/\/Policies$/.test(d.path)).map((d) => describeDetail(d, r.logicalId));
      const policies = r.details.filter((d) => /\/Policies$/.test(d.path)).length;
      if (policies > 0) lines.push(`${policies} permission change${policies === 1 ? '' : 's'} (below)`);
      return lines.length > 0 ? lines : [r.note ?? 'changed'];
    }
  }
}

/** Changes that belong to no shape, one line for each value. An entry that is new or gone is one line. */
function describeShared(changes: SharedChange[]): string[] {
  const groups = new Map<string, SharedChange[]>();
  for (const c of changes) {
    const key = `${c.file ?? ''}|${pointerOf(pathOf(c.path).slice(0, 2))}`;
    (groups.get(key) ?? groups.set(key, []).get(key)!).push(c);
  }
  // The same line for several templates is written once.
  const lines = new Map<string, Array<string | undefined>>();
  const add = (line: string, file: string | undefined) => (lines.get(line) ?? lines.set(line, []).get(line)!).push(file);
  for (const group of groups.values()) {
    const [section, name] = pathOf(group[0].path);
    const title = section === 'Resources' ? name : `${section}.${name}`;
    // The one value every entry of a section must have, so its change means that the entry comes or goes.
    const needed = { Resources: 'Type', Parameters: 'Type', Outputs: 'Value' }[section];
    const main = group.find((c) => pathOf(c.path).length === 2 ? section === 'Resources' : pathOf(c.path)[2] === needed && pathOf(c.path).length === 3);
    const file = group[0].file;
    if (main && pathOf(main.path).length === 2) add(main.note === 'resource removed' ? `- ${title}: removed` : `~ ${title} ${main.note ?? 'changed'}`, main.note === 'resource removed' ? undefined : file);
    else if (main && main.before === undefined) add(`+ ${title}: new${section === 'Resources' ? ` (${short(main.after)})` : ''}`, file);
    else if (main && main.after === undefined) add(`- ${title}: removed`, file);
    else {
      for (const c of group) {
        const text = describeDetail(c);
        const [sign, rest] = /^[+-] /.test(text) ? [text.slice(0, 2), text.slice(2)] : ['~ ', text];
        add(`${sign}${section === 'Resources' ? `${title}.` : ''}${rest}`, c.file);
      }
    }
  }
  return [...lines].map(([line, files]) => {
    const others = files.filter((f) => f !== undefined);
    return `  ${line}${others.length === 0 ? '' : ` (${others.length < files.length ? 'also ' : ''}in ${others.join(', ')})`}`;
  });
}

function target(g: Grant, model: AppModel): string {
  const byId = new Map(model.resources.map((r) => [r.id, r]));
  if (g.target && byId.has(g.target)) return `${byId.get(g.target)!.logicalId}${g.scope ? `/${g.scope}` : ''}`;
  const names = [...new Set(g.resources.map((r) => /\$\{([A-Za-z0-9]+)/.exec(r)?.[1] ?? r))];
  return names.join(', ');
}

function shortActions(actions: string[]): string {
  // "dynamodb:PutItem, UpdateItem": the service prefix is shown once.
  const out: string[] = [];
  let last = '';
  for (const a of actions) {
    const [service, name] = a.includes(':') ? [a.slice(0, a.indexOf(':')), a.slice(a.indexOf(':') + 1)] : ['', a];
    out.push(service === last || service === '' ? name : a);
    last = service;
  }
  return out.join(', ');
}

/** The plan as text, the way `aws-viz plan` prints it. */
export function formatChangeSet(cs: ChangeSet, model: AppModel, options: { verbose?: boolean } = {}): string {
  const lines: string[] = [];
  const diagrams = cs.summary.diagrams.join(', ') || 'diagram';
  lines.push(`${diagrams}: ${cs.summary.resources} resource${cs.summary.resources === 1 ? '' : 's'}, ${cs.summary.connections} connection${cs.summary.connections === 1 ? '' : 's'}`, '');
  const nameWidth = Math.max(14, ...cs.resources.map((r) => r.logicalId.length)) + 2;
  for (const r of cs.resources) {
    const symbol = r.op === 'remove' && r.stateful && r.dataLoss !== 'none' ? '!' : SYMBOL[r.op];
    const text = describeResource(r);
    const head = `  ${symbol} ${r.logicalId.padEnd(nameWidth)}${kindWord(r.kind).padEnd(11)} `;
    lines.push(head + text[0]);
    for (const extra of text.slice(1)) lines.push(' '.repeat(head.length) + extra);
  }
  const shared = cs.shared ?? [];
  if (cs.resources.length === 0 && shared.length === 0) {
    const stopped = cs.diagnostics.some((d) => d.severity === 'error' && ['AVZ403', 'AVZ404', 'AVZ427'].includes(d.code));
    lines.push(stopped ? '  No resource is added or removed by name, but what is deployed would change: see the errors below.' : '  No resource changes.');
  }
  if (shared.length > 0) lines.push(...(cs.resources.length > 0 ? [''] : []), '  Shared settings', ...describeShared(shared));
  const byId = new Map(model.resources.map((r) => [r.id, r.logicalId]));
  const principal = (g: Grant) => byId.get(g.principal) ?? g.principal;
  if (cs.permissions.added.length + cs.permissions.removed.length > 0) {
    lines.push('', '  Permissions');
    const width = Math.max(...[...cs.permissions.added, ...cs.permissions.removed].map((g) => principal(g).length));
    const row = (sign: string, g: Grant) => `  ${sign} ${principal(g).padEnd(width)}  ${shortActions(g.actions)}${target(g, model) ? `   on ${target(g, model)}` : ''}`;
    for (const g of cs.permissions.added) lines.push(row('+', g));
    for (const g of cs.permissions.removed) lines.push(row('-', g));
  }
  if (cs.conflicts.length > 0) {
    lines.push('', `  ${cs.conflicts.length} conflict${cs.conflicts.length === 1 ? '' : 's'}: you and the diagram changed the same value`);
    for (const c of cs.conflicts) {
      lines.push(`    ${c.path}`, `      yours: ${short(c.current)}   diagram: ${short(c.desired)}   before: ${short(c.base)}`, `      --keep-mine ${c.path}   or   --accept-diagram ${c.path}`);
    }
  }
  const created = cs.files.filter((f) => f.op === 'create').length;
  const edited = cs.files.filter((f) => f.op === 'edit').length;
  const deleted = cs.files.filter((f) => f.op === 'delete').length;
  const parts = [created ? `${created} new` : '', edited ? `${edited} edited` : '', deleted ? `${deleted} deleted` : ''].filter(Boolean);
  lines.push('', `  Files: ${parts.length > 0 ? parts.join(', ') : 'no changes'}`);
  if (options.verbose) for (const f of cs.files) lines.push(`    ${f.op.padEnd(6)} ${f.path}`);
  const shown = cs.diagnostics.filter((d) => d.code !== 'AVZ402');
  if (shown.length > 0) lines.push(formatDiagnostics(shown));
  if (options.verbose && model.unused.length > 0) {
    lines.push(`  ${model.unused.length} shape${model.unused.length === 1 ? '' : 's'} or arrow${model.unused.length === 1 ? '' : 's'} not used`);
    for (const u of model.unused) lines.push(`    ${u.what}${u.detail ? `: ${u.detail}` : ''} (page "${u.shape.pageName ?? u.shape.pageId}", shape "${u.shape.cellId}")`);
  }
  return lines.join('\n') + '\n';
}

export function summariseDiagnostics(cs: ChangeSet): string {
  const c = countBySeverity(cs.diagnostics);
  return `${c.error} error${c.error === 1 ? '' : 's'}, ${c.warning} warning${c.warning === 1 ? '' : 's'}, ${c.info} note${c.info === 1 ? '' : 's'}`;
}
