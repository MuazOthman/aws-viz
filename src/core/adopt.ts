/**
 * What taking over a template must not change. The first plan for a template starts from its present values and
 * corrects them; the values here are ones the diagram has no words for, where a correction would lose something.
 * They are left out of the starting point, so they count as hand edits, and hand edits win. Pure.
 */
import { EXISTING_PROPERTY } from './build.js';
import { CONVERT_FUNCTION } from './convert.js';
import type { Diagnostic, ShapeRef } from './model.js';
import type { ParsedDiagram } from './parser/drawio.js';
import { deepEqual, getAt, isPlainObject, pathOf, pointerOf, sha256, stableStringify } from './util.js';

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

export function keptOnAdoption(current: unknown, desired: unknown): { pointers: Set<string>; diagnostics: Diagnostic[] } {
  const pointers = new Set<string>();
  const diagnostics: Diagnostic[] = [];
  const say = (message: string, hint: string, code = 'AVZ607', severity: Diagnostic['severity'] = 'info') => diagnostics.push({ code, severity, message, hint, shapes: [] });
  const wanted = resourcesOf(desired);
  const now = resourcesOf(current);
  for (const id of Object.keys(wanted).sort()) {
    const was = now[id];
    if (!was || was['Type'] !== wanted[id]['Type']) continue;
    const has = propertiesOf(was);
    const wants = propertiesOf(wanted[id]);
    const at = (...path: string[]) => pointerOf(['Resources', id, 'Properties', ...path]);
    const differs = (name: string) => has[name] !== undefined && wants[name] !== undefined && !deepEqual(has[name], wants[name]);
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
        const code = ['CodeUri', 'InlineCode', 'ImageUri'].find((k) => has[k] !== undefined && !deepEqual(has[k], wants[k]));
        if (code === undefined) break;
        say(
          `'${id}' runs ${code === 'InlineCode' ? 'code that is written in the template' : `the code of ${JSON.stringify(has[code])}`} now, and would run the handler in ${JSON.stringify(wants['CodeUri'])}.`,
          `Move the code there before you deploy, or put ${code} and Handler back after generating: aws-viz keeps what you change by hand.`,
          'AVZ609',
          'warning',
        );
        break;
      }
    }
  }
  return { pointers, diagnostics };
}

/** Functions of plain CloudFormation. Changing only the type would leave properties that SAM does not have. */
export function plainFunctions(current: unknown, desired: unknown, base: Record<string, unknown>, file: string): Diagnostic[] {
  const now = resourcesOf(current);
  return Object.entries(resourcesOf(desired))
    .filter(([id, r]) => r['Type'] === 'AWS::Serverless::Function' && now[id]?.['Type'] === 'AWS::Lambda::Function' && base[pointerOf(['Resources', id, 'Type'])] !== 'AWS::Serverless::Function')
    .map(([id]) => ({ code: 'AVZ608', severity: 'error', file, message: `'${id}' is an AWS::Lambda::Function, and aws-viz writes AWS::Serverless::Function. The two have different properties, so it can't be changed safely.`, hint: CONVERT_FUNCTION, shapes: [] }));
}

/** Recorded for a value that was kept, so that a later change of it can be told apart. */
export const keptHash = (value: unknown): string => `sha256-${sha256(stableStringify(value)).slice(0, 32)}`;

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
