import { hookError } from '../kinds/hooks.js';
import type { Catalog } from '../kinds/registry.js';
import { BUCKET, BUS, CLIENT, ENDPOINT, FUNCTION, QUEUE, SCHEDULE, TABLE, TOPIC } from '../kinds/aws/helpers.js';
import { kindWord } from '../format.js';
import { withoutMissing } from '../managed.js';
import { AppModel, Connection, Resource } from '../model.js';
import { createGraph, dlqOf, documented, maxReceivesOf, namedDlq, q, retentionOf, sourced, visibilityOf } from './graph.js';
import { DISCLAIMER, LIMITS, LIMITS_NOTE, SourcedNumber } from './limits.js';

/** The documented behaviour each line of a failure report applies. `source` says where to check it. */
export const FAILURE_RULES = {
  'apigateway-sync': { text: 'API Gateway calls the function synchronously and does not retry: an error becomes an error response to the caller.', source: 'Amazon API Gateway Developer Guide, Lambda proxy integrations' },
  'lambda-sync': { text: 'A synchronous invocation returns the error to the caller. Lambda does not retry; the caller decides.', source: 'AWS Lambda Developer Guide, "Invoke a Lambda function synchronously"' },
  'lambda-async': { text: 'An asynchronous invocation is retried twice (three attempts in all, about one and then two minutes apart). After that the event is discarded unless the function has a failure destination or dead-letter queue.', source: LIMITS.lambdaAsyncRetries.source },
  's3-notification': { text: 'S3 event notifications invoke the function asynchronously, so the asynchronous retry rule applies. S3 does not keep or resend the notification.', source: 'Amazon S3 User Guide, "Amazon S3 Event Notifications"; ' + LIMITS.lambdaAsyncRetries.source },
  'sns-lambda': { text: 'SNS invokes the function asynchronously. Once Lambda has accepted the message, a failing function is retried by Lambda (twice), then the message is dropped unless a dead-letter queue is set. SNS itself retries only when Lambda cannot be reached.', source: LIMITS.snsManagedRetries.source + '; ' + LIMITS.lambdaAsyncRetries.source },
  'sns-sqs': { text: 'SNS retries delivery to an SQS queue it cannot reach for 23 days (100,015 attempts), then drops the message unless the subscription has a dead-letter queue.', source: LIMITS.snsManagedRetries.source },
  'eventbridge-lambda': { text: 'EventBridge invokes the function asynchronously. A failing function is retried by Lambda (twice) and then the event is dropped. The retry policy and dead-letter queue of the rule (185 retries over 24 hours by default) apply only when the function cannot be invoked at all, for example when it is throttled.', source: LIMITS.eventBridgeRetries.source + '; ' + LIMITS.lambdaAsyncRetries.source },
  'sqs-redrive': { text: 'A message a function fails to process becomes visible again after the visibility timeout and is delivered again. With a dead-letter queue it moves there after maxReceiveCount receives; without one it is retried until its retention ends, then deleted.', source: 'Amazon SQS Developer Guide, "Using dead-letter queues in Amazon SQS"; AWS Lambda Developer Guide, "Using Lambda with Amazon SQS"' },
  'stream-retry': { text: 'A stream trigger retries a failing batch until its records expire (24 hours for DynamoDB Streams) unless a retry count is set, and the shard is blocked meanwhile: later records wait. Afterwards the batch is skipped; an on-failure destination receives details of the batch, not the records.', source: LIMITS.dynamoStreamRetention.source },
  'sdk-call': { text: 'A call from a function to an unavailable service fails after the SDK has retried it (3 attempts by default). Unless the code catches the error, the invocation fails.', source: LIMITS.sdkAttempts.source },
  'eventbridge-target': { text: 'EventBridge retries delivery to a target it cannot reach for up to 24 hours and 185 times, unless the rule sets other values. After that the event goes to the dead-letter queue of the rule if it has one, and is dropped otherwise.', source: LIMITS.eventBridgeRetries.source },
  plugin: { text: 'Behaviour described by the plugin that adds this connection; aws-viz has not checked it.', source: 'The plugin' },
  'no-rule': { text: 'aws-viz has no documented rule for this kind of source, so nothing is claimed about retries.', source: 'None' },
  'source-silent': { text: 'A source that is unavailable produces no events, so its triggers do not fire. Nothing is retried, because nothing was sent.', source: 'Follows from the diagram' },
  'client-error': { text: 'A caller outside the system receives the error and decides whether to try again.', source: 'Follows from the diagram' },
} as const;

export type FailureRuleId = keyof typeof FAILURE_RULES;

export interface FailureLine {
  /** Logical IDs from the place the event enters to the broken component. */
  path: string[];
  /** The connection this line is about: the first arrow of the path. */
  via: string;
  /** What happens, in one sentence. */
  summary: string;
  retries: string;
  saved: string;
  lost: string;
  rule: FailureRuleId;
  ruleText: string;
  /** Every number used in this line, marked as a documented default or as read from the diagram. */
  numbers: SourcedNumber[];
}

export interface FailureReport {
  /** Logical ID of the broken component. */
  broken: string;
  brokenLabel: string;
  brokenKind: string;
  /** How it is broken. */
  mode: 'always-throws' | 'unavailable';
  lines: FailureLine[];
  assumptions: string[];
  notes: string[];
  disclaimer: string;
}

export interface FailureInput {
  /** Resource name or logical ID of the component to break. */
  break: string;
}

/**
 * Breaks one component (a function that always throws; a table, queue, topic, bus or bucket that is
 * unavailable) and reports, for every path that leads to it, what is retried, what is kept and what
 * is lost. A model of AWS's documented behaviour; nothing is run.
 */
export function walkFailure(model: AppModel, catalog: Catalog, input: FailureInput): FailureReport {
  const g = createGraph(withoutMissing(model), catalog);
  const broken = g.need(input.break, 'The component to break');
  const lines: FailureLine[] = [];
  const assumptions = new Set<string>();
  const notes = new Set<string>();
  const ids = (path: Resource[]) => path.map((r) => r.logicalId);
  const add = (path: Resource[], c: Connection, rule: FailureRuleId, text: Pick<FailureLine, 'summary' | 'retries' | 'saved' | 'lost'>, numbers: SourcedNumber[]) => {
    lines.push({ path: ids(path), via: c.id, ...text, rule, ruleText: FAILURE_RULES[rule].text, numbers });
    if (c.existing !== undefined) notes.add(`The arrow from ${q(path[0].label)} stands for ${c.existing} in the template. A failure destination or retry limit that is only set there is not in this report.`);
  };
  const asyncNumbers = [documented('lambdaAsyncRetries', 'Lambda retries of an asynchronous invocation'), documented('lambdaAsyncMaxAge', 'longest an asynchronous event waits')];
  const asyncRetries = `Lambda makes ${sourced(asyncNumbers[0])}, so the function runs 3 times in all`;
  const noDestination = 'aws-viz sets no failure destination on functions; add one in template.yaml to keep failed events';

  /** A line from the rule in the catalog. False when it has none. */
  const fromCatalog = (path: Resource[], c: Connection, src: Resource, to: Resource, summary: string): boolean => {
    const hook = catalog.rule(src.kind, to.kind)?.simulate;
    if (!hook?.failure) return false;
    try {
      const { retries, saved, lost, source } = hook.failure(c, src, to);
      lines.push({ path: ids(path), via: c.id, summary, retries, saved, lost, rule: 'plugin', ruleText: `${FAILURE_RULES.plugin.text} Source: ${source}`, numbers: [] });
      return true;
    } catch (e) {
      notes.add(`The plugin that connects ${q(src.label)} to ${q(to.label)} failed: ${hookError(e)}.`);
      return false;
    }
  };

  /** `fn` fails every time. `chain` runs from `fn` to the broken component. */
  const failFunction = (fn: Resource, chain: Resource[], why: string): void => {
    const triggers = g.inc(fn);
    if (triggers.length === 0) notes.add(`Nothing in the diagram invokes ${q(fn.label)}, so its failure affects no path.`);
    for (const c of triggers) {
      const src = g.resource(c.from);
      const path = [src, ...chain];
      if (fromCatalog(path, c, src, fn, `${q(src.label)} hands over to ${q(fn.label)}, which ${why}.`)) continue;
      switch (src.kind) {
        case ENDPOINT:
          add(path, c, 'apigateway-sync', {
            summary: `${q(src.label)} calls ${q(fn.label)}, which ${why}. The caller gets an error response (5xx).`,
            retries: 'None. API Gateway does not retry.',
            saved: 'Nothing.',
            lost: 'The request, unless the caller sends it again.',
          }, []);
          break;
        case FUNCTION:
          if (c.options['async'] === true) {
            add(path, c, 'lambda-async', {
              summary: `${q(src.label)} invokes ${q(fn.label)} without waiting, and ${q(fn.label)} ${why}. ${q(src.label)} does not notice.`,
              retries: `${asyncRetries}.`,
              saved: `Nothing: ${noDestination}.`,
              lost: 'The event, after the last attempt.',
            }, asyncNumbers);
          } else {
            add(path, c, 'lambda-sync', {
              summary: `${q(src.label)} calls ${q(fn.label)} and waits; ${q(fn.label)} ${why}, so ${q(src.label)} receives the error.`,
              retries: `None by Lambda. ${q(src.label)} decides; it is assumed to fail too.`,
              saved: 'Nothing here; see the lines for what invokes the caller.',
              lost: 'Depends on what invokes the caller (next lines).',
            }, []);
            if (chain.includes(src)) notes.add(`${q(src.label)} is already on this path (a cycle); not followed again.`);
            else {
              assumptions.add('A function that receives an error from something it calls is assumed not to catch it, so it fails as well.');
              failFunction(src, path, `fails because ${q(fn.label)} fails`);
            }
          }
          break;
        case BUCKET:
          if (c.options['via'] === 'eventbridge') {
            add(path, c, 'eventbridge-lambda', {
              summary: `Events from ${q(src.label)} reach ${q(fn.label)} through EventBridge, and ${q(fn.label)} ${why}.`,
              retries: `${asyncRetries}.`,
              saved: `The object stays in the bucket. The event is not kept: ${noDestination}.`,
              lost: 'The event. The object is never processed unless something lists the bucket later.',
            }, asyncNumbers);
          } else {
            add(path, c, 's3-notification', {
              summary: `${q(src.label)} notifies ${q(fn.label)}, which ${why}.`,
              retries: `${asyncRetries}.`,
              saved: `The object stays in the bucket. The notification is not kept: ${noDestination}.`,
              lost: 'The notification. The object is never processed unless something lists the bucket later.',
            }, asyncNumbers);
          }
          break;
        case TOPIC:
          add(path, c, 'sns-lambda', {
            summary: `${q(src.label)} delivers to ${q(fn.label)}, which ${why}.`,
            retries: `${asyncRetries}. SNS does not resend a message Lambda has accepted.`,
            saved: `Nothing: ${noDestination}. Other subscribers of the topic still get the message.`,
            lost: `The message, for ${q(fn.label)}.`,
          }, asyncNumbers);
          break;
        case BUS: {
          const dlq = namedDlq(c.options['dlq'], g);
          const delivery: SourcedNumber = typeof c.options['retries'] === 'number'
            ? { what: 'EventBridge delivery retries of this rule', value: c.options['retries'], unit: 'retries', origin: 'from the diagram' }
            : documented('eventBridgeRetries', 'EventBridge delivery retries of this rule');
          const age = documented('eventBridgeMaxAge', 'how long EventBridge retries delivery');
          add(path, c, 'eventbridge-lambda', {
            summary: `A rule on ${q(src.label)} sends the event to ${q(fn.label)}, which ${why}.`,
            retries: `${asyncRetries}. The rule's own retries (${sourced(delivery)}, within ${sourced(age)}) are for events EventBridge cannot hand to Lambda, not for a function that throws.`,
            saved: dlq ? `Nothing for a function that throws: ${q(dlq)} (from the diagram) receives only events EventBridge could not deliver.` : `Nothing: the rule has no dead-letter queue, and ${noDestination}.`,
            lost: `The event, for ${q(fn.label)}. Other rules on the bus are not affected.`,
          }, [...asyncNumbers, delivery, age]);
          break;
        }
        case SCHEDULE:
          add(path, c, 'lambda-async', {
            summary: `${q(src.label)} invokes ${q(fn.label)} on every tick, and ${q(fn.label)} ${why}.`,
            retries: `${asyncRetries}, for each tick.`,
            saved: 'Nothing. The schedule keeps firing, so the next tick tries again.',
            lost: 'The work of each failed tick.',
          }, asyncNumbers);
          break;
        case QUEUE: {
          const dlq = dlqOf(src, g);
          const visibility = visibilityOf(src);
          const partial = c.options['partial'] === true ? 'Only the messages the function reports as failed come back.' : 'The whole batch comes back, including messages that were handled.';
          if (dlq) {
            const max = maxReceivesOf(src);
            const kept: SourcedNumber = dlq.generated
              ? { what: 'retention of the dead-letter queue aws-viz creates', value: LIMITS.sqsMaxRetention.value, unit: 'seconds', origin: 'aws-viz default', limit: 'sqsMaxRetention' }
              : retentionOf(g.need(dlq.name, 'The dead-letter queue'));
            add(path, c, 'sqs-redrive', {
              summary: `${q(fn.label)} takes messages from ${q(src.label)} and ${why}. Each message returns to the queue.`,
              retries: `Delivered again after the visibility timeout of ${sourced(visibility)}, up to ${sourced(max)}. ${partial}`,
              saved: `The message moves to the dead-letter queue ${q(dlq.name)} and is kept there for ${sourced(kept)}.`,
              lost: 'Nothing, as long as someone reads the dead-letter queue before its retention ends.',
            }, [visibility, max, kept]);
          } else {
            const retention = retentionOf(src);
            add(path, c, 'sqs-redrive', {
              summary: `${q(fn.label)} takes messages from ${q(src.label)} and ${why}. Each message returns to the queue.`,
              retries: `Delivered again after the visibility timeout of ${sourced(visibility)}, over and over, until the message is ${sourced(retention)} old. ${partial}`,
              saved: `Messages stay in ${q(src.label)} until their retention ends; senders are not affected and the queue grows.`,
              lost: `Every message, once it is ${sourced(retention)} old: the queue has no dead-letter queue.`,
            }, [visibility, retention]);
          }
          break;
        }
        case TABLE: {
          const dlq = namedDlq(c.options['dlq'], g);
          const expiry = documented('dynamoStreamRetention', 'how long a record stays in the table stream');
          const retries: SourcedNumber | undefined = typeof c.options['retries'] === 'number' ? { what: 'retries of a failing batch', value: c.options['retries'], unit: 'retries', origin: 'from the diagram' } : undefined;
          add(path, c, 'stream-retry', {
            summary: `Changes to ${q(src.label)} are sent to ${q(fn.label)}, which ${why}. The shard is blocked while the batch is retried, so later changes wait.`,
            retries: retries ? `${sourced(retries)}; aws-viz also splits a failing batch in two to isolate the bad record.` : `Until the records leave the stream after ${sourced(expiry)}, because the arrow sets no retries. aws-viz splits a failing batch in two to isolate the bad record.`,
            saved: `The items stay in the table. ${dlq ? `Details of the failed batch (not the records) go to ${q(dlq)} (from the diagram); the records can be read from the stream for ${sourced(expiry)}.` : 'The failed batch is not recorded anywhere: the arrow has no dlq.'}`,
            lost: 'The processing of those changes, once the batch is given up.',
          }, [expiry, ...(retries ? [retries] : [])]);
          break;
        }
        default:
          add(path, c, 'no-rule', {
            summary: `${q(src.label)} uses ${q(fn.label)}, which ${why}.`,
            retries: `Not known for a ${kindWord(src.kind, catalog)}.`,
            saved: 'Not known.',
            lost: 'Not known.',
          }, []);
      }
    }
  };

  if (broken.kind === FUNCTION) {
    failFunction(broken, [broken], 'throws every time');
  } else {
    const attempts = documented('sdkAttempts', 'attempts the AWS SDK makes per call');
    for (const c of g.inc(broken)) {
      const src = g.resource(c.from);
      if (src.kind === FUNCTION) {
        const summary = `${q(src.label)} calls ${q(broken.label)}, which is unavailable, so the call fails.`;
        // A rule from the catalog says what becomes of the call. The function fails either way.
        if (!fromCatalog([src, broken], c, src, broken, summary)) add([src, broken], c, 'sdk-call', {
          summary,
          retries: `The AWS SDK makes ${sourced(attempts)} per call.`,
          saved: 'Nothing here; see the lines for what invokes the function.',
          lost: 'Depends on what invokes the function (next lines).',
        }, [attempts]);
        assumptions.add('A function that receives an error from something it calls is assumed not to catch it, so it fails as well.');
        failFunction(src, [src, broken], `fails because ${q(broken.label)} is unavailable`);
      } else if (fromCatalog([src, broken], c, src, broken, `${q(src.label)} cannot deliver to ${q(broken.label)}, which is unavailable.`)) {
        continue;
      } else if (src.kind === TOPIC) {
        const tries = documented('snsManagedRetries', 'SNS delivery attempts');
        const days = documented('snsManagedRetryDays', 'how long SNS retries delivery');
        add([src, broken], c, 'sns-sqs', {
          summary: `${q(src.label)} cannot deliver to ${q(broken.label)}.`,
          retries: `SNS retries for ${sourced(days)} (${sourced(tries)}).`,
          saved: 'The message is held by SNS while it retries.',
          lost: 'The message, after that: aws-viz creates no dead-letter queue for the subscription.',
        }, [tries, days]);
      } else if (src.kind === BUS) {
        const dlq = namedDlq(c.options['dlq'], g);
        const retries: SourcedNumber = typeof c.options['retries'] === 'number'
          ? { what: 'EventBridge delivery retries of this rule', value: c.options['retries'], unit: 'retries', origin: 'from the diagram' }
          : documented('eventBridgeRetries', 'EventBridge delivery retries of this rule');
        const age = documented('eventBridgeMaxAge', 'how long EventBridge retries delivery');
        add([src, broken], c, 'eventbridge-target', {
          summary: `A rule on ${q(src.label)} cannot deliver to ${q(broken.label)}.`,
          retries: `EventBridge retries ${sourced(retries)}, within ${sourced(age)}.`,
          saved: dlq ? `The event goes to the dead-letter queue ${q(dlq)} (from the diagram) after the last retry.` : 'Nothing: the rule has no dead-letter queue.',
          lost: dlq ? 'Nothing, as long as someone reads the dead-letter queue.' : 'The event, after the last retry.',
        }, [retries, age]);
      } else if (src.kind !== CLIENT && src.kind !== ENDPOINT) {
        add([src, broken], c, 'no-rule', {
          summary: `${q(src.label)} cannot deliver to ${q(broken.label)}.`,
          retries: `Not known for a ${kindWord(src.kind, catalog)}.`,
          saved: 'Not known.',
          lost: 'Not known.',
        }, []);
      } else {
        add([src, broken], c, 'client-error', {
          summary: `${q(src.label)} cannot reach ${q(broken.label)} and receives an error.`,
          retries: 'Up to the caller.',
          saved: 'Nothing.',
          lost: 'The request, unless the caller tries again.',
        }, []);
      }
    }
    let kept: string | undefined;
    try {
      kept = catalog.kind(broken.kind)?.simulate?.whileUnavailable?.(broken);
    } catch (e) {
      notes.add(`What ${q(broken.label)} keeps while it is unavailable is not known, because the plugin failed: ${hookError(e)}.`);
    }
    for (const c of g.out(broken)) {
      const to = g.resource(c.to);
      let saved = 'Nothing is buffered.';
      const numbers: SourcedNumber[] = [];
      if (broken.kind === QUEUE) {
        const retention = retentionOf(broken);
        numbers.push(retention);
        saved = `Messages already in the queue are kept until they are ${sourced(retention)} old, and are delivered when the queue is back.`;
      } else if (broken.kind === TABLE) {
        const expiry = documented('dynamoStreamRetention', 'how long a record stays in the table stream');
        numbers.push(expiry);
        saved = `Changes already made stay in the stream for ${sourced(expiry)} and are delivered when it is back.`;
      } else if (broken.kind === SCHEDULE) saved = 'Missed ticks are not replayed.';
      else if (broken.kind === BUCKET) saved = 'Objects already stored stay; events for them are not sent again.';
      if (kept !== undefined) saved = kept;
      add([broken, to], c, 'source-silent', {
        summary: `While ${q(broken.label)} is unavailable, ${q(to.label)} receives nothing from it.`,
        retries: 'None: nothing was sent.',
        saved,
        lost: [TOPIC, BUS, ENDPOINT, CLIENT].includes(broken.kind) ? 'Whatever senders could not hand over (see the lines above).' : 'Nothing by this arrow.',
      }, numbers);
    }
    if (g.inc(broken).length + g.out(broken).length === 0) notes.add(`${q(broken.label)} has no arrows, so breaking it affects nothing in the diagram.`);
  }
  notes.add(LIMITS_NOTE);
  return {
    broken: broken.logicalId, brokenLabel: broken.label, brokenKind: broken.kind,
    mode: broken.kind === FUNCTION ? 'always-throws' : 'unavailable',
    lines, assumptions: [...assumptions], notes: [...notes], disclaimer: DISCLAIMER,
  };
}

/** The failure report as plain text. */
export function formatFailure(report: FailureReport, catalog?: Catalog): string {
  const out: string[] = [];
  out.push(`Failure walk-through: ${q(report.brokenLabel)} (${kindWord(report.brokenKind, catalog)}) ${report.mode === 'always-throws' ? 'throws on every invocation' : 'is unavailable'}`);
  out.push(report.disclaimer, '');
  if (report.lines.length === 0) out.push('  No path in the diagram is affected.');
  report.lines.forEach((l, i) => {
    out.push(`${i + 1}. ${l.path.join(' → ')}`);
    out.push(`   ${l.summary}`);
    out.push(`   Retried: ${l.retries}`);
    out.push(`   Saved:   ${l.saved}`);
    out.push(`   Lost:    ${l.lost}`);
    out.push(`   Rule (${l.rule}): ${l.ruleText}`);
    out.push('');
  });
  if (report.assumptions.length > 0) {
    out.push('Assumptions:');
    for (const a of report.assumptions) out.push(`  - ${a}`);
    out.push('');
  }
  out.push('Notes:');
  out.push('  - Every number is marked "documented default" (AWS documentation), "from the diagram" or "aws-viz default" (what aws-viz writes to the template).');
  for (const n of report.notes) out.push(`  - ${n}`);
  return out.join('\n') + '\n';
}
