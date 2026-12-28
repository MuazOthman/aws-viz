import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { drawio, memoryProject, TestPage } from '../testing.js';
import { readYaml } from '../core/yaml/cfn.js';

const VPC = 'shape=mxgraph.aws4.group;grIcon=mxgraph.aws4.group_vpc;';
const DB = 'shape=mxgraph.aws4.resourceIcon;resIcon=mxgraph.aws4.aurora;';
const page = (vpcProps: Record<string, string> = {}, extra: Partial<TestPage> = {}): TestPage => ({
  shapes: [
    { id: 'vpc', type: VPC, label: 'App Network', x: 0, y: 0, width: 600, height: 300, props: vpcProps },
    { id: 'f', type: 'function', label: 'Save Order', parent: 'vpc', x: 40, y: 40 },
    { id: 'db', type: DB, label: 'Orders Db', parent: 'vpc', x: 300, y: 40 },
    { id: 'q', type: 'queue', label: 'Jobs', x: 700, y: 40 },
    { id: 't', type: 'table', label: 'Audit', x: 700, y: 200 },
    { id: 'out', type: 'function', label: 'Outside', x: 700, y: 400 },
    ...(extra.shapes ?? []),
  ],
  edges: [{ id: 'e1', from: 'f', to: 'db' }, { id: 'e2', from: 'f', to: 'q' }, { id: 'e3', from: 'f', to: 't', label: 'write' }, ...(extra.edges ?? [])],
});
const build = (p: TestPage) => {
  const project = memoryProject({ 'app.drawio': drawio(p) });
  const plan = project.generate();
  return { project, plan, resources: () => (readYaml(project.files['template.yaml']).value as any).Resources };
};

function cfnLint(text: string): string[] {
  const probe = spawnSync('cfn-lint', ['--version']);
  if (probe.error) return [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-lint-'));
  try {
    fs.writeFileSync(path.join(dir, 'template.yaml'), text);
    const r = spawnSync('cfn-lint', ['--format', 'parseable', path.join(dir, 'template.yaml')], { encoding: 'utf-8' });
    return r.stdout.split('\n').filter((l) => /:E\d{4}:/.test(l));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('VPC networking (E-07, E-08) and Aurora (E-18)', () => {
  test('functions inside a VPC are attached to it; ones outside are not', () => {
    const { plan, resources } = build(page());
    expect(plan.blocked).toBe(false);
    const r = resources();
    expect(r.SaveOrder.Properties.VpcConfig).toEqual({ SecurityGroupIds: [{ Ref: 'SaveOrderSecurityGroup' }], SubnetIds: [{ Ref: 'AppNetworkPrivateSubnet1' }, { Ref: 'AppNetworkPrivateSubnet2' }] });
    expect(r.Outside.Properties.VpcConfig).toBeUndefined();
    expect(r.AppNetwork.Type).toBe('AWS::EC2::VPC');
    expect(plan.model.containers.map((c) => c.kind)).toEqual(['aws.vpc']);
  });

  test('without a NAT gateway, each service a function calls gets an endpoint', () => {
    const r = build(page()).resources();
    expect(r.AppNetworkDynamoDBEndpoint.Properties.VpcEndpointType).toBe('Gateway');
    expect(r.AppNetworkSqsEndpoint.Properties.VpcEndpointType).toBe('Interface');
    expect(r.AppNetworkSecretsmanagerEndpoint).toBeDefined();
    expect(r.AppNetworkNatGateway).toBeUndefined();
    expect(r.AppNetworkSnsEndpoint).toBeUndefined();
  });

  test('nat=true adds a NAT gateway instead of interface endpoints', () => {
    const r = build(page({ nat: 'true' })).resources();
    expect(r.AppNetworkNatGateway.Type).toBe('AWS::EC2::NatGateway');
    expect(r.AppNetworkSqsEndpoint).toBeUndefined();
    expect(r.AppNetworkDynamoDBEndpoint).toBeDefined();
  });

  test('an existing VPC is used, not created', () => {
    const r = build(page({ external: 'vpc-0123', subnets: 'subnet-a, subnet-b' })).resources();
    expect(r.AppNetwork).toBeUndefined();
    expect(r.SaveOrder.Properties.VpcConfig.SubnetIds).toEqual(['subnet-a', 'subnet-b']);
    expect(r.SaveOrderSecurityGroup.Properties.VpcId).toBe('vpc-0123');
  });

  test('a database is reachable only from the functions that point at it, with a managed secret', () => {
    const r = build(page()).resources();
    expect(r.OrdersDb).toMatchObject({ Type: 'AWS::RDS::DBCluster', DeletionPolicy: 'Snapshot', Properties: { ManageMasterUserPassword: true, StorageEncrypted: true } });
    expect(JSON.stringify(r.OrdersDb)).not.toMatch(/"MasterUserPassword"/);
    expect(r.OrdersDbSecurityGroup.Properties.SecurityGroupIngress).toEqual([{ IpProtocol: 'tcp', FromPort: 5432, ToPort: 5432, SourceSecurityGroupId: { Ref: 'SaveOrderSecurityGroup' } }]);
    expect(r.OrdersDbInstance.Properties.PubliclyAccessible).toBe(false);
    const statements = r.SaveOrder.Properties.Policies.flatMap((p: any) => p.Statement);
    expect(statements).toContainEqual({ Effect: 'Allow', Action: ['secretsmanager:GetSecretValue'], Resource: [{ 'Fn::GetAtt': ['OrdersDb', 'MasterUserSecret.SecretArn'] }] });
    expect(r.SaveOrder.Properties.Environment.Variables.OrdersDbHost).toEqual({ 'Fn::GetAtt': ['OrdersDb', 'Endpoint.Address'] });
  });

  test('a database outside a VPC, or a caller outside its VPC, is an error', () => {
    const outside = build({ shapes: [{ id: 'db', type: DB, label: 'Orders Db' }] });
    expect(outside.plan.changeSet.diagnostics.map((d) => d.code)).toContain('AVZ215');
    const wrongCaller = build(page({}, { edges: [{ id: 'e9', from: 'out', to: 'db' }] }));
    expect(wrongCaller.plan.changeSet.diagnostics.find((d) => d.code === 'AVZ215')?.message).toContain('not in the same VPC');
  });

  test('removing a database needs confirmation', () => {
    const { project } = build(page());
    project.files['app.drawio'] = drawio({ ...page(), shapes: page().shapes.filter((s) => s.id !== 'db'), edges: page().edges!.filter((e) => e.to !== 'db') });
    expect(project.plan().changeSet.diagnostics.map((d) => d.code)).toContain('AVZ403');
  });

  test('a shape drawn over a VPC without being inside it is reported with a fix', () => {
    const { plan } = build({ shapes: [{ id: 'vpc', type: VPC, label: 'Net', x: 0, y: 0, width: 400, height: 300 }, { id: 'f', type: 'function', label: 'Loose', x: 50, y: 50 }] });
    const d = plan.changeSet.diagnostics.find((x) => x.code === 'AVZ206')!;
    expect(d.fix?.edits[0]).toMatchObject({ op: 'setParent', value: 'vpc' });
  });

  test('group boxes pass tags to what is inside', () => {
    const { resources } = build({
      shapes: [{ id: 'g', type: 'box', label: 'Payments', props: { 'aws-viz.kind': 'group', 'tags.team': 'payments' }, width: 300, height: 300 }, { id: 'q', type: 'queue', label: 'Jobs', parent: 'g' }, { id: 't', type: 'queue', label: 'Other' }],
    });
    expect(resources().Jobs.Properties.Tags).toEqual([{ Key: 'team', Value: 'payments' }]);
    expect(resources().Other.Properties).toBeUndefined();
  });

  test.each([['endpoints', {}], ['nat', { nat: 'true' }]])('the template with %s passes cfn-lint', (_name, props) => {
    const { project } = build(page(props as Record<string, string>));
    expect(cfnLint(project.files['template.yaml'])).toEqual([]);
  });
});
