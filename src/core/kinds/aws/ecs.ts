import { Connection, Container, Intent, Resource, Severity } from '../../model.js';
import { SettingsSchema } from '../../settings.js';
import { isPlainObject, shortHash } from '../../util.js';
import { ConnectionRule, defineConnection, defineKind, EmitContext, ModelContext, Plugin, VerbSpec } from '../registry.js';
import { BUCKET, BUS, CLIENT, QUEUE, TABLE, TOPIC, grant, tagsOf } from './helpers.js';
import { SECRET, externalOf, grantsOf, pairId, plainText, problem, statementOf, subText } from './common.js';
import { DATABASE, ECS_SERVICE, LOAD_BALANCER, fargateDependencies, isExternal, isSameVpc, publicDependencies, publicSubnetIds, securityGroupOf, subnetIds, vpcId, vpcOf, vpcRef } from './network.js';

// ============================================================================================
// ECS on Fargate behind an Application Load Balancer (E-19)
//
// Plain CloudFormation inside the SAM template. A service is a long-running container: arrows from it mean
// what they mean from a function, and the permissions they imply go on its task role. Both kinds live in a
// VPC; network.ts builds the subnets, routes and endpoints they need.

export { ECS_SERVICE, LOAD_BALANCER };

/**
 * Diagnostic codes used here. The severity is passed with each diagnostic, so they behave the same whether
 * or not `CODES` in diagnostics.ts lists them yet.
 */
export const ECS_CODES: Record<string, { severity: Severity; meaning: string }> = {
  AVZ360: { severity: 'warning', meaning: 'Load balancer has no certificate, so traffic is not encrypted' },
  AVZ361: { severity: 'warning', meaning: 'Container image cannot be pulled from inside a VPC without a NAT gateway' },
};

function report(ctx: ModelContext, code: keyof typeof ECS_CODES & string, message: string, on: Resource[], hint: string): void {
  const ignored: Record<string, string> = {};
  for (const r of on) Object.assign(ignored, r.ignored);
  ctx.diagnostics.add({ code, severity: ECS_CODES[code].severity, message, hint, shapes: on.flatMap((r) => r.shapes) }, ignored);
}

/** Name of the one container in each task. */
const CONTAINER = 'app';

/** Memory, in MB, that Fargate accepts for each CPU size. */
const FARGATE_SIZES: Record<number, { min: number; max: number; step: number }> = {
  256: { min: 512, max: 2048, step: 512 },
  512: { min: 1024, max: 4096, step: 1024 },
  1024: { min: 2048, max: 8192, step: 1024 },
  2048: { min: 4096, max: 16384, step: 1024 },
  4096: { min: 8192, max: 30720, step: 1024 },
  8192: { min: 16384, max: 61440, step: 4096 },
  16384: { min: 32768, max: 122880, step: 8192 },
};
const memoryFits = (cpu: number, memory: number) => {
  const size = FARGATE_SIZES[cpu];
  // 1536 MB is not offered with 256 CPU units.
  return size !== undefined && memory >= size.min && memory <= size.max && (memory - size.min) % size.step === 0 && !(cpu === 256 && memory === 1536);
};

/** Retention periods CloudWatch Logs accepts, in days. */
const LOG_RETENTION = [1, 3, 5, 7, 14, 30, 60, 90, 120, 150, 180, 365, 400, 545, 731, 1096, 1827, 2192, 2557, 2922, 3288, 3653];

/** An image in the account's own registry, the only kind the ECR endpoints of a VPC can deliver. */
const PRIVATE_ECR = /^(\d{12}|\$\{AWS::AccountId\})\.dkr\.ecr\.[^./]+\.amazonaws\.com(\.cn)?\//;

const clusterId = (vpc: Container) => `${vpcId(vpc)}Cluster`;
const taskDefinitionId = (r: Resource) => `${r.logicalId}TaskDefinition`;
const hasImage = (r: Resource) => typeof r.settings['image'] === 'string' && r.settings['image'] !== '';
/** True when the shape can become resources. When it cannot, `validate` has said why. */
const deployable = (r: Resource, ctx: ModelContext) => !r.settings['external'] && vpcOf(r, ctx) !== undefined && (r.kind !== ECS_SERVICE || hasImage(r));
const sameVpc = (a: Resource, b: Resource, ctx: ModelContext) => isSameVpc(vpcOf(a, ctx), vpcOf(b, ctx));

function requireVpc(r: Resource, what: string, ctx: ModelContext): Container | undefined {
  const net = vpcOf(r, ctx);
  if (!net) ctx.diag('AVZ215', `${what} '${r.label}' is not inside a VPC.`, [r], 'Draw a VPC group around it, and put it inside: drag it onto the group until the group is highlighted.');
  return net;
}

// --------------------------------------------------------------------------------------------
// What a service can use

interface Access {
  to: string;
  intent: Intent;
  verbs: Record<string, VerbSpec>;
  options?: SettingsSchema;
  defaultDoc: string;
  creates: string;
  /** Records what the arrow lets the service do. */
  resolve(c: Connection, svc: Resource, target: Resource, ctx: ModelContext): void;
  /** Variables the container gets, named exactly as a function's are. */
  env(target: Resource, ctx: EmitContext): Record<string, unknown>;
}

/** An arrow with one meaning: fixed actions on the target, and one variable. */
function plain(to: string, intent: Intent, verbs: string[], doc: string, actions: string[], envSuffix: string, value: 'ref' | 'arn'): Access {
  return {
    to,
    intent,
    verbs: Object.fromEntries(verbs.map((v) => [v, { intent, doc: `${doc}.` }])),
    defaultDoc: doc.split(' ')[0],
    creates: `${actions.map((a) => `\`${a}\``).join(', ')} on the task role, ${envSuffix.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()} variable`,
    resolve: (c, svc, target, ctx) => grant(c, svc, target, actions, [ctx.arnSub(target)]),
    env: (target, ctx) => ({ [`${target.logicalId}${envSuffix}`]: value === 'ref' ? ctx.ref(target) : ctx.arn(target) }),
  };
}

const DYNAMO_READ = ['dynamodb:GetItem', 'dynamodb:BatchGetItem', 'dynamodb:Query', 'dynamodb:Scan', 'dynamodb:ConditionCheckItem'];
const DYNAMO_WRITE = ['dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem', 'dynamodb:BatchWriteItem'];
const ACCESS_VERBS: Record<string, VerbSpec> = {
  read: { intent: 'read', doc: 'Read only.' },
  write: { intent: 'write', doc: 'Write only.' },
  readwrite: { intent: 'readwrite', doc: 'Read and write.' },
};
/** What code passes as `SecretId`: the ARN, or the name of a secret that already exists. */
const secretId = (r: Resource) => externalOf(r) ?? `\${${r.logicalId}}`;

/** The same verbs, options, actions and variable names as the arrows that leave a function. */
const ACCESS: Access[] = [
  {
    to: TABLE, intent: 'readwrite', verbs: ACCESS_VERBS,
    defaultDoc: 'Read and write', creates: 'Exact item actions on the task role, table name variable',
    resolve(c, svc, t, ctx) {
      if (c.verb === undefined) {
        ctx.diag('AVZ306', `'${svc.label}' gets read and write access to '${t.label}' because the arrow has no label.`, [c], "Label the arrow 'read' or 'write' to grant less.", {
          title: 'Make this arrow read-only',
          edits: c.shapes.slice(0, 1).map((shape) => ({ op: 'setLabel' as const, shape, value: 'read' })),
        });
      }
      const actions = [...(c.intent !== 'write' ? DYNAMO_READ : []), ...(c.intent !== 'read' ? DYNAMO_WRITE : [])];
      grant(c, svc, t, actions, [ctx.arnSub(t), `${ctx.arnSub(t)}/index/*`]);
    },
    env: (t, ctx) => ({ [`${t.logicalId}TableName`]: ctx.ref(t) }),
  },
  {
    to: BUCKET, intent: 'readwrite', verbs: ACCESS_VERBS,
    options: {
      prefix: { type: 'string', doc: 'Limit access to keys that start with this.', example: 'out/' },
      delete: { type: 'boolean', doc: 'Also allow deleting objects.' },
      list: { type: 'boolean', doc: 'Also allow listing the bucket.' },
    },
    defaultDoc: 'Read and write', creates: '`s3:GetObject`, `s3:PutObject` on the task role; delete and list only if labelled',
    resolve(c, svc, b, ctx) {
      const prefix = typeof c.options['prefix'] === 'string' ? c.options['prefix'] : '';
      const actions = [...(c.intent !== 'write' ? ['s3:GetObject'] : []), ...(c.intent !== 'read' ? ['s3:PutObject'] : []), ...(c.options['delete'] === true ? ['s3:DeleteObject'] : [])];
      grant(c, svc, b, actions, [`${ctx.arnSub(b)}/${subText(prefix)}*`], prefix ? { scope: `${prefix}*` } : {});
      if (c.options['list'] === true) {
        grant(c, svc, b, ['s3:ListBucket'], [ctx.arnSub(b)], prefix ? { conditions: { StringLike: { 's3:prefix': [`${plainText(prefix)}*`] } }, scope: `${prefix}*` } : {});
      }
    },
    env: (b, ctx) => ({ [`${b.logicalId}BucketName`]: ctx.ref(b) }),
  },
  plain(QUEUE, 'send', ['send', 'write'], 'Send messages', ['sqs:SendMessage'], 'QueueUrl', 'ref'),
  plain(TOPIC, 'publish', ['publish', 'write'], 'Publish messages', ['sns:Publish'], 'TopicArn', 'arn'),
  plain(BUS, 'publish', ['publish', 'write'], 'Publish events', ['events:PutEvents'], 'BusName', 'ref'),
  {
    to: DATABASE, intent: 'connect', verbs: { connect: { intent: 'connect', doc: 'Open connections to the database.' } },
    defaultDoc: 'Connect', creates: 'Security group rule, secret access on the task role, connection variables',
    resolve(c, svc, db, ctx) {
      if (db.settings['external']) return;
      const net = vpcOf(db, ctx);
      if (net && !sameVpc(svc, db, ctx)) {
        ctx.diag('AVZ215', `'${svc.label}' connects to the database '${db.label}' but is not in the same VPC.`, [c], `Move '${svc.label}' inside '${net.label || 'the VPC'}' in the diagram.`);
        return;
      }
      grant(c, svc, db, ['secretsmanager:GetSecretValue'], [`\${${db.logicalId}.MasterUserSecret.SecretArn}`]);
    },
    env: (db, ctx) =>
      vpcOf(db, ctx)
        ? {
            [`${db.logicalId}SecretArn`]: { 'Fn::GetAtt': [db.logicalId, 'MasterUserSecret.SecretArn'] },
            [`${db.logicalId}Host`]: { 'Fn::GetAtt': [db.logicalId, 'Endpoint.Address'] },
            [`${db.logicalId}Port`]: { 'Fn::GetAtt': [db.logicalId, 'Endpoint.Port'] },
            [`${db.logicalId}Database`]: String(db.settings['database']),
          }
        : {},
  },
  {
    to: SECRET, intent: 'read', verbs: { read: { intent: 'read', doc: 'Read the value.' } },
    defaultDoc: 'Read', creates: '`secretsmanager:GetSecretValue` on that secret only, on the task role, and a variable with its ARN',
    resolve: (c, svc, s, ctx) => grant(c, svc, s, ['secretsmanager:GetSecretValue'], [ctx.arnSub(s)]),
    env: (s, ctx) => ({ [`${s.logicalId}SecretId`]: ctx.sub(secretId(s)) }),
  },
];
const accessTo = (kind: string) => ACCESS.find((a) => a.to === kind);

const QUEUE_CONSUME = ['sqs:ReceiveMessage', 'sqs:DeleteMessage', 'sqs:GetQueueAttributes', 'sqs:ChangeMessageVisibility'];

/** The arrows from queues that this service consumes, in a stable order. */
const consumed = (svc: Resource, ctx: ModelContext) => ctx.incoming(svc).filter((c) => ctx.resource(c.from).kind === QUEUE).sort((a, b) => (a.id < b.id ? -1 : 1));

/** Every variable the arrows give the container. Only arrows that granted something count. */
function arrowVariables(svc: Resource, ctx: EmitContext): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const c of ctx.outgoing(svc)) {
    const target = ctx.resource(c.to);
    if (c.grants.length > 0) Object.assign(out, accessTo(target.kind)?.env(target, ctx) ?? {});
  }
  for (const c of ctx.incoming(svc)) {
    const source = ctx.resource(c.from);
    if (c.grants.length > 0 && (source.kind === QUEUE || source.kind === SECRET)) Object.assign(out, accessTo(source.kind)?.env(source, ctx) ?? {});
  }
  return out;
}

// --------------------------------------------------------------------------------------------
// Load balancer routing

interface Route {
  c: Connection;
  svc: Resource;
  /** Undefined for the default route. */
  path?: string;
  priority?: number;
  targetGroup: string;
  /** The resource that ties the target group to the load balancer. The service waits for it. */
  attachedBy: string;
}

/** The listener that forwards to services: HTTPS when there is a certificate, HTTP otherwise. */
const forwardingListener = (lb: Resource) => `${lb.logicalId}${typeof lb.settings['certificate'] === 'string' ? 'Https' : 'Http'}Listener`;

/** Specific paths first, and the same number for the same path whatever else is drawn, so adding a route never renumbers another. */
function pathPriority(path: string): number {
  return (130 - Math.min(path.length, 128)) * 300 + (parseInt(shortHash(path, 6), 16) % 300) + 1;
}

/** What a load balancer forwards to, from its arrows to services in its VPC. */
function routesOf(lb: Resource, ctx: ModelContext): Route[] {
  return ctx
    .outgoing(lb)
    .filter((c) => ctx.resource(c.to).kind === ECS_SERVICE && deployable(ctx.resource(c.to), ctx) && sameVpc(lb, ctx.resource(c.to), ctx))
    .map((c) => {
      const path = typeof c.options['path'] === 'string' ? c.options['path'] : undefined;
      const id = pairId(ctx, c);
      return {
        c,
        svc: ctx.resource(c.to),
        targetGroup: `${id}TargetGroup`,
        attachedBy: path === undefined ? forwardingListener(lb) : `${id}ListenerRule`,
        ...(path === undefined ? {} : { path, priority: typeof c.options['priority'] === 'number' ? c.options['priority'] : pathPriority(path) }),
      };
    });
}

/** The routes that reach this service, from every load balancer that points at it. */
function routesTo(svc: Resource, ctx: ModelContext): Array<Route & { lb: Resource }> {
  const balancers = ctx.incoming(svc).map((c) => ctx.resource(c.from)).filter((r, i, all) => r.kind === LOAD_BALANCER && deployable(r, ctx) && all.indexOf(r) === i);
  return balancers.flatMap((lb) => routesOf(lb, ctx).filter((route) => route.svc.id === svc.id).map((route) => ({ ...route, lb })));
}

// ============================================================================================
// Kinds

const service = defineKind({
  kind: ECS_SERVICE,
  title: 'ECS service on Fargate',
  suffix: 'Service',
  stateful: false,
  cfnTypes: ['AWS::ECS::Service'],
  shapes: [{ resIcon: 'mxgraph.aws4.ecs' }, { resIcon: 'mxgraph.aws4.fargate' }, 'mxgraph.aws4.ecs_service', 'mxgraph.aws4.container_1'],
  settings: {
    image: { type: 'string', pattern: '^\\S+$', doc: 'Container image to run. Required. ${AWS::AccountId} and ${AWS::Region} may be used.', example: '111122223333.dkr.ecr.eu-west-1.amazonaws.com/orders:1.4.0' },
    cpu: { type: 'number', integer: true, min: 256, max: 16384, default: 256, doc: 'CPU units for each task: 256, 512, 1024, 2048, 4096, 8192 or 16384. 1024 is one vCPU.' },
    memory: { type: 'number', integer: true, min: 512, max: 122880, doc: 'Memory in MB for each task. Left out, the smallest size Fargate offers for the CPU.', example: '1024' },
    port: { type: 'number', integer: true, min: 1, max: 65535, default: 8080, doc: 'Port the container listens on.' },
    count: { type: 'number', integer: true, min: 0, default: 1, doc: 'How many tasks to run. Not used when a queue scales the service.' },
    env: { type: 'map', doc: 'Environment variables, written as env.NAME=value.', example: 'env.LOG_LEVEL=debug' },
    architecture: { type: 'string', enum: ['x86_64', 'arm64'], default: 'x86_64', doc: 'Processor architecture the image was built for.' },
    healthCheckPath: { type: 'string', pattern: '^/\\S*$', default: '/', doc: 'Path a load balancer requests to check that a task is healthy.' },
    logRetention: { type: 'number', integer: true, min: 1, max: 3653, default: 30, doc: 'Days the container logs are kept.' },
  },
  arnSub: (r) => `\${${r.logicalId}}`, // Ref of a service is its ARN.
  infer(r) {
    if ('memory' in r.settings) return;
    const size = FARGATE_SIZES[Number(r.settings['cpu'])];
    if (!size) return;
    r.settings['memory'] = size.min;
    r.settingSources['memory'] = 'inferred';
  },
  validate(r, ctx) {
    if (r.settings['external']) {
      problem(ctx, 'AVZ352', `Service '${r.label}' is marked external, but aws-viz can only create services.`, [r], 'Remove the property external.');
      return;
    }
    const net = requireVpc(r, 'Service', ctx);
    if (!hasImage(r)) {
      ctx.diag('AVZ203', `Service '${r.label}' has no image.`, [r], 'Set the property image to the container image to run, for example image=111122223333.dkr.ecr.eu-west-1.amazonaws.com/orders:1.4.0.');
    } else if (net && !isExternal(net) && net.settings['nat'] !== true && !PRIVATE_ECR.test(String(r.settings['image']))) {
      report(ctx, 'AVZ361', `The image of '${r.label}' is not in this account's ECR registry, and '${net.label || 'the VPC'}' has no NAT gateway, so tasks cannot pull it.`, [r], 'Push the image to ECR in this account and region, or set nat=true on the VPC.');
    }
    const cpu = Number(r.settings['cpu']);
    const memory = Number(r.settings['memory']);
    const size = FARGATE_SIZES[cpu];
    if (!size) ctx.diag('AVZ203', `cpu=${cpu} on '${r.label}' is not a size Fargate offers.`, [r], `Use one of ${Object.keys(FARGATE_SIZES).join(', ')}.`);
    else if (!memoryFits(cpu, memory)) {
      ctx.diag('AVZ203', `memory=${memory} on '${r.label}' is not offered with cpu=${cpu}.`, [r], `With cpu=${cpu}, memory is ${cpu === 256 ? '512, 1024 or 2048' : `${size.min} to ${size.max} in steps of ${size.step}`}.`);
    }
    if (!LOG_RETENTION.includes(Number(r.settings['logRetention']))) {
      ctx.diag('AVZ203', `logRetention=${String(r.settings['logRetention'])} on '${r.label}' is not a period CloudWatch Logs accepts.`, [r], `Use one of ${LOG_RETENTION.join(', ')}.`);
    }
  },
  emit: {
    sam(r, ctx) {
      const net = vpcOf(r, ctx);
      if (!net || !deployable(r, ctx)) return;
      const id = r.logicalId;
      const s = r.settings;
      const routes = routesTo(r, ctx);
      const queues = consumed(r, ctx);
      const tags = tagsOf(r);

      // One cluster for everything in the VPC. A cluster is only a name: it costs nothing by itself.
      // Container Insights is on only where queue scaling needs its count of running tasks.
      const scaledHere = ctx.model.resources.some((x) => x.kind === ECS_SERVICE && isSameVpc(vpcOf(x, ctx), net) && deployable(x, ctx) && consumed(x, ctx).length > 0);
      ctx.t.merge(['Resources', clusterId(net)], { Type: 'AWS::ECS::Cluster', ...(scaledHere ? { Properties: { ClusterSettings: [{ Name: 'containerInsights', Value: 'enabled' }] } } : {}) });

      ctx.t.resource(r.id, `${id}LogGroup`, { Type: 'AWS::Logs::LogGroup', DeletionPolicy: 'Delete', UpdateReplacePolicy: 'Delete', Properties: { RetentionInDays: s['logRetention'] } });

      // The execution role is what ECS uses to start the task: pull the image, write the logs. Nothing else.
      const assume = (extra: Record<string, unknown> = {}) => ({ Version: '2012-10-17', Statement: [{ Effect: 'Allow', Principal: { Service: 'ecs-tasks.amazonaws.com' }, Action: 'sts:AssumeRole', ...extra }] });
      ctx.t.resource(r.id, `${id}ExecutionRole`, {
        Type: 'AWS::IAM::Role',
        Properties: { AssumeRolePolicyDocument: assume(), ManagedPolicyArns: [{ 'Fn::Sub': 'arn:${AWS::Partition}:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy' }] },
      });
      // The task role is what the code in the container runs as: exactly what its arrows allow.
      const statements = grantsOf(r, ctx).map((g) => statementOf(g, ctx));
      ctx.t.resource(r.id, `${id}TaskRole`, {
        Type: 'AWS::IAM::Role',
        Properties: {
          AssumeRolePolicyDocument: assume({ Condition: { StringEquals: { 'aws:SourceAccount': { Ref: 'AWS::AccountId' } } } }),
          ...(statements.length > 0 ? { Policies: [{ PolicyName: 'Access', PolicyDocument: { Version: '2012-10-17', Statement: statements } }] } : {}),
        },
      });

      const variables: Record<string, unknown> = { EnvironmentName: { Ref: 'EnvironmentName' } };
      if (isPlainObject(s['env'])) for (const [k, v] of Object.entries(s['env'])) variables[k] = String(v);
      Object.assign(variables, arrowVariables(r, ctx));
      const image = String(s['image']);
      const listens = routes.length > 0 || r.settingSources['port'] === 'shape';
      ctx.t.resource(r.id, taskDefinitionId(r), {
        Type: 'AWS::ECS::TaskDefinition',
        Properties: {
          RequiresCompatibilities: ['FARGATE'],
          NetworkMode: 'awsvpc',
          Cpu: String(s['cpu']),
          Memory: String(s['memory']),
          RuntimePlatform: { CpuArchitecture: s['architecture'] === 'arm64' ? 'ARM64' : 'X86_64', OperatingSystemFamily: 'LINUX' },
          ExecutionRoleArn: { 'Fn::GetAtt': [`${id}ExecutionRole`, 'Arn'] },
          TaskRoleArn: { 'Fn::GetAtt': [`${id}TaskRole`, 'Arn'] },
          ContainerDefinitions: [
            {
              Name: CONTAINER,
              Image: image.includes('${') ? { 'Fn::Sub': image } : image,
              Essential: true,
              ...(listens ? { PortMappings: [{ ContainerPort: s['port'], Protocol: 'tcp' }] } : {}),
              Environment: Object.keys(variables).sort().map((Name) => ({ Name, Value: variables[Name] })),
              LogConfiguration: { LogDriver: 'awslogs', Options: { 'awslogs-group': { Ref: `${id}LogGroup` }, 'awslogs-region': { Ref: 'AWS::Region' }, 'awslogs-stream-prefix': CONTAINER } },
            },
          ],
        },
      });

      // Nothing reaches the tasks except the load balancers that point at the service; those rules are added by their arrows.
      ctx.t.resource(r.id, securityGroupOf(r), { Type: 'AWS::EC2::SecurityGroup', Properties: { GroupDescription: `Access for ${id}`, VpcId: vpcRef(net) } });

      const dependsOn = [...new Set([...fargateDependencies(net), ...routes.map((route) => route.attachedBy)])].sort();
      const props: Record<string, unknown> = {
        Cluster: { Ref: clusterId(net) },
        TaskDefinition: { Ref: taskDefinitionId(r) },
        LaunchType: 'FARGATE',
        // A queue-scaled service is sized by its scaling policy; setting a count here would undo it on every deployment.
        ...(queues.length > 0 ? {} : { DesiredCount: s['count'] }),
        // A deployment that never becomes healthy is stopped and the previous version restored.
        DeploymentConfiguration: { DeploymentCircuitBreaker: { Enable: true, Rollback: true }, MinimumHealthyPercent: 100, MaximumPercent: 200 },
        NetworkConfiguration: { AwsvpcConfiguration: { AssignPublicIp: 'DISABLED', Subnets: subnetIds(net), SecurityGroups: [{ Ref: securityGroupOf(r) }] } },
      };
      if (routes.length > 0) {
        props['LoadBalancers'] = routes.map((route) => ({ ContainerName: CONTAINER, ContainerPort: s['port'], TargetGroupArn: { Ref: route.targetGroup } }));
        props['HealthCheckGracePeriodSeconds'] = 60;
      }
      if (tags) {
        props['Tags'] = tags;
        props['PropagateTags'] = 'SERVICE';
      }
      ctx.t.resource(r.id, id, { Type: 'AWS::ECS::Service', ...(dependsOn.length > 0 ? { DependsOn: dependsOn } : {}), Properties: props });

      for (const route of routes) {
        ctx.t.resource(r.id, route.targetGroup, {
          Type: 'AWS::ElasticLoadBalancingV2::TargetGroup',
          Properties: {
            VpcId: vpcRef(net),
            Protocol: 'HTTP',
            Port: s['port'],
            // Fargate tasks have their own network interface, so they are registered by address.
            TargetType: 'ip',
            HealthCheckProtocol: 'HTTP',
            HealthCheckPath: s['healthCheckPath'],
            Matcher: { HttpCode: '200-399' },
            TargetGroupAttributes: [{ Key: 'deregistration_delay.timeout_seconds', Value: '30' }],
          },
        });
        // A separate rule, so that the two security groups never refer to each other.
        ctx.t.resource(r.id, `${pairId(ctx, route.c)}Ingress`, {
          Type: 'AWS::EC2::SecurityGroupIngress',
          Properties: { Description: `From ${route.lb.logicalId}`, GroupId: { Ref: securityGroupOf(r) }, IpProtocol: 'tcp', FromPort: s['port'], ToPort: s['port'], SourceSecurityGroupId: { Ref: securityGroupOf(route.lb) } },
        });
      }

      if (queues.length > 0) {
        const option = (name: string) => queues.map((c) => Number(c.options[name]));
        ctx.t.resource(r.id, `${id}ScalableTarget`, {
          Type: 'AWS::ApplicationAutoScaling::ScalableTarget',
          Properties: {
            ServiceNamespace: 'ecs',
            ScalableDimension: 'ecs:service:DesiredCount',
            ResourceId: { 'Fn::Sub': `service/\${${clusterId(net)}}/\${${id}.Name}` },
            MinCapacity: Math.min(...option('min')),
            MaxCapacity: Math.max(...option('max')),
          },
        });
      }
    },
  },
  docs: { summary: 'A container that runs all the time, on Fargate. Must be drawn inside a VPC. Its arrows mean what they mean from a function.' },
  since: '0.2',
});

const loadBalancer = defineKind({
  kind: LOAD_BALANCER,
  title: 'Application Load Balancer',
  suffix: 'LoadBalancer',
  stateful: false,
  cfnTypes: ['AWS::ElasticLoadBalancingV2::LoadBalancer'],
  shapes: [{ resIcon: 'mxgraph.aws4.elastic_load_balancing' }, 'mxgraph.aws4.application_load_balancer'],
  settings: {
    public: { type: 'boolean', default: true, doc: 'true is reachable from the internet. false is reachable only from inside the VPC.' },
    certificate: { type: 'string', pattern: '^arn:[a-z-]+:acm:[a-z0-9-]+:\\d{12}:certificate/[A-Za-z0-9-]+$', doc: 'ARN of an ACM certificate in the same region. With it the load balancer serves HTTPS and redirects HTTP to it.', example: 'arn:aws:acm:eu-west-1:111122223333:certificate/1a2b3c4d-0000-1111-2222-333344445555' },
  },
  arnSub: (r) => `\${${r.logicalId}}`, // Ref of a load balancer is its ARN.
  validate(r, ctx) {
    if (r.settings['external']) {
      problem(ctx, 'AVZ352', `Load balancer '${r.label}' is marked external, but aws-viz can only create load balancers.`, [r], 'Remove the property external.');
      return;
    }
    const net = requireVpc(r, 'Load balancer', ctx);
    if (net && r.settings['public'] === false) {
      if (isExternal(net)) ctx.diag('AVZ215', `Load balancer '${r.label}' is private, inside a VPC that already exists, whose address range aws-viz does not know.`, [r], 'Set public=true, or let aws-viz create the VPC.');
      else if (Number(net.settings['azs']) < 2) ctx.diag('AVZ215', `Load balancer '${r.label}' needs a VPC with at least two availability zones (azs=2).`, [r]);
    }
    if (typeof r.settings['certificate'] !== 'string') {
      report(ctx, 'AVZ360', `Load balancer '${r.label}' has no certificate, so it serves plain HTTP.`, [r], 'Set the property certificate to the ARN of an ACM certificate to serve HTTPS and redirect HTTP to it.');
    }
    const targets = ctx.outgoing(r).filter((c) => ctx.resource(c.to).kind === ECS_SERVICE);
    if (targets.length === 0) {
      problem(ctx, 'AVZ350', `Load balancer '${r.label}' has nothing to send requests to.`, [r], 'Draw an arrow from it to a service.');
      return;
    }
    const defaults = targets.filter((c) => typeof c.options['path'] !== 'string');
    if (defaults.length > 1) {
      problem(ctx, 'AVZ350', `Load balancer '${r.label}' has ${defaults.length} arrows without a path, but only one service can receive everything.`, defaults, "Give the others a path, for example 'path=/api/*'.");
    }
    const seen = new Map<number, Connection>();
    for (const route of routesOf(r, ctx)) {
      if (route.priority === undefined) continue;
      const other = seen.get(route.priority);
      if (other) problem(ctx, 'AVZ350', `Two routes of '${r.label}' have the priority ${route.priority}.`, [other, route.c], "Give them different numbers with the option 'priority'.");
      seen.set(route.priority, route.c);
    }
  },
  emit: {
    sam(r, ctx) {
      const net = vpcOf(r, ctx);
      if (!net || !deployable(r, ctx)) return;
      const id = r.logicalId;
      const isPublic = r.settings['public'] !== false;
      const certificate = typeof r.settings['certificate'] === 'string' ? r.settings['certificate'] : undefined;
      const routes = routesOf(r, ctx);
      const ports = certificate ? [80, 443] : [80];
      const from = isPublic ? { CidrIp: '0.0.0.0/0' } : { CidrIp: isExternal(net) ? net.settings['cidr'] : { 'Fn::GetAtt': [vpcId(net), 'CidrBlock'] } };
      ctx.t.resource(r.id, securityGroupOf(r), {
        Type: 'AWS::EC2::SecurityGroup',
        Properties: {
          GroupDescription: `Access to ${id}`,
          VpcId: vpcRef(net),
          SecurityGroupIngress: ports.map((port) => ({ IpProtocol: 'tcp', FromPort: port, ToPort: port, ...from })),
        },
      });
      const tags = tagsOf(r);
      const dependsOn = isPublic ? publicDependencies(net) : [];
      ctx.t.resource(r.id, id, {
        Type: 'AWS::ElasticLoadBalancingV2::LoadBalancer',
        ...(dependsOn.length > 0 ? { DependsOn: dependsOn } : {}),
        Properties: {
          Type: 'application',
          Scheme: isPublic ? 'internet-facing' : 'internal',
          Subnets: isPublic ? publicSubnetIds(net) : subnetIds(net),
          SecurityGroups: [{ Ref: securityGroupOf(r) }],
          LoadBalancerAttributes: [{ Key: 'routing.http.drop_invalid_header_fields.enabled', Value: 'true' }],
          ...(tags ? { Tags: tags } : {}),
        },
      });

      // Requests that match no path go to the service whose arrow has none, or get a 404.
      const fallback = routes.find((route) => route.path === undefined);
      const forward = fallback
        ? [{ Type: 'forward', TargetGroupArn: { Ref: fallback.targetGroup } }]
        : [{ Type: 'fixed-response', FixedResponseConfig: { StatusCode: '404', ContentType: 'text/plain', MessageBody: 'Not found' } }];
      if (certificate) {
        ctx.t.resource(r.id, `${id}HttpsListener`, {
          Type: 'AWS::ElasticLoadBalancingV2::Listener',
          Properties: { LoadBalancerArn: { Ref: id }, Port: 443, Protocol: 'HTTPS', SslPolicy: 'ELBSecurityPolicy-TLS13-1-2-2021-06', Certificates: [{ CertificateArn: certificate }], DefaultActions: forward },
        });
        ctx.t.resource(r.id, `${id}HttpListener`, {
          Type: 'AWS::ElasticLoadBalancingV2::Listener',
          Properties: { LoadBalancerArn: { Ref: id }, Port: 80, Protocol: 'HTTP', DefaultActions: [{ Type: 'redirect', RedirectConfig: { Protocol: 'HTTPS', Port: '443', StatusCode: 'HTTP_301' } }] },
        });
      } else {
        ctx.t.resource(r.id, `${id}HttpListener`, { Type: 'AWS::ElasticLoadBalancingV2::Listener', Properties: { LoadBalancerArn: { Ref: id }, Port: 80, Protocol: 'HTTP', DefaultActions: forward } });
      }
      for (const route of routes) {
        if (route.path === undefined) continue;
        ctx.t.resource(r.id, route.attachedBy, {
          Type: 'AWS::ElasticLoadBalancingV2::ListenerRule',
          Properties: {
            ListenerArn: { Ref: forwardingListener(r) },
            Priority: route.priority,
            Conditions: [{ Field: 'path-pattern', PathPatternConfig: { Values: [route.path] } }],
            Actions: [{ Type: 'forward', TargetGroupArn: { Ref: route.targetGroup } }],
          },
        });
      }
      ctx.t.merge(['Outputs', `${id}Url`], { Description: `Address of ${r.label}`, Value: { 'Fn::Sub': `${certificate ? 'https' : 'http'}://\${${id}.DNSName}` } });
    },
  },
  docs: { summary: 'Spreads HTTP requests over the tasks of the services it points at. Must be drawn inside a VPC.' },
  since: '0.2',
});

// ============================================================================================
// Connection rules

const fromService: ConnectionRule[] = ACCESS.map((a) =>
  defineConnection({
    from: ECS_SERVICE, to: a.to, intent: a.intent, verbs: a.verbs, options: a.options ?? {}, defaultDoc: a.defaultDoc, creates: a.creates, since: '0.2',
    resolve: (c, ctx) => a.resolve(c, ctx.resource(c.from), ctx.resource(c.to), ctx),
  }),
);

const rules: ConnectionRule[] = [
  defineConnection({
    from: CLIENT, to: LOAD_BALANCER, intent: 'document', options: {}, words: 'any', since: '0.2',
    defaultDoc: '–', creates: 'Nothing; documentation only',
  }),
  defineConnection({
    from: LOAD_BALANCER, to: ECS_SERVICE, intent: 'route', since: '0.2',
    verbs: { route: { intent: 'route', doc: 'Send requests to the service.' }, forward: { intent: 'route', doc: 'Send requests to the service.' } },
    options: {
      path: { type: 'string', pattern: '^/\\S*$', doc: 'Only requests whose path matches this pattern. Left out, the service receives everything no other arrow matches.', example: '/api/*' },
      priority: { type: 'number', integer: true, min: 1, max: 50000, doc: 'Order in which paths are tried, lowest first. Left out, longer paths are tried first.' },
    },
    defaultDoc: 'Every request', creates: "Target group, listener (or listener rule for a path), health check, and a security group rule on the service's port from the load balancer only",
    resolve(c, ctx) {
      const lb = ctx.resource(c.from);
      const svc = ctx.resource(c.to);
      const net = vpcOf(lb, ctx);
      if (net && vpcOf(svc, ctx) && !sameVpc(lb, svc, ctx)) {
        ctx.diag('AVZ215', `'${lb.label}' sends requests to '${svc.label}' but is not in the same VPC.`, [c], `Move '${svc.label}' inside '${net.label || 'the VPC'}' in the diagram.`);
      }
    },
  }),
  ...fromService,
  defineConnection({
    from: SECRET, to: ECS_SERVICE, intent: 'read', options: {}, since: '0.2',
    verbs: { read: { intent: 'read', doc: 'Read the value.' } },
    defaultDoc: 'Read', creates: accessTo(SECRET)!.creates,
    resolve: (c, ctx) => accessTo(SECRET)!.resolve(c, ctx.resource(c.to), ctx.resource(c.from), ctx),
  }),
  defineConnection({
    from: QUEUE, to: ECS_SERVICE, intent: 'consume', since: '0.2',
    verbs: { consume: { intent: 'consume', doc: 'Receive messages.' } },
    options: {
      min: { type: 'number', integer: true, min: 1, max: 10000, default: 1, doc: 'Fewest tasks.' },
      max: { type: 'number', integer: true, min: 1, max: 10000, default: 10, doc: 'Most tasks.' },
      messagesPerTask: { type: 'number', min: 1, default: 10, doc: 'Waiting messages each task should have. More than this adds tasks; fewer removes them.' },
    },
    defaultDoc: 'Consume, 1 to 10 tasks, 10 waiting messages per task',
    creates: 'Receive and delete on that queue on the task role, queue URL variable, scaling on the number of waiting messages per task',
    resolve(c, ctx) {
      const q = ctx.resource(c.from);
      const svc = ctx.resource(c.to);
      if (Number(c.options['max']) < Number(c.options['min'])) {
        ctx.diag('AVZ203', `The arrow from '${q.label}' to '${svc.label}' has max=${String(c.options['max'])}, less than min=${String(c.options['min'])}.`, [c]);
      }
      grant(c, svc, q, QUEUE_CONSUME, [ctx.arnSub(q)]);
    },
    emit: {
      sam(c, ctx) {
        const q = ctx.resource(c.from);
        const svc = ctx.resource(c.to);
        const net = vpcOf(svc, ctx);
        if (!net || !deployable(svc, ctx)) return;
        // The metric is kept under the name of the queue, and external= can also be its ARN or URL.
        const external = externalOf(q);
        const queueName = external !== undefined ? external.slice(Math.max(external.lastIndexOf('/'), external.lastIndexOf(':')) + 1) : { 'Fn::GetAtt': [q.logicalId, 'QueueName'] };
        ctx.t.resource(svc.id, `${pairId(ctx, c)}ScalingPolicy`, {
          Type: 'AWS::ApplicationAutoScaling::ScalingPolicy',
          Properties: {
            PolicyName: { 'Fn::Sub': `\${AWS::StackName}-${pairId(ctx, c)}` },
            PolicyType: 'TargetTrackingScaling',
            ScalingTargetId: { Ref: `${svc.logicalId}ScalableTarget` },
            TargetTrackingScalingPolicyConfiguration: {
              TargetValue: c.options['messagesPerTask'],
              ScaleOutCooldown: 60,
              ScaleInCooldown: 300,
              // Waiting messages divided by running tasks: the measure that falls as tasks are added.
              CustomizedMetricSpecification: {
                Metrics: [
                  { Id: 'waiting', Label: 'Messages waiting in the queue', ReturnData: false, MetricStat: { Stat: 'Sum', Metric: { Namespace: 'AWS/SQS', MetricName: 'ApproximateNumberOfMessagesVisible', Dimensions: [{ Name: 'QueueName', Value: queueName }] } } },
                  {
                    Id: 'running', Label: 'Tasks running', ReturnData: false,
                    MetricStat: { Stat: 'Average', Metric: { Namespace: 'ECS/ContainerInsights', MetricName: 'RunningTaskCount', Dimensions: [{ Name: 'ClusterName', Value: { Ref: clusterId(net) } }, { Name: 'ServiceName', Value: { 'Fn::GetAtt': [svc.logicalId, 'Name'] } }] } },
                  },
                  { Id: 'backlog', Label: 'Messages waiting per task', Expression: 'waiting / running', ReturnData: true },
                ],
              },
            },
          },
        });
      },
    },
  }),
];

/** ECS services on Fargate and the load balancers in front of them. */
export const ecs: Plugin = { name: 'aws-ecs', kinds: [service, loadBalancer], rules };
