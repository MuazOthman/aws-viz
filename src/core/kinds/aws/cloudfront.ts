import { Connection, Resource } from '../../model.js';
import { routeOf } from '../../labels.js';
import { shortHash } from '../../util.js';
import { ConnectionRule, defineConnection, defineKind, ModelContext, Plugin } from '../registry.js';
import { BUCKET, CLIENT, ENDPOINT, grant, tagsOf } from './helpers.js';
import { DISTRIBUTION, externalOf, problem, pushPolicyStatement } from './common.js';

// ============================================================================================
// CloudFront and static sites (E-13)

/** Cache and origin request policies managed by AWS. The IDs are the same in every account. */
const CACHING_OPTIMIZED = '658327ea-f89d-4fab-a63d-7e88639e58f6';
const CACHING_DISABLED = '4135ea2d-6df8-44a3-9df3-4b5a84be39ad';
const ALL_VIEWER_EXCEPT_HOST_HEADER = 'b689b0a8-53d0-40ab-baf2-68738e2966ac';

const PRICE_CLASS: Record<string, string> = { '100': 'PriceClass_100', '200': 'PriceClass_200', all: 'PriceClass_All' };
const API_ORIGIN = 'HttpApi';

const distributionArn = (r: Resource): string => `arn:\${AWS::Partition}:cloudfront::\${AWS::AccountId}:distribution/${externalOf(r) ?? `\${${r.logicalId}}`}`;

/** `/items/{id}` is served by the behaviour `/items/*`. */
export function pathPatternOf(routePath: string): string {
  return routePath.includes('{') ? routePath.replace(/\{.*$/, '*') : routePath;
}

interface Behaviour {
  c: Connection;
  target: Resource;
  origin: string;
  /** Undefined for the default behaviour. */
  path?: string;
}

/** The behaviours of a distribution: which arrow serves which paths, and which one is the default. */
export function behavioursOf(d: Resource, ctx: ModelContext): { all: Behaviour[]; fallback?: Behaviour; contenders: Behaviour[] } {
  const all: Behaviour[] = [];
  for (const c of ctx.outgoing(d)) {
    const target = ctx.resource(c.to);
    const path = typeof c.options['path'] === 'string' ? c.options['path'] : undefined;
    if (target.kind === BUCKET) all.push({ c, target, origin: target.logicalId, ...(path !== undefined ? { path } : {}) });
    else if (target.kind === ENDPOINT) {
      const route = routeOf(target);
      // An endpoint with no target creates no API.
      if (!route || target.settings['apiType'] === 'websocket' || ctx.outgoing(target).length === 0) continue;
      all.push({ c, target, origin: API_ORIGIN, path: path ?? pathPatternOf(route.path) });
    }
  }
  // The default behaviour is the bucket drawn without a path. With no bucket, it is the first API route.
  const contenders = all.filter((b) => b.target.kind === BUCKET && b.path === undefined);
  const fallback = contenders[0] ?? (all.some((b) => b.target.kind === BUCKET) ? undefined : all[0]);
  return { all, contenders, ...(fallback ? { fallback } : {}) };
}

/** `/assets/images/*` comes before `/assets/*`: CloudFront uses the first pattern that matches. */
function isNarrower(path: string, other: string): boolean {
  const wildcard = (p: string) => p.search(/[*?]/);
  if (wildcard(other) < 0) return false;
  const fixed = wildcard(path) < 0 ? path : path.slice(0, wildcard(path));
  const otherFixed = other.slice(0, wildcard(other));
  if (!fixed.startsWith(otherFixed)) return false;
  return fixed.length > otherFixed.length || (path !== other && (wildcard(path) < 0 || path.length > other.length));
}

/** Names of access controls and functions are unique in an account, so the stack's own ID is part of them. */
const accountName = (logicalId: string) => ({ 'Fn::Join': ['-', ['avz', shortHash(logicalId, 8), { 'Fn::Select': [2, { 'Fn::Split': ['/', { Ref: 'AWS::StackId' }] }] }]] });

/** Answers every path that names no file with the start page. */
const spaCode = (root: string) => `function handler(event) {
  var request = event.request;
  var name = request.uri.substring(request.uri.lastIndexOf('/') + 1);
  if (name.indexOf('.') === -1) request.uri = ${JSON.stringify(`/${root}`)};
  return request;
}
`;

const distribution = defineKind({
  kind: DISTRIBUTION,
  title: 'CloudFront distribution',
  suffix: 'Distribution',
  stateful: false,
  cfnTypes: ['AWS::CloudFront::Distribution'],
  shapes: [{ resIcon: 'mxgraph.aws4.cloudfront' }, 'mxgraph.aws4.download_distribution'],
  settings: {
    priceClass: { type: 'string', enum: ['100', '200', 'all'], default: '100', doc: 'Which edge locations are used: 100 is North America and Europe, all is everywhere.' },
    defaultRoot: { type: 'string', default: 'index.html', doc: 'Object served for the root URL, when the default origin is a bucket.' },
    spa: { type: 'boolean', doc: 'Serve /index.html for paths that do not exist, for single-page applications. With an API on the same distribution: for paths of the default bucket whose last part has no dot, so errors of the API stay errors.' },
    domain: { type: 'string', pattern: '^[A-Za-z0-9*.-]+$', doc: 'Your own domain name. Needs certificate.', example: 'www.example.com' },
    certificate: { type: 'string', pattern: '^arn:[a-z-]+:acm:us-east-1:', doc: 'ARN of an ACM certificate in us-east-1 for the domain.' },
  },
  refSub: (r) => `\${${r.logicalId}}`,
  arnSub: distributionArn,
  validate(r, ctx) {
    if (externalOf(r) !== undefined) return;
    const { all, fallback, contenders } = behavioursOf(r, ctx);
    if (all.length === 0) {
      problem(ctx, 'AVZ350', `Distribution '${r.label}' has no origin.`, [r], 'Draw an arrow from the distribution to a bucket or to an HTTP API endpoint.');
    } else if (!fallback) {
      problem(ctx, 'AVZ350', `Distribution '${r.label}' has no default origin: every arrow to a bucket has a path.`, [r], 'Remove path= from the arrow to the bucket that serves everything else.');
    }
    if (contenders.length > 1) {
      problem(ctx, 'AVZ350', `Distribution '${r.label}' has ${contenders.length} arrows to buckets without a path, but only one origin can be the default.`, [r, ...contenders.map((b) => b.c)], 'Give all but one of them a path, such as path=/assets/*.');
    }
    // The default behaviour is asked last, so a path that matches everything leaves it nothing.
    const everything = fallback?.target.kind === BUCKET ? all.find((b) => b !== fallback && b.path !== undefined && /^\/?\*+$/.test(b.path)) : undefined;
    if (everything) {
      problem(ctx, 'AVZ350', `Distribution '${r.label}' sends every path to '${everything.target.label}', so nothing is served from '${fallback!.target.label}'.`, [everything.c, fallback!.c], `Give the arrow to '${everything.target.label}' a path, such as path=/api/*.`);
    }
    const seen = new Map<string, Behaviour>();
    for (const b of all) {
      if (b === fallback || b.path === undefined) continue;
      const other = seen.get(b.path);
      if (other && other.origin !== b.origin) problem(ctx, 'AVZ350', `Distribution '${r.label}' sends the path ${b.path} to two origins.`, [other.c, b.c]);
      seen.set(b.path, b);
    }
    if ((typeof r.settings['domain'] === 'string') !== (typeof r.settings['certificate'] === 'string')) {
      ctx.diag('AVZ203', `Distribution '${r.label}' needs both domain and certificate, or neither.`, [r], 'CloudFront serves your own domain only with an ACM certificate from us-east-1.');
    }
  },
  emit: {
    sam(r, ctx) {
      if (externalOf(r) !== undefined) return;
      const s = r.settings;
      const { all, fallback } = behavioursOf(r, ctx);
      if (!fallback) return; // Reported by validate.
      const origins: Array<Record<string, unknown>> = [];
      for (const b of all) {
        if (origins.some((o) => o['Id'] === b.origin)) continue;
        if (b.target.kind === BUCKET) {
          const oac = `${r.logicalId}${b.target.logicalId}AccessControl`;
          ctx.t.resource(r.id, oac, {
            Type: 'AWS::CloudFront::OriginAccessControl',
            Properties: {
              OriginAccessControlConfig: {
                Name: accountName(oac),
                Description: `Lets ${r.logicalId} read ${b.target.logicalId}`,
                OriginAccessControlOriginType: 's3',
                SigningBehavior: 'always',
                SigningProtocol: 'sigv4',
              },
            },
          });
          const external = externalOf(b.target);
          origins.push({
            Id: b.origin,
            DomainName: external !== undefined ? { 'Fn::Sub': `${ctx.refSub(b.target)}.s3.\${AWS::Region}.\${AWS::URLSuffix}` } : { 'Fn::GetAtt': [b.target.logicalId, 'RegionalDomainName'] },
            OriginAccessControlId: { 'Fn::GetAtt': [oac, 'Id'] },
            S3OriginConfig: { OriginAccessIdentity: '' },
          });
          if (external === undefined) {
            // The bucket stays private: only this distribution may read it.
            pushPolicyStatement(ctx, b.target, 'AWS::S3::BucketPolicy', {
              Effect: 'Allow',
              Principal: { Service: 'cloudfront.amazonaws.com' },
              Action: 's3:GetObject',
              Resource: { 'Fn::Sub': `${ctx.arnSub(b.target)}/*` },
              Condition: { StringEquals: { 'AWS:SourceArn': { 'Fn::Sub': distributionArn(r) } } },
            });
          }
        } else {
          origins.push({
            Id: b.origin,
            DomainName: { 'Fn::Sub': '${HttpApiResource}.execute-api.${AWS::Region}.${AWS::URLSuffix}' },
            CustomOriginConfig: { OriginProtocolPolicy: 'https-only', OriginSSLProtocols: ['TLSv1.2'] },
          });
        }
      }
      const behaviour = (b: Behaviour): Record<string, unknown> =>
        b.target.kind === BUCKET
          ? { TargetOriginId: b.origin, ViewerProtocolPolicy: 'redirect-to-https', AllowedMethods: ['GET', 'HEAD'], Compress: true, CachePolicyId: CACHING_OPTIMIZED }
          : {
              TargetOriginId: b.origin,
              ViewerProtocolPolicy: 'https-only',
              AllowedMethods: ['GET', 'HEAD', 'OPTIONS', 'PUT', 'PATCH', 'POST', 'DELETE'],
              Compress: true,
              CachePolicyId: CACHING_DISABLED,
              OriginRequestPolicyId: ALL_VIEWER_EXCEPT_HOST_HEADER,
            };
      const config: Record<string, unknown> = {
        Enabled: true,
        Comment: typeof s['description'] === 'string' ? s['description'] : r.label,
        HttpVersion: 'http2and3',
        IPV6Enabled: true,
        PriceClass: PRICE_CLASS[String(s['priceClass'])] ?? 'PriceClass_100',
        Origins: origins,
        DefaultCacheBehavior: behaviour(fallback),
      };
      const others: Array<Record<string, unknown>> = [];
      for (const b of all) {
        if (b === fallback || b.path === undefined || others.some((o) => o['PathPattern'] === b.path)) continue;
        const path = b.path;
        const at = others.findIndex((o) => isNarrower(path, String(o['PathPattern'])));
        others.splice(at < 0 ? others.length : at, 0, { PathPattern: path, ...behaviour(b) });
      }
      if (others.length > 0) config['CacheBehaviors'] = others;
      if (fallback.target.kind === BUCKET) {
        config['DefaultRootObject'] = s['defaultRoot'];
        if (s['spa'] === true && all.some((b) => b.target.kind === ENDPOINT)) {
          // Error responses apply to the whole distribution, so an error of the API would become a page. Only the
          // paths of the default origin are rewritten instead.
          const rewrite = `${r.logicalId}SpaRewrite`;
          ctx.t.resource(r.id, rewrite, {
            Type: 'AWS::CloudFront::Function',
            Properties: {
              Name: accountName(rewrite),
              AutoPublish: true,
              FunctionConfig: { Comment: `Serves the start page of ${r.logicalId} for paths without a file`, Runtime: 'cloudfront-js-2.0' },
              FunctionCode: spaCode(String(s['defaultRoot'])),
            },
          });
          (config['DefaultCacheBehavior'] as Record<string, unknown>)['FunctionAssociations'] = [{ EventType: 'viewer-request', FunctionARN: { 'Fn::GetAtt': [rewrite, 'FunctionARN'] } }];
        } else if (s['spa'] === true) {
          // A private bucket answers 403 for a key that does not exist.
          config['CustomErrorResponses'] = [403, 404].map((ErrorCode) => ({ ErrorCode, ResponseCode: 200, ResponsePagePath: `/${s['defaultRoot']}` }));
        }
      }
      if (typeof s['domain'] === 'string' && typeof s['certificate'] === 'string') {
        config['Aliases'] = [s['domain']];
        config['ViewerCertificate'] = { AcmCertificateArn: s['certificate'], SslSupportMethod: 'sni-only', MinimumProtocolVersion: 'TLSv1.2_2025' };
      }
      const props: Record<string, unknown> = { DistributionConfig: config };
      const tags = tagsOf(r);
      if (tags) props['Tags'] = tags;
      ctx.t.resource(r.id, r.logicalId, { Type: 'AWS::CloudFront::Distribution', Properties: props });
      ctx.t.merge(['Outputs', `${r.logicalId}DomainName`], { Description: `Domain name of the distribution '${r.label}'`, Value: { 'Fn::GetAtt': [r.logicalId, 'DomainName'] } });
    },
  },
  docs: { summary: 'Serves buckets and HTTP APIs from edge locations under one domain.' },
  since: '0.2',
});

const PATH = { path: { type: 'string' as const, pattern: '^/', doc: 'Paths this origin serves. Left out on a bucket, it serves everything else.', example: '/assets/*' } };

const rules: ConnectionRule[] = [
  defineConnection({
    from: CLIENT, to: DISTRIBUTION, intent: 'document', options: {}, words: 'any', since: '0.2',
    defaultDoc: '–', creates: 'Nothing; documentation only',
  }),
  defineConnection({
    from: DISTRIBUTION, to: BUCKET, intent: 'origin', options: { ...PATH }, since: '0.2',
    verbs: { origin: { intent: 'origin', doc: 'Serve the objects in the bucket.' } },
    defaultDoc: 'Origin for everything no other arrow serves', creates: 'Origin with origin access control, and a bucket policy that admits this distribution only',
    resolve(c, ctx) {
      const d = ctx.resource(c.from);
      const b = ctx.resource(c.to);
      grant(c, d, b, ['s3:GetObject'], [`${ctx.arnSub(b)}/*`]);
      if (externalOf(b) !== undefined) {
        problem(ctx, 'AVZ353', `Bucket '${b.label}' already exists (external=), so aws-viz can't add the policy that lets '${d.label}' read it.`, [c], "Add a statement to the bucket's policy that allows s3:GetObject for the service cloudfront.amazonaws.com, with the condition AWS:SourceArn equal to the ARN of the distribution.");
      }
    },
  }),
  defineConnection({
    from: DISTRIBUTION, to: ENDPOINT, intent: 'origin', options: { ...PATH }, since: '0.2',
    verbs: { origin: { intent: 'origin', doc: 'Forward requests to the HTTP API.' } },
    defaultDoc: "Origin for the route's path", creates: 'HTTP API origin and a behaviour without caching',
    resolve(c, ctx) {
      const api = ctx.resource(c.to);
      if (api.settings['apiType'] === 'websocket' || !routeOf(api)) {
        ctx.diag('AVZ301', `'${api.label}' is not an HTTP route, and a distribution can only use HTTP routes as an origin.`, [c], "Name the endpoint with a method and path, such as 'GET /items'.");
      } else if (ctx.outgoing(api).length === 0) {
        problem(ctx, 'AVZ350', `'${api.label}' has no target, so there is no API for '${ctx.resource(c.from).label}' to forward to.`, [c], 'Draw an arrow from the endpoint to the function that handles it.');
      }
    },
  }),
];

/** CloudFront: one distribution in front of buckets and HTTP APIs. */
export const cloudfront: Plugin = { name: 'aws-cloudfront', kinds: [distribution], rules };
