import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { drawio, memoryProject, TestEdge, TestPage, TestShape } from '../testing.js';
import { defaultCatalog } from '../core/kinds/index.js';
import type { Plan } from '../core/plan.js';
import { readYaml } from '../core/yaml/cfn.js';

// ---- helpers -------------------------------------------------------------------------------
const icon = (name: string) => `shape=mxgraph.aws4.resourceIcon;resIcon=mxgraph.aws4.${name};`;
const VPC = 'shape=mxgraph.aws4.group;grIcon=mxgraph.aws4.group_vpc;';
const SERVICE = icon('fargate');
const BALANCER = icon('elastic_load_balancing');
const DATABASE = icon('aurora');
const SECRET = icon('secrets_manager');
const IMAGE = '111122223333.dkr.ecr.eu-west-1.amazonaws.com/orders:1.0.0';
const sampleText = () => fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'Sample Files', 'services', 'ecs-fargate.drawio'), 'utf8');

/** A VPC 'Net' holding a service 'Api', plus whatever the test adds. */
function page(options: { shapes?: TestShape[]; edges?: TestEdge[]; vpc?: Record<string, string>; api?: Record<string, string> | false } = {}): TestPage {
  return {
    shapes: [
      { id: 'vpc', type: VPC, label: 'Net', x: 0, y: 0, width: 600, height: 500, props: options.vpc ?? {} },
      ...(options.api === false ? [] : [{ id: 'api', type: SERVICE, label: 'Api', parent: 'vpc', x: 300, y: 40, props: { image: IMAGE, ...options.api } }]),
      ...(options.shapes ?? []),
    ],
    edges: options.edges ?? [],
  };
}
const balancer = (props: Record<string, string> = {}): TestShape => ({ id: 'lb', type: BALANCER, label: 'Front', parent: 'vpc', x: 40, y: 40, props });
const projectOf = (p: TestPage) => memoryProject({ 'app.drawio': drawio(p) });
const planOf = (p: TestPage) => projectOf(p).plan();
const resources = (p: Plan) => p.template['Resources'] as Record<string, any>;
const codes = (p: Plan, severity?: string) => p.changeSet.diagnostics.filter((d) => severity === undefined || d.severity === severity).map((d) => d.code);
const named = (p: Plan, prefix: string) => Object.keys(resources(p)).filter((k) => k.startsWith(prefix)).sort();
const ofType = (p: Plan, type: string) => Object.keys(resources(p)).filter((k) => resources(p)[k].Type === type).sort();
/** The statements of the service's task role: what the code in the container may do. */
const taskStatements = (p: Plan, service = 'Api') => (resources(p)[`${service}TaskRole`].Properties.Policies?.[0].PolicyDocument.Statement ?? []) as Array<{ Action: string[]; Resource: unknown[]; Condition?: unknown }>;
const taskActions = (p: Plan, service = 'Api') => taskStatements(p, service).flatMap((s) => s.Action).sort();
const container = (p: Plan, service = 'Api') => resources(p)[`${service}TaskDefinition`].Properties.ContainerDefinitions[0];
const variables = (p: Plan, service = 'Api') => Object.fromEntries(container(p, service).Environment.map((e: { Name: string; Value: unknown }) => [e.Name, e.Value]));

const hasCfnLint = spawnSync('cfn-lint', ['--version'], { encoding: 'utf8' }).status === 0;
/** Lines of cfn-lint output that are errors. */
function lintErrors(text: string): string[] {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avz-ecs-'));
  try {
    fs.writeFileSync(path.join(dir, 'template.yaml'), text);
    const r = spawnSync('cfn-lint', ['--format', 'parseable', 'template.yaml'], { cwd: dir, encoding: 'utf8' });
    return `${r.stdout}${r.stderr}`.split('\n').filter((line) => /:E\d{4}:/.test(line) || /^E\d{4}\b/.test(line));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const lintTest = hasCfnLint ? test : test.skip;

/** A resource that depends on itself through references or DependsOn, or undefined. */
function findCycle(all: Record<string, any>): string[] | undefined {
  const names = new Set(Object.keys(all));
  const collect = (node: unknown, out: Set<string>): void => {
    if (Array.isArray(node)) return node.forEach((x) => collect(x, out));
    if (!node || typeof node !== 'object') return;
    for (const [k, v] of Object.entries(node)) {
      if (k === 'Ref' && typeof v === 'string') out.add(v);
      else if (k === 'Fn::GetAtt') out.add(Array.isArray(v) ? v[0] : String(v).split('.')[0]);
      else if (k === 'Fn::Sub') for (const m of String(Array.isArray(v) ? v[0] : v).matchAll(/\$\{([A-Za-z0-9]+)(\.[^}]*)?\}/g)) out.add(m[1]);
      else if (k === 'DependsOn') ([] as string[]).concat(v as string[]).forEach((x) => out.add(x));
      else collect(v, out);
    }
  };
  const deps = new Map<string, string[]>();
  for (const [name, body] of Object.entries(all)) {
    const out = new Set<string>();
    collect(body, out);
    deps.set(name, [...out].filter((x) => names.has(x) && x !== name));
  }
  const state = new Map<string, number>();
  const visit = (n: string, trail: string[]): string[] | undefined => {
    if (state.get(n) === 1) return [...trail.slice(trail.indexOf(n)), n];
    if (state.get(n) === 2) return undefined;
    state.set(n, 1);
    for (const d of deps.get(n) ?? []) {
      const found = visit(d, [...trail, n]);
      if (found) return found;
    }
    state.set(n, 2);
    return undefined;
  };
  for (const n of names) {
    const found = visit(n, []);
    if (found) return found;
  }
  return undefined;
}
/** Every name a template refers to that is neither a resource, a parameter nor a pseudo parameter. */
function danglingReferences(template: Record<string, any>): string[] {
  const known = new Set([...Object.keys(template['Resources']), ...Object.keys(template['Parameters'] ?? {})]);
  const missing = new Set<string>();
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== 'object') return;
    for (const [k, v] of Object.entries(node)) {
      const used: string[] = [];
      if (k === 'Ref' && typeof v === 'string') used.push(v);
      else if (k === 'Fn::GetAtt' && Array.isArray(v)) used.push(v[0]);
      else if (k === 'Fn::Sub' && typeof v === 'string') for (const m of v.matchAll(/\$\{([A-Za-z0-9:]+)(\.[^}]*)?\}/g)) used.push(m[1]);
      else if (k === 'DependsOn') used.push(...([] as string[]).concat(v as string[]));
      else walk(v);
      for (const u of used) if (!u.startsWith('AWS::') && !known.has(u)) missing.add(u);
    }
  };
  walk(template);
  return [...missing].sort();
}

// ---- the sample ----------------------------------------------------------------------------
describe('sample ecs-fargate.drawio', () => {
  const project = memoryProject({ 'app.drawio': sampleText() });
  const first = project.generate();

  test('generates without errors and uses every shape and arrow', () => {
    expect(codes(first, 'error')).toEqual([]);
    expect(first.blocked).toBe(false);
    expect(first.model.unused).toEqual([]);
    expect(first.model.resources.map((r) => r.kind).sort()).toEqual(['aws.dynamodb.table', 'aws.ecs.service', 'aws.ecs.service', 'aws.elb.loadbalancer', 'aws.sqs.queue', 'client']);
    expect(first.model.connections).toHaveLength(6);
  });

  test('grants no wildcard actions, and refers only to things that exist, without a cycle', () => {
    expect(first.model.connections.flatMap((c) => c.grants.flatMap((g) => g.actions)).filter((a) => a.includes('*'))).toEqual([]);
    expect(danglingReferences(first.template)).toEqual([]);
    expect(findCycle(resources(first))).toBeUndefined();
  });

  test('a second generate changes nothing', () => {
    const second = project.plan();
    expect(second.changeSet.files).toEqual([]);
    expect(second.changeSet.resources).toEqual([]);
    expect(second.writes).toEqual({});
  });

  lintTest('the template passes cfn-lint with no errors', () => {
    expect(lintErrors(project.files['template.yaml'])).toEqual([]);
  }, 120000);

  test('every arrow except the documentation one changes the template', () => {
    for (const c of first.model.connections.filter((x) => x.intent !== 'document')) {
      const text = sampleText().replace(new RegExp(`<(mxCell|object) id="${c.shapes[0].cellId}".*?</\\1>`), '');
      expect(text).not.toEqual(sampleText());
      const without = memoryProject({ 'app.drawio': text }).plan();
      expect(JSON.stringify(without.template)).not.toEqual(JSON.stringify(first.template));
    }
  });
});

// ---- a service ------------------------------------------------------------------------------
describe('ECS service on Fargate (E-19)', () => {
  test('a service creates exactly its task definition, two roles, log group, security group and the shared cluster', () => {
    const p = planOf(page());
    expect(codes(p, 'error')).toEqual([]);
    expect(named(p, 'Api')).toEqual(['Api', 'ApiExecutionRole', 'ApiLogGroup', 'ApiSecurityGroup', 'ApiTaskDefinition', 'ApiTaskRole']);
    expect(ofType(p, 'AWS::ECS::Cluster')).toEqual(['NetCluster']);
    const r = resources(p);
    expect(r.ApiTaskDefinition.Properties).toMatchObject({
      RequiresCompatibilities: ['FARGATE'],
      NetworkMode: 'awsvpc',
      Cpu: '256',
      Memory: '512',
      RuntimePlatform: { CpuArchitecture: 'X86_64', OperatingSystemFamily: 'LINUX' },
      ExecutionRoleArn: { 'Fn::GetAtt': ['ApiExecutionRole', 'Arn'] },
      TaskRoleArn: { 'Fn::GetAtt': ['ApiTaskRole', 'Arn'] },
    });
    expect(container(p)).toMatchObject({
      Name: 'app',
      Image: IMAGE,
      Essential: true,
      LogConfiguration: { LogDriver: 'awslogs', Options: { 'awslogs-group': { Ref: 'ApiLogGroup' }, 'awslogs-region': { Ref: 'AWS::Region' }, 'awslogs-stream-prefix': 'app' } },
    });
    expect(r.ApiLogGroup).toMatchObject({ Type: 'AWS::Logs::LogGroup', Properties: { RetentionInDays: 30 } });
    expect(r.Api.Properties).toEqual({
      Cluster: { Ref: 'NetCluster' },
      TaskDefinition: { Ref: 'ApiTaskDefinition' },
      LaunchType: 'FARGATE',
      DesiredCount: 1,
      DeploymentConfiguration: { DeploymentCircuitBreaker: { Enable: true, Rollback: true }, MinimumHealthyPercent: 100, MaximumPercent: 200 },
      NetworkConfiguration: { AwsvpcConfiguration: { AssignPublicIp: 'DISABLED', Subnets: [{ Ref: 'NetPrivateSubnet1' }, { Ref: 'NetPrivateSubnet2' }], SecurityGroups: [{ Ref: 'ApiSecurityGroup' }] } },
    });
  });

  test('the execution role can only start the task; the task role has nothing until an arrow grants it', () => {
    const r = resources(planOf(page()));
    expect(r.ApiExecutionRole.Properties.ManagedPolicyArns).toEqual([{ 'Fn::Sub': 'arn:${AWS::Partition}:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy' }]);
    expect(r.ApiExecutionRole.Properties.Policies).toBeUndefined();
    expect(r.ApiExecutionRole.Properties.AssumeRolePolicyDocument.Statement[0].Principal).toEqual({ Service: 'ecs-tasks.amazonaws.com' });
    expect(r.ApiTaskRole.Properties.AssumeRolePolicyDocument.Statement[0].Principal).toEqual({ Service: 'ecs-tasks.amazonaws.com' });
    expect(r.ApiTaskRole.Properties.Policies).toBeUndefined();
    expect(r.ApiTaskRole.Properties.ManagedPolicyArns).toBeUndefined();
  });

  test('settings reach the task definition and the service', () => {
    const p = planOf(page({ api: { cpu: '1024', memory: '4096', count: '3', architecture: 'arm64', port: '3000', 'env.LOG_LEVEL': 'debug', logRetention: '90', 'tags.team': 'shop' } }));
    expect(codes(p, 'error')).toEqual([]);
    const r = resources(p);
    expect(r.ApiTaskDefinition.Properties).toMatchObject({ Cpu: '1024', Memory: '4096', RuntimePlatform: { CpuArchitecture: 'ARM64' } });
    expect(container(p).PortMappings).toEqual([{ ContainerPort: 3000, Protocol: 'tcp' }]);
    expect(variables(p)).toEqual({ EnvironmentName: { Ref: 'EnvironmentName' }, LOG_LEVEL: 'debug' });
    expect(r.Api.Properties.DesiredCount).toBe(3);
    expect(r.Api.Properties.Tags).toEqual([{ Key: 'team', Value: 'shop' }]);
    expect(r.ApiLogGroup.Properties.RetentionInDays).toBe(90);
  });

  test('memory defaults to the smallest size Fargate offers for the CPU', () => {
    expect(resources(planOf(page({ api: { cpu: '2048' } }))).ApiTaskDefinition.Properties.Memory).toBe('4096');
  });

  test('two services in one VPC share one cluster', () => {
    const p = planOf(page({ shapes: [{ id: 'w', type: SERVICE, label: 'Worker', parent: 'vpc', props: { image: IMAGE } }] }));
    expect(ofType(p, 'AWS::ECS::Cluster')).toEqual(['NetCluster']);
    expect(resources(p).Worker.Properties.Cluster).toEqual({ Ref: 'NetCluster' });
    expect(resources(p).NetCluster.Properties).toBeUndefined();
  });

  test('nothing can reach a service that no load balancer points at', () => {
    const p = planOf(page({ shapes: [{ id: 't', type: 'table', label: 'Orders' }], edges: [{ from: 'api', to: 't' }] }));
    expect(resources(p).ApiSecurityGroup.Properties).toEqual({ GroupDescription: 'Access for Api', VpcId: { Ref: 'Net' } });
    expect(ofType(p, 'AWS::EC2::SecurityGroupIngress')).toEqual([]);
    expect(container(p).PortMappings).toBeUndefined();
    expect(resources(p).Api.Properties.LoadBalancers).toBeUndefined();
  });

  describe('errors', () => {
    test('a service outside a VPC is an error, and creates nothing', () => {
      const p = planOf({ shapes: [{ id: 'api', type: SERVICE, label: 'Api', props: { image: IMAGE } }] });
      expect(p.blocked).toBe(true);
      expect(p.changeSet.diagnostics.find((d) => d.code === 'AVZ215')).toMatchObject({ severity: 'error', message: "Service 'Api' is not inside a VPC." });
      expect(named(p, 'Api')).toEqual([]);
    });

    test('a load balancer outside a VPC is an error', () => {
      const p = planOf({ shapes: [{ id: 'vpc', type: VPC, label: 'Net', width: 400, height: 300 }, { id: 'api', type: SERVICE, label: 'Api', parent: 'vpc', props: { image: IMAGE } }, { id: 'lb', type: BALANCER, label: 'Front', x: 900, y: 900 }], edges: [{ from: 'lb', to: 'api' }] });
      expect(p.blocked).toBe(true);
      expect(p.changeSet.diagnostics.filter((d) => d.code === 'AVZ215').map((d) => d.message)).toEqual(["Load balancer 'Front' is not inside a VPC."]);
    });

    test('a service without an image is an error', () => {
      const p = planOf({ shapes: [{ id: 'vpc', type: VPC, label: 'Net', width: 400, height: 300 }, { id: 'api', type: SERVICE, label: 'Api', parent: 'vpc' }] });
      expect(p.blocked).toBe(true);
      expect(p.changeSet.diagnostics.find((d) => d.code === 'AVZ203')).toMatchObject({ severity: 'error', message: "Service 'Api' has no image." });
    });

    test('a size Fargate does not offer is an error', () => {
      expect(planOf(page({ api: { cpu: '300' } })).changeSet.diagnostics.find((d) => d.code === 'AVZ203')?.message).toContain('cpu=300');
      expect(planOf(page({ api: { cpu: '256', memory: '4096' } })).changeSet.diagnostics.find((d) => d.code === 'AVZ203')?.message).toBe("memory=4096 on 'Api' is not offered with cpu=256.");
      expect(codes(planOf(page({ api: { cpu: '8192', memory: '20480' } })), 'error')).toEqual([]);
      expect(codes(planOf(page({ api: { logRetention: '31' } })), 'error')).toEqual(['AVZ203']);
    });

    test('a load balancer with nothing behind it, or in another VPC than its service, is an error', () => {
      expect(codes(planOf(page({ shapes: [balancer()] })), 'error')).toEqual(['AVZ350']);
      const other = planOf(page({ shapes: [{ id: 'vpc2', type: VPC, label: 'Other', x: 700, y: 0, width: 300, height: 300 }, { id: 'lb', type: BALANCER, label: 'Front', parent: 'vpc2' }], edges: [{ from: 'lb', to: 'api' }] }));
      expect(other.changeSet.diagnostics.find((d) => d.code === 'AVZ215')?.message).toBe("'Front' sends requests to 'Api' but is not in the same VPC.");
    });
  });
});

// ---- load balancer --------------------------------------------------------------------------
describe('Load balancer → service', () => {
  const p = planOf(page({ shapes: [balancer(), { id: 'c', type: 'client', label: 'Users', x: 900, y: 40 }], edges: [{ id: 'e0', from: 'c', to: 'lb' }, { id: 'e1', from: 'lb', to: 'api' }], api: { healthCheckPath: '/health' } }));
  const r = resources(p);

  test('the arrow from a client is accepted and creates nothing', () => {
    expect(codes(p, 'error')).toEqual([]);
    expect(p.model.unused).toEqual([]);
    expect(p.model.connections.find((c) => c.id.includes('e0') || c.shapes[0].cellId === 'e0')?.intent).toBe('document');
  });

  test('creates exactly the load balancer, its security group, one listener, one target group and one ingress rule', () => {
    expect(named(p, 'Front')).toEqual(['Front', 'FrontHttpListener', 'FrontSecurityGroup', 'FrontToApiIngress', 'FrontToApiTargetGroup']);
    expect(r.Front.Properties).toMatchObject({ Type: 'application', Scheme: 'internet-facing', Subnets: [{ Ref: 'NetPublicSubnet' }, { Ref: 'NetPublicSubnet2' }], SecurityGroups: [{ Ref: 'FrontSecurityGroup' }] });
    expect(r.FrontToApiTargetGroup.Properties).toMatchObject({ TargetType: 'ip', Protocol: 'HTTP', Port: 8080, VpcId: { Ref: 'Net' }, HealthCheckPath: '/health' });
    expect(r.FrontHttpListener.Properties).toEqual({ LoadBalancerArn: { Ref: 'Front' }, Port: 80, Protocol: 'HTTP', DefaultActions: [{ Type: 'forward', TargetGroupArn: { Ref: 'FrontToApiTargetGroup' } }] });
    expect(p.template['Outputs']).toMatchObject({ FrontUrl: { Value: { 'Fn::Sub': 'http://${Front.DNSName}' } } });
  });

  test('the load balancer is open to the internet on port 80 only; the service only to the load balancer, on its port', () => {
    expect(r.FrontSecurityGroup.Properties.SecurityGroupIngress).toEqual([{ IpProtocol: 'tcp', FromPort: 80, ToPort: 80, CidrIp: '0.0.0.0/0' }]);
    expect(r.ApiSecurityGroup.Properties.SecurityGroupIngress).toBeUndefined();
    expect(ofType(p, 'AWS::EC2::SecurityGroupIngress')).toEqual(['FrontToApiIngress']);
    expect(r.FrontToApiIngress.Properties).toEqual({ Description: 'From Front', GroupId: { Ref: 'ApiSecurityGroup' }, IpProtocol: 'tcp', FromPort: 8080, ToPort: 8080, SourceSecurityGroupId: { Ref: 'FrontSecurityGroup' } });
    expect(findCycle(r)).toBeUndefined();
  });

  test('the service registers its tasks, and waits for the listener', () => {
    expect(r.Api.Properties.LoadBalancers).toEqual([{ ContainerName: 'app', ContainerPort: 8080, TargetGroupArn: { Ref: 'FrontToApiTargetGroup' } }]);
    expect(r.Api.Properties.HealthCheckGracePeriodSeconds).toBe(60);
    expect(r.Api.DependsOn).toContain('FrontHttpListener');
    expect(container(p).PortMappings).toEqual([{ ContainerPort: 8080, Protocol: 'tcp' }]);
  });

  test('a public load balancer gets two public subnets in two zones and an internet gateway, without a NAT gateway', () => {
    expect(r.NetInternetGateway.Type).toBe('AWS::EC2::InternetGateway');
    expect(r.NetPublicSubnet.Properties.AvailabilityZone).toEqual({ 'Fn::Select': [0, { 'Fn::GetAZs': '' }] });
    expect(r.NetPublicSubnet2.Properties.AvailabilityZone).toEqual({ 'Fn::Select': [1, { 'Fn::GetAZs': '' }] });
    expect(r.NetPublicSubnet.Properties.CidrBlock).not.toEqual(r.NetPublicSubnet2.Properties.CidrBlock);
    expect(r.NetPublicSubnet2Association.Properties.RouteTableId).toEqual({ Ref: 'NetPublicRouteTable' });
    expect(r.NetNatGateway).toBeUndefined();
    expect(r.Front.DependsOn).toContain('NetPublicRoute');
  });

  test('without a certificate there is a warning; with one, HTTPS and a redirect', () => {
    expect(p.changeSet.diagnostics.find((d) => d.code === 'AVZ360')).toMatchObject({ severity: 'warning' });
    const arn = 'arn:aws:acm:eu-west-1:111122223333:certificate/1a2b3c4d-0000-1111-2222-333344445555';
    const secure = planOf(page({ shapes: [balancer({ certificate: arn })], edges: [{ from: 'lb', to: 'api' }] }));
    const s = resources(secure);
    expect(codes(secure)).not.toContain('AVZ360');
    expect(codes(secure, 'error')).toEqual([]);
    expect(s.FrontHttpsListener.Properties).toMatchObject({ Port: 443, Protocol: 'HTTPS', Certificates: [{ CertificateArn: arn }], DefaultActions: [{ Type: 'forward', TargetGroupArn: { Ref: 'FrontToApiTargetGroup' } }] });
    expect(s.FrontHttpListener.Properties.DefaultActions).toEqual([{ Type: 'redirect', RedirectConfig: { Protocol: 'HTTPS', Port: '443', StatusCode: 'HTTP_301' } }]);
    expect(s.FrontSecurityGroup.Properties.SecurityGroupIngress.map((x: any) => x.FromPort)).toEqual([80, 443]);
    expect(s.Api.DependsOn).toContain('FrontHttpsListener');
    expect(secure.template['Outputs']).toMatchObject({ FrontUrl: { Value: { 'Fn::Sub': 'https://${Front.DNSName}' } } });
  });

  test('public=false keeps the load balancer inside the VPC', () => {
    const internal = planOf(page({ shapes: [balancer({ public: 'false' })], edges: [{ from: 'lb', to: 'api' }] }));
    const s = resources(internal);
    expect(codes(internal, 'error')).toEqual([]);
    expect(s.Front.Properties).toMatchObject({ Scheme: 'internal', Subnets: [{ Ref: 'NetPrivateSubnet1' }, { Ref: 'NetPrivateSubnet2' }] });
    expect(s.FrontSecurityGroup.Properties.SecurityGroupIngress).toEqual([{ IpProtocol: 'tcp', FromPort: 80, ToPort: 80, CidrIp: { 'Fn::GetAtt': ['Net', 'CidrBlock'] } }]);
    expect(s.NetInternetGateway).toBeUndefined();
    expect(s.NetPublicSubnet).toBeUndefined();
    expect(s.Front.DependsOn).toBeUndefined();
  });

  test('paths send requests to different services; the arrow without a path receives the rest', () => {
    const multi = planOf(page({
      shapes: [balancer(), { id: 'adm', type: SERVICE, label: 'Admin', parent: 'vpc', props: { image: IMAGE, port: '9000' } }],
      edges: [{ id: 'e1', from: 'lb', to: 'api' }, { id: 'e2', from: 'lb', to: 'adm', label: 'path=/admin/*' }],
    }));
    const s = resources(multi);
    expect(codes(multi, 'error')).toEqual([]);
    expect(s.FrontHttpListener.Properties.DefaultActions).toEqual([{ Type: 'forward', TargetGroupArn: { Ref: 'FrontToApiTargetGroup' } }]);
    expect(s.FrontToAdminListenerRule.Properties).toMatchObject({ ListenerArn: { Ref: 'FrontHttpListener' }, Conditions: [{ Field: 'path-pattern', PathPatternConfig: { Values: ['/admin/*'] } }], Actions: [{ Type: 'forward', TargetGroupArn: { Ref: 'FrontToAdminTargetGroup' } }] });
    expect(s.FrontToAdminListenerRule.Properties.Priority).toBeGreaterThan(0);
    expect(s.FrontToAdminListenerRule.Properties.Priority).toBeLessThanOrEqual(50000);
    expect(s.Admin.DependsOn).toContain('FrontToAdminListenerRule');
    expect(s.FrontToAdminIngress.Properties).toMatchObject({ GroupId: { Ref: 'AdminSecurityGroup' }, FromPort: 9000, ToPort: 9000, SourceSecurityGroupId: { Ref: 'FrontSecurityGroup' } });
    const two = planOf(page({ shapes: [balancer(), { id: 'adm', type: SERVICE, label: 'Admin', parent: 'vpc', props: { image: IMAGE } }], edges: [{ id: 'e1', from: 'lb', to: 'api' }, { id: 'e2', from: 'lb', to: 'adm' }] }));
    expect(codes(two, 'error')).toEqual(['AVZ350']);
  });

  test('an existing VPC needs its public subnets named', () => {
    const missing = planOf(page({ vpc: { external: 'vpc-0123', subnets: 'subnet-a,subnet-b' }, shapes: [balancer()], edges: [{ from: 'lb', to: 'api' }] }));
    expect(codes(missing, 'error')).toEqual(['AVZ203']);
    const given = planOf(page({ vpc: { external: 'vpc-0123', subnets: 'subnet-a,subnet-b', publicSubnets: 'subnet-c, subnet-d' }, shapes: [balancer()], edges: [{ from: 'lb', to: 'api' }] }));
    const s = resources(given);
    expect(codes(given, 'error')).toEqual([]);
    expect(s.Front.Properties.Subnets).toEqual(['subnet-c', 'subnet-d']);
    expect(s.Front.DependsOn).toBeUndefined();
    expect(s.Api.Properties.NetworkConfiguration.AwsvpcConfiguration.Subnets).toEqual(['subnet-a', 'subnet-b']);
    expect(s.Api.DependsOn).toEqual(['FrontHttpListener']);
    expect(s.FrontToApiTargetGroup.Properties.VpcId).toBe('vpc-0123');
    expect(ofType(given, 'AWS::EC2::Subnet')).toEqual([]);
  });
});

// ---- arrows from a service ------------------------------------------------------------------
describe('arrows from a service grant the task role exactly what they mean', () => {
  const READ = ['dynamodb:BatchGetItem', 'dynamodb:ConditionCheckItem', 'dynamodb:GetItem', 'dynamodb:Query', 'dynamodb:Scan'];
  const WRITE = ['dynamodb:BatchWriteItem', 'dynamodb:DeleteItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem'];
  const withTarget = (shape: TestShape, label?: string) => planOf(page({ shapes: [shape], edges: [{ id: 'e1', from: 'api', to: shape.id, ...(label ? { label } : {}) }] }));

  test('table: an unlabelled arrow reads and writes, and says so', () => {
    const p = withTarget({ id: 't', type: 'table', label: 'Orders' });
    expect(taskActions(p)).toEqual([...READ, ...WRITE].sort());
    expect(taskStatements(p)[0].Resource).toEqual([{ 'Fn::GetAtt': ['Orders', 'Arn'] }, { 'Fn::Sub': '${Orders.Arn}/index/*' }]);
    expect(variables(p).OrdersTableName).toEqual({ Ref: 'Orders' });
    expect(p.changeSet.diagnostics.find((d) => d.code === 'AVZ306')).toMatchObject({ severity: 'info' });
  });

  test("table: 'read' and 'write' grant less", () => {
    expect(taskActions(withTarget({ id: 't', type: 'table', label: 'Orders' }, 'read'))).toEqual(READ);
    const write = withTarget({ id: 't', type: 'table', label: 'Orders' }, 'write');
    expect(taskActions(write)).toEqual(WRITE);
    expect(codes(write)).not.toContain('AVZ306');
  });

  test('bucket: get and put by default; prefix, delete and list only when asked', () => {
    const plain = withTarget({ id: 'b', type: 'bucket', label: 'Files' });
    expect(taskActions(plain)).toEqual(['s3:GetObject', 's3:PutObject']);
    expect(taskStatements(plain)[0].Resource).toEqual([{ 'Fn::Sub': '${Files.Arn}/*' }]);
    expect(variables(plain).FilesBucketName).toEqual({ Ref: 'Files' });
    const narrow = withTarget({ id: 'b', type: 'bucket', label: 'Files' }, 'read; prefix=in/; list=true');
    expect(taskStatements(narrow)).toEqual([
      { Effect: 'Allow', Action: ['s3:GetObject'], Resource: [{ 'Fn::Sub': '${Files.Arn}/in/*' }] },
      { Effect: 'Allow', Action: ['s3:ListBucket'], Resource: [{ 'Fn::GetAtt': ['Files', 'Arn'] }], Condition: { StringLike: { 's3:prefix': ['in/*'] } } },
    ]);
  });

  test('queue, topic and event bus: send or publish, nothing else', () => {
    const q = withTarget({ id: 'q', type: 'queue', label: 'Jobs' });
    expect(taskStatements(q)).toEqual([{ Effect: 'Allow', Action: ['sqs:SendMessage'], Resource: [{ 'Fn::GetAtt': ['Jobs', 'Arn'] }] }]);
    expect(variables(q).JobsQueueUrl).toEqual({ Ref: 'Jobs' });
    expect(resources(q).ApiScalableTarget).toBeUndefined();
    const t = withTarget({ id: 't', type: 'topic', label: 'News' });
    expect(taskStatements(t)).toEqual([{ Effect: 'Allow', Action: ['sns:Publish'], Resource: [{ Ref: 'News' }] }]);
    expect(variables(t).NewsTopicArn).toEqual({ Ref: 'News' });
    const b = withTarget({ id: 'b', type: 'bus', label: 'Shop Events' });
    expect(taskStatements(b)).toEqual([{ Effect: 'Allow', Action: ['events:PutEvents'], Resource: [{ 'Fn::GetAtt': ['ShopEvents', 'Arn'] }] }]);
    expect(variables(b).ShopEventsBusName).toEqual({ Ref: 'ShopEvents' });
  });

  test('secret: read that secret only, whichever way the arrow points', () => {
    const out = withTarget({ id: 's', type: SECRET, label: 'Payment Key' });
    expect(taskStatements(out)).toEqual([{ Effect: 'Allow', Action: ['secretsmanager:GetSecretValue'], Resource: [{ Ref: 'PaymentKey' }] }]);
    expect(variables(out).PaymentKeySecretId).toEqual({ Ref: 'PaymentKey' });
    const into = planOf(page({ shapes: [{ id: 's', type: SECRET, label: 'Payment Key', props: { external: 'shop/payment' } }], edges: [{ from: 's', to: 'api' }] }));
    expect(codes(into, 'error')).toEqual([]);
    expect(taskStatements(into)).toEqual([{ Effect: 'Allow', Action: ['secretsmanager:GetSecretValue'], Resource: [{ 'Fn::Sub': 'arn:${AWS::Partition}:secretsmanager:${AWS::Region}:${AWS::AccountId}:secret:shop/payment-??????' }] }]);
    expect(variables(into).PaymentKeySecretId).toBe('shop/payment');
  });

  test('database: its secret, its address, and a security group rule from this service only', () => {
    const p = planOf(page({
      shapes: [{ id: 'db', type: DATABASE, label: 'Orders Db', parent: 'vpc' }, { id: 'w', type: SERVICE, label: 'Worker', parent: 'vpc', props: { image: IMAGE } }, { id: 'f', type: 'function', label: 'Report', parent: 'vpc' }],
      edges: [{ from: 'api', to: 'db' }],
    }));
    const r = resources(p);
    expect(codes(p, 'error')).toEqual([]);
    expect(taskStatements(p)).toEqual([{ Effect: 'Allow', Action: ['secretsmanager:GetSecretValue'], Resource: [{ 'Fn::GetAtt': ['OrdersDb', 'MasterUserSecret.SecretArn'] }] }]);
    expect(variables(p)).toMatchObject({ OrdersDbSecretArn: { 'Fn::GetAtt': ['OrdersDb', 'MasterUserSecret.SecretArn'] }, OrdersDbHost: { 'Fn::GetAtt': ['OrdersDb', 'Endpoint.Address'] }, OrdersDbPort: { 'Fn::GetAtt': ['OrdersDb', 'Endpoint.Port'] }, OrdersDbDatabase: 'app' });
    expect(r.OrdersDbSecurityGroup.Properties.SecurityGroupIngress).toEqual([{ IpProtocol: 'tcp', FromPort: 5432, ToPort: 5432, SourceSecurityGroupId: { Ref: 'ApiSecurityGroup' } }]);
    expect(taskStatements(p, 'Worker')).toEqual([]);
    expect(r.NetSecretsmanagerEndpoint).toBeDefined();
    expect(findCycle(r)).toBeUndefined();
  });

  test('a database in another VPC is an error', () => {
    const p = planOf(page({ shapes: [{ id: 'vpc2', type: VPC, label: 'Other', x: 700, y: 0, width: 300, height: 300 }, { id: 'db', type: DATABASE, label: 'Orders Db', parent: 'vpc2' }], edges: [{ from: 'api', to: 'db' }] }));
    expect(p.changeSet.diagnostics.find((d) => d.code === 'AVZ215')?.message).toBe("'Api' connects to the database 'Orders Db' but is not in the same VPC.");
  });

  test('each service and function gets only its own permissions', () => {
    const p = planOf(page({
      shapes: [{ id: 'w', type: SERVICE, label: 'Worker', parent: 'vpc', props: { image: IMAGE } }, { id: 'f', type: 'function', label: 'Report' }, { id: 't', type: 'table', label: 'Orders' }, { id: 'q', type: 'queue', label: 'Jobs' }],
      edges: [{ id: 'e1', from: 'api', to: 't', label: 'read' }, { id: 'e2', from: 'w', to: 'q' }, { id: 'e3', from: 'f', to: 't', label: 'write' }],
    }));
    expect(taskActions(p, 'Api')).toEqual(READ);
    expect(taskActions(p, 'Worker')).toEqual(['sqs:SendMessage']);
    expect(resources(p).Report.Properties.Policies.flatMap((x: any) => x.Statement?.flatMap((s: any) => s.Action) ?? []).sort()).toEqual(WRITE);
    expect(Object.keys(variables(p, 'Worker')).sort()).toEqual(['EnvironmentName', 'JobsQueueUrl']);
  });
});

// ---- queue → service ------------------------------------------------------------------------
describe('Queue → service', () => {
  const build = (label?: string) => planOf(page({ shapes: [{ id: 'q', type: 'queue', label: 'Jobs' }], edges: [{ id: 'e1', from: 'q', to: 'api', ...(label ? { label } : {}) }] }));

  test('the service may receive and delete from that queue, and is told its URL', () => {
    const p = build();
    expect(codes(p, 'error')).toEqual([]);
    expect(taskStatements(p)).toEqual([{ Effect: 'Allow', Action: ['sqs:ReceiveMessage', 'sqs:DeleteMessage', 'sqs:GetQueueAttributes', 'sqs:ChangeMessageVisibility'], Resource: [{ 'Fn::GetAtt': ['Jobs', 'Arn'] }] }]);
    expect(variables(p).JobsQueueUrl).toEqual({ Ref: 'Jobs' });
    expect(p.model.connections[0].intent).toBe('consume');
  });

  test('an unlabelled arrow scales between 1 and 10 tasks on 10 waiting messages per task', () => {
    const r = resources(build());
    expect(r.ApiScalableTarget.Properties).toEqual({ ServiceNamespace: 'ecs', ScalableDimension: 'ecs:service:DesiredCount', ResourceId: { 'Fn::Sub': 'service/${NetCluster}/${Api.Name}' }, MinCapacity: 1, MaxCapacity: 10 });
    const policy = r.JobsToApiScalingPolicy.Properties;
    expect(policy).toMatchObject({ PolicyType: 'TargetTrackingScaling', ScalingTargetId: { Ref: 'ApiScalableTarget' }, TargetTrackingScalingPolicyConfiguration: { TargetValue: 10 } });
    const metrics = policy.TargetTrackingScalingPolicyConfiguration.CustomizedMetricSpecification.Metrics;
    expect(metrics.map((m: any) => [m.Id, m.ReturnData])).toEqual([['waiting', false], ['running', false], ['backlog', true]]);
    expect(metrics[0].MetricStat.Metric).toEqual({ Namespace: 'AWS/SQS', MetricName: 'ApproximateNumberOfMessagesVisible', Dimensions: [{ Name: 'QueueName', Value: { 'Fn::GetAtt': ['Jobs', 'QueueName'] } }] });
    expect(metrics[2].Expression).toBe('waiting / running');
    // The scaling policy owns the number of tasks, and its measure of running tasks needs Container Insights.
    expect(r.Api.Properties.DesiredCount).toBeUndefined();
    expect(r.NetCluster.Properties.ClusterSettings).toEqual([{ Name: 'containerInsights', Value: 'enabled' }]);
  });

  test('min, max and messagesPerTask come from the label', () => {
    const r = resources(build('consume; min=2; max=40; messagesPerTask=100'));
    expect(r.ApiScalableTarget.Properties).toMatchObject({ MinCapacity: 2, MaxCapacity: 40 });
    expect(r.JobsToApiScalingPolicy.Properties.TargetTrackingScalingPolicyConfiguration.TargetValue).toBe(100);
    expect(codes(build('min=5; max=2'), 'error')).toEqual(['AVZ203']);
  });

  test('two queues share one scalable target and get a policy each', () => {
    const p = planOf(page({ shapes: [{ id: 'q', type: 'queue', label: 'Jobs' }, { id: 'u', type: 'queue', label: 'Urgent' }], edges: [{ id: 'e1', from: 'q', to: 'api', label: 'max=4' }, { id: 'e2', from: 'u', to: 'api', label: 'min=2; max=8' }] }));
    expect(ofType(p, 'AWS::ApplicationAutoScaling::ScalableTarget')).toEqual(['ApiScalableTarget']);
    expect(ofType(p, 'AWS::ApplicationAutoScaling::ScalingPolicy')).toEqual(['JobsToApiScalingPolicy', 'UrgentToApiScalingPolicy']);
    expect(resources(p).ApiScalableTarget.Properties).toMatchObject({ MinCapacity: 1, MaxCapacity: 8 });
  });
});

// ---- network --------------------------------------------------------------------------------
describe('what a Fargate service needs from its VPC', () => {
  const endpoints = (p: Plan) => ofType(p, 'AWS::EC2::VPCEndpoint');

  test('without a NAT gateway: endpoints for the image and the logs, and the service waits for them', () => {
    const p = planOf(page());
    const r = resources(p);
    expect(endpoints(p)).toEqual(['NetEcrApiEndpoint', 'NetEcrDkrEndpoint', 'NetLogsEndpoint', 'NetS3Endpoint']);
    expect(r.NetEcrApiEndpoint.Properties).toMatchObject({ VpcEndpointType: 'Interface', PrivateDnsEnabled: true, ServiceName: { 'Fn::Sub': 'com.amazonaws.${AWS::Region}.ecr.api' }, SecurityGroupIds: [{ Ref: 'NetEndpointSecurityGroup' }] });
    expect(r.NetEcrDkrEndpoint.Properties.ServiceName).toEqual({ 'Fn::Sub': 'com.amazonaws.${AWS::Region}.ecr.dkr' });
    expect(r.NetLogsEndpoint.Properties.ServiceName).toEqual({ 'Fn::Sub': 'com.amazonaws.${AWS::Region}.logs' });
    expect(r.NetS3Endpoint.Properties.VpcEndpointType).toBe('Gateway');
    expect(r.Api.DependsOn).toEqual(['NetEcrApiEndpoint', 'NetEcrDkrEndpoint', 'NetLogsEndpoint', 'NetPrivateSubnet1Association', 'NetPrivateSubnet2Association', 'NetS3Endpoint']);
    expect(r.NetInternetGateway).toBeUndefined();
  });

  test('the services its arrows use get endpoints too', () => {
    const p = planOf(page({ shapes: [{ id: 'q', type: 'queue', label: 'Jobs' }, { id: 't', type: 'table', label: 'Orders' }], edges: [{ from: 'q', to: 'api' }, { from: 'api', to: 't', label: 'read' }] }));
    expect(endpoints(p)).toEqual(['NetDynamoDBEndpoint', 'NetEcrApiEndpoint', 'NetEcrDkrEndpoint', 'NetLogsEndpoint', 'NetS3Endpoint', 'NetSqsEndpoint']);
  });

  test('with nat=true: the NAT gateway instead, and the service waits for its route', () => {
    const p = planOf(page({ vpc: { nat: 'true' }, shapes: [balancer()], edges: [{ from: 'lb', to: 'api' }] }));
    const r = resources(p);
    expect(endpoints(p)).toEqual([]);
    expect(r.NetNatGateway.Properties.SubnetId).toEqual({ Ref: 'NetPublicSubnet' });
    expect(r.Api.DependsOn).toEqual(['FrontHttpListener', 'NetPrivateRoute', 'NetPrivateSubnet1Association', 'NetPrivateSubnet2Association']);
    expect(r.NetPublicSubnet2).toBeDefined();
    expect(ofType(p, 'AWS::EC2::InternetGateway')).toEqual(['NetInternetGateway']);
  });

  test('an image the endpoints cannot deliver is reported, unless there is a NAT gateway', () => {
    const isolated = planOf(page({ api: { image: 'public.ecr.aws/nginx/nginx:latest' } }));
    expect(isolated.changeSet.diagnostics.find((d) => d.code === 'AVZ361')).toMatchObject({ severity: 'warning' });
    expect(codes(planOf(page({ api: { image: 'public.ecr.aws/nginx/nginx:latest' }, vpc: { nat: 'true' } })))).not.toContain('AVZ361');
    expect(codes(planOf(page()))).not.toContain('AVZ361');
    const own = planOf(page({ api: { image: '${AWS::AccountId}.dkr.ecr.${AWS::Region}.amazonaws.com/orders:latest' } }));
    expect(codes(own)).not.toContain('AVZ361');
    expect(container(own).Image).toEqual({ 'Fn::Sub': '${AWS::AccountId}.dkr.ecr.${AWS::Region}.amazonaws.com/orders:latest' });
  });

  test('a VPC without services or load balancers gets none of this', () => {
    const p = planOf(page({ api: false, shapes: [{ id: 'f', type: 'function', label: 'Report', parent: 'vpc' }, { id: 't', type: 'table', label: 'Orders' }], edges: [{ from: 'f', to: 't' }] }));
    expect(endpoints(p)).toEqual(['NetDynamoDBEndpoint']);
    expect(ofType(p, 'AWS::EC2::Subnet')).toEqual(['NetPrivateSubnet1', 'NetPrivateSubnet2']);
    expect(ofType(p, 'AWS::ECS::Cluster')).toEqual([]);
    expect(ofType(p, 'AWS::EC2::InternetGateway')).toEqual([]);
  });
});

// ---- lifecycle ------------------------------------------------------------------------------
describe('changing the diagram', () => {
  const full = (): TestPage => page({
    shapes: [balancer(), { id: 'q', type: 'queue', label: 'Jobs' }, { id: 't', type: 'table', label: 'Orders' }, { id: 'f', type: 'function', label: 'Report', parent: 'vpc' }],
    edges: [{ id: 'e1', from: 'lb', to: 'api' }, { id: 'e2', from: 'q', to: 'api' }, { id: 'e3', from: 'api', to: 't' }, { id: 'e4', from: 'f', to: 't', label: 'read' }],
  });

  test('a second generate changes nothing', () => {
    const project = projectOf(full());
    expect(project.generate().blocked).toBe(false);
    const second = project.plan();
    expect(second.changeSet.files).toEqual([]);
    expect(second.changeSet.resources).toEqual([]);
  });

  test('removing the service and its load balancer removes every resource they had, without asking', () => {
    const project = projectOf(full());
    project.generate();
    const before = Object.keys((readYaml(project.files['template.yaml']).value as any).Resources);
    expect(before).toEqual(expect.arrayContaining(['Api', 'ApiTaskDefinition', 'ApiTaskRole', 'ApiExecutionRole', 'ApiLogGroup', 'ApiSecurityGroup', 'ApiScalableTarget', 'JobsToApiScalingPolicy', 'Front', 'FrontSecurityGroup', 'FrontHttpListener', 'FrontToApiTargetGroup', 'FrontToApiIngress', 'NetCluster', 'NetEcrApiEndpoint', 'NetPublicSubnet2']));
    const smaller = full();
    project.files['app.drawio'] = drawio({ shapes: smaller.shapes.filter((s) => s.id !== 'api' && s.id !== 'lb'), edges: smaller.edges!.filter((e) => e.from !== 'api' && e.to !== 'api') });
    const plan = project.generate();
    expect(codes(plan, 'error')).toEqual([]);
    expect(plan.blocked).toBe(false);
    const after = Object.keys((readYaml(project.files['template.yaml']).value as any).Resources).sort();
    expect(after.filter((k) => /^(Api|Front|JobsToApi|NetCluster|NetEcr|NetLogs|NetS3|NetPublic|NetInternet)/.test(k))).toEqual([]);
    expect(after).toEqual(['Jobs', 'Net', 'NetDynamoDBEndpoint', 'NetPrivateRouteTable', 'NetPrivateSubnet1', 'NetPrivateSubnet1Association', 'NetPrivateSubnet2', 'NetPrivateSubnet2Association', 'Orders', 'Report', 'ReportSecurityGroup']);
    expect(danglingReferences(readYaml(project.files['template.yaml']).value as any)).toEqual([]);
  });

  test('removing an arrow removes what it granted and created', () => {
    const project = projectOf(full());
    project.generate();
    const smaller = full();
    project.files['app.drawio'] = drawio({ ...smaller, edges: smaller.edges!.filter((e) => e.id !== 'e2' && e.id !== 'e3') });
    const plan = project.generate();
    expect(plan.blocked).toBe(false);
    const r = (readYaml(project.files['template.yaml']).value as any).Resources;
    expect(r.ApiTaskRole.Properties.Policies).toBeUndefined();
    expect(r.ApiScalableTarget).toBeUndefined();
    expect(r.JobsToApiScalingPolicy).toBeUndefined();
    expect(r.Api.Properties.DesiredCount).toBe(1);
    expect(r.NetCluster.Properties).toBeUndefined();
    expect(r.ApiTaskDefinition.Properties.ContainerDefinitions[0].Environment.map((e: any) => e.Name)).toEqual(['EnvironmentName']);
  });

  test('both kinds can be removed without confirmation', () => {
    const p = planOf(full());
    expect(p.model.resources.filter((r) => r.kind.startsWith('aws.ecs') || r.kind.startsWith('aws.elb')).map((r) => r.kind).sort()).toEqual(['aws.ecs.service', 'aws.elb.loadbalancer']);
    const catalog = defaultCatalog();
    expect(catalog.kind('aws.ecs.service')).toMatchObject({ stateful: false, cfnTypes: ['AWS::ECS::Service'], since: '0.2' });
    expect(catalog.kind('aws.elb.loadbalancer')).toMatchObject({ stateful: false, cfnTypes: ['AWS::ElasticLoadBalancingV2::LoadBalancer'], since: '0.2' });
  });
});

// ---- cfn-lint on the variations --------------------------------------------------------------
describe('cfn-lint', () => {
  const arn = 'arn:aws:acm:eu-west-1:111122223333:certificate/1a2b3c4d-0000-1111-2222-333344445555';
  const everything = (vpc: Record<string, string>, lb: Record<string, string>): TestPage => page({
    vpc,
    api: { 'tags.team': 'shop', cpu: '1024', memory: '3072' },
    shapes: [
      balancer(lb),
      { id: 'adm', type: SERVICE, label: 'Admin', parent: 'vpc', props: { image: IMAGE, architecture: 'arm64' } },
      { id: 'db', type: DATABASE, label: 'Orders Db', parent: 'vpc' },
      { id: 'q', type: 'queue', label: 'Jobs' }, { id: 't', type: 'table', label: 'Orders' }, { id: 'b', type: 'bucket', label: 'Files' },
      { id: 'n', type: 'topic', label: 'News' }, { id: 'bus', type: 'bus', label: 'Shop Events' }, { id: 's', type: SECRET, label: 'Payment Key' },
    ],
    edges: [
      { from: 'lb', to: 'api' }, { from: 'lb', to: 'adm', label: 'path=/admin/*' }, { from: 'q', to: 'adm' },
      { from: 'api', to: 'db' }, { from: 'api', to: 'q' }, { from: 'api', to: 't' }, { from: 'api', to: 'b', label: 'read; prefix=in/; list=true' },
      { from: 'api', to: 'n' }, { from: 'api', to: 'bus' }, { from: 'api', to: 's' },
    ],
  });
  lintTest.each([
    ['endpoints, HTTP', {}, {}],
    ['a NAT gateway, HTTPS', { nat: 'true' }, { certificate: arn }],
    ['three zones, an internal load balancer', { azs: '3' }, { public: 'false' }],
    ['an existing VPC', { external: 'vpc-0123456789abcdef0', subnets: 'subnet-0123456789abcdef0,subnet-0123456789abcdef1', publicSubnets: 'subnet-0123456789abcdef2,subnet-0123456789abcdef3' }, {}],
  ])('every arrow at once, with %s, passes with no errors, dangling references or cycles', (_name, vpc, lb) => {
    const project = projectOf(everything(vpc as Record<string, string>, lb as Record<string, string>));
    const plan = project.generate();
    expect(codes(plan, 'error')).toEqual([]);
    expect(danglingReferences(plan.template)).toEqual([]);
    expect(findCycle(resources(plan))).toBeUndefined();
    expect(lintErrors(project.files['template.yaml'])).toEqual([]);
  }, 120000);
});
