import { defaultCatalog } from '../core/kinds/index.js';
import { drawio, memoryProject, TestPage, TestShape } from '../testing.js';

const one = (type: string, label: string, props: Record<string, string> = {}): TestPage => ({ shapes: [{ id: 'x', type, label, props }] });
/** Generates the project from `before`, then plans `after`. */
function change(before: TestPage, after: TestPage, config: unknown = undefined) {
  const project = memoryProject({ 'app.drawio': drawio(before) }, config);
  expect(project.generate().blocked).toBe(false);
  project.files['app.drawio'] = drawio(after);
  return project;
}
const codes = (p: { changeSet: { diagnostics: Array<{ code: string; message: string }> } }) => p.changeSet.diagnostics.filter((d) => /^AVZ40[34]$/.test(d.code)).map((d) => `${d.code} ${/^'([^']+)'/.exec(d.message)?.[1]}`);

describe('a change inside a resource that stays in the diagram can still lose data', () => {
  describe.each(['sam', 'cdk', 'terraform'])('target %s', (target) => {
    test('another table key replaces the table', () => {
      const project = change(one('table', 'Items'), one('table', 'Items', { partitionKey: 'userId' }), { target });
      const p = project.plan();
      expect(p.blocked).toBe(true);
      expect(codes(p)).toEqual(['AVZ404 Items']);
      expect(p.changeSet.resources).toEqual([expect.objectContaining({ op: 'replace', logicalId: 'Items', dataLoss: 'orphaned', note: "its KeySchema can't be changed in place" })]);
      expect(project.generate({ allowRemove: ['Items'] }).blocked).toBe(false);
      expect(codes(project.plan())).toEqual([]);
    });

    test('turning off a dead-letter queue deletes it', () => {
      const project = change(one('queue', 'Jobs', { dlq: 'true' }), one('queue', 'Jobs'), { target });
      const p = project.plan();
      expect(p.blocked).toBe(true);
      expect(codes(p)).toEqual(['AVZ403 JobsDLQ']);
      expect(p.changeSet.resources).toContainEqual(expect.objectContaining({ op: 'remove', logicalId: 'JobsDLQ', stateful: true, dataLoss: 'destroyed' }));
      expect(project.plan({ noRemove: true }).blocked).toBe(true);
      expect(project.plan({ allowRemove: ['Jobs'] }).blocked).toBe(true);
      expect(project.generate({ allowRemove: ['JobsDLQ'] }).blocked).toBe(false);
      expect(codes(project.plan())).toEqual([]);
    });
  });

  test.each(['sam', 'cdk', 'terraform'])('with target %s, a setting that can change in place is an update, not a conflict', (target) => {
    const project = change(one('function', 'Get', { memory: '128' }), one('function', 'Get', { memory: '1024' }), { target });
    const p = project.generate();
    expect(p.changeSet.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    expect(p.changeSet.resources).toEqual([expect.objectContaining({ op: 'update', details: [expect.objectContaining({ before: 128, after: 1024 })] })]);
    expect(project.plan().changeSet.files).toEqual([]);
  });

  test('another type for a key replaces the table; a new index does not', () => {
    expect(codes(change(one('table', 'Items'), one('table', 'Items', { partitionKey: 'PK:N' })).plan())).toEqual(['AVZ404 Items']);
    expect(change(one('table', 'Items'), one('table', 'Items', { 'index.byEmail': 'email', ttl: 'expiresAt' })).plan().blocked).toBe(false);
  });

  test('fifo replaces a queue and its dead-letter queue', () => {
    expect(codes(change(one('queue', 'Jobs', { dlq: 'true' }), one('queue', 'Jobs', { dlq: 'true', fifo: 'true' })).plan())).toEqual(['AVZ404 Jobs', 'AVZ404 JobsDLQ']);
  });

  test('marking a table as external drops it from the template', () => {
    expect(codes(change(one('table', 'Items'), one('table', 'Items', { external: 'items-table' })).plan())).toEqual(['AVZ403 Items']);
  });

  test('removing the queue asks once, for the queue', () => {
    const project = change(one('queue', 'Jobs', { dlq: 'true' }), one('table', 'Items'));
    expect(codes(project.plan())).toEqual(['AVZ403 Jobs']);
    expect(project.plan({ allowRemove: ['Jobs'] }).blocked).toBe(false);
    expect(project.plan({ noRemove: true }).blocked).toBe(false);
  });

  test('in a nested stack too', () => {
    const page = (dlq: string): TestPage => ({
      shapes: [
        { id: 's', type: 'box', label: 'Work', props: { 'aws-viz.kind': 'stack' }, x: 0, y: 0, width: 300, height: 400 },
        { id: 'q', type: 'queue', label: 'Jobs', parent: 's', props: { dlq } },
        { id: 't', type: 'table', label: 'Items', parent: 's' },
      ],
    });
    const project = change(page('true'), page('false'));
    expect(codes(project.plan())).toEqual(['AVZ403 JobsDLQ']);
    expect(project.generate({ allowRemove: ['JobsDLQ'] }).blocked).toBe(false);
    expect(project.plan().changeSet.files).toEqual([]);
  });

  test('a key you changed by hand in the template is yours, and is not asked about', () => {
    const project = memoryProject({ 'app.drawio': drawio(one('table', 'Items')) });
    project.generate();
    project.files['template.yaml'] = project.files['template.yaml'].replace(/AttributeName: PK/g, 'AttributeName: userId');
    expect(codes(project.plan())).toEqual([]);
  });

  test('a kind from a plugin names its own properties', () => {
    const catalog = defaultCatalog();
    catalog.register({
      name: 'store',
      kinds: [{
        kind: 'example.store', title: 'Store', suffix: 'Store', stateful: true, shapes: [], cfnTypes: ['Example::Store::Store'], createOnly: ['Engine'],
        settings: { engine: { type: 'string', default: 'a', doc: 'Engine.' }, size: { type: 'number', default: 1, doc: 'Size.' } },
        emit: { sam: (r, ctx) => ctx.t.resource(r.id, r.logicalId, { Type: 'Example::Store::Store', Properties: { Engine: r.settings['engine'], Size: r.settings['size'] } }) },
        docs: { summary: 'A store.' }, since: '1',
      }],
    });
    const page = (props: Record<string, string>): TestPage => ({ shapes: [{ id: 'x', type: 'box', label: 'Main', props: { 'aws-viz.kind': 'example.store', ...props } }] });
    const project = memoryProject({ 'app.drawio': drawio(page({})) }, undefined, catalog);
    expect(project.generate().blocked).toBe(false);
    project.files['app.drawio'] = drawio(page({ size: '2' }));
    expect(project.plan().blocked).toBe(false);
    project.files['app.drawio'] = drawio(page({ engine: 'b' }));
    expect(codes(project.plan())).toEqual(['AVZ404 Main']);
  });
});

describe('a logical ID that aws-viz adds can be taken by a shape', () => {
  test.each(['bucket', 'queue'])('a %s called JobsDLQ next to a queue with dlq=true is an error, in any order', (type) => {
    const shapes: TestShape[] = [{ id: 'q', type: 'queue', label: 'Jobs', props: { dlq: 'true' } }, { id: 'b', type, label: 'Jobs DLQ', props: { logicalId: 'JobsDLQ' } }];
    for (const s of [shapes, [...shapes].reverse()]) {
      const p = memoryProject({ 'app.drawio': drawio({ shapes: s }) }).plan();
      expect(p.blocked).toBe(true);
      expect(p.changeSet.diagnostics.find((d) => d.code === 'AVZ211')?.message).toBe("Two resources would both have the logical ID 'JobsDLQ': one of its own, and one that aws-viz adds (from 'Jobs' and 'Jobs DLQ').");
    }
  });

  test('with a name of its own it is fine', () => {
    const shapes: TestShape[] = [{ id: 'q', type: 'queue', label: 'Jobs', props: { dlq: 'true' } }, { id: 'b', type: 'bucket', label: 'Jobs DLQ', props: { logicalId: 'JobsArchive' } }];
    expect(memoryProject({ 'app.drawio': drawio({ shapes }) }).plan().blocked).toBe(false);
  });
});
