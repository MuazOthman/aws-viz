import { normaliseConfig } from '../core/config.js';
import { estimateCost } from '../core/cost/index.js';
import { Diagnostics } from '../core/diagnostics.js';
import { detectDrift } from '../core/drift/index.js';
import { emitCdk } from '../core/emit/cdk/index.js';
import { emitSam } from '../core/emit/sam.js';
import { emitTerraform } from '../core/emit/terraform/index.js';
import { importToDrawio, updateDiagram } from '../core/import/index.js';
import { defaultCatalog } from '../core/kinds/index.js';
import { metricQueries } from '../core/live/index.js';
import { managedModel } from '../core/managed.js';
import type { Plan } from '../core/plan.js';
import { renderMermaid, renderSvg } from '../core/render/index.js';
import { review, templatesForReview } from '../core/review/index.js';
import { explainArchitecture, walkEvent, walkFailure } from '../core/simulate/index.js';
import { getAt } from '../core/util.js';
import { readYaml } from '../core/yaml/cfn.js';
import { drawio, MemoryProject, memoryProject } from '../testing.js';

/** Arrows and shapes that only show what a template has: seen by everything that looks, written by nothing. */
const catalog = defaultCatalog();
const config = normaliseConfig(undefined);
const imported = (template: string, settings?: unknown): MemoryProject => memoryProject({ 'app.drawio': importToDrawio(template, { catalog, file: 'template.yaml' }).drawio, 'template.yaml': template }, settings);
const reviewed = (project: MemoryProject, plan: Plan) => review({ model: plan.model, config, catalog, ...templatesForReview(plan, config, (p) => project.files[p]) });
const messages = (project: MemoryProject, plan: Plan, code: string) => reviewed(project, plan).filter((d) => d.code === code).map((d) => d.message);
const fn = (events: string, more = '') => `
  Work:
    Type: AWS::Serverless::Function
    Properties:
      CodeUri: src
      Handler: app.handler
      Runtime: nodejs24.x${more}
      Events:
${events}`;
const FILTERED = `Transform: AWS::Serverless-2016-10-31
Resources:
  Jobs: { Type: AWS::SQS::Queue }${fn(`        Read: { Type: SQS, Properties: { Queue: !GetAtt Jobs.Arn, FilterCriteria: { Filters: [{ Pattern: '{"body":{"a":["b"]}}' }] } } }`)}
`;
const route = (event: string, api = '{ Type: AWS::Serverless::HttpApi }') => `Transform: AWS::Serverless-2016-10-31
Resources:
  Http: ${api}${fn(`        X: { Type: HttpApi, Properties: { Path: /admin, Method: delete, ApiId: !Ref Http${event} } }`)}
`;

describe('a trigger that is only shown', () => {
  test('is reviewed, simulated, priced, drawn and explained', () => {
    const project = imported(FILTERED);
    const plan = project.generate();
    expect(plan.blocked).toBe(false);
    expect(plan.model.connections).toEqual([expect.objectContaining({ existing: '/Resources/Work/Properties/Events/Read', grants: [] })]);
    expect(plan.changeSet.summary).toMatchObject({ resources: 2, connections: 1 });
    expect(messages(project, plan, 'AVZ541')).toEqual([]);
    // A queue that is read by something needs somewhere for what keeps failing.
    expect(plan.changeSet.diagnostics.map((d) => d.code)).toContain('AVZ312');
    const [partial] = reviewed(project, plan).filter((d) => d.code === 'AVZ518');
    // The arrow is not where to change it.
    expect(partial.fix).toBeUndefined();
    expect(partial.hint).toMatch(/^The arrow stands for \/Resources\/Work\/Properties\/Events\/Read in the template, which aws-viz leaves as it is: change it there, or accept/);

    const walk = walkEvent(plan.model, catalog, { start: 'Jobs', event: { body: 'x' } });
    expect(walk.steps).toEqual([expect.objectContaining({ to: 'Work', outcome: 'delivered', assumed: true, reason: expect.stringContaining('such as a filter') })]);
    expect(walkFailure(plan.model, catalog, { break: 'Work' }).lines).toHaveLength(1);
    expect(renderMermaid(plan.model, { catalog })).toMatch(/Jobs.*-->.*Work/);
    expect(renderSvg(plan.model, { catalog })).toContain('Work');
    expect(explainArchitecture(plan.model, catalog)).toContain("The function 'Work' receives messages from the queue 'Jobs' in batches of up to 10. It stands for /Resources/Work/Properties/Events/Read in the template");
    const cost = estimateCost(plan.model, { catalog, config, usage: { Jobs: { requests: 1000 } } } as any);
    expect(JSON.stringify(cost)).toContain('Jobs');
  });

  test('is written by no target, and gives no variable, permission or name to anything', () => {
    const project = imported(FILTERED);
    const plan = project.generate();
    const { model } = plan;
    const without = managedModel(model);
    expect(without.connections).toEqual([]);
    const quiet = () => new Diagnostics();
    expect(emitSam(model, config, catalog, quiet()).template).toEqual(emitSam(without, config, catalog, quiet()).template);
    expect(emitCdk(model, config, catalog, quiet())).toEqual(emitCdk(without, config, catalog, quiet()));
    expect(emitTerraform(model, config, catalog, quiet())).toEqual(emitTerraform(without, config, catalog, quiet()));
    expect(getAt(readYaml(project.files['template.yaml']).value, ['Resources', 'Work', 'Properties', 'Events'])).toEqual(getAt(readYaml(FILTERED).value, ['Resources', 'Work', 'Properties', 'Events']));
    expect(Object.values(plan.lock.resources).map((r) => r.logicalId).sort()).toEqual(['Jobs', 'Work']);
    expect(project.generate().changeSet.files).toEqual([]);
  });

  test('a public route is reported, and a protected one is not', () => {
    const found = (template: string) => {
      const project = imported(template);
      return messages(project, project.generate(), 'AVZ503');
    };
    expect(found(route(''))).toEqual(["HTTP route 'DELETE /admin' has no authoriser, so anyone can call it."]);
    expect(found(route(', Auth: { Authorizer: AWS_IAM }'))).toEqual([]);
    const protectedApi = '{ Type: AWS::Serverless::HttpApi, Properties: { Auth: { DefaultAuthorizer: Users } } }';
    expect(found(route('', protectedApi))).toEqual([]);
    expect(found(route(', Auth: { Authorizer: NONE }', protectedApi))).toHaveLength(1);
  });

  test('a route that is defined somewhere else is not called open', () => {
    const project = imported(route(', Auth: { Authorizer: AWS_IAM }'), { target: 'cdk' });
    const plan = project.plan({ acceptDiagram: ['*'] });
    const found = review({ model: plan.model, config: { ...config, target: 'cdk' }, catalog, template: plan.template }).filter((d) => d.code === 'AVZ503');
    expect(found.map((d) => d.message)).toEqual([expect.stringMatching(/^Whether HTTP route 'DELETE \/admin' has an authoriser can't be seen/)]);
  });

  test('the dead-letter queue it has in the template counts', () => {
    const project = imported(`Transform: AWS::Serverless-2016-10-31
Resources:
  Bus: { Type: AWS::Events::EventBus, Properties: { Name: orders } }${fn(`        P: { Type: EventBridgeRule, Properties: { EventBusName: !Ref Bus, Pattern: { source: [{ prefix: a }] }, DeadLetterConfig: { Arn: 'arn:aws:sqs:eu-west-1:111122223333:x' } } }`)}
`);
    const plan = project.generate();
    expect(messages(project, plan, 'AVZ512')).toEqual([]);
    // Its pattern has no words in a label, which is not the same as matching nothing.
    expect(walkEvent(plan.model, catalog, { start: 'Bus', event: { source: 'abc' } }).steps[0]).toMatchObject({ outcome: 'delivered', assumed: true });
    expect(explainArchitecture(plan.model, catalog)).not.toContain('nothing matches');
    const ids = { Work: 'w', Bus: 'b', WorkP: 'the-rule' };
    expect(JSON.stringify(metricQueries(plan.model, catalog, ids, { minutes: 5 }))).toContain('the-rule');
  });

  test('a shape that is only shown keeps its arrows, and takes no name from others', () => {
    const template = `Transform: AWS::Serverless-2016-10-31
Resources:
  Chat: { Type: AWS::ApiGatewayV2::Api, Properties: { Name: c, ProtocolType: WEBSOCKET, RouteSelectionExpression: $request.body.kind } }
  Conn: { Type: AWS::Serverless::Function, Properties: { CodeUri: w, Handler: a.h, Runtime: nodejs24.x } }
  ConnRoute: { Type: AWS::ApiGatewayV2::Route, Properties: { ApiId: !Ref Chat, RouteKey: $connect, AuthorizationType: NONE, Target: !Join [/, [integrations, !Ref ConnInt]] } }
  ConnInt: { Type: AWS::ApiGatewayV2::Integration, Properties: { ApiId: !Ref Chat, IntegrationType: AWS_PROXY, IntegrationUri: !Sub 'arn:aws:apigateway:\${AWS::Region}:lambda:path/2015-03-31/functions/\${Conn.Arn}/invocations' } }
`;
    const project = imported(template);
    const plan = project.generate();
    expect(plan.model.resources.find((r) => r.logicalId === 'Chat')).toMatchObject({ existing: '/Resources/Chat', settings: { apiType: 'websocket' } });
    expect(plan.model.connections).toHaveLength(1);
    expect(plan.changeSet.diagnostics.map((d) => d.code)).not.toContain('AVZ111');
    expect(messages(project, plan, 'AVZ503')).toEqual(["WebSocket API 'Chat' has no authoriser on $connect, so anyone can connect."]);
    expect(messages(project, plan, 'AVZ541')).toEqual([]);
    expect(Object.values(plan.lock.resources).map((r) => r.logicalId)).toEqual(['Conn']);
    expect(getAt(readYaml(project.files['template.yaml']).value, ['Resources', 'Chat'])).toEqual(getAt(readYaml(template).value, ['Resources', 'Chat']));
    expect(project.generate().changeSet.files).toEqual([]);
    const updated = updateDiagram(project.files['app.drawio'], readYaml(project.files['template.yaml']).value, { catalog, file: 'app.drawio', lock: plan.lock });
    expect([updated.added, updated.unmatched, updated.addedArrows]).toEqual([[], [], []]);
  });

  test('an arrow drawn to a shape that is only shown still says that it gives nothing', () => {
    const project = memoryProject({
      'app.drawio': drawio({
        shapes: [{ id: 'f', type: 'function', label: 'Send' }, { id: 'a', type: 'endpoint', label: 'Chat', props: { logicalId: 'Chat', 'aws-viz.existing': '/Resources/Chat' } }],
        edges: [{ from: 'f', to: 'a' }],
      }),
      'template.yaml': 'Resources:\n  Chat: { Type: AWS::ApiGatewayV2::Api, Properties: { Name: c, ProtocolType: WEBSOCKET } }\n',
    });
    const plan = project.plan();
    expect(plan.model.connections).toEqual([]);
    expect(plan.changeSet.diagnostics.filter((d) => d.code === 'AVZ111').map((d) => d.message)).toEqual([expect.stringContaining("'Chat' is only shown, not managed")]);
  });
});

test('AVZ605 and AVZ606 are never said about the same arrow', () => {
  const codes = (plan: Plan) => plan.changeSet.diagnostics.map((d) => d.code).filter((c) => c === 'AVZ605' || c === 'AVZ606');
  const project = imported(FILTERED);
  expect(codes(project.plan())).toEqual(['AVZ605']);
  expect(codes(imported(FILTERED, { target: 'cdk' }).plan({ acceptDiagram: ['*'] }))).toEqual(['AVZ606']);
  project.generate();
  project.files['template.yaml'] = project.files['template.yaml'].replace(/\n {6}Events:\n.*/, '');
  expect(codes(project.plan())).toEqual(['AVZ606']);
});

describe('resources that aws-viz could not write as they are', () => {
  test('are shown, and do not stop generate', () => {
    const template = `Transform: AWS::Serverless-2016-10-31
Resources:
  Db: { Type: AWS::RDS::DBCluster, Properties: { Engine: aurora-mysql, MasterUsername: root, ManageMasterUserPassword: true } }
  Gql: { Type: AWS::AppSync::GraphQLApi, Properties: { Name: g, AuthenticationType: AWS_IAM } }
  Schema: { Type: AWS::AppSync::GraphQLSchema, Properties: { ApiId: !GetAtt Gql.ApiId, Definition: 'type Query { a: String }' } }
  Net: { Type: AWS::EC2::VPC, Properties: { CidrBlock: 10.9.0.0/16 } }
`;
    const { result } = importToDrawio(template, { catalog, file: 'template.yaml' });
    expect(result.notes.filter((n) => n.code === 'AVZ605').map((n) => n.message)).toEqual([
      expect.stringContaining("Database 'Db' is not inside a VPC"),
      expect.stringContaining('It would add GqlSchema to the template'),
      expect.stringContaining('It would add NetPrivateRouteTable'),
    ]);
    const project = imported(template);
    const plan = project.generate();
    expect(plan.blocked).toBe(false);
    expect(getAt(readYaml(project.files['template.yaml']).value, ['Resources'])).toEqual(getAt(readYaml(template).value, ['Resources']));
    const drift = detectDrift({ plan: project.plan(), catalog, templateText: project.files['template.yaml'], diagram: 'app.drawio' });
    expect(drift.differences.map((d) => d.logicalId)).toEqual(['Schema']);
  });
});
