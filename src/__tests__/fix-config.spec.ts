import { drawio, memoryProject, TestPage } from '../testing.js';
import { normaliseConfig } from '../core/config.js';
import { Diagnostics } from '../core/diagnostics.js';
import { AWSViz } from '../legacy.js';
import type { Plan } from '../core/plan.js';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const FUNCTION = 'aws.lambda.function';
const fn = (props?: Record<string, string>): TestPage => ({ shapes: [{ id: 'f', type: 'function', label: 'Get Items', ...(props ? { props } : {}) }] });
const plan = (page: TestPage, config: unknown) => memoryProject({ 'app.drawio': drawio(page) }, config).plan();
const errors = (p: Plan) => p.changeSet.diagnostics.filter((d) => d.severity === 'error').map((d) => `${d.code} ${d.message}`);
const properties = (p: Plan, id: string) => (p.template['Resources'] as Record<string, { Properties: Record<string, unknown> }>)[id].Properties;
const mapping = (p: Plan) => (p.template['Mappings'] as { Environments: Record<string, unknown> }).Environments;

describe('values that differ by environment', () => {
  test('the example in the documentation works for a route and a function that are called alike', () => {
    const page: TestPage = { shapes: [...fn().shapes, { id: 'r', type: 'endpoint', label: 'GET /items' }], edges: [{ from: 'r', to: 'f' }] };
    const text = fs.readFileSync(path.join(import.meta.dirname, '../../docs/diagram-language.md'), 'utf-8');
    const example = JSON.parse(/```json\n(\{\s*"environments"[\s\S]*?)```/.exec(text)![1]);
    const p = plan(page, example);
    expect(errors(p)).toEqual([]);
    expect(properties(p, 'GetItems')['MemorySize']).toEqual({ 'Fn::FindInMap': ['Environments', { Ref: 'EnvironmentName' }, 'GetItemsMemorySize'] });
    expect(mapping(p)).toMatchObject({ dev: { GetItemsMemorySize: 128 }, prod: { GetItemsMemorySize: 1024 } });
  });

  test.each([['timeout', 'Timeout', 60, 29], ['runtime', 'Runtime', 'nodejs24.x', 'nodejs26.x']])('%s that is not set on the shape can differ', (setting, property, value, otherwise) => {
    const p = plan(fn(), { environments: { dev: {}, prod: { resources: { GetItems: { [setting]: value } } } } });
    expect(errors(p)).toEqual([]);
    expect(mapping(p)).toEqual({ dev: { [`GetItems${property}`]: otherwise }, prod: { [`GetItems${property}`]: value } });
  });

  test('a default from the config is used where nothing else is said', () => {
    const p = plan(fn(), { defaults: { [FUNCTION]: { memory: 512 } }, environments: { dev: {}, prod: { resources: { 'Get Items': { memory: 1024 } } } } });
    expect(mapping(p)).toEqual({ dev: { GetItemsMemorySize: 512 }, prod: { GetItemsMemorySize: 1024 } });
  });

  test('one key of a map leaves the others as they are', () => {
    const p = plan(fn({ 'env.LOG': 'info', 'env.URL': 'a', 'tags.team': 'x', 'tags.stage': 'y' }), { environments: { dev: {}, prod: { resources: { GetItems: { env: { URL: 'b' }, 'tags.stage': 'z' } } } } });
    expect(errors(p)).toEqual([]);
    expect(properties(p, 'GetItems')['Environment']).toMatchObject({ Variables: { LOG: 'info' } });
    expect(Object.values(mapping(p)).map((m) => Object.values(m as object).sort())).toEqual([['a', 'y'], ['b', 'z']]);
  });

  test('a variable from the config defaults can differ for one function', () => {
    const p = plan(fn(), { defaults: { [FUNCTION]: { env: { LOG: 'info', URL: 'a' } } }, environments: { dev: {}, prod: { resources: { GetItems: { env: { URL: 'b' } } } } } });
    expect(errors(p)).toEqual([]);
  });

  test('a value that exists in one environment only says what to do', () => {
    const p = plan(fn(), { environments: { dev: {}, prod: { resources: { GetItems: { env: { URL: 'b' } } } } } });
    expect(p.changeSet.diagnostics.find((d) => d.code === 'AVZ214')?.hint).toContain('on the shape');
  });
});

describe('defaults in the config', () => {
  test('numbers written as text reach Globals', () => {
    const p = plan(fn(), { defaults: { [FUNCTION]: { memory: '1024', timeout: '2m' } } });
    expect((p.template['Globals'] as { Function: object }).Function).toMatchObject({ MemorySize: 1024, Timeout: 120 });
  });

  test.each([
    [{ defaults: { [FUNCTION]: { env: { DB_PASSWORD: 'hunter2secret' } } } }],
    [{ environments: { prod: { defaults: { [FUNCTION]: { env: { DB_PASSWORD: 'hunter2secret' } } } } } }],
    [{ environments: { prod: { resources: { GetItems: { 'env.DB_PASSWORD': 'hunter2secret' } } } } }],
    [{ legacy: { additionalGlobalEnvironmentVariables: { DB_PASSWORD: 'hunter2secret' } } }],
    [{ legacy: { globals: { Function: { Environment: { Variables: { DB_PASSWORD: 'hunter2secret' } } } } } }],
    [{ codeGeneratorOptions: { additionalGlobalEnvironmentVariables: { DB_PASSWORD: 'hunter2secret' } } }],
  ])('a secret stops generation: %j', (config) => {
    const p = plan(fn(), config);
    expect(errors(p).filter((e) => e.startsWith('AVZ207'))).toHaveLength(1);
    expect(errors(p).join()).not.toContain('hunter2secret');
    expect(p.blocked).toBe(true);
  });

  test('a reference to a secret is fine', () => {
    expect(errors(plan(fn(), { defaults: { [FUNCTION]: { env: { DB_PASSWORD: '{{resolve:ssm:/db}}', TOKEN_ARN: 'arn:aws:x', SecretName: 'db' } } } }))).toEqual([]);
  });
});

test('a reference in the legacy options is fine', () => {
  const variables = { DB_PASSWORD: { Ref: 'DbPassword' }, API_TOKEN: { 'Fn::Sub': '{{resolve:ssm:/${Stage}/token}}' }, SECRET_ARN: 'arn:aws:x' };
  expect(errors(plan(fn(), { legacy: { additionalGlobalEnvironmentVariables: variables, globals: { Function: { Environment: { Variables: variables }, Tags: { team: 'a' } } } } }))).toEqual([]);
});

describe('settings of the wrong type', () => {
  const problems = (input: unknown) => {
    const d = new Diagnostics();
    const config = normaliseConfig(input, d);
    return { config, messages: d.items.filter((x) => x.severity === 'error').map((x) => `${x.code} ${x.message}`) };
  };

  test.each<[string, unknown]>([
    ['diagrams', ['a.drawio', 1]], ['target', 1], ['template', 5], ['handlers', 'python'], ['handlers.language', 1], ['handlers.directory', 1], ['build', 'esBuild'], ['cors', 'false'],
    ['lambdaInsightsLayerVersion', '38'], ['lambdaInsightsLayerVersion', true], ['alarms', 'true'], ['alarmTopic', 1], ['defaults', []], ['defaults.x', 1], ['environments', ['dev']], ['environments.dev', null],
    ['environments.dev.defaults', 1], ['environments.dev.resources', 'x'], ['environments.dev.resources.Orders', null], ['legacy', 'x'], ['legacy.globals', 'x'], ['legacy.runtimeColorMapping', { a: 1 }],
    ['legacy.ignoreBusNamePattern', '*-shared'], ['plugins', './p.js'], ['rules', 'off'],
  ])('%s = %j is reported once', (setting, value) => {
    const input = setting.split('.').reduceRight<unknown>((inner, key) => ({ [key]: inner }), value);
    const { messages } = problems(input);
    expect(messages).toEqual([expect.stringContaining(`AVZ411 aws-viz.config.json: '${setting}' must be`)]);
  });

  test('what 0.0.x options can not carry over is reported', () => {
    expect(problems({ codeGeneratorOptions: { isCorsDisabled: 'true', ignoreBusNamePattern: '*-shared' } }).messages).toHaveLength(2);
    expect(problems({ readerOptions: 'x' }).messages).toHaveLength(1);
  });

  test('a config that is right gives no message', () => {
    const input = {
      $schema: 'x', version: 1, diagrams: ['a.drawio'], target: 'cdk', template: 't.yaml', handlers: { language: 'python', directory: 'src' }, build: 'webpack', cors: false, lambdaInsightsLayerVersion: 38,
      alarms: true, alarmTopic: 'arn:x', defaults: { a: {} }, environments: { dev: {}, prod: { resources: { A: {} } } }, legacy: { ignoreBusNamePattern: '-shared$', lambdaXRayTracingLayer: { Ref: 'X' } }, plugins: ['p'], rules: { AVZ312: 'off' },
    };
    expect(problems(input)).toMatchObject({ messages: [], config: { cors: false, alarms: true, build: 'webpack', plugins: ['p'], lambdaInsightsLayerVersion: 38 } });
  });

  test('null for one resource of an environment does not crash the plan', () => {
    expect(() => plan(fn(), { environments: { dev: { resources: { GetItems: null } } } })).not.toThrow();
  });

  test('the 0.0.x API refuses to write with an option it can not use', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'avz-config-'));
    try {
      fs.writeFileSync(path.join(root, 'app.drawio'), drawio({ shapes: [{ id: 'b', type: 'bus', label: 'Main' }] }));
      const viz = new AWSViz({ codeGeneratorOptions: { ignoreBusNamePattern: '*-shared' } });
      expect(() => viz.updateWorkspace(path.join(root, 'app.drawio'), root)).toThrow(/ignoreBusNamePattern/);
      expect(fs.readdirSync(root)).toEqual(['app.drawio']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

test('the hint for an unknown kind names something that exists', () => {
  const p = plan({ shapes: [{ id: 'x', type: 'box', label: 'X', props: { 'aws-viz.kind': 'zzzzzzzzzzzz' } }] }, undefined);
  const hint = p.changeSet.diagnostics.find((d) => d.code === 'AVZ212')?.hint ?? '';
  expect(hint).not.toContain('aws-viz kinds');
  expect(fs.existsSync(path.join(import.meta.dirname, '../..', /docs\/\S+\.md/.exec(hint)![0]))).toBe(true);
});
