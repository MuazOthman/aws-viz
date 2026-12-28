import { BUCKET, BUS, ENDPOINT, FUNCTION, QUEUE, TABLE, TOPIC, runtimeOf, timeoutOf } from '../../kinds/aws/helpers.js';
import { runtimeState } from '../../kinds/aws/serverless.js';
import type { Connection, Resource } from '../../model.js';
import { isPlainObject } from '../../util.js';
import { accept, BuiltInRule, components, find, isExternal, quoteSome, ReviewContext, setPropertyFix, shortestCycle } from '../context.js';

/** Functions in a row before AVZ515 reports a chain. */
export const CHAIN_LENGTH = 3;

/** Longest time API Gateway waits for a function, in seconds. */
export const API_TIMEOUT = { http: 30, websocket: 29 } as const;

/** Template resource types that hold data. */
export const STATEFUL_TYPES = new Set([
  'AWS::SQS::Queue',
  'AWS::DynamoDB::Table',
  'AWS::DynamoDB::GlobalTable',
  'AWS::S3::Bucket',
  'AWS::Serverless::SimpleTable',
  'AWS::RDS::DBInstance',
  'AWS::RDS::DBCluster',
  'AWS::EFS::FileSystem',
  'AWS::Kinesis::Stream',
  'AWS::Logs::LogGroup',
  'AWS::Cognito::UserPool',
  'AWS::OpenSearchService::Domain',
]);

function functionsOnly(ctx: ReviewContext): { ids: string[]; edges: Map<string, string[]> } {
  const edges = new Map<string, string[]>();
  const ids = ctx.model.resources.filter((r) => r.kind === FUNCTION).map((r) => r.id);
  for (const c of ctx.model.connections) {
    if (c.intent !== 'invoke' || find(ctx, c.from)?.kind !== FUNCTION || find(ctx, c.to)?.kind !== FUNCTION) continue;
    const list = edges.get(c.from) ?? edges.set(c.from, []).get(c.from)!;
    if (!list.includes(c.to)) list.push(c.to);
  }
  for (const list of edges.values()) list.sort();
  return { ids, edges };
}

/** True when an arrow carries data that can start work at its far end. */
function carriesData(ctx: ReviewContext, c: Connection): boolean {
  const from = find(ctx, c.from);
  const to = find(ctx, c.to);
  if (!from || !to) return false;
  if (from.kind === FUNCTION) {
    if (to.kind === FUNCTION) return c.intent === 'invoke';
    if (to.kind === TABLE || to.kind === BUCKET) return c.intent !== 'read';
    return to.kind === QUEUE || to.kind === TOPIC || to.kind === BUS;
  }
  if (to.kind === FUNCTION) return [QUEUE, TOPIC, BUS, TABLE, BUCKET].includes(from.kind);
  return from.kind === TOPIC && to.kind === QUEUE;
}

function hasOwnFailureDestination(ctx: ReviewContext, fn: Resource): boolean {
  return (
    ctx.templateValue(fn.logicalId, ['Properties', 'DeadLetterQueue']) !== undefined ||
    ctx.templateValue(fn.logicalId, ['Properties', 'EventInvokeConfig', 'DestinationConfig', 'OnFailure']) !== undefined
  );
}

/** True when what an arrow only shows has one of these properties in the template, which its label need not say. */
function says(ctx: ReviewContext, c: Connection, ...names: string[]): boolean {
  const inside = (v: unknown): boolean => (Array.isArray(v) ? v.some(inside) : isPlainObject(v) && Object.entries(v).some(([k, x]) => names.includes(k) || inside(x)));
  return inside(ctx.existingNode(c)?.['Properties']);
}

const label = (ctx: ReviewContext, id: string) => find(ctx, id)?.label ?? id;

export const reliabilityRules: BuiltInRule[] = [
  {
    code: 'AVZ511',
    severity: 'warning',
    area: 'reliability',
    status: 'implemented',
    title: 'Runtime in the template is out of support, or will be soon',
    explain: "AVZ210 reports the runtime of each function shape, including the default from aws-viz.config.json. This rule covers what it cannot see: a runtime in the template's Globals (from legacy.globals or a hand edit) and a runtime edited by hand on one function.",
    check(ctx) {
      const functions = ctx.model.resources.filter((r) => r.kind === FUNCTION && !isExternal(r));
      const ownRuntime = (r: Resource) => ctx.templateValue(r.logicalId, ['Properties', 'Runtime']);
      const global = ctx.templateRoot(['Globals', 'Function', 'Runtime']);
      if (typeof global === 'string') {
        const state = runtimeState(global, ctx.catalog);
        // Functions that take the Globals value and for which AVZ210 reported a different runtime, or nothing.
        const affected = functions.filter((r) => ownRuntime(r) === undefined && runtimeOf(r, ctx) !== global);
        if (state && affected.length > 0) {
          ctx.diag(
            'AVZ511',
            `The template's Globals set the runtime ${global}, ${state.text}. Functions that use it: ${quoteSome(affected.map((r) => r.label))}.`,
            affected,
            `Change Runtime under Globals in the template${ctx.config.legacy.globals ? ' (it comes from legacy.globals in aws-viz.config.json)' : ''} to a current runtime, or ${accept('AVZ511', 'the functions')}.`,
          );
        }
      }
      for (const r of functions) {
        const mine = ownRuntime(r);
        if (typeof mine !== 'string' || mine === runtimeOf(r, ctx)) continue;
        const state = runtimeState(mine, ctx.catalog);
        if (!state) continue;
        ctx.diag(
          'AVZ511',
          `'${r.label}' has the runtime ${mine} in the template, ${state.text}. The diagram says ${runtimeOf(r, ctx)}.`,
          [r],
          `Remove Runtime from ${r.logicalId} in the template so the diagram decides, or ${accept('AVZ511')}.`,
        );
      }
    },
  },
  {
    code: 'AVZ512',
    severity: 'warning',
    area: 'reliability',
    status: 'implemented',
    title: 'Asynchronous path has no dead-letter queue',
    explain: 'A topic, an event bus or a bucket invokes a function without waiting. When the function keeps failing, Lambda retries twice and then drops the event unless there is somewhere for it to go.',
    check(ctx) {
      for (const c of ctx.model.connections) {
        const from = find(ctx, c.from);
        const fn = find(ctx, c.to);
        if (!from || !fn || fn.kind !== FUNCTION || isExternal(fn)) continue;
        if (hasOwnFailureDestination(ctx, fn) || says(ctx, c, 'DeadLetterConfig', 'RedrivePolicy')) continue;
        if (from.kind === BUS && typeof c.options['dlq'] !== 'string') {
          ctx.diag('AVZ512', `Events from '${from.label}' that '${fn.label}' fails to handle are lost: the arrow has no dead-letter queue.`, [c], `Add a queue to the diagram and name it on the arrow with dlq=<queue name>, or ${accept('AVZ512', 'the function')}.`);
        } else if (from.kind === TOPIC) {
          ctx.diag('AVZ512', `Messages from '${from.label}' that '${fn.label}' fails to handle are lost: a topic that invokes a function directly has no dead-letter queue.`, [c], `Put a queue with dlq=true between the topic and the function, or add DeadLetterQueue to ${fn.logicalId} in the template; or ${accept('AVZ512', 'the function')}.`);
        } else if (from.kind === BUCKET) {
          ctx.diag('AVZ512', `Events from '${from.label}' that '${fn.label}' fails to handle are lost: a bucket invokes the function without a dead-letter queue.`, [c], `Add DeadLetterQueue to ${fn.logicalId} in the template (aws-viz keeps your edit), or ${accept('AVZ512', 'the function')}.`);
        }
      }
    },
  },
  {
    code: 'AVZ513',
    severity: 'warning',
    area: 'reliability',
    status: 'implemented',
    title: 'Queue visibility timeout leaves no room for retries',
    explain: "AVZ313 reports a visibility timeout shorter than the consumer's timeout. This rule covers the rest: a visibility timeout you set yourself that is shorter than six times the function timeout plus the batch window, which AWS recommends so that a message is not delivered again while it is still being retried.",
    check(ctx) {
      for (const q of ctx.model.resources) {
        if (q.kind !== QUEUE || isExternal(q)) continue;
        const source = q.settingSources['visibility'];
        // Only values someone chose: aws-viz picks six times the timeout itself when none is set.
        if (typeof q.settings['visibility'] !== 'number' || source === undefined || source === 'inferred' || source === 'default') continue;
        const visibility = q.settings['visibility'];
        for (const c of ctx.outgoing(q)) {
          const fn = find(ctx, c.to);
          if (!fn || fn.kind !== FUNCTION) continue;
          const timeout = timeoutOf(fn);
          if (timeout > visibility) continue; // AVZ313 reported it.
          const window = typeof c.options['window'] === 'number' ? c.options['window'] : 0;
          const recommended = Math.min(43200, timeout * 6 + window);
          if (visibility >= recommended) continue;
          ctx.diag(
            'AVZ513',
            `Queue '${q.label}' has a visibility timeout of ${visibility}s, but '${fn.label}' can run for ${timeout}s${window > 0 ? ` after waiting ${window}s for a batch` : ''}: a retried message can be delivered twice at once.`,
            [q, c],
            `Set visibility=${recommended} on the queue (six times the function timeout${window > 0 ? ' plus the batch window' : ''}), remove the property so aws-viz chooses, or ${accept('AVZ513', 'the queue')}.`,
            setPropertyFix(`Set the visibility timeout of '${q.label}' to ${recommended}s`, q, 'visibility', String(recommended)),
          );
        }
      }
    },
  },
  {
    code: 'AVZ514',
    severity: 'warning',
    area: 'reliability',
    status: 'implemented',
    title: 'API waits for a function longer than API Gateway allows',
    explain: `API Gateway gives up after ${API_TIMEOUT.http} seconds on an HTTP API and ${API_TIMEOUT.websocket} seconds on a WebSocket API. A function with a longer timeout keeps running, and is billed, after the caller has already received an error.`,
    check(ctx) {
      for (const c of ctx.model.connections) {
        const api = find(ctx, c.from);
        const fn = find(ctx, c.to);
        if (!api || !fn || api.kind !== ENDPOINT || fn.kind !== FUNCTION) continue;
        const type = api.settings['apiType'] === 'websocket' ? 'websocket' : api.settings['apiType'] === 'http' ? 'http' : undefined;
        if (!type) continue;
        const limit = API_TIMEOUT[type];
        const timeout = timeoutOf(fn);
        if (timeout <= limit) continue;
        ctx.diag(
          'AVZ514',
          `'${fn.label}' may run for ${timeout}s, but '${api.label}' stops waiting after ${limit}s.`,
          [fn, c],
          `Set timeout=29 on the function, or let the route start the work (through a queue) and return at once; or ${accept('AVZ514', 'the function')}.`,
          setPropertyFix(`Set the timeout of '${fn.label}' to 29s`, fn, 'timeout', '29'),
        );
      }
    },
  },
  {
    code: 'AVZ515',
    severity: 'warning',
    area: 'reliability',
    status: 'implemented',
    title: 'Functions call each other in a chain or a loop',
    explain: 'Three or more functions invoke each other in a row, or functions invoke each other in a circle. Each function in a chain waits, and is billed, while the next one runs; a failure anywhere fails the whole chain; a loop can run until the account limit stops it.',
    check(ctx) {
      const { ids, edges } = functionsOnly(ctx);
      const inLoop = new Set<string>();
      for (const group of components(ids, edges)) {
        const self = group.length === 1 && (edges.get(group[0]) ?? []).includes(group[0]);
        if (group.length < 2 && !self) continue;
        group.forEach((id) => inLoop.add(id));
        const start = [...group].sort((a, b) => (label(ctx, a) < label(ctx, b) ? -1 : 1))[0];
        const path = shortestCycle(start, edges, new Set(group));
        const members = group.map((id) => find(ctx, id)!).filter(Boolean);
        ctx.diag(
          'AVZ515',
          self ? `'${label(ctx, start)}' invokes itself.` : `Functions invoke each other in a loop: ${[...path, start].map((id) => `'${label(ctx, id)}'`).join(' → ')}.`,
          members,
          `Make sure the loop always ends, or break it with a queue or a state machine; or ${accept('AVZ515', 'one of the functions')}.`,
        );
      }
      // Chains: the longest path from each function that nothing invokes.
      const invoked = new Set([...edges.values()].flat());
      const longest = new Map<string, string[]>();
      const from = (id: string): string[] => {
        const known = longest.get(id);
        if (known) return known;
        let best: string[] = [];
        for (const to of edges.get(id) ?? []) {
          if (inLoop.has(to)) continue;
          const tail = from(to);
          if (tail.length > best.length) best = tail;
        }
        const path = [id, ...best];
        longest.set(id, path);
        return path;
      };
      for (const id of [...ids].sort((a, b) => (label(ctx, a) < label(ctx, b) ? -1 : 1))) {
        if (inLoop.has(id) || invoked.has(id)) continue;
        const path = from(id);
        if (path.length < CHAIN_LENGTH) continue;
        ctx.diag(
          'AVZ515',
          `${path.length} functions invoke each other in a chain: ${path.map((x) => `'${label(ctx, x)}'`).join(' → ')}.`,
          path.map((x) => find(ctx, x)!).filter(Boolean),
          `Let one function do the work, or pass it on through a queue or a state machine so no function waits for another; or ${accept('AVZ515', 'one of the functions')}.`,
        );
      }
    },
  },
  {
    code: 'AVZ516',
    severity: 'warning',
    area: 'reliability',
    status: 'implemented',
    title: 'Event loop: a function can trigger itself through other services',
    explain: "Following the arrows that carry data (send, publish, write, stream, trigger, invoke) leads from a function back to itself, for example function → queue → function → topic → the first function. Without a condition that stops it, the loop runs, and costs, forever. A function that writes to the bucket that triggers it is AVZ304, and loops made of function calls only are AVZ515.",
    check(ctx) {
      const edges = new Map<string, string[]>();
      for (const c of ctx.model.connections) {
        if (!carriesData(ctx, c)) continue;
        const list = edges.get(c.from) ?? edges.set(c.from, []).get(c.from)!;
        if (!list.includes(c.to)) list.push(c.to);
      }
      for (const list of edges.values()) list.sort();
      for (const group of components(ctx.model.resources.map((r) => r.id), edges)) {
        if (group.length < 2) continue;
        const members = group.map((id) => find(ctx, id)!).filter(Boolean);
        const functions = members.filter((r) => r.kind === FUNCTION);
        const others = members.filter((r) => r.kind !== FUNCTION);
        if (functions.length === 0 || others.length === 0) continue; // Function-only loops are AVZ515.
        if (members.length === 2 && others[0].kind === BUCKET) continue; // AVZ304 checks the prefixes of this case.
        const start = [...functions].sort((a, b) => (a.label < b.label ? -1 : 1))[0];
        const path = shortestCycle(start.id, edges, new Set(group));
        ctx.diag(
          'AVZ516',
          `'${start.label}' can trigger itself: ${[...path, start.id].map((id) => `'${label(ctx, id)}'`).join(' → ')}.`,
          members,
          `Make sure something stops the loop (a filter on an arrow, a condition in the code, separate prefixes), then ${accept('AVZ516', 'one of the shapes in the loop')}; or remove an arrow.`,
        );
      }
    },
  },
  {
    code: 'AVZ517',
    severity: 'warning',
    area: 'reliability',
    status: 'implemented',
    title: 'Stream consumer has no failure destination',
    explain: 'A function reads a table stream without a queue for batches that keep failing. A bad record then blocks its shard until it expires after 24 hours, and the changes are lost.',
    check(ctx) {
      for (const c of ctx.model.connections) {
        const t = find(ctx, c.from);
        const fn = find(ctx, c.to);
        if (!t || !fn || t.kind !== TABLE || fn.kind !== FUNCTION || typeof c.options['dlq'] === 'string' || says(ctx, c, 'DestinationConfig')) continue;
        ctx.diag('AVZ517', `Changes to '${t.label}' that '${fn.label}' keeps failing on have nowhere to go: the stream arrow has no dlq.`, [c], `Add a queue to the diagram and name it on the arrow with dlq=<queue name> (and retries=<number>), or ${accept('AVZ517', 'the function')}.`);
      }
    },
  },
  {
    code: 'AVZ518',
    severity: 'info',
    area: 'reliability',
    status: 'implemented',
    title: "Batch consumer doesn't report partial failures",
    explain: 'A function receives batches from a queue or a table stream. Without partial=true, one failed record makes the whole batch be delivered again, so records that succeeded are processed twice.',
    check(ctx) {
      for (const c of ctx.model.connections) {
        const from = find(ctx, c.from);
        const fn = find(ctx, c.to);
        if (!from || !fn || fn.kind !== FUNCTION || (from.kind !== QUEUE && from.kind !== TABLE) || c.options['partial'] === true || says(ctx, c, 'FunctionResponseTypes')) continue;
        if (c.options['batch'] === 1) continue; // A batch of one has no partial failure.
        ctx.diag(
          'AVZ518',
          `'${fn.label}' retries whole batches from '${from.label}' when one ${from.kind === QUEUE ? 'message' : 'record'} fails.`,
          [c],
          `Add partial=true to the arrow and return batchItemFailures from the handler, or ${accept('AVZ518', 'the function')}.`,
          setPropertyFix(`Report partial failures from '${fn.label}'`, c, 'partial', 'true'),
        );
      }
    },
  },
  {
    code: 'AVZ519',
    severity: 'warning',
    area: 'reliability',
    status: 'implemented',
    title: 'Table has no point-in-time recovery',
    explain: 'Without point-in-time recovery, items deleted or overwritten by mistake cannot be brought back.',
    check(ctx) {
      for (const r of ctx.model.resources) {
        if (r.kind !== TABLE || isExternal(r)) continue;
        const drawn = r.settings['pitr'] === true;
        if (drawn && !ctx.onDisk[r.logicalId]) continue;
        if (ctx.templateValue(r.logicalId, ['Properties', 'PointInTimeRecoverySpecification', 'PointInTimeRecoveryEnabled']) === true) continue;
        if (drawn) {
          ctx.diag('AVZ519', `Table '${r.label}' has pitr=true in the diagram, but no point-in-time recovery in the template.`, [r], `Run 'aws-viz generate'. If the value was deleted from the template by hand, aws-viz leaves it out: add PointInTimeRecoverySpecification with PointInTimeRecoveryEnabled: true to ${r.logicalId} again, or ${accept('AVZ519')}.`);
          continue;
        }
        ctx.diag('AVZ519', `Table '${r.label}' has no point-in-time recovery.`, [r], `Set the property pitr=true on the table, or ${accept('AVZ519')}.`, setPropertyFix(`Turn on point-in-time recovery for '${r.label}'`, r, 'pitr', 'true'));
      }
    },
  },
  {
    code: 'AVZ520',
    severity: 'info',
    area: 'reliability',
    status: 'implemented',
    title: 'Stateful resource has no deletion protection',
    explain: 'Checked in the template. A resource that holds data has no DeletionPolicy of Retain or Snapshot, so deleting the stack, or renaming the resource, deletes the data. aws-viz writes Retain for tables and buckets; queues are the main case.',
    check(ctx) {
      const byOwner = new Map<string, { owner: Resource; ids: string[] }>();
      for (const id of ctx.templateIds) {
        const res = ctx.templateResource(id)!;
        if (typeof res['Type'] !== 'string' || !STATEFUL_TYPES.has(res['Type'])) continue;
        const policy = res['DeletionPolicy'];
        if (policy === 'Retain' || policy === 'Snapshot' || policy === 'RetainExceptOnCreate') continue;
        if (ctx.templateValue(id, ['Properties', 'DeletionProtectionEnabled']) === true) continue;
        const owner = ctx.ownerOf(id);
        if (!owner) continue;
        (byOwner.get(owner.id) ?? byOwner.set(owner.id, { owner, ids: [] }).get(owner.id)!).ids.push(id);
      }
      for (const { owner, ids } of byOwner.values()) {
        ctx.diag(
          'AVZ520',
          `${ctx.kindOf(owner).title} '${owner.label}' is deleted with its data when it leaves the stack: ${ids.join(', ')} ${ids.length === 1 ? 'has' : 'have'} no DeletionPolicy.`,
          [owner],
          `Add DeletionPolicy: Retain and UpdateReplacePolicy: Retain to ${ids.join(' and ')} in the template (aws-viz keeps your edit), or ${accept('AVZ520')}.`,
        );
      }
    },
  },
  {
    code: 'AVZ521',
    severity: 'warning',
    area: 'reliability',
    status: 'implemented',
    title: 'FIFO topic or queue is connected to a standard one',
    explain: 'A standard topic cannot deliver to a FIFO queue, a FIFO topic cannot invoke a function, and the dead-letter queue of a queue must be of the same type: these fail when deployed. A FIFO topic can deliver to a standard queue, but order and deduplication are lost there.',
    check(ctx) {
      const fifo = (r: Resource) => r.settings['fifo'] === true;
      for (const c of ctx.model.connections) {
        const t = find(ctx, c.from);
        const to = find(ctx, c.to);
        if (!t || !to || t.kind !== TOPIC || isExternal(t) || isExternal(to)) continue;
        if (to.kind === QUEUE && !fifo(t) && fifo(to)) {
          ctx.diag('AVZ521', `Standard topic '${t.label}' can't deliver to the FIFO queue '${to.label}'.`, [c], `Set fifo=true on the topic, or remove it from the queue; or ${accept('AVZ521', 'either shape')}.`, setPropertyFix(`Make '${t.label}' a FIFO topic`, t, 'fifo', 'true'));
        } else if (to.kind === QUEUE && fifo(t) && !fifo(to)) {
          ctx.diag('AVZ521', `FIFO topic '${t.label}' delivers to the standard queue '${to.label}', where order and deduplication are lost.`, [c], `Set fifo=true on the queue, or ${accept('AVZ521', 'either shape')}.`, setPropertyFix(`Make '${to.label}' a FIFO queue`, to, 'fifo', 'true'));
        } else if (to.kind === FUNCTION && fifo(t)) {
          ctx.diag('AVZ521', `FIFO topic '${t.label}' can't invoke '${to.label}' directly: FIFO topics deliver to queues only.`, [c], `Put a FIFO queue between the topic and the function, or ${accept('AVZ521', 'either shape')}.`);
        }
      }
      for (const q of ctx.model.resources) {
        if (q.kind !== QUEUE || isExternal(q) || typeof q.settings['dlq'] !== 'string') continue;
        const dlq = ctx.byName(q.settings['dlq'], QUEUE);
        if (!dlq || dlq.kind !== QUEUE || isExternal(dlq) || fifo(dlq) === fifo(q)) continue;
        ctx.diag(
          'AVZ521',
          `${fifo(q) ? 'FIFO' : 'Standard'} queue '${q.label}' uses the ${fifo(dlq) ? 'FIFO' : 'standard'} queue '${dlq.label}' as its dead-letter queue, but both must be of the same type.`,
          [q, dlq],
          `Set fifo=${String(fifo(q))} on '${dlq.label}', or ${accept('AVZ521', 'either shape')}.`,
          setPropertyFix(`Make '${dlq.label}' a ${fifo(q) ? 'FIFO' : 'standard'} queue`, dlq, 'fifo', String(fifo(q))),
        );
      }
    },
  },
];
