import { Config, DEFAULT_RUNTIME } from '../../config.js';
import type { LanguageDefinition } from '../../languages/types.js';
import { AppModel, Connection, Grant, Resource } from '../../model.js';
import { resourceByName } from '../../names.js';
import type { EmitContext, ModelContext } from '../registry.js';

export const FUNCTION = 'aws.lambda.function';
export const TABLE = 'aws.dynamodb.table';
export const BUCKET = 'aws.s3.bucket';
export const QUEUE = 'aws.sqs.queue';
export const TOPIC = 'aws.sns.topic';
export const BUS = 'aws.events.bus';
export const SCHEDULE = 'aws.events.schedule';
export const ENDPOINT = 'aws.apigateway.endpoint';
export const CLIENT = 'client';

/** The config and the catalog: every context has both. */
type Lookup = Pick<ModelContext, 'config' | 'catalog'>;

/** The runtime of functions that don't set one. */
export function defaultRuntimeOf({ config, catalog }: Lookup): string {
  return catalog.language(config.handlers.language)?.defaultRuntime ?? DEFAULT_RUNTIME;
}

export function runtimeOf(r: Resource, ctx: Lookup): string {
  const set = r.settings['runtime'];
  return typeof set === 'string' && set !== '' ? set : defaultRuntimeOf(ctx);
}

/** The language a function is written in, or undefined when no registered language runs on its runtime. */
export function languageOf(r: Resource, ctx: Lookup): LanguageDefinition | undefined {
  const runtime = runtimeOf(r, ctx);
  const preferred = ctx.catalog.language(ctx.config.handlers.language);
  return preferred?.matches(runtime) ? preferred : ctx.catalog.languages.find((l) => l.matches(runtime));
}

/**
 * A path of the project as the template has to write it: SAM reads paths relative to the template's folder, and nested
 * templates are in the same folder. An address such as `s3://…` and an absolute path stay as they are.
 */
export function fromTemplate(template: string, path: string): string {
  const folders: string[] = [];
  for (const part of template.split(/[\\/]+/).slice(0, -1)) {
    if (part === '..') folders.pop();
    else if (part !== '' && part !== '.') folders.push(part);
  }
  if (folders.length === 0 || /^([a-z][a-z\d+.-]*:|[\\/])/i.test(path)) return path;
  return '../'.repeat(folders.length) + path.replace(/^(\.\/)+/, '');
}

export const DEFAULT_TIMEOUT = 29;
export const DEFAULT_MEMORY = 128;

export function timeoutOf(r: Resource): number {
  return typeof r.settings['timeout'] === 'number' ? r.settings['timeout'] : DEFAULT_TIMEOUT;
}

/** Adds a permission for the function at one end of the arrow. */
export function grant(c: Connection, principal: Resource, target: Resource, actions: string[], resources: string[], extra: Partial<Grant> = {}): void {
  c.grants.push({ principal: principal.id, actions, resources, target: target.id, ...extra });
}

/** `Resource.id` of every queue that another queue or an arrow names as its dead-letter queue, found as the template finds them. */
export function deadLetterQueues(model: AppModel): Set<string> {
  const out = new Set<string>();
  const queues = model.resources.filter((r) => r.kind === QUEUE);
  const note = (name: unknown, by?: Resource) => {
    if (typeof name !== 'string' || name === '') return;
    const target = resourceByName(queues, name);
    if (target && target !== by) out.add(target.id);
  };
  for (const r of model.resources) note(r.settings['dlq'], r);
  for (const c of model.connections) note(c.options['dlq']);
  return out;
}

/**
 * The Lambda Insights layer for a function. The layers for x86_64 and arm64 are different ones, each with version
 * numbers of its own. Undefined when Insights is off, or when the version for arm64 is not in the config.
 */
export function insightsLayer(fn: Resource, config: Config): string | undefined {
  if (config.lambdaInsightsLayerVersion === false) return undefined;
  const arm = fn.settings['architecture'] === 'arm64';
  const version = arm ? config.lambdaInsightsArm64LayerVersion : config.lambdaInsightsLayerVersion;
  return version === undefined ? undefined : `arn:\${AWS::Partition}:lambda:\${AWS::Region}:580247275435:layer:LambdaInsightsExtension${arm ? '-Arm64' : ''}:${version}`;
}

/** True when functions need different Insights layers. SAM adds the layers of Globals to those of a function, so then none can be there. */
export function insightsLayersDiffer(model: AppModel, config: Config): boolean {
  return new Set(model.resources.filter((r) => r.kind === FUNCTION).map((r) => insightsLayer(r, config))).size > 1;
}

export function setEnv(ctx: EmitContext, fn: Resource, name: string, value: unknown): void {
  ctx.t.merge(['Resources', fn.logicalId, 'Properties', 'Environment', 'Variables', name], value);
}

export function setEvent(ctx: EmitContext, fn: Resource, key: string, event: Record<string, unknown>): void {
  ctx.t.merge(['Resources', fn.logicalId, 'Properties', 'Events', key], event);
}

/**
 * Name of the event for one arrow. Arrows between the same two shapes get a number after the first,
 * in a stable order, so adding an arrow never renames another arrow's event.
 */
export function eventKey(ctx: Pick<ModelContext, 'model'>, c: Connection, base: string): string {
  // The template had this event before the diagram did: another name would add a second trigger.
  if (c.eventName !== undefined) return c.eventName;
  const siblings = ctx.model.connections.filter((x) => x.from === c.from && x.to === c.to).map((x) => x.id).sort();
  const index = siblings.indexOf(c.id);
  return index <= 0 ? base : `${base}${index + 1}`;
}

/** `{ 'detail.status': ['paid'] }` becomes `{ detail: { status: ['paid'] } }`. */
export function eventPattern(filters: Record<string, string[]>): Record<string, unknown> {
  const pattern: Record<string, unknown> = {};
  for (const key of Object.keys(filters).sort()) {
    const parts = key.startsWith('detail.') ? key.split('.') : [key];
    let node = pattern;
    for (let i = 0; i < parts.length - 1; i++) {
      if (!Object.hasOwn(node, parts[i])) node[parts[i]] = {};
      node = node[parts[i]] as Record<string, unknown>;
    }
    node[parts[parts.length - 1]] = filters[key];
  }
  return pattern;
}

export function words(c: Connection): string[] {
  return Array.isArray(c.options['words']) ? (c.options['words'] as string[]) : [];
}

export function tagsOf(r: Resource): Array<{ Key: string; Value: string }> | undefined {
  const tags = r.settings['tags'];
  if (typeof tags !== 'object' || tags === null) return undefined;
  const list = Object.entries(tags as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)).map(([Key, v]) => ({ Key, Value: String(v) }));
  return list.length > 0 ? list : undefined;
}

/** The queue a `dlq=Name` option points at, or a diagnostic if there is none. */
export function namedQueue(ctx: ModelContext, c: Connection, name: unknown): Resource | undefined {
  if (typeof name !== 'string' || name === '') return undefined;
  const q = ctx.byName(name, QUEUE);
  if (q) return q;
  ctx.diag('AVZ310', `The option dlq=${name} names a queue that is not in the diagram.`, [c], 'Add a queue with that name, or correct the option.');
  return undefined;
}
