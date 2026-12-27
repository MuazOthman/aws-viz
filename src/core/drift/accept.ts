import { compareStrings, isPlainObject, stableStringify } from '../util.js';

/**
 * Differences someone has looked at and decided to live with, kept in the project so that the decision
 * and its reason are reviewed like any other change.
 */
export const DRIFT_ACCEPTED_FILE_NAME = 'aws-viz.drift-accepted.json';

export interface AcceptedEntry {
  reason: string;
  /** Hash of the difference when it was accepted. When the value changes again, the acceptance lapses. */
  accepted: string;
}

/** Logical ID or JSON pointer → acceptance. What is about AWS has the stack it was accepted for: see `acceptanceKey`. */
export type AcceptedDrift = Record<string, AcceptedEntry>;

/** True for a difference between the code and a deployed stack, which says nothing about any other stack. */
export const isAboutStack = (id: string): boolean => /^(aws|deploy):/.test(id);

/**
 * The key a difference is accepted under. The same template is often deployed as several stacks, and what is
 * fine in one can be a mistake in another, so `aws:Items` of the stack `prod` is `aws:Items@eu-west-1/prod`.
 */
export function acceptanceKey(id: string, deployed: { stack: string; region?: string } | undefined): string {
  if (!isAboutStack(id) || !deployed) return id;
  return `${id}@${deployed.region !== undefined ? `${deployed.region}/` : ''}${/:stack\/([^/]+)\//.exec(deployed.stack)?.[1] ?? deployed.stack}`;
}

/** Reads the acceptance file. Entries that are not well formed are dropped and reported; never throws. */
export function parseAccepted(text: string | undefined): { accepted: AcceptedDrift; problems: string[] } {
  const accepted: AcceptedDrift = {};
  const problems: string[] = [];
  if (text === undefined || text.trim() === '') return { accepted, problems };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return { accepted, problems: [`${DRIFT_ACCEPTED_FILE_NAME} is not valid JSON (${(e as Error).message}), so no difference counts as accepted.`] };
  }
  if (!isPlainObject(raw)) return { accepted, problems: [`${DRIFT_ACCEPTED_FILE_NAME} must be an object, so no difference counts as accepted.`] };
  for (const [id, value] of Object.entries(raw)) {
    if (isPlainObject(value) && typeof value['reason'] === 'string' && value['reason'].trim() !== '' && typeof value['accepted'] === 'string') {
      accepted[id] = { reason: value['reason'], accepted: value['accepted'] };
      if (isAboutStack(id) && !id.includes('@')) problems.push(`The entry '${id}' in ${DRIFT_ACCEPTED_FILE_NAME} does not say for which stack it was accepted, so it is not used. Accept the difference again with --stack, and delete this entry.`);
    } else {
      problems.push(`The entry '${id}' in ${DRIFT_ACCEPTED_FILE_NAME} needs a reason and an accepted value, so it is ignored.`);
    }
  }
  return { accepted, problems };
}

/** Sorted keys, one entry per line group, so that Git diffs and merges stay readable. */
export function serialiseAccepted(accepted: AcceptedDrift): string {
  return stableStringify(accepted, 2) + '\n';
}

/** Adds or replaces entries. A reason is required: an acceptance without one says nothing to the next reader. */
export function mergeAccepted(current: AcceptedDrift, additions: Array<{ id: string; valueHash: string; reason: string }>): AcceptedDrift {
  const out: AcceptedDrift = { ...current };
  for (const a of additions) {
    if (a.reason.trim() === '') throw new Error(`Accepting '${a.id}' needs a reason.`);
    out[a.id] = { reason: a.reason.trim(), accepted: a.valueHash };
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => compareStrings(a, b)));
}

/** Drops entries for differences that no longer exist, so the file does not collect stale decisions. */
export function pruneAccepted(current: AcceptedDrift, present: Array<{ id: string }>): { accepted: AcceptedDrift; removed: string[] } {
  const ids = new Set(present.map((d) => d.id));
  const accepted: AcceptedDrift = {};
  const removed: string[] = [];
  for (const [id, entry] of Object.entries(current)) {
    if (ids.has(id)) accepted[id] = entry;
    else removed.push(id);
  }
  return { accepted, removed: removed.sort(compareStrings) };
}
