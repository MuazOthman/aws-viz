import { recordedValue } from '../../lock.js';
import { Connection, Resource } from '../../model.js';
import { shortHash } from '../../util.js';
import { ConnectionRule, defineConnection, defineKind, ModelContext, Plugin } from '../registry.js';
import { CLIENT, FUNCTION, TABLE, fromTemplate, grant, tagsOf, words } from './helpers.js';
import { GRAPHQL, USERPOOL, distinctNames, emitServiceRole, externalOf, problem, statementOf } from './common.js';

// ============================================================================================
// AppSync (E-15)
//
// The schema is yours: aws-viz points the API at the file and never writes it. Each arrow from the API is a
// data source with a role limited to its target. An arrow to a function whose label names fields, such as
// `Query.getItem`, also attaches a direct Lambda resolver to each. Resolvers for tables need code that only
// you can write, so those are attached by you, to the data source aws-viz creates.

const DYNAMO_READ = ['dynamodb:GetItem', 'dynamodb:BatchGetItem', 'dynamodb:Query', 'dynamodb:Scan'];
const DYNAMO_WRITE = ['dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem', 'dynamodb:BatchWriteItem'];

const FIELD = /^([_A-Za-z][_0-9A-Za-z]*)\.([_A-Za-z][_0-9A-Za-z]*)$/;

/** `Query.getItem` in a label names a field to resolve. */
export function fieldsOf(c: Connection): Array<{ type: string; field: string }> {
  return words(c).flatMap((w) => {
    const m = FIELD.exec(w);
    return m ? [{ type: m[1], field: m[2] }] : [];
  });
}

const apiId = (r: Resource): string => externalOf(r) ?? `\${${r.logicalId}.ApiId}`;
const apiArn = (r: Resource): string => (externalOf(r) !== undefined ? `arn:\${AWS::Partition}:appsync:\${AWS::Region}:\${AWS::AccountId}:apis/${externalOf(r)}` : `\${${r.logicalId}.Arn}`);
const schemaId = (r: Resource): string => `${r.logicalId}Schema`;
export const dataSourceId = (api: Resource, target: Resource): string => `${api.logicalId}${target.logicalId}DataSource`;

/** Logical ID of the resolver of each field. `Query.getItem` and `Query.GetItem` are two fields, so they get two names. */
function resolverIds(api: Resource, ctx: ModelContext): Map<string, string> {
  const keys = [...new Set(ctx.outgoing(api).filter((c) => ctx.resource(c.to).kind === FUNCTION).flatMap(fieldsOf).map((f) => `${f.type}.${f.field}`))];
  const name = (key: string) => {
    const [type, field] = key.split('.');
    return `${api.logicalId}${type}${field.charAt(0).toUpperCase()}${field.slice(1)}`;
  };
  return distinctNames(
    keys,
    (key) => `${name(key)}Resolver`,
    (key) => `${name(key)}${shortHash(key, 6).toUpperCase()}Resolver`,
    (key, id) => `${String(recordedValue(ctx.model, `/Resources/${id}/Properties/TypeName`))}.${String(recordedValue(ctx.model, `/Resources/${id}/Properties/FieldName`))}` === key,
  );
}

const graphqlApi = defineKind({
  kind: GRAPHQL,
  title: 'AppSync GraphQL API',
  suffix: 'GraphqlApi',
  stateful: false,
  cfnTypes: ['AWS::AppSync::GraphQLApi'],
  shapes: [{ resIcon: 'mxgraph.aws4.appsync' }],
  settings: {
    schema: { type: 'string', default: 'schema.graphql', doc: 'Path of your GraphQL schema file, relative to the project. aws-viz never writes it; `sam deploy` uploads it.', example: 'graphql/schema.graphql' },
    tracing: { type: 'boolean', doc: 'X-Ray tracing.' },
  },
  refSub: apiId,
  arnSub: apiArn,
  validate(r, ctx) {
    const pools = ctx.incoming(r).filter((c) => ctx.resource(c.from).kind === USERPOOL);
    if (pools.length > 1) problem(ctx, 'AVZ350', `GraphQL API '${r.label}' is authorised by ${pools.length} user pools, but aws-viz sets up one.`, [r, ...pools]);
    const seen = new Map<string, Connection>();
    for (const c of ctx.outgoing(r)) {
      for (const f of fieldsOf(c)) {
        const key = `${f.type}.${f.field}`;
        const other = seen.get(key);
        if (other && other.id !== c.id) problem(ctx, 'AVZ350', `GraphQL API '${r.label}' has two arrows that resolve ${key}, but a field has one resolver.`, [other, c]);
        seen.set(key, c);
      }
    }
  },
  emit: {
    sam(r, ctx) {
      const external = externalOf(r) !== undefined;
      if (!external) {
        const pool = ctx.incoming(r).map((c) => ctx.resource(c.from)).find((x) => x.kind === USERPOOL);
        // Without a user pool, callers sign requests with IAM. Nothing is open to the internet by default.
        const props: Record<string, unknown> = { Name: { 'Fn::Sub': `\${EnvironmentName}-${r.logicalId}` }, AuthenticationType: pool ? 'AMAZON_COGNITO_USER_POOLS' : 'AWS_IAM' };
        if (pool) props['UserPoolConfig'] = { UserPoolId: ctx.ref(pool), AwsRegion: { Ref: 'AWS::Region' }, DefaultAction: 'ALLOW' };
        if (r.settings['tracing'] === true) props['XrayEnabled'] = true;
        const tags = tagsOf(r);
        if (tags) props['Tags'] = tags;
        ctx.t.resource(r.id, r.logicalId, { Type: 'AWS::AppSync::GraphQLApi', Properties: props });
        ctx.t.resource(r.id, schemaId(r), { Type: 'AWS::AppSync::GraphQLSchema', Properties: { ApiId: ctx.sub(apiId(r)), DefinitionS3Location: fromTemplate(ctx.config.template, String(r.settings['schema'])) } });
        ctx.t.merge(['Outputs', `${r.logicalId}Url`], { Description: `GraphQL endpoint of '${r.label}'`, Value: { 'Fn::GetAtt': [r.logicalId, 'GraphQLUrl'] } });
      }
      // One data source and one role for each target, however many arrows point at it.
      const targets = new Map<string, Connection[]>();
      for (const c of ctx.outgoing(r)) (targets.get(c.to) ?? targets.set(c.to, []).get(c.to)!).push(c);
      const names = resolverIds(r, ctx);
      const written = new Set<string>();
      for (const [to, arrows] of targets) {
        const target = ctx.resource(to);
        if (target.kind !== TABLE && target.kind !== FUNCTION) continue;
        const source = dataSourceId(r, target);
        const role = `${source}Role`;
        emitServiceRole(ctx, r.id, role, 'appsync.amazonaws.com', arrows.flatMap((c) => c.grants).map((g) => statementOf(g, ctx)));
        const props: Record<string, unknown> = { ApiId: ctx.sub(apiId(r)), Name: target.logicalId, ServiceRoleArn: { 'Fn::GetAtt': [role, 'Arn'] } };
        if (target.kind === TABLE) {
          props['Type'] = 'AMAZON_DYNAMODB';
          props['DynamoDBConfig'] = { TableName: ctx.ref(target), AwsRegion: { Ref: 'AWS::Region' } };
        } else {
          props['Type'] = 'AWS_LAMBDA';
          props['LambdaConfig'] = { LambdaFunctionArn: ctx.arn(target) };
        }
        ctx.t.resource(r.id, source, { Type: 'AWS::AppSync::DataSource', Properties: props });
        if (target.kind !== FUNCTION) continue;
        for (const f of arrows.flatMap(fieldsOf)) {
          if (written.has(`${f.type}.${f.field}`)) continue; // Reported by validate, unless it is the same arrow drawn twice.
          written.add(`${f.type}.${f.field}`);
          // No mapping templates: the function receives the whole request and its result is the field's value.
          const body: Record<string, unknown> = {
            Type: 'AWS::AppSync::Resolver',
            Properties: { ApiId: ctx.sub(apiId(r)), TypeName: f.type, FieldName: f.field, Kind: 'UNIT', DataSourceName: { 'Fn::GetAtt': [source, 'Name'] } },
          };
          // The field must exist before a resolver can be attached to it.
          if (!external) body['DependsOn'] = [schemaId(r)];
          ctx.t.resource(r.id, names.get(`${f.type}.${f.field}`)!, body);
        }
      }
    },
  },
  docs: { summary: 'A GraphQL API. The schema file is yours; each arrow is a data source, and an arrow to a function can name the fields it resolves.' },
  since: '0.2',
});

const RESOLVER_SAMPLE = { arguments: {}, identity: null, source: null, request: { headers: {}, domainName: null }, prev: null, info: { selectionSetList: [], selectionSetGraphQL: '', parentTypeName: 'Query', fieldName: 'example', variables: {} }, stash: {} };

const rules: ConnectionRule[] = [
  defineConnection({
    from: CLIENT, to: GRAPHQL, intent: 'document', options: {}, words: 'any', since: '0.2',
    defaultDoc: '–', creates: 'Nothing; documentation only',
  }),
  defineConnection({
    from: USERPOOL, to: GRAPHQL, intent: 'authorize', options: {}, since: '0.2',
    defaultDoc: 'Authorise every request with a token from the pool', creates: 'User pool authentication on the API',
  }),
  defineConnection({
    from: GRAPHQL, to: TABLE, intent: 'readwrite', options: {}, since: '0.2',
    verbs: {
      read: { intent: 'read', doc: 'Read only.' },
      write: { intent: 'write', doc: 'Write only.' },
      readwrite: { intent: 'readwrite', doc: 'Read and write.' },
    },
    defaultDoc: 'Read and write', creates: 'Data source and a role with exact item actions. Resolvers are yours',
    resolve(c, ctx) {
      const api = ctx.resource(c.from);
      const t = ctx.resource(c.to);
      if (c.verb === undefined) {
        ctx.diag('AVZ306', `'${api.label}' gets read and write access to '${t.label}' because the arrow has no label.`, [c], "Label the arrow 'read' or 'write' to grant less.", {
          title: 'Make this arrow read-only',
          edits: c.shapes.slice(0, 1).map((shape) => ({ op: 'setLabel' as const, shape, value: 'read' })),
        });
      }
      const actions = [...(c.intent !== 'write' ? DYNAMO_READ : []), ...(c.intent !== 'read' ? DYNAMO_WRITE : [])];
      grant(c, api, t, actions, [ctx.arnSub(t), `${ctx.arnSub(t)}/index/*`]);
    },
  }),
  defineConnection({
    from: GRAPHQL, to: FUNCTION, intent: 'resolve', options: {}, words: 'any', since: '0.2',
    defaultDoc: 'Data source only', creates: 'Data source, a role with `lambda:InvokeFunction`, and a resolver for each `Type.field` in the label',
    resolve(c, ctx: ModelContext) {
      const api = ctx.resource(c.from);
      const fn = ctx.resource(c.to);
      for (const w of words(c)) {
        if (!FIELD.test(w)) ctx.diag('AVZ302', `On the arrow '${api.label}' → '${fn.label}': '${w}' is not a field.`, [c], "Name the fields this function resolves as Type.field, for example 'Query.getItem'. Put each on its own line.");
      }
      grant(c, api, fn, ['lambda:InvokeFunction'], [ctx.arnSub(fn)]);
    },
    trigger(c, ctx) {
      const fields = fieldsOf(c).map((f) => `${f.type}.${f.field}`);
      return {
        type: 'AppSyncResolverEvent<Record<string, unknown>>',
        result: 'unknown',
        imports: ['AppSyncResolverEvent'],
        sample: RESOLVER_SAMPLE,
        what: fields.length > 0 ? `${fields.join(', ')} of '${ctx.resource(c.from).label}'` : `resolvers of '${ctx.resource(c.from).label}'`,
        ret: 'null',
        pyReturn: '{}',
      };
    },
  }),
];

/** AppSync: a GraphQL API and its data sources. */
export const appsync: Plugin = { name: 'aws-appsync', kinds: [graphqlApi], rules };
