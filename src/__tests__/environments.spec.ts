import { drawio, memoryProject } from '../testing.js';
import { readYaml } from '../core/yaml/cfn.js';

const diagram = drawio({
  shapes: [{ id: 'f', type: 'function', label: 'Get Items', props: { memory: '256' } }, { id: 'q', type: 'queue', label: 'Jobs' }, { id: 'w', type: 'function', label: 'Worker' }],
  edges: [{ from: 'f', to: 'q' }, { from: 'q', to: 'w' }],
});
const run = (environments: unknown, extra: Record<string, unknown> = {}) => {
  const project = memoryProject({ 'app.drawio': diagram }, { version: 1, environments, ...extra });
  const plan = project.generate();
  return { project, plan, template: () => readYaml(project.files['template.yaml']).value as any };
};

describe('environments (E-10)', () => {
  test('values that differ become lookups keyed by EnvironmentName', () => {
    const { plan, template } = run({
      dev: { defaults: { 'aws.lambda.function': { memory: 256 } } },
      prod: { defaults: { 'aws.lambda.function': { timeout: 20 } }, resources: { GetItems: { memory: 1024 }, Jobs: { retention: '14d' } } },
    });
    expect(plan.blocked).toBe(true); // retention exists only in prod: reported, not guessed.
    expect(plan.changeSet.diagnostics.find((d) => d.code === 'AVZ214')?.message).toContain('Jobs.MessageRetentionPeriod');
    expect(template).toThrow();
  });

  test('a template that deploys to every environment', () => {
    const { plan, template, project } = run({
      dev: {},
      prod: { defaults: { 'aws.lambda.function': { timeout: 20, memory: 512 } }, resources: { 'Get Items': { memory: 1024 } } },
    });
    expect(plan.blocked).toBe(false);
    const t = template();
    expect(t.Parameters.EnvironmentName).toMatchObject({ AllowedValues: ['dev', 'prod'], Default: 'dev' });
    expect(t.Mappings.Environments).toEqual({
      dev: { GlobalsFunctionMemorySize: 128, GlobalsFunctionTimeout: 29, GetItemsMemorySize: 256 },
      prod: { GlobalsFunctionMemorySize: 512, GlobalsFunctionTimeout: 20, GetItemsMemorySize: 1024 },
    });
    expect(t.Resources.GetItems.Properties.MemorySize).toEqual({ 'Fn::FindInMap': ['Environments', { Ref: 'EnvironmentName' }, 'GetItemsMemorySize'] });
    expect(t.Globals.Function.Timeout).toEqual({ 'Fn::FindInMap': ['Environments', { Ref: 'EnvironmentName' }, 'GlobalsFunctionTimeout'] });
    expect(project.files['template.yaml']).toContain('MemorySize: !FindInMap');
    expect(project.plan().changeSet.files).toEqual([]);
  });

  test.each(['cdk', 'terraform'])('target %s refuses values that differ, instead of writing the common ones', (target) => {
    const { plan } = run({ dev: {}, prod: { resources: { GetItems: { memory: 1024 } } } }, { target });
    expect(plan.blocked).toBe(true);
    expect(plan.changeSet.diagnostics.find((d) => d.code === 'AVZ214')?.message).toContain('GetItemsMemorySize');
    // Environments that only have names, or repeat the common value, are fine.
    expect(run({ dev: {}, prod: { resources: { GetItems: { memory: 256 } } } }, { target }).plan.blocked).toBe(false);
  });

  test('a bad value in one environment is reported with the environment', () => {
    const { plan } = run({ prod: { resources: { GetItems: { memroy: 1 } } } });
    expect(plan.changeSet.diagnostics.find((d) => d.code === 'AVZ203')?.message).toContain('environment prod');
  });

  test('without environments nothing changes', () => {
    const { template } = run({});
    expect(template().Mappings).toBeUndefined();
    expect(template().Parameters.EnvironmentName.AllowedValues).toBeUndefined();
  });
});
