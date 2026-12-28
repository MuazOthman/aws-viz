import { BUCKET, BUS, CLIENT, ENDPOINT, FUNCTION, QUEUE, SCHEDULE, TABLE, TOPIC } from '../kinds/aws/helpers.js';
import type { KindDefinition } from '../kinds/registry.js';
import type { TargetDefinition } from './types.js';

/** The kinds every blueprint has. Others need an `emit` entry for the target. */
export const BLUEPRINT_KINDS: ReadonlySet<string> = new Set([FUNCTION, TABLE, BUCKET, QUEUE, TOPIC, BUS, SCHEDULE, ENDPOINT, CLIENT]);

/**
 * Whether a target writes what a kind creates; 'stack' stands for the nested stack of a box. What it leaves out is
 * reported as AVZ413, and what would happen to it in a template that nobody deploys is no reason to stop.
 */
export function writesKind(target: TargetDefinition | undefined, kind: Pick<KindDefinition, 'kind' | 'emit'> | 'stack'): boolean {
  if (kind === 'stack') return target?.stacks === true;
  return target?.partial !== true || BLUEPRINT_KINDS.has(kind.kind) || (kind.emit as Record<string, unknown> | undefined)?.[target.name] !== undefined;
}
