import { drawio, memoryProject, TestShape } from '../testing.js';
import { getAt } from '../core/util.js';
import { readYaml } from '../core/yaml/cfn.js';

const shapes: TestShape[] = [
  { id: 'u', type: 'cognito', label: 'Users', props: { 'aws-viz.kind': 'aws.cognito.userpool' } },
  { id: 'a', type: 'endpoint', label: 'GET /admin' },
  { id: 'p', type: 'endpoint', label: 'GET /public' },
  { id: 'f', type: 'function', label: 'Handler' },
];
const template = (admin: string, open: string, props: Record<string, string> = {}) => {
  const project = memoryProject({
    'app.drawio': drawio({
      shapes,
      edges: [
        { id: 'ua', from: 'u', to: 'a', label: admin },
        { id: 'up', from: 'u', to: 'p', label: open },
        { id: 'af', from: 'a', to: 'f', props },
        { id: 'pf', from: 'p', to: 'f' },
      ],
    }),
  });
  expect(project.generate().changeSet.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
  expect(project.plan().changeSet.files).toEqual([]);
  return readYaml(project.files['template.yaml']).value;
};
/** Path of a route → the app clients whose tokens it accepts. */
const accepted = (value: unknown): Record<string, unknown> => {
  const events = Object.values(getAt(value, ['Resources', 'Handler', 'Properties', 'Events']) as Record<string, unknown>);
  return Object.fromEntries(events.map((e) => [getAt(e, ['Properties', 'Path']), getAt(value, ['Resources', 'HttpApiResource', 'Properties', 'Auth', 'Authorizers', String(getAt(e, ['Properties', 'Auth', 'Authorizer'])), 'JwtConfiguration', 'audience'])]));
};

describe('a route accepts only the tokens of its own app client', () => {
  test('two clients of one user pool', () => {
    expect(accepted(template('client=admin123', 'client=public456'))).toEqual({ '/admin': ['admin123'], '/public': ['public456'] });
  });
  test('a client that is named and the one aws-viz creates', () => {
    expect(accepted(template('client=admin123', ''))).toEqual({ '/admin': ['admin123'], '/public': [{ Ref: 'UsersClient' }] });
  });
  test('one client for both keeps one authoriser, under the name it always had', () => {
    const value = template('client=admin123', 'client=admin123');
    expect(Object.keys(getAt(value, ['Resources', 'HttpApiResource', 'Properties', 'Auth', 'Authorizers']) as object)).toEqual(['UsersAuthorizer']);
  });
  test('an event that has a name of its own in the template', () => {
    expect(accepted(template('client=admin123', 'client=public456', { 'aws-viz.event': 'Admin' }))).toEqual({ '/admin': ['admin123'], '/public': ['public456'] });
  });
});
