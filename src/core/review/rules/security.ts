import { BUCKET, CLIENT, ENDPOINT, FUNCTION } from '../../kinds/aws/helpers.js';
import { parseHttpRoute } from '../../labels.js';
import { USERPOOL } from '../../kinds/aws/common.js';
import type { AppModel, Grant, Resource } from '../../model.js';
import { getAt, isPlainObject, stableStringify } from '../../util.js';
import { accept, asList, BuiltInRule, find, isExternal, quoteSome, ReviewContext, setPropertyFix, TemplateResource } from '../context.js';

// ---------------------------------------------------------------------------------------------
// Wildcards

/** `*`, `s3:*`: every action, or every action of a service. */
export function isWildcardAction(action: string): boolean {
  const a = action.trim();
  return a === '*' || /^[A-Za-z0-9-]+:\*$/.test(a);
}

/**
 * True for a resource that means "everything": `*`, or an ARN whose resource part is `*` or
 * `type/*` (every table, every function). `${Bucket.Arn}/*`, the objects of one bucket, is normal.
 */
export function isWildcardResource(resource: string): boolean {
  const plain = resource.replace(/\$\{[^}]*\}/g, 'X').trim();
  if (plain === '*') return true;
  if (!plain.startsWith('arn:')) return false;
  const parts = plain.split(':');
  if (parts.length < 6) return false;
  const service = parts[2];
  const rest = parts.slice(5).join(':');
  if (rest === '*') return true;
  // S3 ARNs have no account or type: `bucket/*` is one bucket, `*` and `*/*` are every bucket.
  if (service === 's3') return rest.startsWith('*');
  return /^[A-Za-z-]+[/:]\*$/.test(rest);
}

// ---------------------------------------------------------------------------------------------
// Secrets in variables

const SECRET_NAME = /(pass(word|wd)?|secret|token|api[-_]?key|private[-_]?key|credential)/i;
const REFERENCE_NAME = /(name|arn|id|path|ref)$/i;

/** Why a variable is a secret in plain sight, or undefined if it is fine. */
export function plainSecret(name: string, value: unknown): 'resolved' | 'literal' | undefined {
  if (typeof value !== 'string' || value === '') return undefined;
  if (!SECRET_NAME.test(name) || REFERENCE_NAME.test(name)) return undefined;
  if (/^\{\{resolve:/i.test(value)) return 'resolved';
  // An ARN or a reference is a pointer to the secret, which is what we recommend.
  if (/^(arn:|\$\{|true$|false$|\d+$)/i.test(value)) return undefined;
  return 'literal';
}

function secretMessage(why: 'resolved' | 'literal', subject: string, name: string): string {
  return why === 'resolved'
    ? `${subject} resolves a secret into the plain variable '${name}' when it is deployed, where anyone who can view the function can read it.`
    : `${subject} keeps what looks like a secret in the plain variable '${name}'.`;
}

const SECRET_HINT = (code: string) =>
  `Pass the name or ARN of the secret instead (for example env.DB_SECRET_ARN) and read it from Secrets Manager or Parameter Store when the function runs, or ${accept(code)}.`;

// ---------------------------------------------------------------------------------------------
// Policies in a template

interface Statement {
  actions: string[];
  resources: string;
  conditions: string;
}

function statementsOf(policy: unknown): Array<Record<string, unknown>> | undefined {
  if (!isPlainObject(policy)) return undefined;
  const doc = isPlainObject(policy['PolicyDocument']) ? policy['PolicyDocument'] : policy;
  if (doc['Statement'] === undefined) return undefined;
  return asList(doc['Statement']).filter(isPlainObject);
}

function normalise(st: Record<string, unknown>): Statement {
  return {
    actions: asList(st['Action'] ?? (st['NotAction'] !== undefined ? '*' : undefined)).map(String),
    resources: stableStringify(asList(st['Resource'] ?? st['NotResource']).map((r) => stableStringify(r)).sort()),
    conditions: stableStringify(st['Condition'] ?? null),
  };
}

function isIntrinsicValue(v: Record<string, unknown>): boolean {
  const keys = Object.keys(v);
  return keys.length === 1 && (keys[0] === 'Ref' || keys[0].startsWith('Fn::'));
}

interface Extra {
  text: string;
  actions: string[];
  resources: string[];
  conditions?: Record<string, unknown>;
}

const resourceText = (v: unknown): string => {
  if (typeof v === 'string') return v;
  if (isPlainObject(v)) {
    if (typeof v['Ref'] === 'string') return `\${${v['Ref']}}`;
    if (Array.isArray(v['Fn::GetAtt'])) return `\${${v['Fn::GetAtt'].join('.')}}`;
    if (typeof v['Fn::Sub'] === 'string') return v['Fn::Sub'];
  }
  return JSON.stringify(v) ?? '*';
};

/** What the policies on disk allow that the wanted policies do not, as short descriptions. */
export function extraAccess(current: unknown, wanted: unknown): string[] {
  return extraStatements(current, wanted).map((e) => e.text);
}

function extraStatements(current: unknown, wanted: unknown): Extra[] {
  const wantedList = asList(wanted);
  const wantedNames = new Set(wantedList.filter((p) => !statementsOf(p)).map((p) => stableStringify(p)));
  const wantedStatements = wantedList.flatMap((p) => statementsOf(p) ?? []).filter((st) => st['Effect'] !== 'Deny').map(normalise);
  const extra: Extra[] = [];
  const named = (text: string, name: string) => extra.push({ text, actions: [`policy ${name}`], resources: ['what the policy names'] });
  for (const policy of asList(current)) {
    const statements = statementsOf(policy);
    if (!statements) {
      if (wantedNames.has(stableStringify(policy))) continue;
      if (typeof policy === 'string') named(`the managed policy ${policy}`, policy);
      else if (isPlainObject(policy) && !isIntrinsicValue(policy) && Object.keys(policy).length === 1) named(`the policy template ${Object.keys(policy)[0]}`, Object.keys(policy)[0]);
      else named(`the policy ${stableStringify(policy)}`, resourceText(policy));
      continue;
    }
    for (const st of statements) {
      if (st['Effect'] === 'Deny') continue;
      const mine = normalise(st);
      if (mine.actions.length === 0) continue;
      const allowed = new Set(wantedStatements.filter((w) => w.resources === mine.resources && w.conditions === mine.conditions).flatMap((w) => w.actions));
      const more = mine.actions.filter((a) => !allowed.has(a));
      if (more.length === 0) continue;
      extra.push({
        text: st['NotAction'] !== undefined ? 'every action except those in NotAction' : more.join(', '),
        actions: more,
        resources: st['Resource'] === undefined && st['NotResource'] !== undefined ? ['*'] : asList(st['Resource']).map(resourceText),
        ...(isPlainObject(st['Condition']) ? { conditions: st['Condition'] } : {}),
      });
    }
  }
  return extra;
}

const policiesOf = (template: unknown, logicalId: string): unknown => getAt(template, ['Resources', logicalId, 'Properties', 'Policies']);

/**
 * The access that hand edits of the template give to functions, beyond what their arrows give, as grants for
 * `permissionDiff`. The templates are the ones for `review`.
 */
export function accessByHand(model: AppModel, template: unknown, currentTemplate: unknown): Grant[] {
  if (!isPlainObject(template) || !isPlainObject(currentTemplate)) return [];
  return model.resources
    .filter((r) => r.kind === FUNCTION && getAt(currentTemplate, ['Resources', r.logicalId]) !== undefined && getAt(template, ['Resources', r.logicalId]) !== undefined)
    .flatMap((r) =>
      extraStatements(policiesOf(currentTemplate, r.logicalId), policiesOf(template, r.logicalId)).map(({ text: _, ...e }): Grant => ({ principal: r.id, ...e, scope: 'by hand in the template' })),
    );
}

// ---------------------------------------------------------------------------------------------

/** The logical ID of the one HTTP API that all routes share. */
const HTTP_API = 'HttpApiResource';

/** Whether the route of `endpoint` to `fn` asks who is calling. The API's own authorisers only do that if one is the default. */
function hasAuthoriser(ctx: ReviewContext, endpoint: Resource, fn: Resource): boolean {
  if (!ctx.hasTemplate) return ctx.incoming(endpoint).some((c) => find(ctx, c.from)?.kind === USERPOOL);
  const route = parseHttpRoute(endpoint.label);
  const eventIn = (template: Record<string, TemplateResource>): Record<string, unknown> | undefined => {
    const events = getAt(template[fn.logicalId], ['Properties', 'Events']);
    const http = (isPlainObject(events) ? Object.values(events) : []).filter(isPlainObject).filter((e) => e['Type'] === 'HttpApi' && isPlainObject(e['Properties'])).map((e) => e['Properties'] as Record<string, unknown>);
    return http.find((p) => route !== undefined && p['Path'] === route.path && String(p['Method']).toUpperCase() === route.method.toUpperCase());
  };
  const own = getAt(eventIn(ctx.onDisk) ?? eventIn(ctx.wanted), ['Auth', 'Authorizer']);
  if (own !== undefined && own !== null) return own !== 'NONE';
  const byDefault = ctx.templateValue(HTTP_API, ['Properties', 'Auth', 'DefaultAuthorizer']) ?? ctx.templateRoot(['Globals', 'HttpApi', 'Auth', 'DefaultAuthorizer']);
  return byDefault !== undefined && byDefault !== null && byDefault !== 'NONE';
}

function httpEndpoints(ctx: ReviewContext): Resource[] {
  return ctx.model.resources.filter((r) => r.kind === ENDPOINT && r.settings['apiType'] === 'http' && !isExternal(r) && ctx.outgoing(r).some((c) => find(ctx, c.to)?.kind === FUNCTION));
}

function refersTo(value: unknown, logicalId: string): boolean {
  const text = JSON.stringify(value ?? null);
  return text.includes(`"${logicalId}"`) || text.includes(`\${${logicalId}}`) || text.includes(`\${${logicalId}.`);
}

export const securityRules: BuiltInRule[] = [
  {
    code: 'AVZ501',
    severity: 'warning',
    area: 'security',
    status: 'implemented',
    title: 'Permission uses a wildcard',
    explain: "An arrow grants every action of a service, or access to every resource of a kind, instead of the one resource it points at. Access to the objects of one bucket ('bucket/*') is normal and is not reported.",
    check(ctx) {
      for (const c of ctx.model.connections) {
        for (const g of c.grants) {
          const actions = g.actions.filter(isWildcardAction);
          const resources = g.resources.filter(isWildcardResource);
          if (actions.length === 0 && resources.length === 0) continue;
          const who = find(ctx, g.principal)?.label ?? g.principal;
          const target = find(ctx, g.target)?.label;
          const what = [
            ...(actions.length > 0 ? [`${actions.includes('*') ? 'every action' : `every action of ${actions.map((a) => a.split(':')[0]).join(', ')}`} (${actions.join(', ')})`] : []),
            ...(resources.length > 0 ? [`every resource that matches ${resources.join(', ')}`] : []),
          ].join(' on ');
          ctx.diag(
            'AVZ501',
            `'${who}' is allowed ${what}${target ? `, through its arrow to '${target}'` : ''}.`,
            [c],
            `Point the arrow at one resource (for an existing one, set 'external' to its full ARN without '*'), or ${accept('AVZ501', 'either shape')}.`,
          );
        }
      }
    },
  },
  {
    code: 'AVZ502',
    severity: 'warning',
    area: 'security',
    status: 'implemented',
    title: 'Bucket is public',
    explain: 'The bucket has public=true, so its public access block is not applied and a bucket policy or ACL can open it to the internet.',
    check(ctx) {
      for (const r of ctx.model.resources) {
        if (r.kind !== BUCKET || r.settings['public'] !== true) continue;
        ctx.diag('AVZ502', `Bucket '${r.label}' is marked public.`, [r], `Set the property public=false to block public access, and serve files through a CDN or signed URLs; or ${accept('AVZ502')}.`, setPropertyFix(`Block public access to '${r.label}'`, r, 'public', 'false'));
      }
    },
  },
  {
    code: 'AVZ503',
    severity: 'info',
    area: 'security',
    status: 'implemented',
    title: "API route has no authoriser and isn't marked public",
    explain: 'Anyone on the internet can call the route. An arrow from a Cognito user pool to an HTTP route protects that route only; a DefaultAuthorizer added to HttpApiResource in the template protects every route without an authoriser of its own. A route that is meant to be public is accepted with aws-viz.ignore and a reason.',
    check(ctx) {
      for (const r of ctx.model.resources) {
        if (r.kind !== ENDPOINT || isExternal(r)) continue;
        const routes = ctx.outgoing(r).filter((c) => find(ctx, c.to)?.kind === FUNCTION);
        if (routes.length === 0) continue;
        if (r.settings['apiType'] === 'http') {
          if (routes.every((c) => hasAuthoriser(ctx, r, find(ctx, c.to)!))) continue;
          ctx.diag('AVZ503', `HTTP route '${r.label}' has no authoriser, so anyone can call it.`, [r], `Draw an arrow from a Cognito user pool to the route, or set a DefaultAuthorizer on HttpApiResource in the template (aws-viz keeps your edit). If the route is meant to be public, ${accept('AVZ503')}.`);
        } else if (r.settings['apiType'] === 'websocket') {
          // Only $connect can be authorised on a WebSocket API.
          const protectedConnect = ctx.templateIds.some((id) => {
            const res = ctx.templateResource(id)!;
            const props = res['Properties'];
            return res['Type'] === 'AWS::ApiGatewayV2::Route' && isPlainObject(props) && props['RouteKey'] === '$connect' && refersTo(props['ApiId'], r.logicalId) && typeof props['AuthorizationType'] === 'string' && props['AuthorizationType'] !== 'NONE';
          });
          if (protectedConnect) continue;
          ctx.diag('AVZ503', `WebSocket API '${r.label}' has no authoriser on $connect, so anyone can connect.`, [r], `Add an authoriser to the $connect route in the template (aws-viz keeps your edit). If the API is meant to be public, ${accept('AVZ503')}.`);
        }
      }
    },
  },
  {
    code: 'AVZ504',
    severity: 'warning',
    area: 'security',
    status: 'implemented',
    title: 'CORS allows every origin',
    explain: "The template parameter AllowedDomain defaults to '*', so any website can call the API or upload to the bucket from a browser unless the parameter is set when deploying.",
    check(ctx) {
      const onDisk = ctx.templateRoot(['Parameters', 'AllowedDomain', 'Default']);
      if (typeof onDisk === 'string' && onDisk !== '*') return;
      const hint = `Set the default of the AllowedDomain parameter in the template to your site (aws-viz keeps your edit), or pass it when you deploy; or ${accept('AVZ504')}.`;
      if (ctx.config.cors) {
        const endpoints = httpEndpoints(ctx).filter((r) => !('AVZ504' in r.ignored));
        if (endpoints.length > 0) {
          const names = endpoints.map((r) => r.label);
          ctx.diag('AVZ504', `The HTTP API (${quoteSome(names)}) accepts browser calls from every origin.`, endpoints, hint);
        }
      }
      for (const r of ctx.model.resources) {
        if (r.kind !== BUCKET || isExternal(r)) continue;
        if (!ctx.incoming(r).some((c) => find(ctx, c.from)?.kind === CLIENT)) continue;
        ctx.diag('AVZ504', `Bucket '${r.label}' accepts browser uploads from every origin.`, [r], hint);
      }
    },
  },
  {
    code: 'AVZ505',
    severity: 'warning',
    area: 'security',
    status: 'implemented',
    title: "Data store isn't encrypted with a key you control",
    explain: 'Checked in the template, not the diagram. S3 and SQS encrypt new buckets and queues by default and DynamoDB always encrypts, so only these are reported: an SNS topic without a key (SNS does not encrypt by default), a queue whose encryption was switched off, and a table without SSESpecification (the generator adds it; without it the key is owned by AWS and its use is not logged in your account).',
    check(ctx) {
      for (const id of ctx.templateIds) {
        const res = ctx.templateResource(id)!;
        const owner = ctx.ownerOf(id);
        if (!owner) continue;
        const value = (path: string[]) => ctx.templateValue(id, ['Properties', ...path]);
        if (res['Type'] === 'AWS::SNS::Topic' && value(['KmsMasterKeyId']) === undefined) {
          ctx.diag('AVZ505', `Topic '${owner.label}' is not encrypted at rest: SNS only encrypts topics that have a key.`, [owner], `Add KmsMasterKeyId (for example alias/aws/sns) to ${id} in the template (aws-viz keeps your edit), or ${accept('AVZ505')}.`);
        } else if (res['Type'] === 'AWS::SQS::Queue' && value(['SqsManagedSseEnabled']) === false && value(['KmsMasterKeyId']) === undefined) {
          ctx.diag('AVZ505', `Queue '${owner.label}' has encryption switched off (${id}).`, [owner], `Remove SqsManagedSseEnabled: false from ${id} in the template, or ${accept('AVZ505')}.`);
        } else if (res['Type'] === 'AWS::DynamoDB::Table' && value(['SSESpecification', 'SSEEnabled']) !== true) {
          ctx.diag('AVZ505', `Table '${owner.label}' is encrypted with a key owned by AWS rather than one in your account, because ${id} has no SSESpecification.`, [owner], `Add SSESpecification with SSEEnabled: true to ${id} in the template (with legacy.defaultTableProperties, add it there), or ${accept('AVZ505')}.`);
        }
      }
    },
  },
  {
    code: 'AVZ506',
    severity: 'warning',
    area: 'security',
    status: 'implemented',
    title: 'Function reads a secret from a plain variable',
    explain: "An environment variable whose name looks like a secret holds a value or a '{{resolve:…}}' reference. Both end up readable in the function's configuration. Variables that hold the name or ARN of a secret are fine.",
    check(ctx) {
      const shared = new Map<string, unknown>();
      const defaults = ctx.config.defaults[FUNCTION]?.['env'];
      if (isPlainObject(defaults)) for (const [k, v] of Object.entries(defaults)) shared.set(k, typeof v === 'string' ? v : String(v));
      for (const [k, v] of Object.entries(ctx.config.legacy.additionalGlobalEnvironmentVariables ?? {})) shared.set(k, v);
      for (const name of [...shared.keys()].sort()) {
        const why = plainSecret(name, shared.get(name));
        if (why) ctx.diag('AVZ506', secretMessage(why, 'Every function (from aws-viz.config.json)', name), [], `Pass the name or ARN of the secret instead and read it when the function runs, or set rules: { "AVZ506": "off" } in aws-viz.config.json.`);
      }
      for (const r of ctx.model.resources) {
        if (r.kind !== FUNCTION || !isPlainObject(r.settings['env'])) continue;
        for (const name of Object.keys(r.settings['env']).sort()) {
          const value = r.settings['env'][name];
          if (shared.has(name) && String(shared.get(name)) === String(value)) continue;
          const why = plainSecret(name, typeof value === 'string' ? value : String(value));
          if (why) ctx.diag('AVZ506', secretMessage(why, `'${r.label}'`, name), [r], SECRET_HINT('AVZ506'));
        }
      }
    },
  },
  {
    code: 'AVZ507',
    severity: 'error',
    area: 'security',
    status: 'not-applicable-yet',
    title: 'Database reachable from the internet',
    explain: 'A database is in a public subnet or allows connections from anywhere. aws-viz puts the databases it creates in private subnets, open only to the functions and services with an arrow to them, so there is nothing to report for the diagram. A hand edit of the template that opens a database is not checked yet: this rule does not report anything.',
    check() {
      // Needs a look at PubliclyAccessible, subnets and security groups in the template on disk.
    },
  },
  {
    code: 'AVZ508',
    severity: 'warning',
    area: 'security',
    status: 'implemented',
    title: "Invoke permission isn't limited to its source",
    explain: 'A Lambda permission in the template lets a service invoke the function without SourceArn or SourceAccount, so any resource of that service, in any account, can invoke it.',
    check(ctx) {
      for (const id of ctx.templateIds) {
        const res = ctx.templateResource(id)!;
        if (res['Type'] !== 'AWS::Lambda::Permission') continue;
        const props = isPlainObject(res['Properties']) ? res['Properties'] : {};
        if (props['SourceArn'] !== undefined || props['SourceAccount'] !== undefined) continue;
        const principal = typeof props['Principal'] === 'string' ? props['Principal'] : stableStringify(props['Principal'] ?? 'unknown');
        // A permission for an account or a role, not a service, is limited by its principal.
        if (!principal.endsWith('.amazonaws.com') && principal !== '*') continue;
        const fn = ctx.model.resources.find((r) => r.kind === FUNCTION && refersTo(props['FunctionName'], r.logicalId));
        ctx.diag(
          'AVZ508',
          `The permission ${id} lets ${principal === '*' ? 'anyone' : `every resource of ${principal}`} invoke ${fn ? `'${fn.label}'` : 'a function'}: it has no SourceArn or SourceAccount.`,
          fn ? [fn] : [],
          `Add SourceArn (the one API, bucket, topic or rule that calls the function) to ${id} in the template${fn ? `, or ${accept('AVZ508', 'the function')}` : ''}.`,
        );
      }
    },
  },
  {
    code: 'AVZ509',
    severity: 'warning',
    area: 'security',
    status: 'not-applicable-yet',
    title: 'Old TLS version is allowed',
    explain: 'A custom domain or distribution accepts TLS versions older than 1.2. With a certificate of your own, the distributions and load balancers aws-viz creates accept TLS 1.2 or later only. Without one, a distribution uses the certificate of cloudfront.net, for which CloudFront chooses the versions, and a load balancer serves plain HTTP (AVZ360). A hand edit of the template that allows older versions is not checked yet: this rule does not report anything.',
    check() {
      // Needs a look at MinimumProtocolVersion, SslPolicy and SecurityPolicy in the template on disk.
    },
  },
  {
    code: 'AVZ510',
    severity: 'warning',
    area: 'security',
    status: 'implemented',
    title: 'A hand edit gives a function more access than its arrows allow',
    explain: "The template on disk has a policy on a function that the diagram does not ask for. The diagram then no longer shows what the function can reach. A removed arrow that has not been generated yet looks the same, so run 'aws-viz generate' first.",
    check(ctx) {
      if (!ctx.template || !ctx.currentTemplate) return;
      for (const r of ctx.model.resources) {
        if (r.kind !== FUNCTION || !ctx.onDisk[r.logicalId] || !ctx.wanted[r.logicalId]) continue;
        const current = (ctx.onDisk[r.logicalId]['Properties'] as Record<string, unknown> | undefined)?.['Policies'];
        const wanted = (ctx.wanted[r.logicalId]['Properties'] as Record<string, unknown> | undefined)?.['Policies'];
        const extra = extraAccess(current, wanted);
        if (extra.length === 0) continue;
        ctx.diag(
          'AVZ510',
          `'${r.label}' has more access in the template than its arrows give it: ${extra.join('; ')}.`,
          [r],
          `Draw an arrow for the access so the diagram shows it, or remove the policy from ${r.logicalId} in the template. If you have just removed an arrow, run 'aws-viz generate'. Otherwise ${accept('AVZ510')}.`,
        );
      }
    },
  },
];
