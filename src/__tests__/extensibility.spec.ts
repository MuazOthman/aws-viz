import { createRequire } from 'module';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Command, CommandContext } from '../cli/command.js';
import { commands } from '../cli/commands/index.js';
import { Catalog, defaultCatalog, defineConnection, defineKind, Plugin, RuleEmit } from '../core/kinds/index.js';
import { FUNCTION } from '../core/kinds/aws/helpers.js';
import { serverless as awsServerless } from '../core/kinds/aws/serverless.js';
import { defineLanguage, LanguageDefinition } from '../core/languages/types.js';
import { defineTarget, TargetContext } from '../core/targets/index.js';
import { drawio, memoryProject, TestEdge, TestShape } from '../testing.js';

const require = createRequire(import.meta.url);

const EXAMPLES = path.join(import.meta.dirname, '..', '..', 'examples');
/** The examples come in both module formats. */
const example = (name: string): Plugin => {
  const mod = require(path.join(EXAMPLES, name)) as Plugin & { default?: Plugin };
  return mod.default ?? mod;
};
const places = example('plugin-example');
const java = example('plugin-java');
const serverless = example('plugin-serverless-framework');

const PLACE = { 'aws-viz.kind': 'example.location.placeindex' };
const shapes: TestShape[] = [
  { id: 'route', type: 'endpoint', label: 'GET /places' },
  { id: 'find', type: 'function', label: 'Find Place' },
  { id: 'work', type: 'function', label: 'Worker' },
  { id: 'jobs', type: 'queue', label: 'Jobs' },
  { id: 'items', type: 'table', label: 'Items' },
  { id: 'idx', type: 'box', label: 'Places', props: PLACE },
];
const edges: TestEdge[] = [
  { id: 'a1', from: 'route', to: 'find' },
  { id: 'a2', from: 'find', to: 'idx' },
  { id: 'a3', from: 'find', to: 'jobs' },
  { id: 'a4', from: 'jobs', to: 'work' },
  { id: 'a5', from: 'work', to: 'items', label: 'write' },
];
const project = (config: Record<string, unknown>, plugins: Plugin[], s = shapes, e = edges) =>
  memoryProject({ 'app.drawio': drawio({ shapes: s, edges: e }) }, { version: 1, ...config }, defaultCatalog(plugins));
const messages = (p: { changeSet: { diagnostics: Array<{ code: string; message: string }> } }, code: string) => p.changeSet.diagnostics.filter((d) => d.code === code).map((d) => d.message);

describe('every combination of service, target and language', () => {
  test.each(['sam', 'cdk', 'terraform', 'serverless-framework'].flatMap((target) => ['typescript', 'python', 'java'].map((language) => [target, language])))(
    '%s with %s functions and a service from a plugin',
    (target, language) => {
      const p = project({ target, handlers: { language } }, [places, java, serverless]);
      const plan = p.generate();
      expect(plan.blocked).toBe(false);
      expect(messages(plan, 'AVZ413')).toEqual([]);
      const infra = { sam: 'template.yaml', cdk: 'lib/generated/stack.ts', terraform: 'infra/generated/iam.tf', 'serverless-framework': 'serverless.generated.json' }[target]!;
      for (const action of ['geo:SearchPlaceIndexForText', 'sqs:SendMessage', 'dynamodb:PutItem']) expect(p.files[infra]).toContain(action);
      expect(p.files[infra]).not.toContain('dynamodb:GetItem');
      expect(Object.values(p.files).join('\n')).toContain('PlacesIndexName');
      const handler = { typescript: 'FindPlace.ts', python: 'handler.py', java: 'src/main/java/app/Handler.java' }[language]!;
      expect(p.files[`src/handlers/FindPlace/${handler}`]).toBeDefined();
      expect(p.plan().changeSet.files).toEqual([]);
    },
  );
});

describe('targets', () => {
  test('a target that is not known is an error that names the choices, and nothing is planned as written', () => {
    const plan = project({ target: 'pulumi' }, [places]).plan();
    expect(plan.blocked).toBe(true);
    expect(messages(plan, 'AVZ411')).toEqual(["'target' is 'pulumi', which is not a target aws-viz knows. It knows sam, cdk, terraform."]);
    expect(plan.changeSet.diagnostics.find((d) => d.code === 'AVZ411')?.hint).toContain('--plugins');
  });

  test('a target sees finished data, cannot change the plan through it, and gets the safety of the planner', () => {
    let seen: TargetContext | undefined;
    const target = defineTarget({
      name: 'pulumi',
      title: 'Pulumi',
      emit(ctx) {
        seen = ctx;
        const bp = ctx.blueprint();
        delete ctx.template['Resources'];
        return { generated: { 'pulumi/generated.json': JSON.stringify(bp.tables.map((t) => t.id)) }, scaffolds: { 'Pulumi.yaml': 'name: app\n' } };
      },
    });
    const p = project({ target: 'pulumi' }, [{ name: 'p', targets: [target] }], shapes.slice(0, 5), edges.filter((e) => e.id !== 'a2'));
    const plan = p.generate();
    expect(plan.blocked).toBe(false);
    expect(plan.template['Resources']).toHaveProperty('Items');
    expect(p.files['template.yaml']).toBeUndefined();
    expect(p.files['pulumi/generated.json']).toBe('["Items"]');
    expect(seen!.artifactOf(seen!.byName('Worker')!).code).toEqual({ entry: 'src/handlers/Worker/Worker.ts', export: 'Handler' });
    // The scaffold is the person's; removing data needs confirmation, as with the built-in targets.
    p.files['Pulumi.yaml'] = 'name: mine\n';
    p.files['app.drawio'] = drawio({ shapes: [{ id: 'work', type: 'function', label: 'Worker' }] });
    const removal = p.plan();
    expect(removal.blocked).toBe(true);
    expect(messages(removal, 'AVZ403').join()).toContain("'Items' (DynamoDB table)");
    expect(removal.writes['Pulumi.yaml']).toBeUndefined();
  });

  test('the Serverless Framework example refers to functions by the names the framework gives them', () => {
    const p = project({ target: 'serverless-framework' }, [serverless], [{ id: 'one', type: 'function', label: 'One' }, { id: 'two', type: 'function', label: 'Two' }, { id: 'news', type: 'topic', label: 'News' }], [{ id: 'x1', from: 'one', to: 'two' }, { id: 'x2', from: 'news', to: 'two' }]);
    p.generate();
    const out = JSON.parse(p.files['serverless.generated.json']);
    expect(out.functions.One.environment.TwoFunctionName).toEqual({ Ref: 'TwoLambdaFunction' });
    expect(out.resources.Resources.TwoNewsTopic.Properties.Endpoint).toEqual({ 'Fn::GetAtt': ['TwoLambdaFunction', 'Arn'] });
    expect(out.resources.Resources.OneRole.Properties.Policies[0].PolicyDocument.Statement[0].Resource).toEqual([{ 'Fn::GetAtt': ['TwoLambdaFunction', 'Arn'] }]);
  });

  test.each(['cdk', 'terraform'])('a VPC box is reported by target %s, not dropped', (target) => {
    const plan = project({ target }, [], [{ id: 'v', type: 'shape=mxgraph.aws4.group;grIcon=mxgraph.aws4.group_vpc2;', label: 'Net', width: 400, height: 300 }, { id: 'f', type: 'function', label: 'F', parent: 'v' }], []).plan();
    expect(messages(plan, 'AVZ413').join()).toContain("The box 'Net' (VPC)");
  });
});

describe('services in CDK and Terraform', () => {
  const kind = (emit: object) =>
    defineKind({ kind: 'x.thing', title: 'Thing', suffix: 'Thing', stateful: false, shapes: [], settings: {}, since: 'plugin', docs: { summary: '' }, emit: { sam: (r, ctx) => ctx.t.resource(r.id, r.logicalId, { Type: 'AWS::X::Thing', DependsOn: ['Jobs'], Properties: { Name: { 'Fn::Sub': '${EnvironmentName}-x' }, Pick: { 'Fn::Select': [0, [{ Ref: 'Jobs' }]] } } }), ...emit } });
  const thing = { id: 'th', type: 'box', label: 'Thing', props: { 'aws-viz.kind': 'x.thing' } };
  const with2 = (emit: object, ruleEmit: RuleEmit, target: string) =>
    project({ target }, [{ name: 'x', kinds: [kind(emit)], rules: [defineConnection({ from: 'x.thing', to: FUNCTION, intent: 'invoke', options: {}, defaultDoc: '', creates: '', since: 'plugin', emit: ruleEmit })] }], [thing, { id: 'jobs', type: 'queue', label: 'Jobs' }, { id: 'work', type: 'function', label: 'Worker' }], [{ id: 'z1', from: 'th', to: 'work' }]);

  test('a service without an entry for the target is reported', () => {
    for (const target of ['cdk', 'terraform']) expect(messages(with2({}, {}, target).plan(), 'AVZ413').join()).toContain("'Thing' (Thing) is not part of the");
  });

  test('CDK keeps references, functions of CloudFormation and attributes beside Properties', () => {
    const p = with2({ cdk: 'cloudformation' }, { cdk: 'cloudformation' }, 'cdk');
    expect(messages(p.generate(), 'AVZ413')).toEqual([]);
    const stack = p.files['lib/generated/stack.ts'];
    expect(stack).toContain("type: 'AWS::X::Thing'");
    expect(stack).toContain('Name: `${this.environmentName}-x`');
    expect(stack).toContain("'Fn::Select': [0, [this.jobs.queueUrl]]");
    expect(stack).toContain("addOverride('DependsOn', ['Jobs'])");
  });

  test('what only the SAM transform understands is reported, not lost', () => {
    const plan = with2({ cdk: 'cloudformation' }, { cdk: 'cloudformation', sam: (_c: unknown, ctx: any) => ctx.t.merge(['Resources', 'Worker', 'Properties', 'Events', 'E'], { Type: 'SQS' }) }, 'cdk').plan();
    expect(messages(plan, 'AVZ413')).toEqual(["The arrow from 'Thing' to 'Worker' is left out of the CDK output: it sets Events of the function Worker through SAM."]);
  });
});

describe('languages', () => {
  const custom = (name: string, extra: object = {}) =>
    defineLanguage({
      name,
      title: name,
      matches: (r) => r.startsWith('provided'),
      defaultRuntime: 'provided.al2023',
      artifact: (fn) => ({ sam: { codeUri: `${name}/${fn.logicalId}/`, handler: 'bootstrap' }, code: { folder: `${name}/${fn.logicalId}`, handler: 'bootstrap' } }),
      emit: ({ fn, targets }, out) => void (out.scaffolds[`${name}/${fn.logicalId}/main`] = targets.map((t) => t.envName).join()),
      ...extra,
    });

  test('a language that is not known is an error that names the choices', () => {
    const plan = project({ handlers: { language: 'java' } }, [places]).plan();
    expect(plan.blocked).toBe(true);
    expect(messages(plan, 'AVZ411').join()).toContain("'handlers.language' is 'java', which is not a language aws-viz knows. It knows typescript, python.");
  });

  test('when two languages run on one runtime, the one in the config is used', () => {
    for (const language of ['go', 'rust']) {
      const p = project({ handlers: { language } }, [places, { name: 'l', languages: [custom('go'), custom('rust')] }]);
      p.generate();
      expect(p.files[`${language}/Worker/main`]).toBe('ItemsTableName');
      expect(p.files['template.yaml']).toContain(`CodeUri: ${language}/Worker/`);
      expect(p.files['template.yaml']).toContain('Runtime: provided.al2023');
      expect(p.files['package.json']).toBeUndefined();
    }
  });

  test('the runtime of a shape chooses the language, so languages can be mixed', () => {
    const p = project({}, [places, java], shapes.map((s) => (s.id === 'work' ? { ...s, props: { runtime: 'java17' } } : s)));
    p.generate();
    expect(p.files['src/handlers/FindPlace/FindPlace.ts']).toBeDefined();
    expect(p.files['src/handlers/Worker/pom.xml']).toContain('<maven.compiler.release>17<');
    expect(p.files['template.yaml']).toContain('Handler: app.Handler::handleRequest');
    expect(p.files['.gitignore']).toContain('target/\n');
  });

  test('a service from one plugin gives its client to a language from another', () => {
    const p = project({ handlers: { language: 'java' } }, [places, java]);
    p.generate();
    expect(p.files['src/handlers/FindPlace/src/main/java/app/Generated.java']).toContain('LocationClient location = LocationClient.create();');
    expect(p.files['src/handlers/FindPlace/pom.xml']).toContain('<artifactId>location</artifactId>');
  });

  test('optional files stay deleted; a handler is recreated', () => {
    const p = project({ handlers: { language: 'java' } }, [places, java]);
    p.generate();
    delete p.files['events/Worker.json'];
    delete p.files['src/handlers/Worker/pom.xml'];
    expect(Object.keys(p.plan().writes)).toEqual(['src/handlers/Worker/pom.xml']);
  });

  test('a retired runtime of an added language is reported, and event types are asked for', () => {
    const contracts = (fn: { logicalId: string }, list: Array<{ name: string }>) => ({ [`go/${fn.logicalId}/types`]: list.map((c) => c.name).join() });
    const p = project({ handlers: { language: 'go' } }, [places, { name: 'l', languages: [custom('go', { contracts, endOfLife: { 'provided.al2023': '2020-01-01' } })] }], shapes.map((s) => (s.id === 'jobs' ? { ...s, props: { schema: 'job.json' } } : s)));
    p.files['job.json'] = '{"title":"Job","type":"object"}';
    const plan = p.generate();
    // One date means that support ends and new functions are blocked on that day. It wins over the built-in dates.
    expect(messages(plan, 'AVZ210')).toHaveLength(2);
    expect(messages(plan, 'AVZ210')[0]).toContain("provided.al2023, which Lambda retired on 2020-01-01. New functions can't be created on it.");
    expect(p.files['go/Worker/types']).toBe('Job');
  });

  test('an added language can give both dates of a runtime', () => {
    const plan = (endOfLife: LanguageDefinition['endOfLife']) => project({ handlers: { language: 'go' } }, [places, { name: 'l', languages: [custom('go', { endOfLife })] }]).plan();
    expect(messages(plan({ 'provided.al2023': { supportEnds: '2026-01-01', creationBlocked: '2030-01-01' } }), 'AVZ210')[0]).toContain("which Lambda stopped supporting on 2026-01-01. From 2030-01-01, new functions can't be created on it.");
    expect(messages(plan({ 'provided.al2023': { supportEnds: '2026-01-01' } }), 'AVZ210')[0]).toContain('which Lambda stopped supporting on 2026-01-01. It gets no more updates.');
    expect(messages(plan({ 'provided.al2023': '2035-01-01' }), 'AVZ210')).toEqual([]);
  });

  test('the Terraform build script packages an added language', () => {
    const p = project({ target: 'terraform', handlers: { language: 'java' } }, [places, java]);
    p.generate();
    expect(p.files['infra/build.sh']).toContain('elif [ -f "${dir}pom.xml" ]; then');
    expect(p.files['infra/generated/main.tf']).toContain('"app.Handler::handleRequest"');
  });
});

describe('command line', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-extend-')));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  async function run(name: string, flags: CommandContext['flags'] = {}, args: string[] = []) {
    let out = '';
    let err = '';
    const ctx: CommandContext = { cwd: dir, args, flags, out: (t) => (out += t), err: (t) => (err += t), color: false, confirm: async () => false, interactive: false, env: {} };
    const code = await (commands as Command[]).find((c) => c.name === name)!.run(ctx);
    return { code, out, err };
  }

  test('init refuses a language that is not built in instead of using another', async () => {
    const r = await run('init', { language: 'java', yes: true });
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("'java' is not a language aws-viz has built in");
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  test('deploy says how another target is deployed instead of running SAM', async () => {
    fs.writeFileSync(path.join(dir, 'aws-viz.config.json'), JSON.stringify({ version: 1, target: 'cdk' }));
    const r = await run('deploy');
    expect(r.code).not.toBe(0);
    expect(r.err).toContain('npx cdk deploy');
  });

  test('cost, render and simulate know the services of plugins', async () => {
    fs.cpSync(path.join(EXAMPLES, 'plugin-example'), path.join(dir, 'node_modules', 'aws-viz-plugin-example'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'aws-viz.config.json'), JSON.stringify({ version: 1, plugins: ['aws-viz-plugin-example'] }));
    fs.writeFileSync(path.join(dir, 'app.drawio'), drawio({ shapes, edges }));
    expect(await run('cost', { plugins: true })).toMatchObject({ code: 0, out: expect.stringContaining('Places') });
    expect(await run('render', { plugins: true, format: 'mermaid' })).toMatchObject({ code: 0, out: expect.stringContaining('Places') });
    expect(await run('simulate', { plugins: true, start: 'GET /places' }, ['event'])).toMatchObject({ code: 0, out: expect.stringContaining("'Find Place' → 'Places'") });
  });
});

describe('a catalog put together by hand', () => {
  const drawing = { 'app.drawio': drawio({ shapes: [{ id: 'f', type: 'function', label: 'Hello' }], edges: [] }) };

  test('is planned with the built-in languages and targets', () => {
    const p = memoryProject(drawing, undefined, new Catalog().register(awsServerless)).plan();
    expect(p.changeSet.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    expect(p.changeSet.files.map((f) => f.path)).toContain('template.yaml');
  });

  test('keeps its own definition of a built-in name', () => {
    const own = defineTarget({ name: 'cdk', title: 'Own', emit: () => ({ generated: { 'own.txt': 'own' } }) });
    const catalog = new Catalog().register(awsServerless).register({ name: 'own', targets: [own] });
    memoryProject(drawing, undefined, catalog).plan();
    expect(catalog.target('cdk')).toBe(own);
  });
});
