/**
 * Spend per resource, from Cost Explorer grouped by the tags CloudFormation puts on what it creates.
 * Pure: builds the arguments of the request and reads its answer.
 */
import { isPlainObject } from '../util.js';
import type { LiveSpend } from './metrics.js';

export const STACK_NAME_TAG = 'aws:cloudformation:stack-name';
export const LOGICAL_ID_TAG = 'aws:cloudformation:logical-id';

/** What the user must know before spend is asked for. */
export const SPEND_REQUIREMENTS =
  `Spend per resource needs the cost allocation tags '${STACK_NAME_TAG}' and '${LOGICAL_ID_TAG}' to be activated in the Billing console (Cost allocation tags). ` +
  'After activation they apply to new spend only, and take up to a day to appear. Cost Explorer data is about a day behind, and each request to its API is charged; see Cost Explorer pricing.';

export const NO_TAGGED_SPEND =
  `Cost Explorer has no spend with the tag '${LOGICAL_ID_TAG}' for this stack, so no amounts are shown. ` +
  `Either the cost allocation tags '${STACK_NAME_TAG}' and '${LOGICAL_ID_TAG}' are not activated in the Billing console, or they were activated less than a day ago, or the stack has cost nothing this month.`;

const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** This month so far, as Cost Explorer wants it: the end date is not included. */
export function spendPeriod(now: string): { start: string; end: string } {
  const at = Date.parse(now);
  const t = Number.isFinite(at) ? at : 0;
  const d = new Date(t);
  return { start: day(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)), end: day(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)) };
}

/** Arguments of `aws ce get-cost-and-usage` for the spend by logical ID of one stack, or of a stack and those nested in it. */
export function spendArguments(stackName: string | string[], now: string): string[] {
  const { start, end } = spendPeriod(now);
  return [
    'get-cost-and-usage',
    '--time-period',
    `Start=${start},End=${end}`,
    '--granularity',
    'MONTHLY',
    '--metrics',
    'UnblendedCost',
    '--group-by',
    `Type=TAG,Key=${LOGICAL_ID_TAG}`,
    '--filter',
    JSON.stringify({ Tags: { Key: STACK_NAME_TAG, Values: Array.isArray(stackName) ? stackName : [stackName] } }),
  ];
}

/** Reads the answer of `aws ce get-cost-and-usage`. Without tagged spend it says so, and gives no amounts. */
export function readSpend(answer: unknown, options: { now: string; fetchedAt?: string }): Omit<LiveSpend, 'notInDiagram' | 'ageSeconds'> {
  const { start, end } = spendPeriod(options.now);
  const byLogicalId: Record<string, number> = {};
  let currency = 'USD';
  for (const period of isPlainObject(answer) && Array.isArray(answer['ResultsByTime']) ? answer['ResultsByTime'] : []) {
    for (const group of isPlainObject(period) && Array.isArray(period['Groups']) ? period['Groups'] : []) {
      if (!isPlainObject(group) || !Array.isArray(group['Keys'])) continue;
      // A key is "<tag key>$<tag value>"; spend without the tag has an empty value.
      const key = String(group['Keys'][0] ?? '');
      const id = key.includes('$') ? key.slice(key.indexOf('$') + 1) : '';
      const cost = isPlainObject(group['Metrics']) && isPlainObject(group['Metrics']['UnblendedCost']) ? group['Metrics']['UnblendedCost'] : undefined;
      const amount = cost ? Number(cost['Amount']) : NaN;
      if (id === '' || !/^[A-Za-z0-9]{1,255}$/.test(id) || !Number.isFinite(amount)) continue;
      if (cost && typeof cost['Unit'] === 'string' && /^[A-Z]{3}$/.test(cost['Unit'])) currency = cost['Unit'];
      byLogicalId[id] = (Object.prototype.hasOwnProperty.call(byLogicalId, id) ? byLogicalId[id] : 0) + amount;
    }
  }
  const ids = Object.keys(byLogicalId).sort();
  const total = ids.reduce((sum, id) => sum + byLogicalId[id], 0);
  const asOf = options.fetchedAt ?? options.now;
  if (ids.length === 0) return { status: 'no-tagged-spend', message: NO_TAGGED_SPEND, start, end, currency, total: 0, byLogicalId: {}, asOf };
  return {
    status: 'ok',
    message: `Spend from ${start} up to today, as Cost Explorer has it. Its data is about a day behind, and amounts for the current month are estimates.`,
    start,
    end,
    currency,
    total,
    byLogicalId: Object.fromEntries(ids.map((id) => [id, byLogicalId[id]])),
    asOf,
  };
}
