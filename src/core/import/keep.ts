/**
 * Ties the arrows of an import to what the template already has.
 *
 * Without this, `generate` would write its own version of a trigger or permission beside the original, and
 * where a diagram has no words for a limit (a filter, an authoriser, a schedule that is turned off, a narrower
 * permission), its own version would be the wider one. So for each arrow, what aws-viz would write is worked
 * out with the same emitters `generate` uses, and compared with the template:
 *  - the same event under another name: the arrow keeps the name (`aws-viz.event`);
 *  - anything aws-viz would write as a second resource, or could only write wider: the arrow is marked as
 *    showing what is there (`aws-viz.existing`), and `generate` writes nothing for it. So is a resource that aws-viz
 *    would refuse to write as it was read, with its arrows.
 */
import { CORRECTED } from '../adopt.js';
import { buildModel, EVENT_PROPERTY, EXISTING_PROPERTY } from '../build.js';
import { normaliseConfig } from '../config.js';
import { createContext, createEmitContext } from '../context.js';
import { Diagnostics } from '../diagnostics.js';
import { emitSam } from '../emit/sam.js';
import { TemplateBuilder } from '../emit/template.js';
import { ENDPOINT, FUNCTION } from '../kinds/aws/helpers.js';
import { hookError } from '../kinds/hooks.js';
import type { AppModel, Connection, Diagnostic, Grant } from '../model.js';
import { parseDrawio } from '../parser/drawio.js';
import { getAt, isPlainObject, pathOf, pointerOf, stableStringify } from '../util.js';
import { allowsAction } from './connections.js';
import { writeDrawio } from './drawio-writer.js';
import { drawioEdge, drawioShape, edgeCellId, shapeCellId } from './pages.js';
import { Allowed, asList, ImportState } from './state.js';
import { IMPORT_CODES, ImportedConnection, ImportedResource } from './types.js';

const POLLING = ['BatchSize', 'MaximumBatchingWindowInSeconds', 'FunctionResponseTypes', 'ScalingConfig', 'Enabled'];
const STREAM = ['StartingPosition', 'MaximumRetryAttempts', 'DestinationConfig', 'BisectBatchOnFunctionError'];

/** Properties of a trigger that an arrow expresses, or that say nothing about when it runs. Any other is a limit. */
const EXPRESSED: Record<string, string[]> = {
  S3: ['Bucket', 'Events', 'Filter'],
  SNS: ['Topic', 'FilterPolicy', 'FilterPolicyScope'],
  SQS: ['Queue', ...POLLING],
  DynamoDB: ['Stream', ...POLLING, ...STREAM],
  EventBridgeRule: ['EventBusName', 'Pattern', 'State', 'RetryPolicy', 'DeadLetterConfig', 'Name', 'Description'],
  CloudWatchEvent: ['EventBusName', 'Pattern', 'State', 'Enabled'],
  Schedule: ['Schedule', 'Enabled', 'State', 'Name', 'Description'],
  ScheduleV2: ['ScheduleExpression', 'ScheduleExpressionTimezone', 'State', 'Name', 'OmitName', 'Description'],
  HttpApi: ['Path', 'Method', 'ApiId'],
  'AWS::Lambda::EventSourceMapping': ['FunctionName', 'EventSourceArn', 'Tags', ...POLLING, ...STREAM],
  'AWS::SNS::Subscription': ['TopicArn', 'Protocol', 'Endpoint', 'FilterPolicy', 'FilterPolicyScope', 'RawMessageDelivery'],
  'AWS::Events::Rule': ['Name', 'Description', 'EventBusName', 'EventPattern', 'ScheduleExpression', 'State', 'Targets', 'Tags'],
  'AWS::ApiGatewayV2::Route': ['ApiId', 'RouteKey', 'Target', 'AuthorizationType', 'OperationName'],
};

/** What a trigger says that an arrow can't, in words. */
function limitsOf(type: string, props: Record<string, unknown>): string[] {
  const expressed = EXPRESSED[type];
  if (!expressed) return [];
  const out: string[] = [];
  if (props['Enabled'] === false || props['Enabled'] === 'false' || props['State'] === 'DISABLED') out.push('it is turned off');
  else if ((props['Enabled'] !== undefined && props['Enabled'] !== true && props['Enabled'] !== 'true') || (props['State'] !== undefined && props['State'] !== 'ENABLED')) out.push('whether it is turned on is decided elsewhere');
  if (props['AuthorizationType'] !== undefined && props['AuthorizationType'] !== 'NONE') out.push('it has an authoriser');
  if (props['FilterPolicyScope'] !== undefined && props['FilterPolicyScope'] !== 'MessageAttributes') out.push('its filter is about the body of the message');
  const more = Object.keys(props).filter((k) => !expressed.includes(k) && props[k] !== undefined);
  // The targets of a rule: what is passed on is part of the trigger too.
  if (type === 'AWS::Events::Rule') for (const t of asList(props['Targets']).filter(isPlainObject)) more.push(...Object.keys(t).filter((k) => !['Id', 'Arn', 'RetryPolicy', 'DeadLetterConfig', 'RoleArn'].includes(k)));
  if (more.length > 0) out.push(`aws-viz has no setting for its ${[...new Set(more)].sort().join(', ')}`);
  return out;
}

// ---------------------------------------------------------------------------------------------
// Permissions

/** Different ways to write the ARN of one resource, written one way. */
function canonicalArn(text: string): string {
  return text
    .replace(/^arn:aws:/, 'arn:${AWS::Partition}:')
    .replace(/^arn:\$\{AWS::Partition\}:[a-z0-9]+:(?:\$\{AWS::Region\})?:(?:\$\{AWS::AccountId\})?:(?:table\/|function:|event-bus\/)?(\$\{[A-Za-z0-9]+\})/, '$1')
    .replace(/\$\{([A-Za-z0-9]+)\.(?:Arn|TopicArn)\}/g, '${$1}');
}

/** The conditions of a statement, with a single value and a list of one written the same way. */
const canonicalCondition = (condition: unknown): string =>
  stableStringify(isPlainObject(condition) ? Object.fromEntries(Object.entries(condition).map(([op, keys]) => [op, isPlainObject(keys) ? Object.fromEntries(Object.entries(keys).map(([k, v]) => [k, asList(v)])) : keys])) : null);

function covers(st: Allowed, action: string, resource: string, grant: Grant, target: string | undefined): boolean {
  const matches = (wanted: string) => st.actions.some((a) => allowsAction(a, wanted));
  // Checking a condition on an item shows less than reading the item does.
  if (!matches(action) && !(action === 'dynamodb:ConditionCheckItem' && matches('dynamodb:GetItem'))) return false;
  // Of the actions on items, only these can be used on an index. For the others that ARN allows nothing.
  if (resource.endsWith('/index/*') && action.startsWith('dynamodb:') && !/^dynamodb:(Query|Scan|PartiQLSelect|\*)$/.test(action)) return true;
  if (st.condition !== undefined && canonicalCondition(st.condition) !== canonicalCondition(grant.conditions)) return false;
  if (!Array.isArray(st.resources)) return st.resources.all === target;
  const wanted = canonicalArn(resource);
  // ARNs are case-sensitive, unlike actions.
  return st.resources.some((r) => new RegExp(`^${canonicalArn(r).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`).test(wanted));
}

/** What an arrow would allow that the function is not allowed now. */
function widened(c: Connection, model: AppModel, allowed: Map<string, Allowed[]>): string[] {
  const nameOf = (id: string | undefined) => model.resources.find((r) => r.id === id)?.logicalId;
  const out: string[] = [];
  for (const g of c.grants) {
    if (g.principal !== c.from) continue;
    const statements = allowed.get(nameOf(g.principal) ?? '') ?? [];
    for (const resource of g.resources) {
      const extra = g.actions.filter((action) => !statements.some((st) => covers(st, action, resource, g, nameOf(g.target))));
      if (extra.length > 0) out.push(`${extra.join(', ')} on ${resource}`);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------

/** The import as the engine will read it: drawn, parsed and built, exactly as `generate` does later. */
function simulate(s: ImportState): { model: AppModel; own: Record<string, unknown>; events: (c: Connection) => Record<string, unknown>; errors: Diagnostic[]; beside: (shape: string) => string[] } | undefined {
  const shapes = [...s.shapes.values()].map((r, i) => drawioShape(r, s.catalog, { x: 40 + i * 300, y: 40 }));
  const edges = s.connections.filter((c) => s.shapes.has(c.from) && s.shapes.has(c.to)).map((c) => drawioEdge(c, shapeCellId(c.from), shapeCellId(c.to)));
  try {
    const parsed = parseDrawio(writeDrawio([{ id: 'page-1', name: 'Page-1', shapes, edges }]), 'import.drawio', new Diagnostics());
    const config = normaliseConfig(undefined);
    const diagnostics = new Diagnostics();
    const model = buildModel({ diagrams: [parsed], config, catalog: s.catalog, diagnostics });
    const { template, owners } = emitSam(model, config, s.catalog, new Diagnostics());
    const resources = template['Resources'];
    const context = createContext(model, config, s.catalog, new Diagnostics());
    return {
      model,
      errors: diagnostics.items.filter((d) => d.severity === 'error'),
      own: isPlainObject(resources) ? resources : {},
      beside(shape) {
        const isShape = (r: { shapes: Array<{ cellId: string }> }) => r.shapes.some((x) => x.cellId === shapeCellId(shape));
        const drawn = model.resources.find(isShape);
        const box = model.containers.some(isShape);
        // What a box creates belongs to no shape, and is named after the box.
        return Object.keys(isPlainObject(resources) ? resources : {}).filter((id) => id !== shape && !s.raw.has(id) && (drawn ? owners[id] === drawn.id : box && owners[id] === undefined && id.startsWith(shape))).sort();
      },
      events(c) {
        const t = new TemplateBuilder();
        const to = context.resource(c.to);
        s.catalog.rule(context.resource(c.from).kind, to.kind)?.emit?.sam?.(c, createEmitContext(context, t));
        const events = getAt(t.template, ['Resources', to.logicalId, 'Properties', 'Events']);
        return isPlainObject(events) ? events : {};
      },
    };
  } catch (e) {
    // A plugin failed. Nothing is known about what it would write, so nothing is handed over to it.
    s.notImported(`What aws-viz would generate could not be worked out, so every arrow is marked as already in the template: ${hookError(e)}.`);
    return undefined;
  }
}

/** Marks a shape, and its arrows, as showing what the template has. */
function showOnly(s: ImportState, shape: ImportedResource, at: string): void {
  shape.properties[EXISTING_PROPERTY] = at;
  // Nothing is written for an arrow to or from it either, so each one says what it stands for.
  for (const c of s.connections) {
    if (c.confidence !== 'certain' || (c.from !== shape.logicalId && c.to !== shape.logicalId) || c.properties?.[EXISTING_PROPERTY] !== undefined) continue;
    const { [EVENT_PROPERTY]: _, ...rest } = c.properties ?? {};
    c.properties = { ...rest, [EXISTING_PROPERTY]: c.evidence.find((e) => e.kind !== 'environment' && e.kind !== 'dependsOn')?.pointer ?? at };
  }
}

/**
 * A resource that aws-viz would refuse as it was read, such as a database that is not in a box for its VPC, would stop
 * every `generate` over a template that works. One that it would add parts to, such as a schema beside the one an API
 * has, would no longer be what it was. Both are only shown.
 */
function showWhatCannotBeWritten(s: ImportState): void {
  // What one refuses can depend on another, so this goes on until nothing is refused.
  for (let round = 0; round < 5; round++) {
    const sim = simulate(s);
    if (!sim) return;
    let found = false;
    for (const shape of s.shapes.values()) {
      if (!shape.managed || shape.kind === FUNCTION || !s.raw.has(shape.logicalId) || shape.properties[EXISTING_PROPERTY] !== undefined) continue;
      const why = sim.errors.filter((d) => d.shapes[0]?.cellId === shapeCellId(shape.logicalId)).map((d) => d.message);
      const more = CORRECTED.has(shape.cfnType ?? '') ? [] : sim.beside(shape.logicalId);
      if (more.length > 0) why.push(`It would add ${more.length > 3 ? `${more.slice(0, 3).join(', ')} and ${more.length - 3} more` : more.join(', ')} to the template.`);
      if (why.length === 0) continue;
      found = true;
      showOnly(s, shape, pointerOf(['Resources', shape.logicalId]));
      s.note(IMPORT_CODES.kept, 'info', `'${shape.logicalId}' is shown, and 'generate' leaves it and its arrows as they are, because aws-viz can't write it as it is. ${why.join(' ')}`, `To let aws-viz write it instead, draw what is missing and delete the property ${EXISTING_PROPERTY} from the shape and its arrows.`);
    }
    if (!found) return;
  }
}

/** Marks each arrow that rests on a trigger or a permission of the template. Changes `s.connections` and `s.shapes`. */
export function keepWhatExists(s: ImportState, fromState: boolean): void {
  const wanted = s.connections.filter((c) => c.confidence === 'certain');
  if (wanted.length === 0 && s.shapes.size === 0) return;
  if (!fromState) showWhatCannotBeWritten(s);
  const sim = simulate(s);
  const drawnBy = new Map<string, Connection>();
  for (const c of sim?.model.connections ?? []) for (const shape of c.shapes) drawnBy.set(shape.cellId, c);

  const mark = (c: ImportedConnection, at: string, reasons: string[]) => {
    c.properties = { ...c.properties, [EXISTING_PROPERTY]: at };
    const what = c.evidence.map((e) => e.detail);
    s.note(
      IMPORT_CODES.kept,
      'info',
      `The arrow '${c.from}' → '${c.to}' shows what is already there (${what.join('; ')}), and 'generate' writes nothing for it: ${[...new Set(reasons)].join('; ')}.`,
      `To let aws-viz write it instead, remove the original and delete the property ${EXISTING_PROPERTY} from the arrow.`,
    );
  };

  for (const c of wanted) {
    if (c.properties?.[EXISTING_PROPERTY] !== undefined) continue;
    const drawn = drawnBy.get(edgeCellId(c));
    // An arrow to a plain box: aws-viz writes nothing for it anyway.
    if (sim && !drawn) continue;
    const siblings = s.between(c.from, c.to).length;
    const reasons: string[] = [];
    let at: string | undefined;
    let alias: string | undefined;
    for (const e of c.evidence) {
      if (e.kind !== 'event' && e.kind !== 'subscription' && !s.limits.has(e.pointer)) continue;
      const path = pathOf(e.pointer);
      const node = getAt(s.template, path);
      if (!isPlainObject(node)) continue;
      const inline = path.length === 5 && path[3] === 'Events';
      const type = String(node['Type'] ?? '');
      const props = isPlainObject(node['Properties']) ? node['Properties'] : {};
      const found = [...(s.limits.get(e.pointer) ?? []), ...limitsOf(type, props)];
      if (found.length === 0 && !fromState && e.kind !== 'policy') {
        if (inline) {
          const [entry] = Object.entries(sim && drawn ? sim.events(drawn) : {});
          const other = entry && isPlainObject(entry[1]) ? entry[1] : undefined;
          if (!entry || !other) found.push('aws-viz would write it in another way');
          else if (other['Type'] !== type) found.push(`it is ${/^[AEHIOS]/.test(type) ? 'an' : 'a'} ${type} event, and aws-viz writes ${String(other['Type'])}`);
          else if (type === 'HttpApi' && stableStringify(props['ApiId']) !== stableStringify(getAt(other, ['Properties', 'ApiId']))) found.push('it belongs to an API that aws-viz did not write');
          // The numbers that tell events of one pair of shapes apart depend on the diagram, so those names are always kept.
          else if (entry[0] !== path[4] || siblings > 1) alias ??= path[4];
        } else if (path.length !== 2) found.push('it is part of the bucket or topic itself');
        else if (getAt(sim?.own, [path[1], 'Type']) !== type) found.push(`aws-viz would add its own beside '${path[1]}'`);
      }
      if (found.length > 0) {
        at ??= e.pointer;
        reasons.push(...found);
      }
    }
    if (drawn && c.evidence.some((e) => e.kind === 'policy') && s.kindOf(c.from) === FUNCTION) {
      const more = widened(drawn, sim!.model, s.allowed);
      if (more.length > 0) {
        const path = pathOf(c.evidence.find((e) => e.kind === 'policy')!.pointer);
        const list = path.indexOf('Policies');
        at ??= pointerOf(list > 0 ? path.slice(0, list + 1) : path.slice(0, 2));
        reasons.push(`aws-viz would also allow ${more.join(', and ')}`);
      }
    }
    if (at !== undefined) mark(c, at, reasons);
    else if (alias !== undefined) c.properties = { ...c.properties, [EVENT_PROPERTY]: alias };
  }

  // A WebSocket API and its routes are one shape with its arrows: aws-viz writes all of it, or nothing.
  for (const shape of s.shapes.values()) {
    if (shape.kind !== ENDPOINT || !s.raw.has(shape.logicalId) || shape.properties[EXISTING_PROPERTY] !== undefined) continue;
    const at = pointerOf(['Resources', shape.logicalId]);
    const routes = s.connections.filter((c) => c.from === shape.logicalId);
    const limits = s.limits.get(at) ?? [];
    if (limits.length === 0 && routes.length > 0 && routes.every((c) => c.properties?.[EXISTING_PROPERTY] === undefined)) continue;
    showOnly(s, shape, at);
    const why = limits.length > 0 ? limits.join('; ') : routes.length > 0 ? 'its routes are written in another way' : 'none of its routes leads to a function';
    s.note(IMPORT_CODES.kept, 'info', `'${shape.logicalId}' is shown, and 'generate' leaves it and its routes as they are: ${why}.`, `To let aws-viz write it instead, remove the original and delete the property ${EXISTING_PROPERTY} from the shape and its arrows.`);
  }
}
