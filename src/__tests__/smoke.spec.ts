import { drawio, memoryProject } from '../testing.js';

test('a function that reads a table gets read actions only, and a second run changes nothing', () => {
  const project = memoryProject({
    'app.drawio': drawio({
      shapes: [
        { id: 'f', type: 'function', label: 'Get Items' },
        { id: 't', type: 'table', label: 'Items' },
      ],
      edges: [{ from: 'f', to: 't', label: 'read' }],
    }),
  });
  const first = project.generate();
  expect(first.blocked).toBe(false);
  expect(project.files['template.yaml']).toContain('dynamodb:GetItem');
  expect(project.files['template.yaml']).not.toContain('dynamodb:PutItem');
  expect(first.model.resources.map((r) => r.logicalId)).toEqual(['GetItems', 'Items']);
  expect(project.plan().changeSet.files).toEqual([]);
});
