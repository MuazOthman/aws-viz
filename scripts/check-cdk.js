#!/usr/bin/env node
/**
 * Checks the CDK output for real.
 *
 * For every diagram in "Sample Files" (and one built-in diagram that uses every setting and arrow of
 * the nine kinds) this script
 *   1. generates the SAM template and runs the SAM transform over it (python3 + samtranslator),
 *   2. generates the CDK app, type-checks it with tsc and synthesises it with aws-cdk-lib
 *      (bundling of NodejsFunction is skipped with the context value aws:cdk:bundling-stacks = []),
 *   3. compares the two CloudFormation templates: logical IDs and types (checkSwitch), every property
 *      of every resource both have, and the permissions of every role as (action, resource) pairs.
 *
 * Usage: node scripts/check-cdk.js [--cli] [--verbose] [--only <name>]
 *   --cli      also run the real `cdk synth` (with bundling) for the first sample
 *   --verbose  print every difference, not only the summary
 *
 * Packages are installed once into a scratch folder (AWS_VIZ_CHECK_DIR, default: <tmp>/aws-viz-check).
 * Nothing is installed into or written to this repository.
 */
import { createRequire } from 'module';
import cp from 'child_process';
import fs, { realpathSync } from 'fs';
import os from 'os';
import path from 'path';

const require = createRequire(import.meta.url);

const ROOT = path.resolve(import.meta.dirname, '..');
const SCRATCH = path.resolve(process.env.AWS_VIZ_CHECK_DIR || path.join(os.tmpdir(), 'aws-viz-check'));
const SHARED = path.join(SCRATCH, 'cdk-check', 'shared');

/** A diagram that uses every setting and arrow of the nine kinds. The samples cover only some. */
const EVERYTHING = {
  shapes: [
    { id: 'c', type: 'client', label: 'Browser' },
    { id: 'api1', type: 'endpoint', label: 'GET /orders/{id}' },
    { id: 'api2', type: 'endpoint', label: 'ANY /{proxy+}' },
    { id: 'ws', type: 'endpoint', label: 'Live' },
    { id: 'get', type: 'function', label: 'Get Order', props: { memory: '512', timeout: '60', architecture: 'arm64', 'env.LOG_LEVEL': 'debug', description: 'Reads an order', 'tags.team': 'orders' } },
    { id: 'any', type: 'function', label: 'Proxy', props: { concurrency: '5' } },
    { id: 'conn', type: 'function', label: 'On Connect' },
    { id: 'push', type: 'function', label: 'Push' },
    { id: 'worker', type: 'function', label: 'Worker', props: { timeout: '120' } },
    { id: 'stream', type: 'function', label: 'On Change' },
    { id: 'img', type: 'function', label: 'Resize' },
    { id: 'thumb', type: 'function', label: 'Thumb' },
    { id: 'sub', type: 'function', label: 'Notify' },
    { id: 'rule', type: 'function', label: 'On Paid' },
    { id: 'cron', type: 'function', label: 'Nightly' },
    { id: 'cron2', type: 'function', label: 'Hourly' },
    { id: 'py', type: 'function', label: 'Report', props: { runtime: 'python3.13' } },
    { id: 'orders', type: 'table', label: 'Orders', props: { partitionKey: 'orderId', sortKey: 'none', ttl: 'expiresAt', 'index.byCustomer': 'customerId,createdAt:N', pitr: 'true', 'tags.team': 'orders' } },
    { id: 'audit', type: 'table', label: 'Audit', props: { billing: 'provisioned', readCapacity: '3', writeCapacity: '2', 'index.byDay': 'day', streamView: 'KEYS_ONLY' } },
    { id: 'files', type: 'bucket', label: 'Files', props: { versioning: 'true', expireAfter: '90d', public: 'false', 'tags.team': 'orders' } },
    { id: 'photos', type: 'bucket', label: 'Photos' },
    { id: 'jobs', type: 'queue', label: 'Jobs', props: { dlq: 'true', maxReceives: '3', retention: '4d' } },
    { id: 'fifo', type: 'queue', label: 'Ordered', props: { fifo: 'true', dlq: 'Failures' } },
    { id: 'fail', type: 'queue', label: 'Failures', props: { fifo: 'true' } },
    { id: 'dead', type: 'queue', label: 'Dead Events' },
    { id: 'topic', type: 'topic', label: 'Events' },
    { id: 'ftopic', type: 'topic', label: 'Sequence', props: { fifo: 'true' } },
    { id: 'bus', type: 'bus', label: 'Shop' },
    { id: 'dbus', type: 'bus', label: 'default' },
    { id: 'ext', type: 'queue', label: 'Partner', props: { external: 'arn:aws:sqs:eu-west-1:111122223333:partner' } },
    { id: 's1', type: 'schedule', label: 'Every Night', props: { expression: 'cron(0 2 * * ? *)', timezone: 'Europe/Berlin' } },
    { id: 's2', type: 'schedule', label: 'Every Hour', props: { expression: 'rate(1 hour)' } },
    { id: 's3', type: 'schedule', label: 'Sometimes' },
  ],
  edges: [
    { from: 'c', to: 'api1' },
    { from: 'c', to: 'files', label: 'upload' },
    { from: 'api1', to: 'get' },
    { from: 'api2', to: 'any' },
    { from: 'ws', to: 'conn', label: '$connect' },
    { from: 'ws', to: 'push', label: 'send-message' },
    { from: 'push', to: 'ws', label: 'send' },
    { from: 'get', to: 'orders', label: 'read' },
    { from: 'any', to: 'orders', label: 'write' },
    { from: 'any', to: 'jobs', label: 'send' },
    { from: 'any', to: 'ext', label: 'send' },
    { from: 'any', to: 'topic', label: 'publish' },
    { from: 'any', to: 'bus', label: 'publish' },
    { from: 'any', to: 'worker', label: 'invoke; async=true' },
    { from: 'any', to: 'files', label: 'read; prefix=in/; list=true' },
    { from: 'jobs', to: 'worker', label: 'batch=5; window=10; partial=true; concurrency=4' },
    { from: 'worker', to: 'files', label: 'write; prefix=out/; delete=true' },
    { from: 'worker', to: 'audit' },
    { from: 'audit', to: 'stream', label: 'stream; batch=50; window=5; start=LATEST; retries=3; dlq=Dead Events; partial=true' },
    { from: 'files', to: 'img', label: 's3:ObjectCreated:Put; prefix=in/; suffix=.jpg' },
    { from: 'photos', to: 'thumb', label: 'prefix=raw/' },
    { from: 'thumb', to: 'photos', label: 'write; prefix=thumbs/' },
    { from: 'topic', to: 'sub', label: 'kind=order' },
    { from: 'topic', to: 'jobs', label: 'kind=job; raw=true' },
    { from: 'bus', to: 'rule', label: 'source=shop; detail-type=OrderPaid; detail.status=paid; retries=2; dlq=Dead Events' },
    { from: 'dbus', to: 'rule', label: 'source=aws.ec2' },
    { from: 's1', to: 'cron' },
    { from: 's2', to: 'cron2' },
    { from: 's3', to: 'py' },
    { from: 'cron', to: 'fifo', label: 'send' },
    { from: 'py', to: 'ftopic', label: 'publish' },
  ],
};

/** Extra diagrams and configurations, checked after the samples. */
const EXTRA = [
  { name: 'everything (built in)', spec: EVERYTHING },
  { name: 'everything, with Lambda Insights and no CORS', spec: EVERYTHING, config: { lambdaInsightsLayerVersion: 21, lambdaInsightsArm64LayerVersion: 7, cors: false } },
  // For a stack that was deployed with SAM: the HTTP API stays an OpenAPI document, so it is not created again.
  { name: 'everything, HTTP API as OpenAPI', spec: EVERYTHING, cdkOptions: { httpApi: 'openapi' } },
  { name: 'web-app1.drawio, HTTP API as OpenAPI', sample: 'web-app1.drawio', cdkOptions: { httpApi: 'openapi' } },
];

const SAM_TRANSFORM = `
import json, os, sys
os.environ.setdefault("AWS_DEFAULT_REGION", "us-east-1")
from samtranslator.translator.transform import transform

class Policies(dict):
    def __missing__(self, key): return "arn:aws:iam::aws:policy/" + key
    def get(self, key, default=None): return self[key]
    def __contains__(self, key): return True

class Loader:
    def load(self): return Policies()

template = json.load(sys.stdin)
for name, resource in template.get("Resources", {}).items():
    # 'sam package' replaces local code with an S3 location before the transform runs.
    if resource.get("Type") == "AWS::Serverless::Function":
        resource["Properties"]["CodeUri"] = "s3://aws-viz-check/" + name + ".zip"
json.dump(transform(template, {}, Loader()), sys.stdout)
`;

function run(command, args, options = {}) {
  const r = cp.spawnSync(command, args, { encoding: 'utf8', maxBuffer: 1 << 28, ...options });
  if (r.error) throw r.error;
  return r;
}

function samTransform(template) {
  const r = run('python3', ['-I', '-c', SAM_TRANSFORM], { input: JSON.stringify(template) });
  if (r.status !== 0) throw new Error(`The SAM transform failed:\n${r.stderr}`);
  return JSON.parse(r.stdout);
}

/** Bundles the engine from source, so the check never depends on a build being up to date. */
function loadEngine(scratch = SCRATCH) {
  fs.mkdirSync(scratch, { recursive: true });
  const esbuild = require(path.join(ROOT, 'node_modules', 'esbuild'));
  const outfile = path.join(scratch, 'engine.cjs');
  esbuild.buildSync({
    stdin: {
      contents: [
        "export * from './src/testing';",
        "export { emitCdk, checkSwitch } from './src/core/emit/cdk';",
        "export { emitTerraform } from './src/core/emit/terraform';",
        "export { Diagnostics } from './src/core/diagnostics';",
        "export { normaliseConfig } from './src/core/config';",
        "export { defaultCatalog } from './src/core/kinds';",
        "export { CDK_DEPENDENCIES, CDK_DEV_DEPENDENCIES } from './src/core/emit/versions';",
      ].join('\n'),
      resolveDir: ROOT,
      loader: 'ts',
    },
    bundle: true, platform: 'node', format: 'cjs', outfile, logLevel: 'error',
  });
  delete require.cache[outfile];
  return require(outfile);
}

/** The samples and the extra diagrams, as { name, text, config }. */
function diagrams(engine) {
  const dir = path.join(ROOT, 'Sample Files');
  const list = fs.readdirSync(dir).filter((f) => /\.(drawio|xml)$/.test(f)).sort().map((f) => ({ name: f, text: fs.readFileSync(path.join(dir, f), 'utf8'), config: undefined }));
  for (const e of EXTRA) list.push({ name: e.name, text: e.sample ? fs.readFileSync(path.join(dir, e.sample), 'utf8') : engine.drawio(e.spec), config: e.config, cdkOptions: e.cdkOptions });
  return list;
}

function installShared({ CDK_DEPENDENCIES, CDK_DEV_DEPENDENCIES }) {
  fs.mkdirSync(SHARED, { recursive: true });
  // At the versions the generated package.json asks for, so the check runs what a user gets.
  const dependencies = { ...CDK_DEPENDENCIES, ...CDK_DEV_DEPENDENCIES };
  const file = path.join(SHARED, 'package.json');
  const manifest = JSON.stringify({ name: 'aws-viz-cdk-check', private: true, dependencies }, null, 2);
  const current = fs.existsSync(file) && fs.readFileSync(file, 'utf8') === manifest;
  if (!current || !Object.keys(dependencies).every((p) => fs.existsSync(path.join(SHARED, 'node_modules', p, 'package.json')))) {
    console.log(`Installing ${Object.entries(dependencies).map(([p, v]) => `${p}@${v}`).join(', ')} into ${SHARED} ...`);
    fs.writeFileSync(file, manifest);
    const r = run('npm', ['install', '--no-audit', '--no-fund'], { cwd: SHARED });
    if (r.status !== 0) {
      fs.rmSync(file); // So the next run installs again.
      throw new Error(`npm install failed:\n${r.stdout}\n${r.stderr}`);
    }
  }
  const version = (p) => JSON.parse(fs.readFileSync(path.join(SHARED, 'node_modules', p, 'package.json'), 'utf8')).version;
  return { 'aws-cdk-lib': version('aws-cdk-lib'), constructs: version('constructs'), 'aws-cdk': version('aws-cdk'), typescript: version('typescript') };
}

function writeFiles(dir, files) {
  for (const [file, content] of Object.entries(files)) {
    const full = path.join(dir, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
}

// ---- comparison ------------------------------------------------------------------------------

const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const stable = (v) => (Array.isArray(v) ? `[${v.map(stable).join(',')}]` : isObject(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}` : JSON.stringify(v) ?? 'null');
const list = (v) => (v === undefined ? [] : Array.isArray(v) ? v : [v]);

/** Writes references one way: `${Orders.Arn}/index/*`, whichever intrinsic function produced them. */
function canonical(v) {
  if (Array.isArray(v)) return v.map(canonical);
  if (!isObject(v)) return typeof v === 'string' ? v.replace(/^arn:aws:/, 'arn:${AWS::Partition}:') : v;
  const keys = Object.keys(v);
  if (keys.length === 1) {
    const value = v[keys[0]];
    if (keys[0] === 'Ref' && typeof value === 'string') return `\${${value}}`;
    if (keys[0] === 'Fn::GetAtt') return `\${${list(value).join('.')}}`;
    if (keys[0] === 'Fn::Sub' && typeof value === 'string') return canonical(value);
    if (keys[0] === 'Fn::Sub' && Array.isArray(value)) {
      let text = String(value[0]);
      for (const [name, replacement] of Object.entries(value[1] || {})) text = text.split(`\${${name}}`).join(String(canonical(replacement)));
      return canonical(text);
    }
    if (keys[0] === 'Fn::Join' && Array.isArray(value) && Array.isArray(value[1])) {
      const parts = value[1].map(canonical);
      if (parts.every((p) => typeof p === 'string')) return canonical(parts.join(value[0]));
    }
  }
  return Object.fromEntries(keys.map((k) => [k, canonical(v[k])]));
}

/** Statements of a policy document as comparable text, one per (effect, principal, action, resource, condition). */
function statementPairs(document) {
  const pairs = [];
  for (const st of list(isObject(document) ? document.Statement : undefined)) {
    const s = canonical(st);
    const principal = s.Principal === undefined ? '' : stable(isObject(s.Principal) ? Object.fromEntries(Object.entries(s.Principal).map(([k, x]) => [k, list(x).sort()])) : s.Principal);
    for (const action of list(s.Action)) for (const resource of list(s.Resource === undefined ? '(none)' : s.Resource)) {
      pairs.push(`${s.Effect || 'Allow'} ${action} on ${typeof resource === 'string' ? resource : stable(resource)}${principal ? ` for ${principal}` : ''}${s.Condition ? ` if ${stable(s.Condition)}` : ''}`);
    }
  }
  return pairs.sort();
}

/** What every role may do: managed policies by name, and (action, resource) pairs from inline and attached policies. */
function permissionsByRole(template) {
  const out = {};
  const resources = template.Resources || {};
  for (const [id, r] of Object.entries(resources)) {
    if (r.Type !== 'AWS::IAM::Role') continue;
    const props = r.Properties || {};
    out[id] = [
      ...list(props.ManagedPolicyArns).map((a) => `managed ${String(canonical(a)).replace(/^.*:policy\//, '')}`),
      ...list(props.Policies).flatMap((p) => statementPairs(p.PolicyDocument)),
      ...statementPairs(props.AssumeRolePolicyDocument).map((p) => `trust: ${p}`),
    ];
  }
  for (const r of Object.values(resources)) {
    if (r.Type !== 'AWS::IAM::Policy' && r.Type !== 'AWS::IAM::ManagedPolicy') continue;
    for (const role of list((r.Properties || {}).Roles)) {
      const id = String(canonical(role)).replace(/^\$\{(.*)\}$/, '$1');
      (out[id] = out[id] || []).push(...statementPairs(r.Properties.PolicyDocument));
    }
  }
  for (const id of Object.keys(out)) out[id] = [...new Set(out[id])].sort();
  return out;
}

/** HTTP routes as `GET /items -> Function`, from an OpenAPI body (SAM) or from route resources (CDK). */
function httpRoutes(template) {
  const out = [];
  const resources = template.Resources || {};
  const functionOf = (uri) => (/\$\{([A-Za-z0-9]+)\.Arn\}/.exec(String(canonical(uri))) || [])[1];
  for (const r of Object.values(resources)) {
    if (r.Type === 'AWS::ApiGatewayV2::Api' && isObject((r.Properties || {}).Body)) {
      for (const [p, methods] of Object.entries(r.Properties.Body.paths || {})) {
        for (const [method, def] of Object.entries(methods)) {
          const m = method === 'x-amazon-apigateway-any-method' ? 'ANY' : method.toUpperCase();
          out.push(`${m} ${p} -> ${functionOf((def['x-amazon-apigateway-integration'] || {}).uri)}`);
        }
      }
    }
    if (r.Type === 'AWS::ApiGatewayV2::Route') {
      const target = /integrations\/\$\{([A-Za-z0-9]+)\}/.exec(String(canonical(r.Properties.Target)));
      const integration = target ? resources[target[1]] : undefined;
      const api = resources[String(canonical(r.Properties.ApiId)).replace(/^\$\{(.*)\}$/, '$1')];
      if (api && (api.Properties || {}).ProtocolType === 'WEBSOCKET') continue; // compared property by property
      out.push(`${r.Properties.RouteKey} -> ${integration ? functionOf(integration.Properties.IntegrationUri) : '?'}`);
    }
  }
  return out.sort();
}

/** Makes properties comparable: references one way, policy documents and unordered lists sorted. */
function comparable(type, props) {
  const p = canonical(props || {});
  const sortBy = (key) => Array.isArray(p[key]) && (p[key] = [...p[key]].sort((a, b) => (stable(a) < stable(b) ? -1 : 1)));
  sortBy('AttributeDefinitions');
  sortBy('ManagedPolicyArns');
  if (Array.isArray(p.Tags)) p.Tags = p.Tags.filter((t) => t.Key !== 'lambda:createdBy');
  if (isObject(p.Tags)) delete p.Tags['httpapi:createdBy'];
  if ((Array.isArray(p.Tags) && p.Tags.length === 0) || (isObject(p.Tags) && Object.keys(p.Tags).length === 0)) delete p.Tags;
  sortBy('Tags');
  for (const key of ['PolicyDocument', 'AssumeRolePolicyDocument']) if (p[key]) p[key] = statementPairs((props || {})[key]);
  if (Array.isArray(p.Policies)) p.Policies = p.Policies.map((x, i) => ({ PolicyName: x.PolicyName, Statements: statementPairs(props.Policies[i].PolicyDocument) }));
  void type;
  return p;
}

/**
 * Differences that follow from how each tool packages code or spells a default, and change nothing
 * about what is deployed. Everything else is reported as a difference.
 */
const EXPECTED = [
  [/^AWS::Lambda::Function\.(Code|Handler)$/, 'code is packaged by each tool in its own way'],
  [/^AWS::Events::Rule\.State$/, "CDK writes the default 'ENABLED'"],
  [/^AWS::ApiGatewayV2::Api\.(Body|Name|CorsConfiguration)$/, 'SAM describes the HTTP API as an OpenAPI document; CDK as resources, or as its own document with the same routes'],
  [/^AWS::ApiGatewayV2::Stage\.Tags$/, 'SAM tags what it creates'],
  [/^AWS::Lambda::Permission\.FunctionName$/, 'the same function, by name in one and by ARN in the other'],
  [/^AWS::Lambda::Permission\.SourceArn$/, 'both limit the permission to the same API; the path pattern is spelled differently'],
  [/^AWS::ApiGatewayV2::Route\.(OperationName|AuthorizationScopes)$/, 'a display name only'],
  [/^AWS::ApiGatewayV2::Integration\.(IntegrationMethod|PayloadFormatVersion)$/, 'defaults written out'],
];

function diffProps(type, a, b, prefix, out) {
  for (const key of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
    if (stable(a[key]) === stable(b[key])) continue;
    out.push({ property: `${type}.${prefix}${key}`, sam: a[key], cdk: b[key] });
  }
}

/**
 * A reference to a stage whose name is fixed is the same as the name. The CDK output writes the name,
 * because the reference puts a function that both serves and sends to a WebSocket API in a cycle.
 */
function withStageNames(template) {
  const names = {};
  for (const [id, r] of Object.entries(template.Resources || {})) {
    if (r.Type === 'AWS::ApiGatewayV2::Stage' && typeof (r.Properties || {}).StageName === 'string') names[id] = r.Properties.StageName;
  }
  const walk = (v) => {
    if (Array.isArray(v)) return v.map(walk);
    if (typeof v === 'string') return v.replace(/\$\{([A-Za-z0-9]+)\}/g, (m, id) => (id in names ? names[id] : m));
    if (!isObject(v)) return v;
    if (Object.keys(v).length === 1 && typeof v.Ref === 'string' && v.Ref in names) return names[v.Ref];
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === 'DependsOn' ? x : walk(x)]));
  };
  return walk(template);
}

function compare(samTemplate, cdkTemplate, engine) {
  const sam = withStageNames(samTemplate);
  const cdk = withStageNames(cdkTemplate);
  const report = engine.checkSwitch(sam, cdk);
  const a = sam.Resources || {};
  const b = cdk.Resources || {};
  const differences = [];
  for (const id of report.kept) {
    const found = [];
    diffProps(a[id].Type, comparable(a[id].Type, a[id].Properties), comparable(b[id].Type, b[id].Properties), '', found);
    for (const key of ['DeletionPolicy', 'UpdateReplacePolicy']) {
      const x = a[id][key] || 'Delete';
      const y = b[id][key] || 'Delete';
      if (x !== y) found.push({ property: `${a[id].Type}.${key}`, sam: x, cdk: y });
    }
    for (const d of found) differences.push({ logicalId: id, ...d, expected: (EXPECTED.find(([re]) => re.test(d.property)) || [])[1] });
  }
  const permsA = permissionsByRole(sam);
  const permsB = permissionsByRole(cdk);
  const permissionDifferences = [];
  for (const role of [...new Set([...Object.keys(permsA), ...Object.keys(permsB)])].sort()) {
    const x = new Set(permsA[role] || []);
    const y = new Set(permsB[role] || []);
    for (const p of x) if (!y.has(p)) permissionDifferences.push(`${role}: only in SAM: ${p}`);
    for (const p of y) if (!x.has(p)) permissionDifferences.push(`${role}: only in CDK: ${p}`);
  }
  const routesA = httpRoutes(sam);
  const routesB = httpRoutes(cdk);
  const routeDifferences = [...routesA.filter((r) => !routesB.includes(r)).map((r) => `only in SAM: ${r}`), ...routesB.filter((r) => !routesA.includes(r)).map((r) => `only in CDK: ${r}`)];
  const outputsA = Object.keys(sam.Outputs || {}).sort();
  const outputsB = Object.keys(cdk.Outputs || {}).sort();
  const outputDifferences = [];
  for (const o of new Set([...outputsA, ...outputsB])) {
    const x = stable(canonical(((sam.Outputs || {})[o] || {}).Value));
    const y = stable(canonical(((cdk.Outputs || {})[o] || {}).Value));
    if (x !== y) outputDifferences.push(`${o}: SAM ${x}, CDK ${y}`);
  }
  const parametersA = Object.keys(sam.Parameters || {}).sort();
  const parametersB = Object.keys(cdk.Parameters || {}).filter((p) => p !== 'BootstrapVersion').sort();
  const parameterDifferences = stable(parametersA) === stable(parametersB) ? [] : [`SAM ${parametersA.join(', ')}; CDK ${parametersB.join(', ')}`];
  return { report, differences, permissionDifferences, routeDifferences, outputDifferences, parameterDifferences, roles: Object.keys(permsA).length };
}

// ---- main ------------------------------------------------------------------------------------

function main() {
  const args = process.argv.slice(2);
  const verbose = args.includes('--verbose');
  const only = args.includes('--only') ? args[args.indexOf('--only') + 1] : undefined;
  const engine = loadEngine();
  const versions = installShared(engine);
  console.log(`aws-cdk-lib ${versions['aws-cdk-lib']}, constructs ${versions.constructs}, aws-cdk (CLI) ${versions['aws-cdk']}, typescript ${versions.typescript}`);
  const sam = run('python3', ['-I', '-c', 'import samtranslator; print(samtranslator.__version__)']);
  if (sam.status !== 0) throw new Error('python3 with samtranslator is needed: pip install aws-sam-translator');
  console.log(`aws-sam-translator ${sam.stdout.trim()}`);

  const apps = path.join(SHARED, 'apps');
  fs.rmSync(apps, { recursive: true, force: true });
  const cases = [];
  for (const d of diagrams(engine)) {
    if (only && !d.name.includes(only)) continue;
    const slug = d.name.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase();
    const project = engine.memoryProject({ 'app.drawio': d.text }, d.config);
    const plan = project.plan();
    const diagnostics = new engine.Diagnostics();
    const cdk = engine.emitCdk(plan.model, { ...engine.normaliseConfig(d.config), build: 'esbuild' }, engine.defaultCatalog(), diagnostics, d.cdkOptions);
    const dir = path.join(apps, slug);
    // Handlers come from the plan; the CDK files from emitCdk; a lock file because NodejsFunction looks for one.
    writeFiles(dir, { ...plan.writes, ...cdk.scaffolds, ...cdk.generated, 'package-lock.json': '{}\n' });
    writeFiles(dir, {
      'lib/generated/check-synth.ts': [
        "import * as cdk from 'aws-cdk-lib';",
        "import { AppStack } from '../app-stack';",
        "const app = new cdk.App({ outdir: process.argv[2], context: { 'aws:cdk:bundling-stacks': [] } });",
        "new AppStack(app, 'AppStack');",
        'app.synth();',
      ].join('\n'),
    });
    cases.push({ ...d, slug, dir, plan, cdk, problems: diagnostics.items });
  }

  // One type check for all apps: generated code must compile under strict settings.
  fs.writeFileSync(
    path.join(apps, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'node16', moduleResolution: 'node16', strict: true, noEmit: true, skipLibCheck: true, esModuleInterop: true, types: ['node'] }, include: ['*/lib/**/*.ts', '*/bin/**/*.ts'] }, null, 2),
  );
  const tsc = run(process.execPath, [path.join(SHARED, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', path.join(apps, 'tsconfig.json')], { cwd: apps });
  console.log(tsc.status === 0 ? `tsc --strict: the generated CDK apps of all ${cases.length} diagrams compile` : `tsc FAILED:\n${tsc.stdout}`);
  let failed = tsc.status !== 0;

  const esbuild = require(path.join(SHARED, 'node_modules', 'esbuild'));
  for (const c of cases) {
    console.log(`\n=== ${c.name}`);
    for (const u of c.cdk.unsupported) console.log(`  unsupported: ${u.reason}`);
    let cdkTemplate;
    try {
      // Bundled next to the generated stack so __dirname, which locates the handlers, stays the same.
      const bundle = path.join(c.dir, 'lib', 'generated', 'check-synth.js');
      esbuild.buildSync({ entryPoints: [path.join(c.dir, 'lib', 'generated', 'check-synth.ts')], bundle: true, platform: 'node', format: 'cjs', outfile: bundle, external: ['aws-cdk-lib', 'aws-cdk-lib/*', 'constructs'], logLevel: 'error' });
      const out = path.join(c.dir, 'cdk.out');
      const synth = run(process.execPath, [bundle, out], { cwd: c.dir });
      if (synth.status !== 0) throw new Error(synth.stderr || synth.stdout);
      cdkTemplate = JSON.parse(fs.readFileSync(path.join(out, 'AppStack.template.json'), 'utf8'));
      const warnings = synth.stderr.split('\n').filter((l) => /\[(Warning|Error)/.test(l));
      console.log(`  synth: ok, ${Object.keys(cdkTemplate.Resources || {}).length} resources${warnings.length ? `, ${warnings.length} warning(s):\n    ${warnings.join('\n    ')}` : ''}`);
    } catch (e) {
      failed = true;
      console.log(`  synth FAILED: ${String(e.message || e).split('\n').slice(0, 12).join('\n    ')}`);
      continue;
    }
    const samTemplate = samTransform(c.plan.template);
    fs.writeFileSync(path.join(c.dir, 'sam.transformed.json'), JSON.stringify(samTemplate, null, 2));
    const r = compare(samTemplate, cdkTemplate, engine);
    const count = (t, type) => Object.values(t.Resources || {}).filter((x) => x.Type === type).length;
    const statefulTypes = ['AWS::DynamoDB::Table', 'AWS::S3::Bucket', 'AWS::SQS::Queue'];
    console.log(`  resources: SAM ${Object.keys(samTemplate.Resources).length}, CDK ${Object.keys(cdkTemplate.Resources).filter((k) => cdkTemplate.Resources[k].Type !== 'AWS::CDK::Metadata').length}; same logical ID and type: ${r.report.kept.length}`);
    console.log(`  stateful (tables, buckets, queues): SAM ${statefulTypes.map((t) => count(samTemplate, t)).join('/')}, CDK ${statefulTypes.map((t) => count(cdkTemplate, t)).join('/')}`);
    console.log(`  switch: ${r.report.blocked ? 'BLOCKED' : 'allowed'}. ${r.report.message}`);
    for (const x of r.report.replaced) console.log(`    replaced: ${x.logicalId} (${x.type}${x.stateful ? ', STATEFUL' : ''}): ${x.reason}`);
    if (r.report.added.length) console.log(`    only in CDK: ${r.report.added.map((x) => `${x.logicalId} (${x.type.replace('AWS::', '')})`).join(', ')}`);
    for (const risk of r.report.risks) console.log(`    risk: ${risk}`);
    const unexpected = r.differences.filter((d) => !d.expected);
    const expected = r.differences.filter((d) => d.expected);
    const summary = (items) => Object.entries(items.reduce((m, d) => ((m[d.property] = (m[d.property] || 0) + 1), m), {})).map(([k, n]) => `${k} x${n}`).join(', ');
    console.log(`  permissions of ${r.roles} roles as (action, resource) pairs: ${r.permissionDifferences.length === 0 ? 'identical' : `${r.permissionDifferences.length} DIFFERENCES`}`);
    for (const p of r.permissionDifferences) console.log(`    ${p}`);
    console.log(`  HTTP routes: ${r.routeDifferences.length === 0 ? 'identical' : r.routeDifferences.join('; ')}`);
    console.log(`  outputs: ${r.outputDifferences.length === 0 ? 'identical' : r.outputDifferences.join('; ')}; parameters: ${r.parameterDifferences.length === 0 ? 'identical' : r.parameterDifferences.join('; ')}`);
    console.log(`  properties of the ${r.report.kept.length} shared resources: ${unexpected.length === 0 ? 'no unexplained difference' : `${unexpected.length} UNEXPLAINED: ${summary(unexpected)}`}`);
    if (expected.length) console.log(`    explained (${expected.length}): ${summary(expected)}`);
    if (verbose || unexpected.length) for (const d of verbose ? r.differences : unexpected) console.log(`    ${d.logicalId} ${d.property}${d.expected ? ` [${d.expected}]` : ''}\n      SAM: ${stable(d.sam)}\n      CDK: ${stable(d.cdk)}`);
    if (r.report.blocked || unexpected.length || r.permissionDifferences.length || r.routeDifferences.length || r.outputDifferences.length || r.parameterDifferences.length) failed = true;
  }

  if (args.includes('--cli') && cases.length > 0) {
    // The real thing, as a user would run it: the CLI, tsx, and esbuild bundling every handler.
    const c = cases[0];
    console.log(`\n=== cdk synth (CLI, with bundling) for ${c.name}`);
    const r = run(process.execPath, [path.join(SHARED, 'node_modules', 'aws-cdk', 'bin', 'cdk'), 'synth', '--quiet', '--no-version-reporting', '--no-notices', '--output', 'cdk.cli.out'], {
      cwd: c.dir, env: { ...process.env, CDK_DISABLE_VERSION_CHECK: '1', CI: 'true' },
    });
    console.log(r.status === 0 ? `  ok: ${fs.readdirSync(path.join(c.dir, 'cdk.cli.out')).filter((f) => f.startsWith('asset.')).length} bundled assets` : `  FAILED:\n${(r.stderr || r.stdout).split('\n').slice(0, 30).join('\n')}`);
    if (r.status !== 0) failed = true;
  }
  console.log(failed ? '\nFAILED: see above.' : '\nAll diagrams: SAM and CDK outputs are equivalent.');
  process.exitCode = failed ? 1 : 0;
}

export { EVERYTHING, EXTRA, loadEngine, diagrams, run, SCRATCH, ROOT };
if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) main();
