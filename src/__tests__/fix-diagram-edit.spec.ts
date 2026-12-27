import { Diagnostics } from '../core/diagnostics.js';
import { applyDiagramEdits } from '../core/diagram-edit.js';
import { updateDiagram } from '../core/import/update.js';
import { defaultCatalog } from '../core/kinds/index.js';
import { parseDrawio } from '../core/parser/drawio.js';
import { drawio } from '../testing.js';

describe('a raw > in an attribute', () => {
  const text = drawio({ name: 'a > b', shapes: [{ id: 'f', type: 'function', label: 'Work' }, { id: 'g', type: 'function', label: 'x > y', props: { description: 'a > b' } }] }).replace(/&gt;/g, '>');
  const cells = (xml: string) => parseDrawio(xml, 'app.drawio', new Diagnostics()).pages[0].cells;
  const shape = (cellId: string) => ({ file: 'app.drawio', pageId: 'page1', cellId });

  test('does not end the tag when a shape is edited', () => {
    expect(text).toContain('description="a > b"');
    const out = applyDiagramEdits(text, [{ op: 'setLabel', shape: shape('g'), value: 'New' }, { op: 'setProperty', shape: shape('g'), key: 'memory', value: '512' }, { op: 'setParent', shape: shape('g'), value: 'f' }]);
    expect(cells(out).find((c) => c.id === 'g')).toMatchObject({ label: 'New', parentId: 'f', properties: { description: 'a > b', memory: '512' } });
  });

  test('import --update marks the shape and leaves valid XML', () => {
    const result = updateDiagram(text, { Resources: { Work: { Type: 'AWS::Serverless::Function', Properties: {} } } }, { catalog: defaultCatalog(), file: 'app.drawio' });
    expect(result.unmatched).toHaveLength(1);
    const marked = cells(result.drawio).find((c) => c.id === 'g')!;
    expect(marked.properties).toMatchObject({ description: 'a > b', 'aws-viz.unmatched': 'true' });
    expect(marked.styleText).toContain('strokeColor=#FF0000');
  });

  test('attributes in single quotes are changed in place', () => {
    const single = text.replace('description="a > b"', "description='say \" id=\"f\" >'");
    const out = applyDiagramEdits(single, [{ op: 'setProperty', shape: shape('g'), key: 'description', value: 'new' }]);
    expect(cells(out).find((c) => c.id === 'g')!.properties['description']).toBe('new');
    expect(cells(out).find((c) => c.id === 'f')!.label).toBe('Work');
  });
});
