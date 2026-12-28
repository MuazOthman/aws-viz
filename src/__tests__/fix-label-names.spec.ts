import { TemplateBuilder } from '../core/emit/template.js';
import { eventPattern } from '../core/kinds/aws/helpers.js';
import { parseLabel, parseSimpleFilters } from '../core/labels.js';
import { serialiseLock } from '../core/lock.js';
import { Diagnostics } from '../core/diagnostics.js';
import { setAt } from '../core/util.js';
import { drawio, memoryProject, TestPage } from '../testing.js';

const errors = (p: { changeSet: { diagnostics: Array<{ code: string; severity: string; message: string }> } }) => p.changeSet.diagnostics.filter((d) => d.severity === 'error').map((d) => d.code);
const busPage = (label: string): TestPage => ({
  shapes: [{ id: 'b', type: 'bus', label: 'Main' }, { id: 'f', type: 'function', label: 'Handler' }, { id: 't', type: 'table', label: 'Items' }],
  edges: [{ from: 'b', to: 'f', label }, { from: 'f', to: 't', label: 'read' }],
});
const inherited = () => Object.getOwnPropertyNames(Object.prototype).sort();

describe('a name in a diagram never reaches what all objects share', () => {
  const before = inherited();
  afterEach(() => {
    // Undo it, so that one failure doesn't break every other test.
    const added = inherited().filter((k) => !before.includes(k));
    for (const k of added) delete (Object.prototype as Record<string, unknown>)[k];
    expect(added).toEqual([]);
  });

  test.each(['detail.__proto__.external=x', 'detail.__proto__.AVZ504=x', 'detail.constructor.prototype.external=x', 'constructor=x', '__proto__=x', 'filter.__proto__=x'])('the label %s is refused', (label) => {
    const project = memoryProject({ 'app.drawio': drawio(busPage(`source=orders\n${label}`)) });
    const p = project.plan();
    expect(errors(p)).toEqual(['AVZ302']);
    expect(p.changeSet.diagnostics[0].message).toContain("can't be used as a name");
    project.files['app.drawio'] = drawio(busPage('source=orders'));
    expect(project.generate().blocked).toBe(false);
    expect(project.files['template.yaml']).toContain('AWS::DynamoDB::Table');
  });

  test('other names that every object has are ordinary names', () => {
    const p = memoryProject({ 'app.drawio': drawio(busPage('toString=x\ndetail.valueOf=y')) }).plan();
    expect(errors(p)).toEqual([]);
    expect(p.model.connections.find((c) => c.intent !== 'read')!.filters).toEqual({ toString: ['x'], 'detail.valueOf': ['y'] });
    expect(parseSimpleFilters('hasOwnProperty=1')).toEqual({ hasOwnProperty: ['1'] });
    expect(errors(memoryProject({ 'app.drawio': drawio({ ...busPage('source=x'), edges: [{ from: 'f', to: 't', label: 'toString=1' }] }) }).plan())).toEqual(['AVZ302']);
  });

  test.each(['constructor', 'toString', 'env.__proto__', 'tags.constructor'])('the property %s on a shape is an ordinary error', (key) => {
    const p = memoryProject({ 'app.drawio': drawio({ shapes: [{ id: 'f', type: 'function', label: 'Work', props: { [key]: 'x' } }] }) }).plan();
    expect(errors(p)).toEqual(['AVZ203']);
  });

  test('the functions that build nested values are safe by themselves', () => {
    eventPattern({ 'detail.__proto__.external': ['x'], 'detail.constructor.prototype.external': ['x'] });
    setAt({}, ['__proto__', 'external'], 'x');
    const t = new TemplateBuilder();
    t.merge(['Resources', '__proto__', 'external'], 'x');
    t.push(['Resources', '__proto__', 'list'], 'x');
    expect(({} as Record<string, unknown>)['external']).toBeUndefined();
  });

  test('a lock file with such a name does no harm', () => {
    const project = memoryProject({ 'app.drawio': drawio(busPage('source=orders')) }, { target: 'terraform' });
    const { lock } = project.generate();
    lock.shared.generated['/__proto__/external'] = 'x';
    project.files['aws-viz.lock.json'] = serialiseLock(lock);
    project.plan();
    expect(({} as Record<string, unknown>)['external']).toBeUndefined();
  });

  test('only a shape can silence a rule', () => {
    const d = new Diagnostics(Object.create({ AVZ312: 'off' }) as Record<string, string>);
    d.add({ code: 'AVZ312', message: 'x' }, Object.create({ AVZ312: 'x' }) as Record<string, string>);
    expect(d.items).toHaveLength(1);
  });
});

describe('quotes in labels', () => {
  test('an apostrophe in a word is a letter', () => {
    expect(parseLabel("prefix=men's/\nsuffix=.jpg").pairs).toEqual({ prefix: ["men's/"], suffix: ['.jpg'] });
    expect(parseLabel("a=men's; b=women's").pairs).toEqual({ a: ["men's"], b: ["women's"] });
    expect(parseLabel("prefix='tis/\nsuffix=.jpg").pairs).toEqual({ prefix: ["'tis/"], suffix: ['.jpg'] });
  });

  test('a quoted value still holds separators', () => {
    expect(parseLabel(`a='x;y', b="p,q"`).pairs).toEqual({ a: ['x;y'], b: ['p,q'] });
    expect(parseLabel("a='men's; x'; b=1").pairs).toEqual({ a: ["men's; x"], b: ['1'] });
    expect(parseLabel('a=5"\nb=1').pairs).toEqual({ a: ['5'], b: ['1'] });
  });
});

test('dlq= finds the queue when a function has the same name', () => {
  const page: TestPage = {
    shapes: [{ id: 'b', type: 'bus', label: 'Main' }, { id: 'f', type: 'function', label: 'Failed Orders' }, { id: 'q', type: 'queue', label: 'Failed Orders' }],
    edges: [{ from: 'b', to: 'f', label: 'source=x\ndlq=Failed Orders' }],
  };
  for (const target of ['sam', 'cdk']) {
    const p = memoryProject({ 'app.drawio': drawio(page) }, { target }).plan();
    expect(errors(p)).toEqual([]);
    const queue = p.model.resources.find((r) => r.kind === 'aws.sqs.queue')!;
    expect(JSON.stringify(p.template)).toContain(`"DeadLetterConfig":{"Arn":{"Fn::GetAtt":["${queue.logicalId}","Arn"]}}`);
  }
});
