import { drawio, memoryProject, MemoryProject, TestPage } from '../testing.js';

const page: TestPage = {
  shapes: [{ id: 'a', type: 'endpoint', label: 'GET /items' }, { id: 'f', type: 'function', label: 'Get' }, { id: 't', type: 'table', label: 'Items' }],
  edges: [{ from: 'a', to: 'f' }, { from: 'f', to: 't', label: 'read' }],
};
const box: TestPage = { shapes: [{ id: 's', type: 'box', label: 'Work', props: { 'aws-viz.kind': 'stack' }, width: 400, height: 400 }, { id: 'f', type: 'function', label: 'Worker', parent: 's' }] };
/** The same files with another target in the config. */
const switched = (project: MemoryProject, target: string) => memoryProject(project.files, { target });
const found = (p: ReturnType<MemoryProject['plan']>) => p.changeSet.diagnostics.filter((d) => d.code === 'AVZ425');

function edited(): MemoryProject {
  const project = memoryProject({ 'app.drawio': drawio(page) });
  project.generate();
  project.files['template.yaml'] = project.files['template.yaml']
    .replace('  HttpApiResource:\n    Type: AWS::Serverless::HttpApi\n    Properties:\n', (m) => `${m}      Auth:\n        DefaultAuthorizer: Jwt\n        Authorizers:\n          Jwt:\n            IdentitySource: $request.header.Authorization\n`)
    .replace(/( +)SSEEnabled: true\n/, (m, indent: string) => `${m}${indent}KMSMasterKeyId: my-key\n`);
  expect(project.files['template.yaml']).toContain('DefaultAuthorizer');
  expect(project.files['template.yaml']).toContain('my-key');
  expect(project.plan().changeSet.files).toEqual([]);
  return project;
}

describe('changing the target does not drop hand edits silently', () => {
  test.each(['cdk', 'terraform'])('the first plan for %s lists them and stops, once', (target) => {
    const project = switched(edited(), target);
    const p = project.plan();
    expect(p.blocked).toBe(true);
    expect(p.leftBehind).toEqual([
      { file: 'template.yaml', path: '/Resources/HttpApiResource/Properties/Auth', change: 'added' },
      { file: 'template.yaml', path: '/Resources/Items/Properties/SSESpecification/KMSMasterKeyId', change: 'added' },
    ]);
    expect(found(p)).toHaveLength(1);
    expect(found(p)[0].message).toContain('/Resources/HttpApiResource/Properties/Auth (added)');
    expect(found(p)[0].message).toContain('may be open to everyone');
    // Confirming one leaves the other.
    expect(found(project.plan({ acceptDiagram: ['/Resources/HttpApiResource/Properties/Auth'] }))[0].message).not.toContain('Auth');
    expect(project.generate({ acceptDiagram: ['*'] }).blocked).toBe(false);
    expect(JSON.parse(project.files['aws-viz.lock.json']).project.target).toBe(target);
    // The old template is no longer updated, so it is not looked at again.
    const next = project.plan();
    expect(next.blocked).toBe(false);
    expect(next.changeSet.files).toEqual([]);
  });

  test('changed and removed values count, pending diagram changes do not', () => {
    const project = memoryProject({ 'app.drawio': drawio({ shapes: [{ id: 'f', type: 'function', label: 'Get', props: { memory: '256' } }, { id: 'q', type: 'queue', label: 'Jobs' }] }) });
    project.generate();
    project.files['template.yaml'] = project.files['template.yaml'].replace('MemorySize: 256', 'MemorySize: 300').replace(/ +DeletionPolicy: .*\n/, '');
    project.files['app.drawio'] = drawio({ shapes: [{ id: 'f', type: 'function', label: 'Get', props: { memory: '256', timeout: '5' } }, { id: 'q', type: 'queue', label: 'Jobs' }] });
    const paths = switched(project, 'cdk').plan().leftBehind.map((e) => `${e.change} ${e.path}`);
    expect(paths).toContain('changed /Resources/Get/Properties/MemorySize');
    expect(paths.filter((x) => x.includes('Timeout'))).toEqual([]);
  });

  test('edits in the template of a nested stack count', () => {
    const project = memoryProject({ 'app.drawio': drawio(box) });
    project.generate();
    project.files['template.Work.yaml'] = project.files['template.Work.yaml'].replace('    Properties:\n', '    Properties:\n      ReservedConcurrentExecutions: 1\n');
    expect(switched(project, 'terraform').plan().leftBehind).toEqual([{ file: 'template.Work.yaml', path: '/Resources/Worker/Properties/ReservedConcurrentExecutions', change: 'added' }]);
  });

  test('without edits nothing is asked, and a project that always had the target is left alone', () => {
    const project = memoryProject({ 'app.drawio': drawio(page) });
    project.generate();
    expect(switched(project, 'cdk').generate().blocked).toBe(false);
    // A lock file from before the target was recorded: its files show that CDK was already in use.
    project.files['template.yaml'] = project.files['template.yaml'].replace('SSEEnabled: true', 'SSEEnabled: false');
    const lock = JSON.parse(project.files['aws-viz.lock.json']) as { project: { target?: string } };
    delete lock.project.target;
    project.files['aws-viz.lock.json'] = JSON.stringify(lock);
    expect(found(switched(project, 'cdk').plan())).toEqual([]);
  });

  test('a SAM project gets nothing new in its lock file', () => {
    const project = edited();
    expect(JSON.parse(project.files['aws-viz.lock.json']).project).toEqual({ build: 'esbuild' });
  });
});
