import { Connection, Resource } from '../../model.js';
import { routeOf } from '../../labels.js';
import { nearest, shortHash, uniq } from '../../util.js';
import { ConnectionRule, defineConnection, defineKind, ModelContext, Plugin } from '../registry.js';
import { ENDPOINT, FUNCTION, grant, tagsOf, words } from './helpers.js';
import { USERPOOL, WORKFLOW, externalOf, problem } from './common.js';

// ============================================================================================
// Cognito user pools (E-12)

/** Lambda triggers a user pool can have. The name is the key in the pool's `LambdaConfig`. */
export const POOL_TRIGGERS: Record<string, { source: string }> = {
  PreSignUp: { source: 'PreSignUp_SignUp' },
  PostConfirmation: { source: 'PostConfirmation_ConfirmSignUp' },
  PreAuthentication: { source: 'PreAuthentication_Authentication' },
  PostAuthentication: { source: 'PostAuthentication_Authentication' },
  PreTokenGeneration: { source: 'TokenGeneration_HostedAuth' },
  CustomMessage: { source: 'CustomMessage_SignUp' },
  DefineAuthChallenge: { source: 'DefineAuthChallenge_Authentication' },
  CreateAuthChallenge: { source: 'CreateAuthChallenge_Authentication' },
  VerifyAuthChallengeResponse: { source: 'VerifyAuthChallengeResponse_Authentication' },
  UserMigration: { source: 'UserMigration_Authentication' },
};

/** The trigger a label word names, whatever its case. */
export function triggerNamed(word: string): string | undefined {
  const lower = word.toLowerCase().replace(/[^a-z]/g, '');
  return Object.keys(POOL_TRIGGERS).find((t) => t.toLowerCase() === lower);
}

function triggersOf(c: Connection): string[] {
  return words(c).map(triggerNamed).filter((t): t is string => t !== undefined);
}

export function clientIdOf(pool: Resource): string {
  return `${pool.logicalId}Client`;
}

/**
 * Scopes of an authorising arrow. `scopes=a,b` reaches us as the option `a` and the word `b`, because a comma
 * separates options in a label; both forms, and spaces, are accepted.
 */
export function scopesOf(c: Connection): string[] {
  const option = typeof c.options['scopes'] === 'string' ? c.options['scopes'].split(/[\s,]+/) : [];
  return [...new Set([...option, ...(option.length > 0 ? words(c) : [])].filter((s) => s !== ''))];
}

/** Arrows from user pools that authorise this HTTP endpoint. */
function authorisers(api: Resource, ctx: ModelContext): Connection[] {
  return ctx.incoming(api).filter((c) => ctx.resource(c.from).kind === USERPOOL);
}

/** The app client whose tokens an authorising arrow accepts. Undefined for the one aws-viz creates. */
const clientOf = (c: Connection): string | undefined => (typeof c.options['client'] === 'string' ? c.options['client'] : undefined);

/**
 * Name of the authoriser for an arrow. An authoriser accepts the tokens of its own clients on every route that uses
 * it, so arrows with different clients never share one. The first keeps the plain name.
 */
function authoriserId(c: Connection, ctx: ModelContext): string {
  const pool = ctx.resource(c.from);
  const all = ctx.outgoing(pool).filter((x) => ctx.resource(x.to).kind === ENDPOINT).map(clientOf);
  const clients = [...(all.includes(undefined) ? [undefined] : []), ...uniq(all.filter((x) => x !== undefined)).sort()];
  const client = clientOf(c);
  return `${pool.logicalId}${clients.indexOf(client) <= 0 ? '' : shortHash(client!, 6).toUpperCase()}Authorizer`;
}

const userPool = defineKind({
  kind: USERPOOL,
  title: 'Cognito user pool',
  suffix: 'UserPool',
  stateful: true,
  cfnTypes: ['AWS::Cognito::UserPool'],
  shapes: [{ resIcon: 'mxgraph.aws4.cognito' }],
  settings: {
    signIn: { type: 'string', enum: ['email', 'username'], default: 'email', doc: 'What people sign in with.' },
    selfSignUp: { type: 'boolean', default: true, doc: 'People can register themselves. false means only an administrator creates users.' },
    mfa: { type: 'string', enum: ['off', 'optional', 'required'], default: 'off', doc: 'Multi-factor authentication with an authenticator app.' },
  },
  refSub: (r) => `\${${r.logicalId}}`,
  arnSub: (r) => (externalOf(r) !== undefined ? `arn:\${AWS::Partition}:cognito-idp:\${AWS::Region}:\${AWS::AccountId}:userpool/${externalOf(r)}` : `\${${r.logicalId}.Arn}`),
  validate(r, ctx) {
    const seen = new Map<string, Connection>();
    for (const c of ctx.outgoing(r).filter((x) => ctx.resource(x.to).kind === FUNCTION)) {
      for (const t of triggersOf(c)) {
        const other = seen.get(t);
        if (other && other.id !== c.id) problem(ctx, 'AVZ350', `User pool '${r.label}' has two arrows for the trigger ${t}, but a pool has one function for each trigger.`, [other, c]);
        seen.set(t, c);
      }
    }
  },
  emit: {
    sam(r, ctx) {
      const out = ctx.outgoing(r);
      // The client that signs people in for the APIs this pool protects.
      const needsClient = out.some((c) => ctx.resource(c.to).kind !== FUNCTION && typeof c.options['client'] !== 'string');
      if (needsClient) {
        ctx.t.resource(r.id, clientIdOf(r), {
          Type: 'AWS::Cognito::UserPoolClient',
          Properties: { UserPoolId: ctx.ref(r), GenerateSecret: false, ExplicitAuthFlows: ['ALLOW_USER_SRP_AUTH', 'ALLOW_REFRESH_TOKEN_AUTH'], PreventUserExistenceErrors: 'ENABLED' },
        });
        ctx.t.merge(['Outputs', `${clientIdOf(r)}Id`], { Description: `App client of the user pool '${r.label}'`, Value: { Ref: clientIdOf(r) } });
      }
      if (externalOf(r) !== undefined) return;
      const s = r.settings;
      const props: Record<string, unknown> = { AdminCreateUserConfig: { AllowAdminCreateUserOnly: s['selfSignUp'] === false } };
      if (s['signIn'] === 'email') {
        props['UsernameAttributes'] = ['email'];
        props['AutoVerifiedAttributes'] = ['email'];
      }
      if (s['mfa'] === 'optional' || s['mfa'] === 'required') {
        props['MfaConfiguration'] = s['mfa'] === 'required' ? 'ON' : 'OPTIONAL';
        props['EnabledMfas'] = ['SOFTWARE_TOKEN_MFA'];
      }
      const tags = tagsOf(r);
      if (tags) props['UserPoolTags'] = Object.fromEntries(tags.map((t) => [t.Key, t.Value]));
      ctx.t.resource(r.id, r.logicalId, { Type: 'AWS::Cognito::UserPool', DeletionPolicy: 'Retain', UpdateReplacePolicy: 'Retain', Properties: props });
      ctx.t.merge(['Outputs', `${r.logicalId}Id`], { Description: `ID of the user pool '${r.label}'`, Value: { Ref: r.logicalId } });
    },
  },
  docs: { summary: 'A directory of users. It can authorise HTTP routes and call functions at points in sign-up and sign-in.' },
  since: '0.2',
});

const USER_SAMPLE = { version: '1', region: 'us-east-1', userPoolId: 'us-east-1_EXAMPLE', userName: 'example-user', callerContext: { awsSdkVersion: 'aws-sdk-unknown-unknown', clientId: 'example-client' }, request: { userAttributes: { email: 'user@example.com' } }, response: {} };

const rules: ConnectionRule[] = [
  defineConnection({
    from: USERPOOL, to: ENDPOINT, intent: 'authorize', words: 'any', since: '0.2',
    options: {
      scopes: { type: 'string', doc: 'Scopes the token must have, separated by commas.', example: 'orders/read,orders/write' },
      client: { type: 'string', pattern: '^[A-Za-z0-9+]+$', doc: 'ID of an existing app client whose tokens are accepted. Left out, an app client is created.' },
    },
    defaultDoc: 'Authorise every request with a token from the pool', creates: 'JWT authoriser on the route, and an app client',
    resolve(c, ctx) {
      const api = ctx.resource(c.to);
      const pool = ctx.resource(c.from);
      if (api.settings['apiType'] === 'websocket' || !routeOf(api)) {
        ctx.diag('AVZ301', `'${api.label}' is not an HTTP route, and a user pool can only authorise HTTP routes.`, [c], "Name the endpoint with a method and path, such as 'GET /orders'.");
        return;
      }
      if (authorisers(api, ctx).length > 1 && authorisers(api, ctx)[0].id !== c.id) {
        problem(ctx, 'AVZ350', `'${api.label}' is authorised by more than one user pool, but a route has one authoriser.`, authorisers(api, ctx));
      }
      if (typeof c.options['scopes'] !== 'string' && words(c).length > 0) {
        ctx.diag('AVZ302', `On the arrow '${pool.label}' → '${api.label}': '${words(c).join(' ')}' is not understood.`, [c], 'This arrow accepts the options scopes and client, written as key=value.');
      }
    },
    emit: {
      sam(c, ctx) {
        const pool = ctx.resource(c.from);
        const api = ctx.resource(c.to);
        const route = routeOf(api);
        const targets = ctx.outgoing(api);
        // With no target there is no route, and so nothing to protect.
        if (!route || api.settings['apiType'] === 'websocket' || targets.length === 0 || authorisers(api, ctx)[0]?.id !== c.id) return;
        const name = authoriserId(c, ctx);
        const audience = clientOf(c) ?? { Ref: clientIdOf(pool) };
        ctx.t.merge(['Resources', 'HttpApiResource', 'Properties', 'Auth', 'Authorizers', name], {
          IdentitySource: '$request.header.Authorization',
          JwtConfiguration: { issuer: { 'Fn::Sub': `https://cognito-idp.\${AWS::Region}.amazonaws.com/${ctx.refSub(pool)}` }, audience: [audience] },
        });
        const scopes = scopesOf(c);
        for (const t of targets) {
          const target = ctx.resource(t.to);
          if (target.kind === FUNCTION) {
            const auth: Record<string, unknown> = { Authorizer: name };
            if (scopes.length > 0) auth['AuthorizationScopes'] = scopes;
            ctx.t.merge(['Resources', target.logicalId, 'Properties', 'Events', t.eventName ?? `${api.logicalId}Api`, 'Properties', 'Auth'], auth);
          } else if (target.kind === WORKFLOW) {
            const method = route.method === 'ANY' ? 'x-amazon-apigateway-any-method' : route.method.toLowerCase();
            ctx.t.merge(['Resources', 'HttpApiResource', 'Properties', 'DefinitionBody', 'paths', route.path, method, 'security'], [{ [name]: scopes }]);
          }
        }
      },
    },
  }),
  defineConnection({
    from: USERPOOL, to: FUNCTION, intent: 'trigger', words: 'any', options: {}, since: '0.2',
    defaultDoc: 'Error: the label must name a trigger, such as PreSignUp', creates: 'Lambda trigger on the pool, and permission for that pool only to invoke the function',
    resolve(c, ctx) {
      const pool = ctx.resource(c.from);
      const fn = ctx.resource(c.to);
      const names = Object.keys(POOL_TRIGGERS);
      if (words(c).length === 0) {
        ctx.diag('AVZ302', `The arrow from user pool '${pool.label}' to '${fn.label}' does not say which trigger the function handles.`, [c], `Label the arrow with one of: ${names.join(', ')}.`);
        return;
      }
      let known = 0;
      for (const w of words(c)) {
        if (triggerNamed(w)) {
          known++;
          continue;
        }
        const guess = nearest(w, names);
        ctx.diag('AVZ302', `On the arrow '${pool.label}' → '${fn.label}': '${w}' is not a user pool trigger.`, [c], guess ? `Did you mean '${guess}'?` : `Triggers: ${names.join(', ')}.`);
      }
      if (known === 0) return;
      if (externalOf(pool) !== undefined) {
        problem(ctx, 'AVZ352', `User pool '${pool.label}' already exists (external=), so its triggers can't be set from the diagram.`, [c], 'Set the trigger on the pool where it is defined, or let aws-viz create the pool.');
        return;
      }
      grant(c, pool, fn, ['lambda:InvokeFunction'], [ctx.arnSub(fn)]);
    },
    emit: {
      sam(c, ctx) {
        if (c.grants.length === 0) return;
        const pool = ctx.resource(c.from);
        const fn = ctx.resource(c.to);
        for (const t of triggersOf(c)) {
          ctx.t.merge(['Resources', pool.logicalId, 'Properties', 'LambdaConfig', t], ctx.arn(fn));
          // Only this pool may invoke the function.
          ctx.t.resource(pool.id, `${pool.logicalId}${t}Permission`, {
            Type: 'AWS::Lambda::Permission',
            Properties: { Action: 'lambda:InvokeFunction', FunctionName: ctx.ref(fn), Principal: 'cognito-idp.amazonaws.com', SourceArn: ctx.arn(pool) },
          });
        }
      },
    },
    trigger(c, ctx) {
      const triggers = triggersOf(c);
      if (triggers.length === 0) return undefined;
      const types = triggers.map((t) => `${t}TriggerEvent`);
      return {
        type: types.join(' | '),
        result: types.join(' | '),
        imports: types,
        sample: { ...USER_SAMPLE, triggerSource: POOL_TRIGGERS[triggers[0]].source },
        what: `the ${triggers.join(' and ')} trigger of '${ctx.resource(c.from).label}'`,
        // Cognito expects the event back, with the response filled in.
        ret: 'event',
        pyReturn: 'event',
      };
    },
  }),
];

/** Cognito: a user pool, the routes it protects and the functions it calls. */
export const cognito: Plugin = { name: 'aws-cognito', kinds: [userPool], rules };
