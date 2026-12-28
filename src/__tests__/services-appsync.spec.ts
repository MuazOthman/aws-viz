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

checkSample('appsync');

describe('AppSync GraphQL API', () => {
  const page = (edges: TestPage['edges'], props?: Record<string, string>, extra: TestPage['shapes'] = []): TestPage => ({
    shapes: [{ id: 'api', type: icon('appsync'), label: 'Shop', ...(props ? { props } : {}) }, { id: 't', type: 'table', label: 'Products' }, { id: 'f', type: 'function', label: 'Place Order' }, ...extra],
    edges,
  });

  test('the API points at your schema file and is closed unless requests are signed', () => {
    const project = projectOf(page([]));
    const p = project.generate();
    expect(codes(p)).toEqual([]);
    expect(resources(p)['Shop']).toEqual({ Type: 'AWS::AppSync::GraphQLApi', Properties: { Name: { 'Fn::Sub': '${EnvironmentName}-Shop' }, AuthenticationType: 'AWS_IAM' } });
    expect(resources(p)['ShopSchema']).toEqual({ Type: 'AWS::AppSync::GraphQLSchema', Properties: { ApiId: { 'Fn::GetAtt': ['Shop', 'ApiId'] }, DefinitionS3Location: 'schema.graphql' } });
    // The schema is yours: aws-viz never writes it.
    expect(Object.keys(project.files)).not.toContain('schema.graphql');
    expect(resources(planOf(page([], { schema: 'graphql/shop.graphql' })))['ShopSchema'].Properties.DefinitionS3Location).toBe('graphql/shop.graphql');
  });

  test('an arrow to a table labelled read is a data source whose role can only read that table', () => {
    const p = planOf(page([{ from: 'api', to: 't', label: 'read' }]));
    expect(codes(p)).toEqual([]);
    expect(resources(p)['ShopProductsDataSource'].Properties).toEqual({
      ApiId: { 'Fn::GetAtt': ['Shop', 'ApiId'] }, Name: 'Products', Type: 'AMAZON_DYNAMODB', ServiceRoleArn: { 'Fn::GetAtt': ['ShopProductsDataSourceRole', 'Arn'] },
      DynamoDBConfig: { TableName: { Ref: 'Products' }, AwsRegion: { Ref: 'AWS::Region' } },
    });
    const role = resources(p)['ShopProductsDataSourceRole'].Properties;
    expect(role.AssumeRolePolicyDocument.Statement[0].Principal).toEqual({ Service: 'appsync.amazonaws.com' });
    expect(role.Policies[0].PolicyDocument.Statement).toEqual([
      { Effect: 'Allow', Action: ['dynamodb:GetItem', 'dynamodb:BatchGetItem', 'dynamodb:Query', 'dynamodb:Scan'], Resource: [{ 'Fn::GetAtt': ['Products', 'Arn'] }, { 'Fn::Sub': '${Products.Arn}/index/*' }] },
    ]);
    // Resolvers for tables need code, so they are yours.
    expect(Object.values(resources(p)).filter((r) => r.Type === 'AWS::AppSync::Resolver')).toEqual([]);
  });

  test('an unlabelled arrow to a table is read and write, with a note', () => {
    const p = planOf(page([{ from: 'api', to: 't' }]));
    expect(codes(p)).toEqual(['AVZ306']);
    expect(actionsOf(p, 'Shop')).toEqual(['dynamodb:BatchGetItem', 'dynamodb:BatchWriteItem', 'dynamodb:DeleteItem', 'dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:Query', 'dynamodb:Scan', 'dynamodb:UpdateItem']);
    expect(actionsOf(planOf(page([{ from: 'api', to: 't', label: 'write' }])), 'Shop')).toEqual(['dynamodb:BatchWriteItem', 'dynamodb:DeleteItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem']);
  });

  test('an unlabelled arrow to a function is a data source with lambda:InvokeFunction on it, and no resolver', () => {
    const p = planOf(page([{ from: 'api', to: 'f' }]));
    expect(codes(p)).toEqual([]);
    expect(resources(p)['ShopPlaceOrderDataSource'].Properties.LambdaConfig).toEqual({ LambdaFunctionArn: { 'Fn::GetAtt': ['PlaceOrder', 'Arn'] } });
    expect(resources(p)['ShopPlaceOrderDataSourceRole'].Properties.Policies[0].PolicyDocument.Statement).toEqual([{ Effect: 'Allow', Action: ['lambda:InvokeFunction'], Resource: [{ 'Fn::GetAtt': ['PlaceOrder', 'Arn'] }] }]);
    expect(Object.values(resources(p)).filter((r) => r.Type === 'AWS::AppSync::Resolver')).toEqual([]);
  });

  test('Type.field on an arrow to a function attaches a direct Lambda resolver for each field', () => {
    const project = projectOf(page([{ from: 'api', to: 'f', label: 'Mutation.placeOrder\nQuery.order' }]));
    const p = project.generate();
    expect(codes(p)).toEqual([]);
    expect(resources(p)['ShopMutationPlaceOrderResolver']).toEqual({
      Type: 'AWS::AppSync::Resolver', DependsOn: ['ShopSchema'],
      Properties: { ApiId: { 'Fn::GetAtt': ['Shop', 'ApiId'] }, TypeName: 'Mutation', FieldName: 'placeOrder', Kind: 'UNIT', DataSourceName: { 'Fn::GetAtt': ['ShopPlaceOrderDataSource', 'Name'] } },
    });
    expect(resources(p)['ShopQueryOrderResolver'].Properties.FieldName).toBe('order');
    expect(Object.values(resources(p)).filter((r) => r.Type === 'AWS::AppSync::DataSource')).toHaveLength(1);
    expect(project.files['src/generated/PlaceOrder.ts']).toContain('AppSyncResolverEvent<Record<string, unknown>>');
  });

  test('an arrow from a user pool switches the API to user pool authentication', () => {
    const p = planOf(page([{ from: 'pool', to: 'api' }], undefined, [{ id: 'pool', type: icon('cognito'), label: 'Shoppers' }]));
    expect(codes(p)).toEqual([]);
    expect(resources(p)['Shop'].Properties).toMatchObject({ AuthenticationType: 'AMAZON_COGNITO_USER_POOLS', UserPoolConfig: { UserPoolId: { Ref: 'Shoppers' }, AwsRegion: { Ref: 'AWS::Region' }, DefaultAction: 'ALLOW' } });
  });

  test('a label that is not Type.field, a field with two resolvers and a field on a table arrow are errors', () => {
    const bad = planOf(page([{ from: 'api', to: 'f', label: 'placeOrder' }]));
    expect(codes(bad, 'error')).toEqual(['AVZ302']);
    expect(bad.blocked).toBe(true);
    const twice = planOf(page([{ from: 'api', to: 'f', label: 'Query.order' }, { from: 'api', to: 'g', label: 'Query.order' }], undefined, [{ id: 'g', type: 'function', label: 'Other' }]));
    expect(codes(twice, 'error')).toEqual(['AVZ350']);
    expect(codes(planOf(page([{ from: 'api', to: 't', label: 'Query.products' }])), 'error')).toEqual(['AVZ302']);
  });
});
