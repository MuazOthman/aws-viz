/**
 * What taking over a template must not change. The first plan for a template starts from its present values and
 * corrects them; the values here are ones the diagram has no words for, where a correction would lose something.
 * They are left out of the starting point, so they count as hand edits, and hand edits win. Pure.
 */
import { EXISTING_PROPERTY } from './build.js';
import { CONVERT_FUNCTION } from './convert.js';
import { isIntrinsic } from './emit/template.js';
import type { Diagnostic, ShapeRef } from './model.js';
import { flattenTemplate, isSetList, keyedBy, sameValue } from './merge.js';
import type { ParsedDiagram } from './parser/drawio.js';
import { deepEqual, getAt, isPlainObject, normalisePath, pathOf, pointerOf, sha256, stableStringify } from './util.js';

type Json = Record<string, unknown>;
const list = (v: unknown): Json[] => (Array.isArray(v) ? v.filter(isPlainObject) : []);
const resourcesOf = (template: unknown): Record<string, Json> => {
  const all = getAt(template, ['Resources']);
  return isPlainObject(all) ? (Object.fromEntries(Object.entries(all).filter(([, r]) => isPlainObject(r))) as Record<string, Json>) : {};
};
const propertiesOf = (r: Json | undefined): Json => (isPlainObject(r?.['Properties']) ? r['Properties'] : {});

/** Why an index can't be written as `index.name=partitionKey,sortKey`. Undefined when it can. */
function indexLimit(index: Json, table: Json): string | undefined {
  if (list(index['KeySchema']).length > 2) return 'has keys made of several attributes';
  if (getAt(index, ['Projection', 'ProjectionType']) !== 'ALL') return 'does not project every attribute';
  const more = Object.keys(index).filter((k) => !['IndexName', 'KeySchema', 'Projection', 'ProvisionedThroughput'].includes(k));
  if (more.length > 0) return `has ${more.sort().join(' and ')}`;
  if (index['ProvisionedThroughput'] !== undefined && !deepEqual(index['ProvisionedThroughput'], table['ProvisionedThroughput'])) return 'has a capacity of its own';
  return undefined;
}

/**
 * The types that aws-viz 0.0.x wrote. In a template from then, a value that differs is one to correct. Resources of
 * every other type were written by someone else, so nothing about them is corrected.
 */
export const CORRECTED: ReadonlySet<string> = new Set([
  'AWS::Serverless::Function', 'AWS::Serverless::HttpApi', 'AWS::DynamoDB::Table', 'AWS::S3::Bucket', 'AWS::SQS::Queue', 'AWS::SNS::Topic', 'AWS::Events::EventBus', 'AWS::Lambda::Permission',
  'AWS::ApiGatewayV2::Api', 'AWS::ApiGatewayV2::Deployment', 'AWS::ApiGatewayV2::Integration', 'AWS::ApiGatewayV2::Route', 'AWS::ApiGatewayV2::Stage',
]);

export interface TakenOver {
  /** The resources that are taken over in this run: all that are drawn and in the template, or only some that were added to the diagram. */
  ids: Set<string>;
  /** Those that an earlier lock file says aws-viz wrote, when a lock file is rebuilt. */
  ours: Set<string>;
  /** True when the whole template is taken over. Otherwise the merge already keeps what the template has. */
  whole: boolean;
  /** What earlier runs kept: logical ID → the properties, or `Type` for a resource that keeps another type than aws-viz writes. */
  before: Map<string, Set<string>>;
  /** The value that was recorded for a pointer in the last run. */
  recorded: (pointer: string) => unknown;
  /** Whether the diagram or the config says a value itself, rather than leaving it to aws-viz. */
  asked: (pointer: string) => boolean;
  /** Whether the diagram's value was accepted for a pointer. */
  accepted: (pointer: string) => boolean;
}

export interface Kept {
  /** Values of the template that stay, by pointer. */
  pointers: Set<string>;
  /** Values that the template does not have, and that are not added. */
  absent: Set<string>;
  diagnostics: Diagnostic[];
}

const hasIntrinsic = (v: unknown): boolean => isIntrinsic(v) || (Array.isArray(v) ? v.some(hasIntrinsic) : isPlainObject(v) && Object.values(v).some(hasIntrinsic));
const words = (list: string[]) => (list.length < 2 ? list.join('') : `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`);

export function keptOnAdoption(current: unknown, desired: unknown, options: TakenOver): Kept {
  const pointers = new Set<string>();
  const absent = new Set<string>();
  const diagnostics: Diagnostic[] = [];
  const say = (message: string, hint: string, code = 'AVZ607', severity: Diagnostic['severity'] = 'info') => diagnostics.push({ code, severity, message, hint, shapes: [] });
  const wanted = resourcesOf(desired);
  const now = resourcesOf(current);
  const globals = getAt(current, ['Globals', 'Function']);
  for (const id of Object.keys(wanted).sort()) {
    const was = now[id];
    const earlier = options.before.get(id);
    if (!was || !(options.ids.has(id) || earlier)) continue;
    const type = String(was['Type']);
    const sameType = was['Type'] === wanted[id]['Type'];
    // The conversion of a function is asked for on its own, below.
    if (!sameType && type === 'AWS::Lambda::Function') continue;
    const has = propertiesOf(was);
    const wants = propertiesOf(wanted[id]);
    const at = (...path: string[]) => pointerOf(['Resources', id, 'Properties', ...path]);
    /** Keeps what the template says, or does not say, at every place `which` picks. Returns the properties this is about. */
    const keep = (which: (pointer: string, path: string[], now: unknown) => boolean): { stay: string[]; missing: string[] } => {
      const [stay, missing] = [new Set<string>(), new Set<string>()];
      const known = !options.ids.has(id);
      for (const [below, value] of Object.entries(flattenTemplate(wanted[id]))) {
        const path = ['Resources', id, ...pathOf(below)];
        const pointer = pointerOf(path);
        const there = getAt(current, path);
        if (options.accepted(pointer) || (there !== undefined && sameValue(path, there, value)) || !which(pointer, path, there)) continue;
        const name = path[2] === 'Properties' ? path[3] : path[2];
        // With the whole property missing, one part of it is no better than all of it.
        const [set, names] = there !== undefined ? [pointers, stay] : [absent, getAt(current, path.slice(0, 4)) === undefined ? missing : stay];
        set.add(pointer);
        // Said once, and again when the diagram wants something new there.
        if (known && deepEqual(options.recorded(pointer), value)) continue;
        if (name !== undefined) names.add(name);
      }
      return { stay: [...stay].sort(), missing: [...missing].sort() };
    };
    if (!sameType) {
      // Another kind of shape since the last run is a change that someone made, and is asked about.
      if (!options.ids.has(id) && !(earlier!.has('Type') && options.recorded(pointerOf(['Resources', id, 'Type'])) === wanted[id]['Type'])) continue;
      const { stay, missing } = keep(() => true);
      const access = (Array.isArray(wants['Policies']) && wants['Policies'].length > 0) || wants['Events'] !== undefined;
      if (stay.length + missing.length === 0) continue;
      say(
        `'${id}' is an ${type}, and aws-viz writes ${String(wanted[id]['Type'])}. CloudFormation can't change the type of a resource, so all of it stays as it is.${access ? ' That goes for the permissions and triggers of its arrows too: they are NOT added.' : ''}`,
        'Change it in the template: what you set for it in the diagram is not written.',
        'AVZ607',
        access ? 'warning' : 'info',
      );
      continue;
    }
    if (!CORRECTED.has(type)) {
      if (options.ours.has(id)) continue;
      const { stay, missing } = keep((pointer, path) => {
        // A property that was left alone is left alone as a whole: half of a definition is worth nothing.
        if (!options.ids.has(id) && !earlier!.has(path[3])) return false;
        // A role of your own and a list of policies are not allowed together.
        if (path[3] === 'Policies') return has['Role'] !== undefined;
        return path[2] === 'Properties' && !isSetList(path) && keyedBy(path) === undefined && !options.asked(pointer);
      });
      if (stay.length + missing.length === 0) continue;
      const lost = missing.includes('Policies') && Array.isArray(wants['Policies']) && wants['Policies'].length > 0;
      if (type === 'AWS::SecretsManager::Secret' && [...stay, ...missing].includes('GenerateSecretString')) {
        say(`The secret '${id}' keeps the value it has. aws-viz would have had a new one generated, which would replace it.`, 'Set length on the shape if you want a generated value: plan then asks before the present one is lost.');
        continue;
      }
      say(
        `'${id}' (${type}) stays as it is.${stay.length > 0 ? ` aws-viz would have written another ${words(stay)}.` : ''}${missing.length > 0 ? ` It would have added ${words(missing)}.` : ''}${lost ? ` '${id}' has a role of its own, so the permissions of its arrows are NOT added.` : ''}`,
        lost ? 'Add the permissions to the role.' : `To take what aws-viz writes instead, name it: --accept-diagram ${at([...stay, ...missing][0])}.`,
        'AVZ607',
        lost ? 'warning' : 'info',
      );
      continue;
    }
    if (!options.ids.has(id)) continue;
    // A parameter or a condition decides it, and the diagram had no way to say so.
    const decided = keep((pointer, path) => {
      if (path[2] !== 'Properties' || isSetList(path) || isIntrinsic(getAt(desired, path)) || options.asked(pointer)) return false;
      const there = getAt(current, path);
      return path.some((_, i) => i >= 3 && isIntrinsic(getAt(current, path.slice(0, i + 1)))) || (Array.isArray(there) && there.some(hasIntrinsic) && !hasIntrinsic(getAt(desired, path)));
    });
    if (decided.stay.length > 0) say(`'${id}' keeps its ${words(decided.stay)}, which the template works out. aws-viz would have written a fixed value.`, 'To set it in the diagram instead, set it on the shape, and accept the change that plan then lists.');
    const differs = (name: string) => has[name] !== undefined && wants[name] !== undefined && !sameValue(['Resources', id, 'Properties', name], has[name], wants[name]);
    switch (was['Type']) {
      case 'AWS::Events::EventBus':
        if (!differs('Name')) break;
        pointers.add(at('Name'));
        say(`The event bus '${id}' keeps its name ${JSON.stringify(has['Name'])}. aws-viz would have called it ${JSON.stringify(wants['Name'])}.`, 'A new name means a new bus, which publishers outside this template would not reach.');
        break;
      case 'AWS::S3::Bucket': {
        const path = ['CorsConfiguration', 'CorsRules'];
        const [before, after] = [getAt(has, path), getAt(wants, path)];
        if (before === undefined || after === undefined || deepEqual(before, after)) break;
        pointers.add(at(...path));
        say(`The CORS rules of '${id}' are kept. aws-viz would have replaced them by one rule for uploads, from every address unless the parameter AllowedDomain says otherwise.`, 'To take the rule of aws-viz, remove CorsConfiguration from the template.');
        break;
      }
      case 'AWS::DynamoDB::Table': {
        const indexes = list(has['GlobalSecondaryIndexes']);
        const limits = indexes.flatMap((x) => (indexLimit(x, has) !== undefined ? [`'${String(x['IndexName'])}' ${indexLimit(x, has)}`] : []));
        const local = list(has['LocalSecondaryIndexes']).length > 0;
        if (limits.length === 0 && !local) break;
        const names = (v: unknown, key: string) => list(v).map((x) => String(x[key]));
        const missing = [
          ...(limits.length > 0 ? names(wants['GlobalSecondaryIndexes'], 'IndexName').filter((n) => !names(indexes, 'IndexName').includes(n)) : []),
          ...names(wants['AttributeDefinitions'], 'AttributeName').filter((n) => !names(has['AttributeDefinitions'], 'AttributeName').includes(n)).map((n) => `attribute ${n}`),
        ];
        if (!differs('GlobalSecondaryIndexes') && !differs('AttributeDefinitions')) break;
        pointers.add(at('AttributeDefinitions'));
        if (limits.length > 0) pointers.add(at('GlobalSecondaryIndexes'));
        const why = [...limits, ...(local ? ['it has local secondary indexes'] : [])].join('; ');
        say(
          `The indexes of '${id}' and their attributes are kept as they are, because aws-viz has no setting for all of them (${why}).${missing.length > 0 ? ` The diagram also asks for ${missing.join(', ')}, which the template does not have and which is NOT added.` : ''}`,
          missing.length > 0 ? 'Add that to the template by hand.' : 'If you change the indexes in the diagram later, plan asks which to keep.',
          'AVZ607',
          missing.length > 0 ? 'warning' : 'info',
        );
        break;
      }
      case 'AWS::Serverless::Function': {
        // What a function does not say, it takes from Globals.
        const from = (k: string) => (has[k] !== undefined ? has[k] : getAt(globals, [k]));
        const code = ['InlineCode', 'ImageUri', 'CodeUri'].find((k) => from(k) !== undefined);
        const folder = (v: unknown) => (typeof v === 'string' && !v.includes('://') ? normalisePath(v) : v);
        const sameFolder = code === 'CodeUri' && deepEqual(folder(from(code)), folder(wants[code]));
        const handler = from('Handler');
        const sameHandler = handler === undefined || deepEqual(handler, wants['Handler']);
        if ((code === undefined || sameFolder) && sameHandler) break;
        const names = [...(code !== undefined && !sameFolder ? [code] : []), ...(sameHandler ? [] : ['Handler'])];
        const shared = names.filter((k) => has[k] === undefined);
        if (!options.whole) {
          // It is in use as it is, and only its shape is new.
          keep((_, path) => path[2] === 'Metadata' || ['CodeUri', 'Handler'].includes(path[3]));
          say(`'${id}' goes on running ${code === undefined || sameFolder ? `the handler ${JSON.stringify(handler)}` : code === 'InlineCode' ? 'the code that is written in the template' : `the code of ${JSON.stringify(from(code))}`}, not the handler aws-viz creates.`, `To run that one, remove ${words(names)} from ${shared.length > 0 ? 'Globals' : `'${id}'`}, and name what aws-viz should write: --accept-diagram ${pointerOf(['Resources', id])}.`);
          break;
        }
        const what = code === 'InlineCode' ? 'code that is written in the template' : code !== undefined && !sameFolder ? `the code of ${JSON.stringify(from(code))}` : `the handler ${JSON.stringify(handler)}`;
        const where = code !== undefined && !sameFolder ? `the handler in ${JSON.stringify(wants['CodeUri'])}` : `${JSON.stringify(wants['Handler'])} in the same folder`;
        say(
          `'${id}' runs ${what} now${shared.length > 0 ? ' (from Globals)' : ''}, and would run ${where}.`,
          shared.length > 0
            ? `Move the code there before you deploy. Or remove CodeUri, Handler and Metadata from '${id}' after generating, so that Globals decides again: aws-viz keeps what you change by hand.`
            : `Move the code there before you deploy, or put ${words(names)} back after generating: aws-viz keeps what you change by hand.`,
          'AVZ609',
          'warning',
        );
        break;
      }
    }
  }
  if (options.whole && isPlainObject(globals)) {
    // Values from the config are asked for. The others are defaults, and a parameter says more than a default.
    const decided = Object.entries((getAt(desired, ['Globals', 'Function']) ?? {}) as Json).filter(([k, v]) => {
      const there = globals[k];
      return isIntrinsic(there) && !isIntrinsic(v) && !isSetList([k]) && !options.asked(pointerOf(['Globals', 'Function', k])) && !options.accepted(pointerOf(['Globals', 'Function', k]));
    }).map(([k]) => k).sort();
    for (const k of decided) pointers.add(pointerOf(['Globals', 'Function', k]));
    if (decided.length > 0) {
      say(
        `Globals keep the ${words(decided)} of every function, which the template works out. aws-viz would have written ${words(decided.map((k) => JSON.stringify(getAt(desired, ['Globals', 'Function', k]))))}.`,
        decided.includes('Runtime') ? 'New handlers are still written in the language of the diagram: set runtime on the shapes, or handlers.language in the config, if that is another one.' : `To set it for every function, use 'defaults' in aws-viz.config.json.`,
        'AVZ607',
        decided.includes('Runtime') ? 'warning' : 'info',
      );
    }
  }
  return { pointers, absent, diagnostics };
}

/** Functions of plain CloudFormation. Changing only the type would leave properties that SAM does not have. */
export function plainFunctions(current: unknown, desired: unknown, base: Record<string, unknown>, file: string): Diagnostic[] {
  const now = resourcesOf(current);
  return Object.entries(resourcesOf(desired))
    .filter(([id, r]) => r['Type'] === 'AWS::Serverless::Function' && now[id]?.['Type'] === 'AWS::Lambda::Function' && base[pointerOf(['Resources', id, 'Type'])] !== 'AWS::Serverless::Function')
    .map(([id]) => ({ code: 'AVZ608', severity: 'error', file, message: `'${id}' is an AWS::Lambda::Function, and aws-viz writes AWS::Serverless::Function. The two have different properties, so it can't be changed safely.`, hint: CONVERT_FUNCTION, shapes: [] }));
}

/** Recorded for a value that was kept, so that a later change of it can be told apart. */
export const keptHash = (value: unknown): string => `sha256-${sha256(stableStringify(value ?? null)).slice(0, 32)}`;

export interface ExistingPointer {
  pointer: string;
  path: string[];
  /** The arrow or shape, for a message. */
  what: string;
  shape: ShapeRef;
}

/** What the arrows and shapes marked with `aws-viz.existing` stand for. */
export function existingPointers(diagrams: ParsedDiagram[]): ExistingPointer[] {
  const out: ExistingPointer[] = [];
  for (const d of diagrams) {
    for (const page of d.pages) {
      const labels = new Map(page.cells.map((c) => [c.id, c.label.split('\n')[0] || 'a shape without a name']));
      for (const c of page.cells) {
        const pointer = c.properties[EXISTING_PROPERTY];
        if (!pointer) continue;
        const what = c.type === 'edge' ? `The arrow '${labels.get(c.sourceId ?? '') ?? ''}' → '${labels.get(c.targetId ?? '') ?? ''}'` : `'${labels.get(c.id)}'`;
        out.push({ pointer, path: pathOf(pointer), what, shape: { file: d.file, pageId: page.id, cellId: c.id, pageName: page.name, pageIndex: page.index } });
      }
    }
  }
  return out;
}
