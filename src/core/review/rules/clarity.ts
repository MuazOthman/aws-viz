import { BUS, FUNCTION, QUEUE, TOPIC } from '../../kinds/aws/helpers.js';
import { accept, BuiltInRule, find, isExternal, quoteSome } from '../context.js';

/** A function connected to more resources than this is reported by AVZ544. */
export const MAX_CONNECTED_RESOURCES = 6;

export const clarityRules: BuiltInRule[] = [
  {
    code: 'AVZ541',
    severity: 'warning',
    area: 'clarity',
    status: 'implemented',
    title: "Resource isn't connected to anything",
    explain: 'A shape has no arrows. It is still created and billed, but nothing in the diagram uses it. Queues named as a dead-letter queue are in use and are not reported.',
    check(ctx) {
      for (const r of ctx.model.resources) {
        // The template can use one that is only shown in ways that have no arrow.
        if (r.existing !== undefined) continue;
        if (ctx.incoming(r).length > 0 || ctx.outgoing(r).length > 0 || ctx.isDeadLetterTarget(r)) continue;
        ctx.diag('AVZ541', `${ctx.kindOf(r).title} '${r.label}' isn't connected to anything.`, [r], `Draw the arrows that use it, or delete the shape; or ${accept('AVZ541')}.`);
      }
    },
  },
  {
    code: 'AVZ542',
    severity: 'warning',
    area: 'clarity',
    status: 'implemented',
    title: 'Nothing consumes this queue, topic or bus',
    explain: 'Something sends to a queue, a topic or an event bus, but no arrow leaves it, so the messages go nowhere (and a queue fills up). Dead-letter queues and resources that already exist elsewhere are not reported.',
    check(ctx) {
      for (const r of ctx.model.resources) {
        if (![QUEUE, TOPIC, BUS].includes(r.kind) || isExternal(r) || ctx.isDeadLetterTarget(r)) continue;
        if (ctx.incoming(r).length === 0 || ctx.outgoing(r).length > 0) continue;
        const senders = [...new Set(ctx.incoming(r).map((c) => find(ctx, c.from)?.label ?? c.from))];
        ctx.diag('AVZ542', `Nothing consumes the ${r.kind === QUEUE ? 'queue' : r.kind === TOPIC ? 'topic' : 'event bus'} '${r.label}', which ${quoteSome(senders)} ${senders.length === 1 ? 'sends' : 'send'} to.`, [r], `Draw an arrow from it to what receives the messages. If the consumer is outside this diagram, ${accept('AVZ542')}.`);
      }
    },
  },
  {
    code: 'AVZ543',
    severity: 'warning',
    area: 'clarity',
    status: 'implemented',
    title: 'Function has no trigger',
    explain: 'A function has arrows going out but none coming in, so the diagram does not say what runs it.',
    check(ctx) {
      for (const r of ctx.model.resources) {
        if (r.kind !== FUNCTION || isExternal(r)) continue;
        if (ctx.incoming(r).length > 0 || ctx.outgoing(r).length === 0) continue; // No arrows at all is AVZ541.
        ctx.diag('AVZ543', `Nothing in the diagram runs '${r.label}'.`, [r], `Draw an arrow to it from what triggers it (an endpoint, a schedule, a queue, another function). If it is run by hand or from outside, ${accept('AVZ543')}.`);
      }
    },
  },
  {
    code: 'AVZ544',
    severity: 'info',
    area: 'clarity',
    status: 'implemented',
    title: 'Function has too many responsibilities',
    explain: `A function is connected to more than ${MAX_CONNECTED_RESOURCES} different resources. It is probably doing several jobs, needs many permissions, and is hard to change safely.`,
    check(ctx) {
      for (const r of ctx.model.resources) {
        if (r.kind !== FUNCTION) continue;
        const others = new Set<string>();
        for (const c of ctx.incoming(r)) if (c.from !== r.id) others.add(c.from);
        for (const c of ctx.outgoing(r)) if (c.to !== r.id) others.add(c.to);
        if (others.size <= MAX_CONNECTED_RESOURCES) continue;
        ctx.diag('AVZ544', `'${r.label}' is connected to ${others.size} resources, more than ${MAX_CONNECTED_RESOURCES}.`, [r], `Split it into functions that each do one job, or ${accept('AVZ544')}.`);
      }
    },
  },
];
