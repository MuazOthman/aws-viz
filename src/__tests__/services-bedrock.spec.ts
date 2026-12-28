import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { drawio, memoryProject, TestPage } from '../testing.js';
import type { Plan } from '../core/plan.js';

// ---- helpers (each services-*.spec.ts carries its own copy, so the files stand alone) ----------
const icon = (name: string) => `shape=mxgraph.aws4.resourceIcon;resIcon=mxgraph.aws4.${name};`;
const shape = (name: string) => `shape=mxgraph.aws4.${name};`;
const sampleText = (name: string) => fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'Sample Files', 'services', `${name}.drawio`), 'utf8');
const projectOf = (page: TestPage) => memoryProject({ 'app.drawio': drawio(page) });
const planOf = (page: TestPage) => projectOf(page).plan();
const resources = (p: Plan) => p.template['Resources'] as Record<string, any>;
const codes = (p: Plan, severity?: string) => p.changeSet.diagnostics.filter((d) => severity === undefined || d.severity === severity).map((d) => d.code);
/** Every action a principal is granted, from the model. */
const actionsOf = (p: Plan, principal: string) => {
  const id = p.model.resources.find((r) => r.logicalId === principal)!.id;
  return p.model.connections.flatMap((c) => c.grants.filter((g) => g.principal === id).flatMap((g) => g.actions)).sort();
};
/** The same items in any order. */
const sorted = (items: unknown[]) => [...items].map((x) => JSON.stringify(x)).sort();
// Not every file uses every helper.
void [icon, shape, projectOf, actionsOf, sorted];
const allActions = (p: Plan) => p.model.connections.flatMap((c) => c.grants.flatMap((g) => g.actions));
const hasCfnLint = spawnSync('cfn-lint', ['--version'], { encoding: 'utf8' }).status === 0;
/** Lines of cfn-lint output that are errors. Warnings and notes are not failures. */
function lintErrors(name: string, text: string): string[] {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avz-services-'));
  try {
    fs.writeFileSync(path.join(dir, name), text);
    const r = spawnSync('cfn-lint', ['--format', 'parseable', name], { cwd: dir, encoding: 'utf8' });
    return `${r.stdout}${r.stderr}`.split('\n').filter((line) => /:E\d{4}:/.test(line) || /^E\d{4}\b/.test(line));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
/** The sample generates without errors, passes cfn-lint, and a second run changes nothing. */
function checkSample(name: string): void {
  describe(`sample ${name}.drawio`, () => {
    const project = memoryProject({ 'app.drawio': sampleText(name) });
    const first = project.generate();
    test('generates without errors and uses every shape and arrow', () => {
      expect(codes(first, 'error')).toEqual([]);
      expect(first.blocked).toBe(false);
      expect(first.model.unused).toEqual([]);
      expect(first.model.connections.length).toBeGreaterThan(0);
    });
    test('grants no wildcard actions', () => {
      expect(allActions(first).filter((a) => a.includes('*'))).toEqual([]);
    });
    test('a second generate changes nothing', () => {
      const second = project.plan();
      expect(second.changeSet.files).toEqual([]);
      expect(second.changeSet.resources).toEqual([]);
    });
    (hasCfnLint ? test : test.skip)('the template passes cfn-lint with no errors', () => {
      expect(lintErrors('template.yaml', project.files['template.yaml'])).toEqual([]);
    }, 120000);
  });
}
// -------------------------------------------------------------------------------------------------

checkSample('bedrock');

const modelPage = (props: Record<string, string> | undefined, label = ''): TestPage => ({
  shapes: [{ id: 'f', type: 'function', label: 'Summarise' }, { id: 'm', type: icon('bedrock'), label: 'Summary Model', ...(props ? { props } : {}) }],
  edges: [{ from: 'f', to: 'm', label }],
});

describe('Bedrock model', () => {
  test('an unlabelled arrow from a function grants bedrock:InvokeModel on that foundation model only, and passes its ID', () => {
    const project = projectOf(modelPage({ model: 'amazon.nova-lite-v1:0' }));
    const p = project.generate();
    expect(codes(p)).toEqual([]);
    const fn = resources(p)['Summarise'].Properties;
    expect(fn.Policies).toEqual([{ Statement: [{ Effect: 'Allow', Action: ['bedrock:InvokeModel'], Resource: [{ 'Fn::Sub': 'arn:${AWS::Partition}:bedrock:${AWS::Region}::foundation-model/amazon.nova-lite-v1:0' }] }] }]);
    expect(fn.Environment.Variables).toEqual({ SummaryModelModelId: 'amazon.nova-lite-v1:0' });
    // The model is not a resource.
    expect(Object.keys(resources(p))).toEqual(['Summarise']);
    expect(project.files['src/generated/Summarise.ts']).toContain("import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';");
    expect(project.files['src/generated/Summarise.ts']).toContain("requireEnv('SummaryModelModelId')");
    expect(JSON.parse(project.files['package.json']).dependencies['@aws-sdk/client-bedrock-runtime']).toBeDefined();
  });

  test('stream=true adds InvokeModelWithResponseStream, and nothing else does', () => {
    expect(actionsOf(planOf(modelPage({ model: 'amazon.nova-lite-v1:0' }, 'stream=true')), 'Summarise')).toEqual(['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream']);
    expect(actionsOf(planOf(modelPage({ model: 'amazon.nova-lite-v1:0' }, 'stream=false')), 'Summarise')).toEqual(['bedrock:InvokeModel']);
    expect(actionsOf(planOf(modelPage({ model: 'amazon.nova-lite-v1:0' }, 'invoke')), 'Summarise')).toEqual(['bedrock:InvokeModel']);
  });

  test('a model without a model ID is an error, and no permission is granted', () => {
    const p = planOf(modelPage(undefined));
    expect(codes(p, 'error')).toEqual(['AVZ203']);
    expect(p.blocked).toBe(true);
    expect(allActions(p)).toEqual([]);
    expect(codes(planOf(modelPage({ model: 'not a model id' })), 'error')).toContain('AVZ203');
  });

  test('an inference profile needs the profile and the model behind it', () => {
    const p = planOf(modelPage({ model: 'eu.amazon.nova-pro-v1:0' }));
    expect(p.model.connections[0].grants[0].resources).toEqual([
      'arn:${AWS::Partition}:bedrock:${AWS::Region}:${AWS::AccountId}:inference-profile/eu.amazon.nova-pro-v1:0',
      'arn:${AWS::Partition}:bedrock:*::foundation-model/amazon.nova-pro-v1:0',
    ]);
    for (const profile of ['us.anthropic.claude-sonnet-5-6', 'in.anthropic.claude-sonnet-5-6', 'global.amazon.nova-2-lite-v1:0']) {
      expect(planOf(modelPage({ model: profile })).model.connections[0].grants[0].resources).toEqual([
        `arn:\${AWS::Partition}:bedrock:\${AWS::Region}:\${AWS::AccountId}:inference-profile/${profile}`,
        `arn:\${AWS::Partition}:bedrock:*::foundation-model/${profile.slice(profile.indexOf('.') + 1)}`,
      ]);
    }
  });

  test('a workflow can invoke a model as a task, with the same permission', () => {
    const p = planOf({ shapes: [{ id: 'w', type: icon('step_functions'), label: 'Review' }, { id: 'm', type: icon('bedrock'), label: 'Model', props: { model: 'amazon.nova-lite-v1:0' } }], edges: [{ from: 'w', to: 'm' }] });
    expect(codes(p)).toEqual([]);
    const flow = resources(p)['Review'].Properties;
    expect(flow.Policies).toEqual([{ Statement: [{ Effect: 'Allow', Action: ['bedrock:InvokeModel'], Resource: [{ 'Fn::Sub': 'arn:${AWS::Partition}:bedrock:${AWS::Region}::foundation-model/amazon.nova-lite-v1:0' }] }] }]);
    expect(flow.Definition.States['InvokeModel'].Resource).toBe('arn:${Partition}:states:::bedrock:invokeModel');
    expect(flow.DefinitionSubstitutions['ModelModelId']).toBe('amazon.nova-lite-v1:0');
  });

  test('an option the arrow does not have is an error', () => {
    expect(codes(planOf(modelPage({ model: 'amazon.nova-lite-v1:0' }, 'streaming=true')), 'error')).toEqual(['AVZ302']);
  });
});
