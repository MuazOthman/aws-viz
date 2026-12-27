import { BUCKET, CLIENT, ENDPOINT, FUNCTION } from '../../kinds/aws/helpers.js';
import { routeOf } from '../../labels.js';
import { USERPOOL } from '../../kinds/aws/common.js';
import type { AppModel, Connection, Grant, Resource } from '../../model.js';
import { referencesOf } from '../../moves.js';
import { getAt, isPlainObject, stableStringify } from '../../util.js';
import { accept, asList, BuiltInRule, find, isExternal, quoteSome, resourcesOf, ReviewContext, setPropertyFix, TemplateResource } from '../context.js';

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
  /** The resource of the template that gives it, if that is not the one it is given to. */
  from?: string;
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

/** What the policies on disk allow that the wanted policies do not. */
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

/** What runs code with a role: it has `Policies` of its own, or a `Role` that someone else describes. */
const COMPUTE_TYPES = new Set(['AWS::Serverless::Function', 'AWS::Lambda::Function', 'AWS::Serverless::StateMachine']);
const PRINCIPAL_TYPES = new Set(['AWS::IAM::Role', 'AWS::IAM::User', 'AWS::IAM::Group']);
const POLICY_TYPES = new Set(['AWS::IAM::Policy', 'AWS::IAM::ManagedPolicy', 'AWS::IAM::RolePolicy', 'AWS::IAM::UserPolicy', 'AWS::IAM::GroupPolicy']);

/**
 * The access that hand edits of the template give, beyond what aws-viz would write: logical ID of who gets it → what.
 * It follows a role, and a policy that is a resource of its own, to the functions that use it. A role or policy that
 * no function uses is listed under its own name.
 */
function handAccess(template: unknown, currentTemplate: unknown): Map<string, Extra[]> {
  const out = new Map<string, Extra[]>();
  const [disk, wanted] = [resourcesOf(currentTemplate), resourcesOf(template)];
  const ids = Object.keys(disk).sort();
  const typeOf = (id: string) => String(disk[id]['Type']);
  const propertiesOf = (of: Record<string, TemplateResource>, id: string): Record<string, unknown> => {
    const p = of[id]?.['Properties'];
    return isPlainObject(p) ? p : {};
  };
  const add = (id: string, from: string, extra: Extra[]) => {
    if (extra.length === 0) return;
    const list = out.get(id) ?? out.set(id, []).get(id)!;
    for (const e of extra) {
      const entry = { ...e, ...(from === id ? {} : { from }) };
      if (!list.some((x) => stableStringify(x) === stableStringify(entry))) list.push(entry);
    }
  };

  // SAM makes a role for a function without one, and names it after the function.
  const usersOfRole = new Map<string, string[]>();
  const uses = (role: string, id: string) => (usersOfRole.get(role) ?? usersOfRole.set(role, []).get(role)!).push(id);
  const named = (value: unknown): string[] => [...referencesOf(value)].filter((n) => n in disk || usersOfRole.has(n));
  const compute = ids.filter((id) => COMPUTE_TYPES.has(typeOf(id)));
  for (const id of compute) if (propertiesOf(disk, id)['Role'] === undefined && typeOf(id) !== 'AWS::Lambda::Function') uses(`${id}Role`, id);
  for (const id of compute) for (const role of named(propertiesOf(disk, id)['Role'])) uses(role, id);
  const holders = (principal: string): string[] => usersOfRole.get(principal) ?? [principal];
  /** Policies that are listed by what they allow, so their name alone says nothing more. */
  const byContent = (p: unknown): boolean => {
    const names = named(p);
    return !statementsOf(p) && names.length > 0 && names.every((n) => n in disk && POLICY_TYPES.has(typeOf(n)) && !(n in wanted));
  };
  const listed = (...lists: unknown[]) => lists.flatMap(asList).filter((p) => !byContent(p));

  for (const id of ids) {
    const [now, ours] = [propertiesOf(disk, id), propertiesOf(wanted, id)];
    if (compute.includes(id)) {
      add(id, id, extraStatements(listed(now['Policies']), ours['Policies']));
      const role = now['Role'];
      // A role of the template that aws-viz did not write is listed by what it allows.
      if (role === undefined || stableStringify(role) === stableStringify(ours['Role'])) continue;
      const names = named(role);
      if (names.length === 0 || names.some((n) => n in wanted || !(n in disk))) {
        const text = resourceText(role);
        add(id, id, [{ text: `the role ${text}`, actions: [`policy of the role ${text}`], resources: ['what the role allows'] }]);
      }
    } else if (PRINCIPAL_TYPES.has(typeOf(id))) {
      const extra = extraStatements(listed(now['Policies'], now['ManagedPolicyArns']), [...asList(ours['Policies']), ...asList(ours['ManagedPolicyArns'])]);
      for (const holder of holders(id)) add(holder, id, extra);
    } else if (POLICY_TYPES.has(typeOf(id))) {
      const attachedTo = ['Roles', 'RoleName', 'Users', 'UserName', 'Groups', 'GroupName'].flatMap((k) => asList(now[k])).flatMap((x) => (named(x).length > 0 ? named(x) : [resourceText(x)]));
      const attachedBy = ids.filter((x) => (COMPUTE_TYPES.has(typeOf(x)) || PRINCIPAL_TYPES.has(typeOf(x))) && ['Policies', 'ManagedPolicyArns'].some((k) => asList(propertiesOf(disk, x)[k]).some((p) => !statementsOf(p) && named(p).includes(id))));
      const extra = extraStatements({ PolicyDocument: now['PolicyDocument'] }, id in wanted ? { PolicyDocument: ours['PolicyDocument'] } : undefined);
      const who = [...new Set([...attachedTo, ...attachedBy].flatMap(holders))];
      for (const holder of who.length > 0 ? who : [id]) add(holder, id, extra);
    }
  }
  return out;
}

/** A function of the diagram whose policies aws-viz writes. */
const isDrawnFunction = (ctx: ReviewContext, r: Resource): boolean => r.kind === FUNCTION && ctx.onDisk[r.logicalId] !== undefined && ctx.wanted[r.logicalId] !== undefined;

/** Without what an arrow of the diagram stands for: that is access the diagram shows, although aws-viz did not write it. */
function notShown(ctx: ReviewContext, r: Resource, extra: Extra[]): Extra[] {
  const shown = ctx.model.connections.flatMap((c) => (c.shows ?? []).filter((g) => g.principal === r.id));
  if (shown.length === 0) return extra;
  const names = (resources: string[]) => resources.map((x) => /^\$\{([A-Za-z0-9]+)/.exec(x)?.[1]);
  return extra.flatMap((e) => {
    const on = names(e.resources);
    const actions = e.actions.filter((a) => !shown.some((g) => g.actions.includes(a) && on.every((n) => n !== undefined && names(g.resources).includes(n))));
    return actions.length === 0 ? [] : actions.length === e.actions.length ? [e] : [{ ...e, actions, text: actions.join(', ') }];
  });
}

const describeExtra = (e: Extra): string => `${e.text}${e.from !== undefined ? ` (from ${e.from})` : ''}`;

/**
 * The access that hand edits of the template give, beyond what the arrows give, as grants for `permissionDiff`.
 * The templates are the ones for `review`.
 */
export function accessByHand(model: AppModel, template: unknown, currentTemplate: unknown): Grant[] {
  if (!isPlainObject(template) || !isPlainObject(currentTemplate)) return [];
  const drawn = new Map(model.resources.map((r) => [r.logicalId, r.id]));
  return [...handAccess(template, currentTemplate)].flatMap(([id, extra]) =>
    extra.map(({ text: _, from, ...e }): Grant => ({ principal: drawn.get(id) ?? id, ...e, scope: `by hand in the template${from !== undefined ? `, from ${from}` : ''}` })),
  );
}

// ---------------------------------------------------------------------------------------------

/** The logical ID of the one HTTP API that all routes share. */
const HTTP_API = 'HttpApiResource';

/**
 * Whether the route of an endpoint to `fn` asks who is calling. The authorisers of an API only do that if one is the
 * default. Undefined for a route that stands for something that can't be seen.
 */
function hasAuthoriser(ctx: ReviewContext, endpoint: Resource, c: Connection): boolean | undefined {
  const fn = find(ctx, c.to)!;
  const isSet = (v: unknown) => v !== undefined && v !== null && v !== 'NONE';
  if (c.existing !== undefined) {
    const node = ctx.existingNode(c);
    if (!node) return undefined;
    if (node['Type'] === 'AWS::ApiGatewayV2::Route') return isSet(getAt(node, ['Properties', 'AuthorizationType']));
    const auth = getAt(node, ['Properties', 'Auth']);
    const own = getAt(auth, ['Authorizer']);
    if (own !== undefined && own !== null) return own !== 'NONE';
    const rest = node['Type'] === 'Api';
    if (rest && getAt(auth, ['ApiKeyRequired']) === true) return true;
    // Without an API of its own, SAM puts the event on one that it creates from Globals.
    const [api] = referencesOf(getAt(node, ['Properties', rest ? 'RestApiId' : 'ApiId']));
    const byDefault = (api !== undefined ? ctx.templateValue(api, ['Properties', 'Auth', 'DefaultAuthorizer']) : undefined) ?? ctx.templateRoot(['Globals', rest ? 'Api' : 'HttpApi', 'Auth', 'DefaultAuthorizer']);
    return isSet(byDefault) || (rest && api !== undefined && ctx.templateValue(api, ['Properties', 'Auth', 'ApiKeyRequired']) === true);
  }
  if (!ctx.hasTemplate) return ctx.incoming(endpoint).some((x) => find(ctx, x.from)?.kind === USERPOOL);
  const route = routeOf(endpoint);
  const eventIn = (template: Record<string, TemplateResource>): Record<string, unknown> | undefined => {
    const events = getAt(template[fn.logicalId], ['Properties', 'Events']);
    const http = (isPlainObject(events) ? Object.values(events) : []).filter(isPlainObject).filter((e) => e['Type'] === 'HttpApi' && isPlainObject(e['Properties'])).map((e) => e['Properties'] as Record<string, unknown>);
    return http.find((p) => route !== undefined && p['Path'] === route.path && String(p['Method']).toUpperCase() === route.method.toUpperCase());
  };
  const own = getAt(eventIn(ctx.onDisk) ?? eventIn(ctx.wanted), ['Auth', 'Authorizer']);
  if (own !== undefined && own !== null) return own !== 'NONE';
  const byDefault = ctx.templateValue(HTTP_API, ['Properties', 'Auth', 'DefaultAuthorizer']) ?? ctx.templateRoot(['Globals', 'HttpApi', 'Auth', 'DefaultAuthorizer']);
  return isSet(byDefault);
}

/** The routes of the HTTP API that aws-viz writes. */
function httpEndpoints(ctx: ReviewContext): Resource[] {
  return ctx.model.resources.filter((r) => r.kind === ENDPOINT && r.settings['apiType'] === 'http' && !isExternal(r) && ctx.outgoing(r).some((c) => c.existing === undefined && find(ctx, c.to)?.kind === FUNCTION));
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
          const open = routes.filter((c) => hasAuthoriser(ctx, r, c) !== true);
          if (open.length === 0) continue;
          const unseen = open.filter((c) => hasAuthoriser(ctx, r, c) === undefined);
          if (unseen.length === open.length) {
            ctx.diag('AVZ503', `Whether HTTP route '${r.label}' has an authoriser can't be seen: it stands for ${unseen[0].existing}, which is not in the template.`, [r], `Check it where the route is defined. If it is protected, or meant to be public, ${accept('AVZ503')}.`);
            continue;
          }
          const shown = open.find((c) => c.existing !== undefined && ctx.existingNode(c));
          if (shown && open.every((c) => c.existing !== undefined)) {
            ctx.diag('AVZ503', `HTTP route '${r.label}' has no authoriser, so anyone can call it.`, [r], `The route is ${shown.existing} in the template, which aws-viz leaves as it is: add an authoriser there, or a DefaultAuthorizer to its API. If the route is meant to be public, ${accept('AVZ503')}.`);
            continue;
          }
          ctx.diag('AVZ503', `HTTP route '${r.label}' has no authoriser, so anyone can call it.`, [r], `Draw an arrow from a Cognito user pool to the route, or set a DefaultAuthorizer on HttpApiResource in the template (aws-viz keeps your edit). If the route is meant to be public, ${accept('AVZ503')}.`);
        } else if (r.settings['apiType'] === 'websocket') {
          // Only $connect can be authorised on a WebSocket API.
          const protectedConnect = ctx.templateIds.some((id) => {
            const res = ctx.templateResource(id)!;
            const props = res['Properties'];
            return res['Type'] === 'AWS::ApiGatewayV2::Route' && isPlainObject(props) && props['RouteKey'] === '$connect' && refersTo(props['ApiId'], r.logicalId) && typeof props['AuthorizationType'] === 'string' && props['AuthorizationType'] !== 'NONE';
          });
          if (protectedConnect) continue;
          if (r.existing !== undefined && !ctx.existingNode(r)) {
            ctx.diag('AVZ503', `Whether WebSocket API '${r.label}' has an authoriser on $connect can't be seen: it stands for ${r.existing}, which is not in the template.`, [r], `Check it where the API is defined. If it is protected, or meant to be public, ${accept('AVZ503')}.`);
            continue;
          }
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
    explain: "The template on disk gives a function access that the diagram does not ask for: a policy on the function, a role set by hand, or a policy or role that is a resource of its own. The diagram then no longer shows what the function can reach. A removed arrow that has not been generated yet looks the same, so run 'aws-viz generate' first.",
    check(ctx) {
      if (!ctx.template || !ctx.currentTemplate) return;
      const access = handAccess(ctx.template, ctx.currentTemplate);
      for (const r of ctx.model.resources) {
        const extra = notShown(ctx, r, access.get(r.logicalId) ?? []);
        if (!isDrawnFunction(ctx, r) || extra.length === 0) continue;
        const places = [...new Set(extra.map((e) => e.from ?? r.logicalId))].join(' and ');
        ctx.diag(
          'AVZ510',
          `'${r.label}' has more access in the template than its arrows give it: ${extra.map(describeExtra).join('; ')}.`,
          [r],
          `Draw an arrow for the access so the diagram shows it, or remove the policy from ${places} in the template. If you have just removed an arrow, run 'aws-viz generate'. Otherwise ${accept('AVZ510')}.`,
        );
      }
    },
  },
  {
    code: 'AVZ525',
    severity: 'warning',
    area: 'security',
    status: 'implemented',
    title: 'The template gives access that no shape shows',
    explain: "The template on disk has a function, a role or a policy that aws-viz did not write and that belongs to no function in the diagram, so the diagram does not show what it can reach. A function that was taken out of the diagram and not generated yet looks the same, so run 'aws-viz generate' first.",
    check(ctx) {
      if (!ctx.template || !ctx.currentTemplate) return;
      const drawn = new Set(ctx.model.resources.filter((r) => isDrawnFunction(ctx, r)).map((r) => r.logicalId));
      for (const [id, extra] of handAccess(ctx.template, ctx.currentTemplate)) {
        if (drawn.has(id)) continue;
        ctx.diag(
          'AVZ525',
          `'${id}' has access in the template that the diagram does not show: ${extra.map(describeExtra).join('; ')}.`,
          [],
          `Check that it needs all of it. Draw it in the diagram, or remove it from the template if nothing uses it. To accept this for the whole project, set "rules": { "AVZ525": "off" } in aws-viz.config.json.`,
        );
      }
    },
  },
];
