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

checkSample('cognito');

describe('Cognito user pool', () => {
  const apiPage = (label = '', extra: Partial<TestPage> = {}): TestPage => ({
    shapes: [{ id: 'pool', type: icon('cognito'), label: 'Customers' }, { id: 'api', type: 'endpoint', label: 'GET /profile' }, { id: 'f', type: 'function', label: 'Get Profile' }, ...(extra.shapes ?? [])],
    edges: [{ from: 'pool', to: 'api', label }, { from: 'api', to: 'f' }, ...(extra.edges ?? [])],
  });

  test('an unlabelled arrow to an HTTP endpoint puts a JWT authoriser on that route, with an app client it creates', () => {
    const p = planOf(apiPage());
    expect(codes(p)).toEqual([]);
    expect(resources(p)['HttpApiResource'].Properties.Auth).toEqual({
      Authorizers: {
        CustomersAuthorizer: {
          IdentitySource: '$request.header.Authorization',
          JwtConfiguration: { issuer: { 'Fn::Sub': 'https://cognito-idp.${AWS::Region}.amazonaws.com/${Customers}' }, audience: [{ Ref: 'CustomersClient' }] },
        },
      },
    });
    expect(resources(p)['CustomersClient'].Type).toBe('AWS::Cognito::UserPoolClient');
    expect(resources(p)['CustomersClient'].Properties.UserPoolId).toEqual({ Ref: 'Customers' });
    expect(resources(p)['GetProfile'].Properties.Events['GETprofileApi'].Properties).toEqual({ Path: '/profile', Method: 'GET', ApiId: { Ref: 'HttpApiResource' }, Auth: { Authorizer: 'CustomersAuthorizer' } });
    // Authorising is not an IAM permission.
    expect(allActions(p)).toEqual([]);
  });

  test('routes without an arrow from the pool stay open', () => {
    const p = planOf(apiPage('', { shapes: [{ id: 'open', type: 'endpoint', label: 'GET /health' }, { id: 'h', type: 'function', label: 'Health' }], edges: [{ from: 'open', to: 'h' }] }));
    expect(resources(p)['Health'].Properties.Events['GEThealthApi'].Properties.Auth).toBeUndefined();
    expect(resources(p)['HttpApiResource'].Properties.Auth.DefaultAuthorizer).toBeUndefined();
  });

  test('scopes=a,b requires those scopes', () => {
    for (const label of ['scopes=orders/read,orders/write', 'scopes="orders/read,orders/write"', 'scopes=orders/read orders/write']) {
      const p = planOf(apiPage(label));
      expect(codes(p, 'error')).toEqual([]);
      expect(resources(p)['GetProfile'].Properties.Events['GETprofileApi'].Properties.Auth).toEqual({ Authorizer: 'CustomersAuthorizer', AuthorizationScopes: ['orders/read', 'orders/write'] });
    }
  });

  test('client=<id> accepts tokens of an existing app client instead of creating one', () => {
    const p = planOf(apiPage('client=abc123def456'));
    expect(resources(p)['CustomersClient']).toBeUndefined();
    expect(resources(p)['HttpApiResource'].Properties.Auth.Authorizers['CustomersAuthorizer'].JwtConfiguration.audience).toEqual(['abc123def456']);
  });

  test('the pool is created for email sign-in and kept when it leaves the diagram', () => {
    const p = planOf({ shapes: [{ id: 'pool', type: icon('cognito'), label: 'Customers', props: { mfa: 'required', selfSignUp: 'false' } }] });
    expect(resources(p)['Customers']).toEqual({
      Type: 'AWS::Cognito::UserPool', DeletionPolicy: 'Retain', UpdateReplacePolicy: 'Retain',
      Properties: { AdminCreateUserConfig: { AllowAdminCreateUserOnly: true }, UsernameAttributes: ['email'], AutoVerifiedAttributes: ['email'], MfaConfiguration: 'ON', EnabledMfas: ['SOFTWARE_TOKEN_MFA'] },
    });
  });

  const triggerPage = (label: string, poolProps?: Record<string, string>): TestPage => ({
    shapes: [{ id: 'pool', type: icon('cognito'), label: 'Customers', ...(poolProps ? { props: poolProps } : {}) }, { id: 'f', type: 'function', label: 'Check' }],
    edges: [{ from: 'pool', to: 'f', label }],
  });

  test('an arrow to a function labelled with a trigger sets that trigger, and only that pool may invoke the function', () => {
    const project = projectOf(triggerPage('PreSignUp'));
    const p = project.generate();
    expect(codes(p)).toEqual([]);
    expect(resources(p)['Customers'].Properties.LambdaConfig).toEqual({ PreSignUp: { 'Fn::GetAtt': ['Check', 'Arn'] } });
    expect(resources(p)['CustomersPreSignUpPermission']).toEqual({
      Type: 'AWS::Lambda::Permission',
      Properties: { Action: 'lambda:InvokeFunction', FunctionName: { Ref: 'Check' }, Principal: 'cognito-idp.amazonaws.com', SourceArn: { 'Fn::GetAtt': ['Customers', 'Arn'] } },
    });
    expect(actionsOf(p, 'Customers')).toEqual(['lambda:InvokeFunction']);
    // The function's own role gets nothing.
    expect(resources(p)['Check'].Properties.Policies).toBeUndefined();
    expect(project.files['src/generated/Check.ts']).toContain('export type Event = PreSignUpTriggerEvent;');
    expect(project.files['src/handlers/Check/Check.ts']).toContain('return event;');
    expect(JSON.parse(project.files['events/Check.json']).triggerSource).toBe('PreSignUp_SignUp');
  });

  test('every documented trigger name is accepted, in any case', () => {
    for (const name of ['PreSignUp', 'PostConfirmation', 'PreAuthentication', 'PostAuthentication', 'PreTokenGeneration', 'CustomMessage', 'DefineAuthChallenge', 'CreateAuthChallenge', 'VerifyAuthChallengeResponse', 'UserMigration']) {
      const p = planOf(triggerPage(name.toLowerCase()));
      expect(codes(p, 'error')).toEqual([]);
      expect(Object.keys(resources(p)['Customers'].Properties.LambdaConfig)).toEqual([name]);
    }
  });

  test('an arrow to a function without a trigger name, or with an unknown one, is an error', () => {
    const missing = planOf(triggerPage(''));
    expect(codes(missing, 'error')).toEqual(['AVZ302']);
    expect(missing.blocked).toBe(true);
    expect(resources(missing)['Customers'].Properties.LambdaConfig).toBeUndefined();
    const unknown = planOf(triggerPage('PreSignIn'));
    expect(codes(unknown, 'error')).toEqual(['AVZ302']);
    expect(unknown.changeSet.diagnostics[0].hint).toContain("'PreSignUp'");
    expect(allActions(unknown)).toEqual([]);
  });

  test('two functions for one trigger, a pool that already exists, and a WebSocket API are errors', () => {
    const two = planOf({ shapes: [{ id: 'pool', type: icon('cognito'), label: 'Customers' }, { id: 'a', type: 'function', label: 'A' }, { id: 'b', type: 'function', label: 'B' }], edges: [{ from: 'pool', to: 'a', label: 'PreSignUp' }, { from: 'pool', to: 'b', label: 'PreSignUp' }] });
    expect(codes(two, 'error')).toEqual(['AVZ350']);
    expect(codes(planOf(triggerPage('PreSignUp', { external: 'eu-west-1_AbCdEfGhI' })), 'error')).toEqual(['AVZ352']);
    const ws = planOf({ shapes: [{ id: 'pool', type: icon('cognito'), label: 'Customers' }, { id: 'api', type: 'endpoint', label: 'Chat' }, { id: 'f', type: 'function', label: 'Connect' }], edges: [{ from: 'pool', to: 'api' }, { from: 'api', to: 'f', label: '$connect' }] });
    expect(codes(ws, 'error')).toEqual(['AVZ301']);
    expect(resources(ws)['HttpApiResource']).toBeUndefined();
  });
});
