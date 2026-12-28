import { drawio, memoryProject, TestShape } from '../testing.js';

const errors = (p: { changeSet: { diagnostics: Array<{ code: string; severity: string }> } }) => p.changeSet.diagnostics.filter((d) => d.severity === 'error').map((d) => d.code);
const fn = (memory: string): TestShape => ({ id: 'f', type: 'function', label: 'Get', props: { memory } });
const table: TestShape = { id: 't', type: 'table', label: 'Orders' };
const secret = (props: Record<string, string> = {}): TestShape => ({ id: 's', type: 'shape=mxgraph.aws4.resourceIcon;resIcon=mxgraph.aws4.secrets_manager;', label: 'StripeKey', props });

describe('a resource you deleted from the template by hand', () => {
  const start = () => {
    const project = memoryProject({ 'app.drawio': drawio({ shapes: [fn('128'), table] }) });
    project.generate();
    project.files['template.yaml'] = project.files['template.yaml'].replace(/\n  Orders:\n(?: {4}.*\n)*/, '\n');
    expect(project.files['template.yaml']).not.toContain('Orders');
    return project;
  };

  test('stays deleted and does not block later runs', () => {
    const project = start();
    expect(errors(project.plan())).toEqual([]);
    expect(project.plan().changeSet.files).toEqual([]);
    project.files['app.drawio'] = drawio({ shapes: [fn('512'), table] });
    expect(errors(project.generate())).toEqual([]);
    expect(project.files['template.yaml']).toContain('MemorySize: 512');
    expect(project.files['template.yaml']).not.toContain('Orders');
  });

  test('its shape can go without a question', () => {
    const project = start();
    project.files['app.drawio'] = drawio({ shapes: [fn('128')] });
    expect(errors(project.plan())).toEqual([]);
  });

  test('a template that is missing altogether says nothing, so the question stays', () => {
    const project = start();
    delete project.files['template.yaml'];
    project.files['app.drawio'] = drawio({ shapes: [fn('128')] });
    expect(errors(project.plan())).toEqual(['AVZ403']);
  });
});

// CDK and Terraform output has no secrets, so with those nothing is asked (fix-shared-names.spec.ts).
describe.each(['sam'])('the generated value of a secret, target %s', (target) => {
  test.each<Record<string, string>>([{ length: '48' }, { excludePunctuation: 'true' }])('is not replaced without a question: %o', (props) => {
    const project = memoryProject({ 'app.drawio': drawio({ shapes: [secret()] }) }, { target });
    project.generate();
    project.files['app.drawio'] = drawio({ shapes: [secret(props)] });
    const p = project.plan();
    expect(errors(p)).toEqual(['AVZ404']);
    expect(p.changeSet.resources).toEqual([expect.objectContaining({ op: 'replace', logicalId: 'StripeKey', dataLoss: 'destroyed', inPlace: true })]);
    expect(p.changeSet.diagnostics[0].message).toContain('would lose the value it holds now');
    expect(errors(project.generate({ allowRemove: ['StripeKey'] }))).toEqual([]);
    expect(errors(project.plan())).toEqual([]);
  });

  test('a description is an ordinary change', () => {
    const project = memoryProject({ 'app.drawio': drawio({ shapes: [secret()] }) }, { target });
    project.generate();
    project.files['app.drawio'] = drawio({ shapes: [secret({ description: 'Payments' })] });
    expect(errors(project.plan())).toEqual([]);
  });
});
