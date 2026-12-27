import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { drawio, memoryProject, TestPage } from '../testing.js';
import type { Plan } from '../core/plan.js';

// ---- helpers (each services-*.spec.ts carries its own copy, so the files stand alone) ----------
const icon = (name: string) => `shape=mxgraph.aws4.resourceIcon;resIcon=mxgraph.aws4.${name};`;
const shape = (name: string) => `shape=mxgraph.aws4.${name};`;
const sampleText = (name: string) => fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'Sample Files', 'services', `${name}.drawio`), 'utf8');
const projectOf = (page: TestPage) => memoryProject({ 'app.drawio': drawio(page) });
const planOf = (page: TestPage) => projectOf(page).plan();
const resources = (p: Plan) => p.template['Resources'] as Record<string, any>;
const codes = (p: Plan, severity?: string) => p.changeSet.diagnostics.filter((d) => severity === undefined || d.severity === severity).map((d) => d.code);
/** Every action a principal is granted, from the model. */
const actionsOf = (p: Plan, principal: string) => {
  const id = p.model.resources.find((r) => r.logicalId === principal)!.id;
  return p.model.connections.flatMap((c) => c.grants.filter((g) => g.principal === id).flatMap((g) => g.actions)).sort();
};
/** The same items in any order. */
const sorted = (items: unknown[]) => [...items].map((x) => JSON.stringify(x)).sort();
// Not every file uses every helper.
void [icon, shape, projectOf, actionsOf, sorted];
const allActions = (p: Plan) => p.model.connections.flatMap((c) => c.grants.flatMap((g) => g.actions));
const hasCfnLint = spawnSync('cfn-lint', ['--version'], { encoding: 'utf8' }).status === 0;
/** Lines of cfn-lint output that are errors. Warnings and notes are not failures. */
function lintErrors(name: string, text: string): string[] {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avz-services-'));
  try {
    fs.writeFileSync(path.join(dir, name), text);
    const r = spawnSync('cfn-lint', ['--format', 'parseable', name], { cwd: dir, encoding: 'utf8' });
    return `${r.stdout}${r.stderr}`.split('\n').filter((line) => /:E\d{4}:/.test(line) || /^E\d{4}\b/.test(line));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
/** The sample generates without errors, passes cfn-lint, and a second run changes nothing. */
function checkSample(name: string): void {
  describe(`sample ${name}.drawio`, () => {
    const project = memoryProject({ 'app.drawio': sampleText(name) });
    const first = project.generate();
    test('generates without errors and uses every shape and arrow', () => {
      expect(codes(first, 'error')).toEqual([]);
      expect(first.blocked).toBe(false);
      expect(first.model.unused).toEqual([]);
      expect(first.model.connections.length).toBeGreaterThan(0);
    });
    test('grants no wildcard actions', () => {
      expect(allActions(first).filter((a) => a.includes('*'))).toEqual([]);
    });
    test('a second generate changes nothing', () => {
      const second = project.plan();
      expect(second.changeSet.files).toEqual([]);
      expect(second.changeSet.resources).toEqual([]);
    });
    (hasCfnLint ? test : test.skip)('the template passes cfn-lint with no errors', () => {
      expect(lintErrors('template.yaml', project.files['template.yaml'])).toEqual([]);
    }, 120000);
  });
}
// -------------------------------------------------------------------------------------------------

checkSample('cloudfront');

describe('CloudFront distribution', () => {
  const sitePage = (extra: Partial<TestPage> = {}, props?: Record<string, string>, bucketProps?: Record<string, string>): TestPage => ({
    shapes: [{ id: 'cdn', type: icon('cloudfront'), label: 'Website', ...(props ? { props } : {}) }, { id: 'site', type: 'bucket', label: 'Site', ...(bucketProps ? { props: bucketProps } : {}) }, ...(extra.shapes ?? [])],
    edges: extra.edges ?? [{ from: 'cdn', to: 'site' }],
  });

  test('an unlabelled arrow to a bucket makes it the default origin, private to this distribution', () => {
    const p = planOf(sitePage());
    expect(codes(p)).toEqual([]);
    const config = resources(p)['Website'].Properties.DistributionConfig;
    expect(config.Origins).toEqual([{ Id: 'Site', DomainName: { 'Fn::GetAtt': ['Site', 'RegionalDomainName'] }, OriginAccessControlId: { 'Fn::GetAtt': ['WebsiteSiteAccessControl', 'Id'] }, S3OriginConfig: { OriginAccessIdentity: '' } }]);
    expect(config.DefaultCacheBehavior.TargetOriginId).toBe('Site');
    expect(config.DefaultCacheBehavior.ViewerProtocolPolicy).toBe('redirect-to-https');
    expect(config.DefaultRootObject).toBe('index.html');
    expect(config.CacheBehaviors).toBeUndefined();
    expect(resources(p)['WebsiteSiteAccessControl'].Properties.OriginAccessControlConfig).toMatchObject({ OriginAccessControlOriginType: 's3', SigningBehavior: 'always', SigningProtocol: 'sigv4' });
    // The only permission: read objects, for this distribution.
    expect(actionsOf(p, 'Website')).toEqual(['s3:GetObject']);
    expect(resources(p)['SitePolicy']).toEqual({
      Type: 'AWS::S3::BucketPolicy',
      Properties: {
        Bucket: { Ref: 'Site' },
        PolicyDocument: {
          Version: '2012-10-17',
          Statement: [{
            Effect: 'Allow', Principal: { Service: 'cloudfront.amazonaws.com' }, Action: 's3:GetObject', Resource: { 'Fn::Sub': '${Site.Arn}/*' },
            Condition: { StringEquals: { 'AWS:SourceArn': { 'Fn::Sub': 'arn:${AWS::Partition}:cloudfront::${AWS::AccountId}:distribution/${Website}' } } },
          }],
        },
      },
    });
  });

  test('an arrow to an HTTP endpoint adds the API as an origin for that route, without caching', () => {
    const p = planOf(sitePage({ shapes: [{ id: 'api', type: 'endpoint', label: 'GET /api/items/{id}' }, { id: 'f', type: 'function', label: 'Get Item' }], edges: [{ from: 'cdn', to: 'site' }, { from: 'cdn', to: 'api' }, { from: 'api', to: 'f' }] }));
    expect(codes(p)).toEqual([]);
    const config = resources(p)['Website'].Properties.DistributionConfig;
    expect(config.Origins.find((o: any) => o.Id === 'HttpApi')).toEqual({ Id: 'HttpApi', DomainName: { 'Fn::Sub': '${HttpApiResource}.execute-api.${AWS::Region}.${AWS::URLSuffix}' }, CustomOriginConfig: { OriginProtocolPolicy: 'https-only', OriginSSLProtocols: ['TLSv1.2'] } });
    expect(config.CacheBehaviors).toHaveLength(1);
    expect(config.CacheBehaviors[0]).toMatchObject({ PathPattern: '/api/items/*', TargetOriginId: 'HttpApi', CachePolicyId: '4135ea2d-6df8-44a3-9df3-4b5a84be39ad', ViewerProtocolPolicy: 'https-only' });
    expect(config.DefaultCacheBehavior.TargetOriginId).toBe('Site');
  });

  test('with no bucket, the API is the default origin; path= sends other paths to a second bucket', () => {
    const apiOnly = planOf({ shapes: [{ id: 'cdn', type: icon('cloudfront'), label: 'Edge' }, { id: 'api', type: 'endpoint', label: 'ANY /{proxy+}' }, { id: 'f', type: 'function', label: 'App' }], edges: [{ from: 'cdn', to: 'api' }, { from: 'api', to: 'f' }] });
    expect(codes(apiOnly)).toEqual([]);
    const config = resources(apiOnly)['Edge'].Properties.DistributionConfig;
    expect(config.DefaultCacheBehavior.TargetOriginId).toBe('HttpApi');
    expect(config.DefaultRootObject).toBeUndefined();
    const two = planOf(sitePage({ shapes: [{ id: 'media', type: 'bucket', label: 'Media' }], edges: [{ from: 'cdn', to: 'site' }, { from: 'cdn', to: 'media', label: 'path=/media/*' }] }));
    expect(codes(two)).toEqual([]);
    expect(resources(two)['Website'].Properties.DistributionConfig.CacheBehaviors.map((b: any) => [b.PathPattern, b.TargetOriginId])).toEqual([['/media/*', 'Media']]);
    expect(resources(two)['MediaPolicy']).toBeDefined();
  });

  test('settings: price class, single-page application, your own domain', () => {
    const p = planOf(sitePage({}, { priceClass: 'all', spa: 'true', domain: 'www.example.com', certificate: 'arn:aws:acm:us-east-1:111122223333:certificate/abc' }));
    expect(codes(p)).toEqual([]);
    const config = resources(p)['Website'].Properties.DistributionConfig;
    expect(config.PriceClass).toBe('PriceClass_All');
    expect(config.CustomErrorResponses).toEqual([{ ErrorCode: 403, ResponseCode: 200, ResponsePagePath: '/index.html' }, { ErrorCode: 404, ResponseCode: 200, ResponsePagePath: '/index.html' }]);
    expect(config.Aliases).toEqual(['www.example.com']);
    expect(config.ViewerCertificate).toEqual({ AcmCertificateArn: 'arn:aws:acm:us-east-1:111122223333:certificate/abc', SslSupportMethod: 'sni-only', MinimumProtocolVersion: 'TLSv1.2_2025' });
  });

  test('an arrow from a client documents who uses the distribution and creates nothing', () => {
    const withClient = planOf(sitePage({ shapes: [{ id: 'u', type: 'client', label: 'Visitors' }], edges: [{ from: 'cdn', to: 'site' }, { from: 'u', to: 'cdn' }] }));
    expect(codes(withClient)).toEqual([]);
    expect(withClient.model.connections.map((c) => c.intent).sort()).toEqual(['document', 'origin']);
    expect(Object.keys(resources(withClient)).sort()).toEqual(Object.keys(resources(planOf(sitePage()))).sort());
  });

  test('a distribution with no origin, or with two default origins, is an error', () => {
    const none = planOf({ shapes: [{ id: 'cdn', type: icon('cloudfront'), label: 'Website' }] });
    expect(codes(none, 'error')).toEqual(['AVZ350']);
    expect(none.blocked).toBe(true);
    expect(resources(none)['Website']).toBeUndefined();
    const two = planOf(sitePage({ shapes: [{ id: 'media', type: 'bucket', label: 'Media' }], edges: [{ from: 'cdn', to: 'site' }, { from: 'cdn', to: 'media' }] }));
    expect(codes(two, 'error')).toEqual(['AVZ350']);
  });

  test('a domain without a certificate, a certificate outside us-east-1 and a WebSocket API are errors', () => {
    expect(codes(planOf(sitePage({}, { domain: 'www.example.com' })), 'error')).toEqual(['AVZ203']);
    expect(codes(planOf(sitePage({}, { domain: 'www.example.com', certificate: 'arn:aws:acm:eu-west-1:111122223333:certificate/abc' })), 'error')).toContain('AVZ203');
    const ws = planOf(sitePage({ shapes: [{ id: 'api', type: 'endpoint', label: 'Chat' }, { id: 'f', type: 'function', label: 'Connect' }], edges: [{ from: 'cdn', to: 'site' }, { from: 'cdn', to: 'api' }, { from: 'api', to: 'f', label: '$connect' }] }));
    expect(codes(ws, 'error')).toEqual(['AVZ301']);
  });

  test('a bucket that already exists gets no policy from aws-viz, and a warning that says what to add', () => {
    const p = planOf(sitePage({}, undefined, { external: 'my-existing-site' }));
    expect(codes(p)).toEqual(['AVZ353']);
    expect(p.changeSet.diagnostics[0].severity).toBe('warning');
    expect(resources(p)['SitePolicy']).toBeUndefined();
    expect(resources(p)['Website'].Properties.DistributionConfig.Origins[0].DomainName).toEqual({ 'Fn::Sub': 'my-existing-site.s3.${AWS::Region}.${AWS::URLSuffix}' });
  });
});
