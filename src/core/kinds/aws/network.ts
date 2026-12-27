import { Connection, Container, Resource } from '../../model.js';
import { uniq } from '../../util.js';
import { defineConnection, defineKind, EmitContext, ModelContext, Plugin } from '../registry.js';
import { problem } from './common.js';
import { FUNCTION, grant, setEnv, tagsOf } from './helpers.js';

export const VPC = 'aws.vpc';
export const SUBNET = 'aws.vpc.subnet';
export const DATABASE = 'aws.rds.cluster';
/** Defined in ecs.ts. Named here because the VPC builds the subnets, routes and endpoints they need. */
export const ECS_SERVICE = 'aws.ecs.service';
export const LOAD_BALANCER = 'aws.elb.loadbalancer';

/** The VPC a resource is drawn inside, looking through subnets and groups. */
export function vpcOf(r: Resource | Container, ctx: ModelContext): Container | undefined {
  let c = ctx.container('containerId' in r ? r.containerId : (r as Container).parentId);
  for (let depth = 0; c && depth < 20; depth++) {
    if (c.kind === VPC) return c;
    c = ctx.container(c.parentId);
  }
  return undefined;
}

/** Two boxes with one name are one VPC in the template, so what is drawn in either is in the same VPC. */
export function isSameVpc(a: Container | undefined, b: Container | undefined): boolean {
  return a !== undefined && b !== undefined && (a.id === b.id || (vpcId(a) === vpcId(b) && a.settings['external'] === b.settings['external']));
}

const members = (vpc: Container, ctx: ModelContext, kind?: string) => ctx.model.resources.filter((r) => (!kind || r.kind === kind) && vpcOf(r, ctx)?.id === vpc.id);
export const vpcId = (vpc: Container) => vpc.logicalId || 'Vpc';
export const isExternal = (vpc: Container) => typeof vpc.settings['external'] === 'string' && vpc.settings['external'] !== '';
const idList = (text: unknown) => String(text ?? '').split(',').map((s) => s.trim()).filter(Boolean);

/** The private subnets of a VPC: references to the ones it creates, or the IDs given for one that already exists. */
export function subnetIds(vpc: Container): unknown[] {
  if (isExternal(vpc)) return idList(vpc.settings['subnets']);
  const count = Number(vpc.settings['azs'] ?? 2);
  return Array.from({ length: count }, (_, i) => ({ Ref: `${vpcId(vpc)}PrivateSubnet${i + 1}` }));
}
/** The public subnets of a VPC. A VPC aws-viz creates has two, in two availability zones, when a public load balancer is inside it. */
export function publicSubnetIds(vpc: Container): unknown[] {
  if (isExternal(vpc)) return idList(vpc.settings['publicSubnets']);
  return [{ Ref: `${vpcId(vpc)}PublicSubnet` }, { Ref: `${vpcId(vpc)}PublicSubnet2` }];
}
export const vpcRef = (vpc: Container): unknown => (isExternal(vpc) ? vpc.settings['external'] : { Ref: vpcId(vpc) });

/**
 * What must exist before a Fargate task in this VPC can start: its subnets' routes, and the way out to the
 * image registry and the log service. Without these as `DependsOn`, the first deployment can fail and roll back.
 */
export function fargateDependencies(vpc: Container): string[] {
  if (isExternal(vpc)) return [];
  const id = vpcId(vpc);
  const associations = Array.from({ length: Number(vpc.settings['azs'] ?? 2) }, (_, i) => `${id}PrivateSubnet${i + 1}Association`);
  const wayOut = vpc.settings['nat'] === true ? [`${id}PrivateRoute`] : [`${id}EcrApiEndpoint`, `${id}EcrDkrEndpoint`, `${id}LogsEndpoint`, `${id}S3Endpoint`];
  return [...associations, ...wayOut].sort();
}
/** What must exist before a public load balancer in this VPC can be created: the route to the internet gateway. */
export function publicDependencies(vpc: Container): string[] {
  if (isExternal(vpc)) return [];
  const id = vpcId(vpc);
  return [`${id}PublicRoute`, `${id}PublicSubnet2Association`, `${id}PublicSubnetAssociation`];
}
const isPublicLoadBalancer = (r: Resource) => r.kind === LOAD_BALANCER && r.settings['public'] !== false && !r.settings['external'];
const isFargateService = (r: Resource) => r.kind === ECS_SERVICE && !r.settings['external'];
export const securityGroupOf = (r: Resource) => `${r.logicalId}SecurityGroup`;

/** AWS services reached through an interface endpoint when the VPC has no NAT gateway, by IAM action or its prefix. */
const INTERFACE_ENDPOINTS: Record<string, string> = {
  sqs: 'sqs',
  sns: 'sns',
  events: 'events',
  lambda: 'lambda',
  secretsmanager: 'secretsmanager',
  ssm: 'ssm',
  states: 'states',
  // Synchronous executions have an address, and an endpoint, of their own.
  'states:StartSyncExecution': 'sync-states',
  kinesis: 'kinesis-streams',
  firehose: 'kinesis-firehose',
  bedrock: 'bedrock-runtime',
};
const GATEWAY_ENDPOINTS: Record<string, string> = { s3: 's3', dynamodb: 'dynamodb' };
/** What a Fargate task needs to start without a NAT gateway: its image (ECR, whose layers are in S3) and its log stream. */
const FARGATE_ENDPOINTS = ['ecr.api', 'ecr.dkr', 'logs'];

const prefixOf = (action: string) => action.split(':')[0];
const interfaceEndpoint = (action: string): string | undefined => INTERFACE_ENDPOINTS[action] ?? INTERFACE_ENDPOINTS[prefixOf(action)];

/** The IAM actions of what is inside a VPC. */
function actionsUsed(vpc: Container, ctx: ModelContext): string[] {
  const inside = new Set(members(vpc, ctx).map((r) => r.id));
  return uniq(ctx.model.connections.flatMap((c) => c.grants).filter((g) => inside.has(g.principal)).flatMap((g) => g.actions)).sort();
}

/** Reports arrows that work only with a way out of the VPC. Nothing would fail before the call itself times out. */
function checkReachable(vpc: Container, ctx: ModelContext): void {
  const inside = new Map(members(vpc, ctx).filter((r) => r.kind === FUNCTION || r.kind === ECS_SERVICE).map((r) => [r.id, r]));
  for (const c of ctx.model.connections) {
    for (const g of c.grants) {
      const caller = inside.get(g.principal);
      const unreachable = uniq(g.actions.filter((a) => interfaceEndpoint(a) === undefined && !(prefixOf(a) in GATEWAY_ENDPOINTS)).map(prefixOf));
      if (!caller || unreachable.length === 0) continue;
      const other = ctx.resource(c.from === caller.id ? c.to : c.from);
      const what = unreachable.includes('execute-api')
        ? `'${caller.label}' sends to the WebSocket API '${other.label}', which is public, and it is in the VPC '${vpc.label || vpcId(vpc)}', which has no way out. An endpoint for API Gateway would serve private APIs only.`
        : `'${caller.label}' uses '${other.label}' (${unreachable.join(', ')}), and it is in the VPC '${vpc.label || vpcId(vpc)}', which has no way out and no endpoint for that service.`;
      problem(ctx, 'AVZ363', what, [c], `Set nat=true on the VPC, or move '${caller.label}' out of it.`);
    }
  }
}

/** The blocks a VPC is cut into: one for each private subnet, and the last two for public ones. */
const SUBNET_BLOCKS = 8;

/** Address bits of each subnet: a /24 where the VPC has room, and an eighth of the VPC where it has not. */
const subnetBits = (cidr: unknown) => Math.min(8, 32 - Number(String(cidr).split('/')[1]) - Math.log2(SUBNET_BLOCKS));

function checkCidr(c: Container, ctx: ModelContext): void {
  const cidr = String(c.settings['cidr']);
  const parts = cidr.split(/[./]/).map(Number);
  const report = (message: string, hint: string) => ctx.diagnostics.add({ code: 'AVZ203', message: `VPC '${c.label}': cidr=${cidr} ${message}`, hint, shapes: c.shapes });
  if (parts.slice(0, 4).some((n) => n > 255) || parts[4] > 32) {
    report('is not an IPv4 address range.', 'Each of the four numbers goes up to 255, for example 10.0.0.0/16.');
    return;
  }
  if (isExternal(c)) return;
  // AWS allows VPCs from /16 to /28 and subnets down to /28; a load balancer needs subnets of /27 or larger.
  const smallest = members(c, ctx, LOAD_BALANCER).length > 0 ? 24 : 25;
  if (parts[4] < 16) report('is larger than a VPC can be.', 'Use a range from /16 on, for example 10.0.0.0/16.');
  else if (parts[4] > smallest) report(`is too small for the ${SUBNET_BLOCKS} blocks aws-viz divides a VPC into${smallest === 24 ? ' when it holds a load balancer' : ''}.`, `Use a range between /16 and /${smallest}.`);
}

const vpc = defineKind({
  kind: VPC,
  title: 'VPC',
  suffix: 'Vpc',
  stateful: false,
  container: true,
  cfnTypes: ['AWS::EC2::VPC'],
  shapes: [{ grIcon: 'mxgraph.aws4.group_vpc' }, { grIcon: 'mxgraph.aws4.group_vpc2' }],
  settings: {
    cidr: { type: 'string', pattern: '^\\d+\\.\\d+\\.\\d+\\.\\d+/\\d+$', default: '10.0.0.0/16', doc: 'Address range of the VPC, from /16 to /25 (/24 with a load balancer).' },
    azs: { type: 'number', integer: true, min: 1, max: 3, default: 2, doc: 'How many availability zones get a private subnet.' },
    nat: { type: 'boolean', default: false, doc: 'true adds a NAT gateway for internet access. false reaches AWS services through VPC endpoints instead.' },
    subnets: { type: 'string', doc: 'With external: the IDs of the subnets to use, separated by commas.', example: 'subnet-0a1,subnet-0b2' },
    publicSubnets: { type: 'string', doc: 'With external: the IDs of the public subnets, in two availability zones, for a public load balancer.', example: 'subnet-0c3,subnet-0d4' },
  },
  validateContainer(c, ctx) {
    checkCidr(c, ctx);
    if (!isExternal(c) && c.settings['nat'] !== true) checkReachable(c, ctx);
    if (isExternal(c) && subnetIds(c).length === 0) {
      ctx.diagnostics.add({ code: 'AVZ203', message: `VPC '${c.label}' is marked external but has no subnets.`, hint: "Set the property subnets to the IDs of its private subnets, for example subnets=subnet-0a1,subnet-0b2.", shapes: c.shapes });
    }
    if (isExternal(c) && publicSubnetIds(c).length < 2 && members(c, ctx).some(isPublicLoadBalancer)) {
      ctx.diagnostics.add({ code: 'AVZ203', message: `VPC '${c.label}' is marked external and holds a public load balancer, but has no public subnets in two availability zones.`, hint: 'Set the property publicSubnets to the IDs of two public subnets, for example publicSubnets=subnet-0c3,subnet-0d4.', shapes: c.shapes });
    }
  },
  emitContainer: {
    sam(c, ctx) {
      const id = vpcId(c);
      const inside = members(c, ctx);
      // Functions and databases inside join the VPC, each with its own security group.
      for (const r of inside.filter((x) => x.kind === FUNCTION)) {
        ctx.t.resource(r.id, securityGroupOf(r), {
          Type: 'AWS::EC2::SecurityGroup',
          Properties: { GroupDescription: `Access for ${r.logicalId}`, VpcId: vpcRef(c) },
        });
        ctx.t.merge(['Resources', r.logicalId, 'Properties', 'VpcConfig'], { SecurityGroupIds: [{ Ref: securityGroupOf(r) }], SubnetIds: subnetIds(c) });
      }
      if (isExternal(c)) return;
      const azs = Number(c.settings['azs'] ?? 2);
      const nat = c.settings['nat'] === true;
      const name = (suffix: string) => [{ Key: 'Name', Value: { 'Fn::Sub': `\${AWS::StackName}-${id}${suffix}` } }];
      const cidr = (index: number) => ({ 'Fn::Select': [index, { 'Fn::Cidr': [{ 'Fn::GetAtt': [id, 'CidrBlock'] }, SUBNET_BLOCKS, subnetBits(c.settings['cidr'])] }] });
      const res = (logicalId: string, body: Record<string, unknown>) => ctx.t.merge(['Resources', logicalId], body);
      res(id, { Type: 'AWS::EC2::VPC', Properties: { CidrBlock: c.settings['cidr'], EnableDnsSupport: true, EnableDnsHostnames: true, Tags: name('') } });
      res(`${id}PrivateRouteTable`, { Type: 'AWS::EC2::RouteTable', Properties: { VpcId: { Ref: id }, Tags: name('-private') } });
      for (let i = 0; i < azs; i++) {
        res(`${id}PrivateSubnet${i + 1}`, {
          Type: 'AWS::EC2::Subnet',
          Properties: { VpcId: { Ref: id }, CidrBlock: cidr(i), AvailabilityZone: { 'Fn::Select': [i, { 'Fn::GetAZs': '' }] }, Tags: name(`-private-${i + 1}`) },
        });
        res(`${id}PrivateSubnet${i + 1}Association`, { Type: 'AWS::EC2::SubnetRouteTableAssociation', Properties: { SubnetId: { Ref: `${id}PrivateSubnet${i + 1}` }, RouteTableId: { Ref: `${id}PrivateRouteTable` } } });
      }
      // A public load balancer needs public subnets in two availability zones.
      const publicLoadBalancer = inside.some(isPublicLoadBalancer);
      // Fargate tasks pull their image and write logs before any of their own code runs.
      const fargate = inside.some(isFargateService);
      const actions = actionsUsed(c, ctx);
      const used = uniq([...actions.map(prefixOf), ...(fargate && !nat ? ['s3'] : [])]).sort();
      // Gateway endpoints cost nothing, so S3 and DynamoDB always go through them.
      for (const prefix of used.filter((p) => p in GATEWAY_ENDPOINTS)) {
        const service = GATEWAY_ENDPOINTS[prefix];
        res(`${id}${service === 's3' ? 'S3' : 'DynamoDB'}Endpoint`, {
          Type: 'AWS::EC2::VPCEndpoint',
          Properties: { VpcEndpointType: 'Gateway', VpcId: { Ref: id }, ServiceName: { 'Fn::Sub': `com.amazonaws.\${AWS::Region}.${service}` }, RouteTableIds: [{ Ref: `${id}PrivateRouteTable` }] },
        });
      }
      const publicNetwork = () => {
        res(`${id}InternetGateway`, { Type: 'AWS::EC2::InternetGateway', Properties: { Tags: name('') } });
        res(`${id}InternetGatewayAttachment`, { Type: 'AWS::EC2::VPCGatewayAttachment', Properties: { VpcId: { Ref: id }, InternetGatewayId: { Ref: `${id}InternetGateway` } } });
        res(`${id}PublicSubnet`, { Type: 'AWS::EC2::Subnet', Properties: { VpcId: { Ref: id }, CidrBlock: cidr(7), AvailabilityZone: { 'Fn::Select': [0, { 'Fn::GetAZs': '' }] }, MapPublicIpOnLaunch: true, Tags: name('-public') } });
        res(`${id}PublicRouteTable`, { Type: 'AWS::EC2::RouteTable', Properties: { VpcId: { Ref: id }, Tags: name('-public') } });
        res(`${id}PublicRoute`, { Type: 'AWS::EC2::Route', DependsOn: [`${id}InternetGatewayAttachment`], Properties: { RouteTableId: { Ref: `${id}PublicRouteTable` }, DestinationCidrBlock: '0.0.0.0/0', GatewayId: { Ref: `${id}InternetGateway` } } });
        res(`${id}PublicSubnetAssociation`, { Type: 'AWS::EC2::SubnetRouteTableAssociation', Properties: { SubnetId: { Ref: `${id}PublicSubnet` }, RouteTableId: { Ref: `${id}PublicRouteTable` } } });
      };
      // The second public subnet exists only for load balancers, which must span two availability zones.
      const secondPublicSubnet = () => {
        res(`${id}PublicSubnet2`, { Type: 'AWS::EC2::Subnet', Properties: { VpcId: { Ref: id }, CidrBlock: cidr(6), AvailabilityZone: { 'Fn::Select': [1, { 'Fn::GetAZs': '' }] }, MapPublicIpOnLaunch: true, Tags: name('-public-2') } });
        res(`${id}PublicSubnet2Association`, { Type: 'AWS::EC2::SubnetRouteTableAssociation', Properties: { SubnetId: { Ref: `${id}PublicSubnet2` }, RouteTableId: { Ref: `${id}PublicRouteTable` } } });
      };
      if (nat) {
        publicNetwork();
        res(`${id}NatAddress`, { Type: 'AWS::EC2::EIP', DependsOn: [`${id}InternetGatewayAttachment`], Properties: { Domain: 'vpc' } });
        res(`${id}NatGateway`, { Type: 'AWS::EC2::NatGateway', Properties: { AllocationId: { 'Fn::GetAtt': [`${id}NatAddress`, 'AllocationId'] }, SubnetId: { Ref: `${id}PublicSubnet` }, Tags: name('') } });
        res(`${id}PrivateRoute`, { Type: 'AWS::EC2::Route', Properties: { RouteTableId: { Ref: `${id}PrivateRouteTable` }, DestinationCidrBlock: '0.0.0.0/0', NatGatewayId: { Ref: `${id}NatGateway` } } });
        if (publicLoadBalancer) secondPublicSubnet();
        return;
      }
      if (publicLoadBalancer) {
        publicNetwork();
        secondPublicSubnet();
      }
      // Without a NAT gateway, each AWS service the functions call needs an interface endpoint.
      const interfaces = uniq([...actions.map(interfaceEndpoint).filter((x) => x !== undefined).sort(), ...(fargate ? FARGATE_ENDPOINTS : [])]);
      if (interfaces.length === 0) return;
      res(`${id}EndpointSecurityGroup`, {
        Type: 'AWS::EC2::SecurityGroup',
        Properties: {
          GroupDescription: 'HTTPS from inside the VPC to AWS service endpoints',
          VpcId: { Ref: id },
          SecurityGroupIngress: [{ IpProtocol: 'tcp', FromPort: 443, ToPort: 443, CidrIp: { 'Fn::GetAtt': [id, 'CidrBlock'] } }],
        },
      });
      for (const service of interfaces) {
        const suffix = service.split(/[-.]/).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join('');
        res(`${id}${suffix}Endpoint`, {
          Type: 'AWS::EC2::VPCEndpoint',
          Properties: {
            VpcEndpointType: 'Interface',
            PrivateDnsEnabled: true,
            VpcId: { Ref: id },
            ServiceName: { 'Fn::Sub': `com.amazonaws.\${AWS::Region}.${service}` },
            SubnetIds: subnetIds(c),
            SecurityGroupIds: [{ Ref: `${id}EndpointSecurityGroup` }],
          },
        });
      }
    },
  },
  docs: { summary: 'A private network. Functions and databases drawn inside it are attached to it.' },
  since: '0.2',
});

const passive = (kind: string, title: string, suffix: string, icons: string[], summary: string) =>
  defineKind({ kind, title, suffix, stateful: false, container: true, shapes: icons.map((grIcon) => ({ grIcon })), settings: {}, docs: { summary }, since: '0.2' });

const subnet = passive(SUBNET, 'Subnet group', 'Subnet', ['mxgraph.aws4.group_security_group', 'mxgraph.aws4.group_private_subnet', 'mxgraph.aws4.group_public_subnet', 'mxgraph.aws4.group_availability_zone'], 'A box inside a VPC. Its contents belong to the VPC.');
const account = passive('aws.account', 'Account', 'Account', ['mxgraph.aws4.group_account', 'mxgraph.aws4.group_aws_cloud', 'mxgraph.aws4.group_aws_cloud_alt'], 'An AWS account. Recorded in the model; not used for output yet.');
const region = passive('aws.region', 'Region', 'Region', ['mxgraph.aws4.group_region'], 'An AWS region. Recorded in the model; not used for output yet.');

const database = defineKind({
  kind: DATABASE,
  title: 'Aurora Serverless database',
  suffix: 'Database',
  stateful: true,
  cfnTypes: ['AWS::RDS::DBCluster'],
  shapes: [{ resIcon: 'mxgraph.aws4.aurora' }, { resIcon: 'mxgraph.aws4.rds' }, 'mxgraph.aws4.rds_instance', 'mxgraph.aws4.aurora_instance'],
  settings: {
    engine: { type: 'string', enum: ['postgres', 'mysql'], default: 'postgres', doc: 'Database engine.' },
    database: { type: 'string', pattern: '^[A-Za-z][A-Za-z0-9_]*$', default: 'app', doc: 'Name of the first database.' },
    minCapacity: { type: 'number', min: 0, max: 256, default: 0.5, doc: 'Smallest capacity, in ACUs.' },
    maxCapacity: { type: 'number', min: 1, max: 256, default: 2, doc: 'Largest capacity, in ACUs.' },
  },
  arnSub: (r) => `\${${r.logicalId}.DBClusterArn}`,
  validate(r, ctx) {
    if (r.settings['external']) return;
    const [min, max] = [Number(r.settings['minCapacity']), Number(r.settings['maxCapacity'])];
    if (min > max) ctx.diag('AVZ203', `Database '${r.label}' has minCapacity=${min}, more than maxCapacity=${max}${r.settingSources['maxCapacity'] === 'default' ? ', the default' : ''}.`, [r], `Set maxCapacity to ${min} or more.`);
    if (!vpcOf(r, ctx)) ctx.diag('AVZ215', `Database '${r.label}' is not inside a VPC.`, [r], 'Draw a VPC group around it (and around the functions that connect to it), so it is never reachable from the internet.');
    else if (isExternal(vpcOf(r, ctx)!) && subnetIds(vpcOf(r, ctx)!).length < 2) ctx.diag('AVZ215', `Database '${r.label}' needs subnets in at least two availability zones.`, [r]);
    else if (!isExternal(vpcOf(r, ctx)!) && Number(vpcOf(r, ctx)!.settings['azs']) < 2) ctx.diag('AVZ215', `Database '${r.label}' needs a VPC with at least two availability zones (azs=2).`, [r]);
  },
  emit: {
    sam(r, ctx) {
      if (r.settings['external']) return;
      const net = vpcOf(r, ctx);
      if (!net) return;
      const postgres = r.settings['engine'] !== 'mysql';
      const port = postgres ? 5432 : 3306;
      ctx.t.resource(r.id, `${r.logicalId}SubnetGroup`, { Type: 'AWS::RDS::DBSubnetGroup', Properties: { DBSubnetGroupDescription: `Subnets for ${r.logicalId}`, SubnetIds: subnetIds(net) } });
      // Only the functions and services with an arrow to the database may reach it.
      const callers = ctx.incoming(r).map((c) => ctx.resource(c.from)).filter((f) => (f.kind === FUNCTION || f.kind === ECS_SERVICE) && isSameVpc(vpcOf(f, ctx), net));
      ctx.t.resource(r.id, securityGroupOf(r), {
        Type: 'AWS::EC2::SecurityGroup',
        Properties: {
          GroupDescription: `Access to ${r.logicalId}`,
          VpcId: vpcRef(net),
          SecurityGroupIngress: uniq(callers.map((f) => securityGroupOf(f))).sort().map((sg) => ({ IpProtocol: 'tcp', FromPort: port, ToPort: port, SourceSecurityGroupId: { Ref: sg } })),
        },
      });
      const props: Record<string, unknown> = {
        Engine: postgres ? 'aurora-postgresql' : 'aurora-mysql',
        DatabaseName: r.settings['database'],
        MasterUsername: 'dbadmin',
        // RDS creates and rotates the password in Secrets Manager; it never appears in the template.
        ManageMasterUserPassword: true,
        ServerlessV2ScalingConfiguration: { MinCapacity: r.settings['minCapacity'], MaxCapacity: r.settings['maxCapacity'] },
        DBSubnetGroupName: { Ref: `${r.logicalId}SubnetGroup` },
        VpcSecurityGroupIds: [{ Ref: securityGroupOf(r) }],
        StorageEncrypted: true,
        DeletionProtection: true,
      };
      const tags = tagsOf(r);
      if (tags) props['Tags'] = tags;
      ctx.t.resource(r.id, r.logicalId, { Type: 'AWS::RDS::DBCluster', DeletionPolicy: 'Snapshot', UpdateReplacePolicy: 'Snapshot', Properties: props });
      ctx.t.resource(r.id, `${r.logicalId}Instance`, {
        Type: 'AWS::RDS::DBInstance',
        Properties: { DBClusterIdentifier: { Ref: r.logicalId }, DBInstanceClass: 'db.serverless', Engine: postgres ? 'aurora-postgresql' : 'aurora-mysql', PubliclyAccessible: false },
      });
    },
  },
  docs: { summary: 'A relational database that scales with load. Must be drawn inside a VPC.' },
  since: '0.2',
});

const connect = defineConnection({
  from: FUNCTION,
  to: DATABASE,
  intent: 'connect',
  verbs: { connect: { intent: 'connect', doc: 'Open connections to the database.' } },
  options: {},
  defaultDoc: 'Connect',
  creates: 'Security group rule and secret access',
  since: '0.2',
  resolve(c: Connection, ctx: ModelContext) {
    const fn = ctx.resource(c.from);
    const db = ctx.resource(c.to);
    if (db.settings['external']) return;
    const a = vpcOf(fn, ctx);
    const b = vpcOf(db, ctx);
    if (b && !isSameVpc(a, b)) {
      ctx.diag('AVZ215', `'${fn.label}' connects to the database '${db.label}' but is not in the same VPC.`, [c], `Move '${fn.label}' inside '${b.label || 'the VPC'}' in the diagram.`);
      return;
    }
    grant(c, fn, db, ['secretsmanager:GetSecretValue'], [`\${${db.logicalId}.MasterUserSecret.SecretArn}`]);
  },
  emit: {
    sam(c: Connection, ctx: EmitContext) {
      const fn = ctx.resource(c.from);
      const db = ctx.resource(c.to);
      if (db.settings['external'] || !vpcOf(db, ctx)) return;
      setEnv(ctx, fn, `${db.logicalId}SecretArn`, { 'Fn::GetAtt': [db.logicalId, 'MasterUserSecret.SecretArn'] });
      setEnv(ctx, fn, `${db.logicalId}Host`, { 'Fn::GetAtt': [db.logicalId, 'Endpoint.Address'] });
      setEnv(ctx, fn, `${db.logicalId}Port`, { 'Fn::GetAtt': [db.logicalId, 'Endpoint.Port'] });
      setEnv(ctx, fn, `${db.logicalId}Database`, db.settings['database']);
    },
  },
});

/** VPCs, the boxes inside them, and databases that need them. */
export const network: Plugin = { name: 'aws-network', kinds: [vpc, subnet, account, region, database], rules: [connect] };
