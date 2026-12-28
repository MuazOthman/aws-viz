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

checkSample('secrets');

describe('Secrets Manager secret', () => {
  const page = (secretProps?: Record<string, string>, reverse = false): TestPage => ({
    shapes: [{ id: 's', type: icon('secrets_manager'), label: 'Api Key', ...(secretProps ? { props: secretProps } : {}) }, { id: 'f', type: 'function', label: 'Charge' }],
    edges: [reverse ? { from: 'f', to: 's' } : { from: 's', to: 'f' }],
  });

  test('an unlabelled arrow to a function grants GetSecretValue on that secret only, and passes its ARN', () => {
    const project = projectOf(page());
    const p = project.generate();
    expect(codes(p)).toEqual([]);
    const fn = resources(p)['Charge'].Properties;
    expect(fn.Policies).toEqual([{ Statement: [{ Effect: 'Allow', Action: ['secretsmanager:GetSecretValue'], Resource: [{ Ref: 'ApiKey' }] }] }]);
    expect(fn.Environment.Variables).toEqual({ ApiKeySecretId: { Ref: 'ApiKey' } });
  });

  test('the secret is created with a generated value, kept on removal, and no value is ever written', () => {
    const project = projectOf(page({ length: '48', excludePunctuation: 'true' }));
    const p = project.generate();
    const secret = resources(p)['ApiKey'];
    expect(secret).toEqual({ Type: 'AWS::SecretsManager::Secret', DeletionPolicy: 'Retain', UpdateReplacePolicy: 'Retain', Properties: { GenerateSecretString: { PasswordLength: 48, ExcludePunctuation: true } } });
    for (const text of Object.values(project.files)) expect(text).not.toMatch(/^\s*SecretString:/m);
  });

  test('external=<name> creates nothing and scopes the permission to that name', () => {
    const p = planOf(page({ external: 'prod/payments/key' }));
    expect(resources(p)['ApiKey']).toBeUndefined();
    const fn = resources(p)['Charge'].Properties;
    expect(fn.Policies[0].Statement[0].Resource).toEqual([{ 'Fn::Sub': 'arn:${AWS::Partition}:secretsmanager:${AWS::Region}:${AWS::AccountId}:secret:prod/payments/key-??????' }]);
    expect(fn.Environment.Variables).toEqual({ ApiKeySecretId: 'prod/payments/key' });
  });

  test('external=<arn> uses the ARN as it is', () => {
    const arn = 'arn:aws:secretsmanager:eu-west-1:111122223333:secret:prod/key-AbCdEf';
    const fn = resources(planOf(page({ external: arn })))['Charge'].Properties;
    expect(fn.Policies[0].Statement[0].Resource).toEqual([arn]);
    expect(fn.Environment.Variables).toEqual({ ApiKeySecretId: arn });
  });

  test('the arrow can be drawn from the function, and then generated code has a client and the name', () => {
    const project = projectOf(page(undefined, true));
    const p = project.generate();
    expect(actionsOf(p, 'Charge')).toEqual(['secretsmanager:GetSecretValue']);
    expect(resources(p)['Charge'].Properties.Environment.Variables).toEqual({ ApiKeySecretId: { Ref: 'ApiKey' } });
    expect(project.files['src/generated/Charge.ts']).toContain("import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';");
    expect(project.files['src/generated/Charge.ts']).toContain("requireEnv('ApiKeySecretId')");
  });

  test('a setting that is not a setting, and a verb that is not read, are errors', () => {
    expect(codes(planOf(page({ rotation: '30d' })), 'error')).toEqual(['AVZ203']);
    const p = planOf({ ...page(), edges: [{ from: 's', to: 'f', label: 'write' }] });
    expect(codes(p, 'error')).toEqual(['AVZ302']);
  });

  test('a literal that looks like a secret in a property is refused', () => {
    const p = planOf({ shapes: [{ id: 's', type: icon('secrets_manager'), label: 'Api Key', props: { password: 'hunter2hunter2' } }] });
    expect(codes(p, 'error')).toContain('AVZ207');
  });
});

describe('Parameter Store parameter', () => {
  const page = (props?: Record<string, string>, label = ''): TestPage => ({
    shapes: [{ id: 'p', type: shape('parameter_store'), label: 'Api Url', ...(props ? { props } : {}) }, { id: 'f', type: 'function', label: 'Charge' }],
    edges: [{ from: 'p', to: 'f', label }],
  });

  test('external=<name> creates nothing: ssm:GetParameter on that parameter only, and its name as a variable', () => {
    const p = planOf(page({ external: '/shop/api-url' }));
    expect(codes(p)).toEqual([]);
    expect(Object.keys(resources(p))).toEqual(['Charge']);
    const fn = resources(p)['Charge'].Properties;
    expect(fn.Policies).toEqual([{ Statement: [{ Effect: 'Allow', Action: ['ssm:GetParameter'], Resource: [{ 'Fn::Sub': 'arn:${AWS::Partition}:ssm:${AWS::Region}:${AWS::AccountId}:parameter/shop/api-url' }] }] }]);
    expect(fn.Environment.Variables).toEqual({ ApiUrlParameterName: '/shop/api-url' });
  });

  test('value=<placeholder> creates a String parameter, never a SecureString', () => {
    const p = planOf(page({ value: 'https://example.com' }));
    expect(resources(p)['ApiUrl']).toEqual({ Type: 'AWS::SSM::Parameter', Properties: { Type: 'String', Value: 'https://example.com' } });
    const fn = resources(p)['Charge'].Properties;
    expect(fn.Policies[0].Statement[0].Resource).toEqual([{ 'Fn::Sub': 'arn:${AWS::Partition}:ssm:${AWS::Region}:${AWS::AccountId}:parameter/${ApiUrl}' }]);
    expect(fn.Environment.Variables).toEqual({ ApiUrlParameterName: { Ref: 'ApiUrl' } });
  });

  test('a parameter with neither external nor value is an error, and grants nothing', () => {
    const p = planOf(page());
    expect(codes(p, 'error')).toEqual(['AVZ203']);
    expect(p.blocked).toBe(true);
    expect(allActions(p)).toEqual([]);
  });

  test('the Systems Manager icon is a parameter too, and the arrow may start at the function', () => {
    const p = planOf({ shapes: [{ id: 'p', type: icon('systems_manager'), label: 'Flags', props: { external: 'flags' } }, { id: 'f', type: 'function', label: 'Charge' }], edges: [{ from: 'f', to: 'p', label: 'read' }] });
    expect(codes(p)).toEqual([]);
    expect(p.model.connections[0].grants).toEqual([expect.objectContaining({ actions: ['ssm:GetParameter'], resources: ['arn:${AWS::Partition}:ssm:${AWS::Region}:${AWS::AccountId}:parameter/flags'] })]);
  });
});
