import type { AppModel } from '../core/model.js';
import { escapeMarkdown, formatPermissionDiff, permissionDiff, permissionDiffMarkdown, riskOf } from '../core/review/index.js';
import { drawio, memoryProject, TestPage } from '../testing.js';

const model = (page: TestPage): AppModel => memoryProject({ 'app.drawio': drawio(page) }).plan().model;

const fn = (id: string, label: string) => ({ id, type: 'function', label });
const shapes = [fn('f', 'Get Items'), fn('g', 'Save File'), { id: 't', type: 'table', label: 'Items' }, { id: 'b', type: 'bucket', label: 'Files' }, { id: 'q', type: 'queue', label: 'Jobs' }];

describe('permissionDiff', () => {
  const before = model({ shapes, edges: [{ from: 'f', to: 't', label: 'read' }, { from: 'g', to: 'q' }] });
  const after = model({ shapes, edges: [{ from: 'f', to: 't' }, { from: 'g', to: 'b', label: 'read; prefix=in/' }] });
  const diff = permissionDiff(before, after);

  test('a new arrow is added, with labels, logical IDs, scope and risk', () => {
    expect(diff.added).toEqual([
      { principal: 'Save File', principalId: 'SaveFile', actions: ['s3:GetObject'], target: 'Files', targetId: 'Files', scope: 'in/*', resources: ['${Files.Arn}/in/*'], risk: 'low' },
    ]);
  });

  test('a removed arrow is removed', () => {
    expect(diff.removed).toMatchObject([{ principal: 'Save File', principalId: 'SaveFile', actions: ['sqs:SendMessage'], target: 'Jobs', risk: 'medium' }]);
  });

  test('more actions on the same principal and target is widened, and lists what is new', () => {
    expect(diff.widened).toHaveLength(1);
    expect(diff.widened[0]).toMatchObject({ principal: 'Get Items', target: 'Items', risk: 'medium' });
    expect(diff.widened[0].addedActions).toEqual(['dynamodb:BatchWriteItem', 'dynamodb:DeleteItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem']);
    expect(diff.widened[0].actions).toContain('dynamodb:GetItem');
    expect(diff.widened[0].actions).toContain('dynamodb:PutItem');
  });

  test('fewer actions on the same target is a removal of those actions, not a widening', () => {
    const narrowed = permissionDiff(after, before);
    expect(narrowed.widened).toEqual([]);
    expect(narrowed.removed.find((r) => r.target === 'Items')!.actions).toEqual(['dynamodb:BatchWriteItem', 'dynamodb:DeleteItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem']);
  });

  test('without a model to compare with, everything is added; the same model twice is no change', () => {
    const first = permissionDiff(undefined, before);
    expect(first.added.map((r) => r.principalId).sort()).toEqual(['GetItems', 'SaveFile']);
    expect(first.removed).toEqual([]);
    expect(permissionDiff(before, before)).toEqual({ added: [], removed: [], widened: [] });
    expect(formatPermissionDiff(permissionDiff(before, before))).toBe('Permissions: no changes.\n');
  });

  test('a changed label is not a permission change', () => {
    const renamed = model({ shapes: shapes.map((s) => (s.id === 'f' ? { ...s, label: 'Get  items', props: { logicalId: 'GetItems' } } : s)), edges: [{ from: 'f', to: 't', label: 'read' }, { from: 'g', to: 'q' }] });
    expect(permissionDiff(before, renamed)).toEqual({ added: [], removed: [], widened: [] });
  });

  test('risk: reading is low, writing is medium, wildcards and deleting resources are high', () => {
    expect(riskOf(['dynamodb:GetItem', 'dynamodb:Query'], ['${Items.Arn}'])).toBe('low');
    expect(riskOf(['s3:GetObject'], ['${Files.Arn}/*'])).toBe('low');
    expect(riskOf(['s3:PutObject'], ['${Files.Arn}/*'])).toBe('medium');
    expect(riskOf(['s3:DeleteObject'], ['${Files.Arn}/*'])).toBe('medium');
    expect(riskOf(['lambda:InvokeFunction'], ['${Other.Arn}'])).toBe('medium');
    expect(riskOf(['dynamodb:DeleteTable'], ['${Items.Arn}'])).toBe('high');
    expect(riskOf(['s3:*'], ['${Files.Arn}/*'])).toBe('high');
    expect(riskOf(['s3:GetObject'], ['*'])).toBe('high');
    expect(riskOf(['sqs:SendMessage'], ['arn:aws:sqs:eu-west-1:111122223333:*'])).toBe('high');
    expect(riskOf(['iam:PassRole'], ['${Role.Arn}'])).toBe('high');
  });

  test('rows are sorted with the highest risk first', () => {
    const wide = model({ shapes: [...shapes, { id: 'x', type: 'queue', label: 'Everything', props: { external: 'arn:aws:sqs:eu-west-1:111122223333:*' } }], edges: [{ from: 'f', to: 't', label: 'read' }, { from: 'g', to: 'x' }] });
    expect(permissionDiff(undefined, wide).added.map((r) => r.risk)).toEqual(['high', 'low']);
  });

  test('plain text names every change', () => {
    const text = formatPermissionDiff(diff);
    expect(text).toContain('Permissions: 1 added, 1 widened, 1 removed');
    expect(text).toContain('+ [low] Save File (SaveFile) → Files (in/*)');
    expect(text).toContain('~ [medium] Get Items (GetItems) → Items');
    expect(text).toContain('new: dynamodb:BatchWriteItem');
    expect(text).toContain('- [medium] Save File (SaveFile) → Jobs');
  });

  test('Markdown is a table with one row per change', () => {
    const md = permissionDiffMarkdown(diff);
    expect(md).toContain('| Change | Risk | Principal | Target | Actions |');
    expect(md).toContain('| Added | low | Save File (SaveFile) | Files \\(in/\\*\\) | s3:GetObject |');
    expect(md).toContain('| Widened | medium | Get Items (GetItems) | Items | dynamodb:BatchWriteItem, dynamodb:DeleteItem, dynamodb:PutItem, dynamodb:UpdateItem |');
    expect(md).toContain('| Removed | medium | Save File (SaveFile) | Jobs | sqs:SendMessage |');
    expect(permissionDiffMarkdown(permissionDiff(before, before))).toContain('No permission changes.');
  });
});

describe('hostile labels in Markdown', () => {
  const hostile = 'Evil | `x` <img src=x onerror=alert(1)> [click](https://evil.example) @admin\n| injected | row |';
  // The parser removes HTML from labels, but a model can also come from a plugin or another reader.
  const m = model({ shapes: [fn('f', 'Evil'), { id: 'b', type: 'bucket', label: 'Files' }], edges: [{ from: 'f', to: 'b', label: 'read; prefix="a|b`c<d>/"' }] });
  m.resources.find((r) => r.logicalId === 'Evil')!.label = hostile;
  m.resources.find((r) => r.logicalId === 'Files')!.label = '<script>alert(1)</script> **Files**';
  const md = permissionDiffMarkdown(permissionDiff(undefined, m));
  const rows = md.split('\n').filter((l) => l.startsWith('| Added'));

  test('the model really carries the hostile text', () => {
    expect(m.resources.map((r) => r.label).join(' ')).toContain('<img');
    expect(m.connections[0].grants[0].scope).toContain('|');
  });

  test('a label cannot add cells, rows, HTML, code, links or mentions', () => {
    expect(rows).toHaveLength(1);
    // Five cells: every pipe that is not escaped is a cell border.
    expect(rows[0].split(/(?<!\\)\|/)).toHaveLength(7);
    expect(md).not.toMatch(/<[a-z/!]/i);
    expect(md).not.toMatch(/(?<!\\)`/);
    expect(md).not.toMatch(/(?<!\\)\[/);
    expect(md).not.toMatch(/(?<!\\)\*/);
    expect(md).not.toContain('@');
    expect(md).not.toMatch(/https?:/);
    expect(md).toContain('&lt;img src=x onerror=alert\\(1\\)&gt;');
    expect(md).toContain('&lt;script&gt;');
  });

  test('escapeMarkdown keeps ordinary text readable', () => {
    expect(escapeMarkdown('Get Items')).toBe('Get Items');
    expect(escapeMarkdown('dynamodb:GetItem')).toBe('dynamodb:GetItem');
    expect(escapeMarkdown('a\\|b')).toBe('a\\\\\\|b');
    expect(escapeMarkdown('line one\r\nline two')).toBe('line one line two');
    expect(escapeMarkdown('&lt;')).toBe('&amp;lt;');
  });

  test('plain text stays on one line per value', () => {
    const text = formatPermissionDiff(permissionDiff(undefined, m));
    expect(text.split('\n').filter((l) => l.includes('injected'))).toHaveLength(1);
  });
});
