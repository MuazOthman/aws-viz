import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { commands as ciCommands } from '../cli/commands/ci.js';
import { commands as reviewCommands } from '../cli/commands/review.js';
import type { CommandContext } from '../cli/command.js';
import { normaliseConfig } from '../core/config.js';
import { defaultCatalog } from '../core/kinds/index.js';
import type { Diagnostic } from '../core/model.js';
import { review, REVIEW_RULES, templatesForReview } from '../core/review/index.js';
import { emitYaml, readYaml } from '../core/yaml/cfn.js';
import { applyPlan } from '../node/apply.js';
import { planProject } from '../node/project.js';
import { drawio, memoryProject, TestPage } from '../testing.js';

type Edit = (resources: Record<string, any>, file: string) => void;
/** Generates a project, edits its templates by hand, and reviews it as the command line does. */
function reviewed(page: TestPage, edit: Edit = () => undefined): Diagnostic[] {
  const project = memoryProject({ 'app.drawio': drawio(page) });
  project.generate();
  for (const file of Object.keys(project.files).filter((f) => /^template.*\.yaml$/.test(f))) {
    const template = readYaml(project.files[file]).value as Record<string, any>;
    edit(template.Resources, file);
    project.files[file] = emitYaml(template);
  }
  const p = project.plan();
  const config = normaliseConfig(undefined);
  return review({ model: p.model, config, catalog: defaultCatalog(), ...templatesForReview(p, config, (f) => project.files[f]) });
}
const codes = (found: Diagnostic[], ...only: string[]) => found.map((d) => d.code).filter((c) => only.includes(c)).sort();

describe('AVZ503: routes without an authoriser', () => {
  const page = (pool: boolean): TestPage => ({
    shapes: [
      ...(pool ? [{ id: 'u', type: 'shape=mxgraph.aws4.cognito;', label: 'Users', props: { 'aws-viz.kind': 'aws.cognito.userpool' } }] : []),
      { id: 'o', type: 'endpoint', label: 'GET /orders' },
      { id: 'a', type: 'endpoint', label: 'DELETE /admin/users' },
      { id: 'f', type: 'function', label: 'List Orders' },
      { id: 'g', type: 'function', label: 'Delete User' },
    ],
    edges: [...(pool ? [{ from: 'u', to: 'o' }] : []), { from: 'o', to: 'f' }, { from: 'a', to: 'g' }],
  });
  const open = (found: Diagnostic[]) => found.filter((d) => d.code === 'AVZ503').map((d) => /'(.*?)'/.exec(d.message)![1]);

  it('are all reported but the ones that have one', () => {
    expect(open(reviewed(page(true)))).toEqual(['DELETE /admin/users']);
    expect(open(reviewed(page(false))).sort()).toEqual(['DELETE /admin/users', 'GET /orders']);
  });

  it('are not reported with a default authoriser, unless a route opts out', () => {
    const byDefault: Edit = (r) => (r.HttpApiResource.Properties.Auth = { ...r.HttpApiResource.Properties.Auth, DefaultAuthorizer: 'UsersAuthorizer' });
    expect(open(reviewed(page(true), byDefault))).toEqual([]);
    const optOut: Edit = (r, f) => {
      byDefault(r, f);
      for (const e of Object.values<any>(r.DeleteUser.Properties.Events)) e.Properties.Auth = { Authorizer: 'NONE' };
    };
    expect(open(reviewed(page(true), optOut))).toEqual(['DELETE /admin/users']);
  });

  it('are reported when the authoriser of a route is deleted by hand', () => {
    const edit: Edit = (r) => {
      for (const e of Object.values<any>(r.ListOrders.Properties.Events)) delete e.Properties.Auth;
    };
    expect(open(reviewed(page(true), edit))).toHaveLength(2);
  });
});

describe('the review of nested stacks and hand edits', () => {
  const page = (stack: boolean): TestPage => ({
    shapes: [
      ...(stack ? [{ id: 's', type: 'box', label: 'Orders Stack', props: { 'aws-viz.kind': 'stack' }, x: 0, y: 0, width: 900, height: 900 }] : []),
      ...[{ id: 'q', type: 'queue', label: 'Jobs' }, { id: 'f', type: 'function', label: 'Worker' }, { id: 't', type: 'table', label: 'Items', props: { pitr: 'true' } }, { id: 'n', type: 'topic', label: 'News' }].map((s) => (stack ? { ...s, parent: 's' } : s)),
    ],
    edges: [{ from: 'q', to: 'f' }, { from: 'f', to: 't', label: 'read' }, { from: 'f', to: 'n' }],
  });
  const TEMPLATE_RULES = ['AVZ505', 'AVZ508', 'AVZ510', 'AVZ519', 'AVZ520'];

  it('finds the same in a nested stack as in the main one', () => {
    const flat = codes(reviewed(page(false)), ...TEMPLATE_RULES);
    expect(flat).toEqual(['AVZ505', 'AVZ520']);
    expect(codes(reviewed(page(true)), ...TEMPLATE_RULES)).toEqual(flat);
  });

  it.each([false, true])('reports access and lost protection from hand edits (in a stack: %s)', (stack) => {
    const found = reviewed(page(stack), (r) => {
      r.Worker?.Properties.Policies.push('AdministratorAccess');
      if (!r.Items) return;
      delete r.Items.DeletionPolicy;
      delete r.Items.UpdateReplacePolicy;
      delete r.Items.Properties.SSESpecification;
      delete r.Items.Properties.PointInTimeRecoverySpecification;
    });
    expect(codes(found, ...TEMPLATE_RULES)).toEqual(['AVZ505', 'AVZ505', 'AVZ510', 'AVZ519', 'AVZ520', 'AVZ520']);
    expect(found.find((d) => d.code === 'AVZ519')!.message).toBe("Table 'Items' has pitr=true in the diagram, but no point-in-time recovery in the template.");
  });

  it('ignores a template that the target does not use, and one that cannot be read', () => {
    const project = memoryProject({ 'app.drawio': drawio(page(false)) });
    project.generate();
    const p = project.plan();
    const config = normaliseConfig(undefined);
    expect(templatesForReview(p, config, (f) => project.files[f]).currentTemplate).toBeDefined();
    expect(templatesForReview(p, { ...config, target: 'cdk' }, (f) => project.files[f]).currentTemplate).toBeUndefined();
    expect(templatesForReview(p, config, () => 'a: [').currentTemplate).toBeUndefined();
    expect(templatesForReview(p, config, () => undefined).currentTemplate).toBeUndefined();
  });

  it('no longer says that kinds are missing which exist', () => {
    for (const r of REVIEW_RULES) expect(`${r.code}: ${r.explain}`).not.toMatch(/has no .* kinds? yet|cannot add an authoriser/);
  });

  describe('in a project on disk', () => {
    let dir: string;
    const git = (...args: string[]) => {
      const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf-8' });
      if (r.status !== 0) throw new Error(r.stderr);
      return r.stdout.trim();
    };
    const run = async (command: (typeof ciCommands)[number], args: string[], flags: CommandContext['flags']) => {
      let out = '';
      const code = await command.run({ cwd: dir, args, flags, out: (t) => (out += t), err: (t) => (out += t), color: false, confirm: async () => false, interactive: false, env: {} });
      return { code, out };
    };
    const ci = async (base: string, flags: CommandContext['flags'] = {}) => {
      const r = await run(ciCommands[0], ['report'], { base, ...flags });
      return { ...r, comment: fs.readFileSync(path.join(dir, '.aws-viz-report/comment.md'), 'utf-8'), html: fs.readFileSync(path.join(dir, '.aws-viz-report/report.html'), 'utf-8') };
    };
    const edit = (change: (resources: Record<string, any>) => void) => {
      for (const file of fs.readdirSync(dir).filter((f) => /^template.*\.yaml$/.test(f))) {
        const template = readYaml(fs.readFileSync(path.join(dir, file), 'utf-8')).value as Record<string, any>;
        change(template.Resources);
        fs.writeFileSync(path.join(dir, file), emitYaml(template));
      }
    };
    const save = () => {
      git('add', '-A', '--', '.', ':!.aws-viz-report');
      git('commit', '-q', '-m', 'x', '--allow-empty');
      return git('rev-parse', 'HEAD');
    };
    const start = (stack: boolean) => {
      fs.writeFileSync(path.join(dir, 'app.drawio'), drawio(page(stack)));
      applyPlan(dir, planProject({ root: dir }));
      return save();
    };
    beforeEach(() => {
      dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-byhand-')));
      git('init', '-q');
    });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    it.each([false, true])('a pull request that gives a function more access by hand says so (in a stack: %s)', async (stack) => {
      const base = start(stack);
      edit((r) => r.Worker?.Properties.Policies.push('AdministratorAccess', { Statement: [{ Effect: 'Allow', Action: ['s3:GetObject'], Resource: 'arn:aws:s3:::other/*' }] }));
      const granted = save();
      const r = await ci(base);
      expect(r.out).toContain('2 permission changes');
      expect(r.out).toContain('AVZ510');
      expect(r.comment).toMatch(/\| Added \| high \| Worker .*by hand in the template.*AdministratorAccess/);
      expect(r.comment).toMatch(/\| Added \| low \| Worker .*other.*GetObject/);
      expect(r.html).toContain('policy AdministratorAccess');
      expect((await ci(base, { 'fail-on': ['new-findings'] })).code).toBe(1);

      // Unchanged since the base: neither a new finding nor a change. Taken away again: a removal.
      const same = await ci(granted);
      expect(same.out).toContain('no permission changes · no new findings');
      git('checkout', '-q', base, '--', '.');
      expect((await ci(granted)).comment).toMatch(/\| Removed \| high \| Worker .*AdministratorAccess/);
    });

    it('a pull request that gives access through a role, a separate policy or a function that is not drawn says so', async () => {
      const base = start(false);
      const Statement = [{ Effect: 'Allow', Action: ['s3:*'], Resource: '*' }];
      edit((r) => {
        r.Extra = { Type: 'AWS::IAM::Policy', Properties: { PolicyName: 'extra', Roles: [{ Ref: 'WorkerRole' }], PolicyDocument: { Statement } } };
        r.Hidden = { Type: 'AWS::Serverless::Function', Properties: { Handler: 'x.y', Role: 'arn:aws:iam::123456789012:role/admin' } };
      });
      save();
      const r = await ci(base);
      expect(r.out).toContain('2 permission changes');
      expect(r.comment).toMatch(/\| Added \| high \| Worker .*from Extra.*s3/);
      expect(r.comment).toMatch(/\| Added \| high \| Hidden .*by hand in the template.*role\/admin/);
      for (const text of ['AVZ510', 'AVZ525']) expect(r.out).toContain(text);
      const { out } = await run(reviewCommands[0], [], {});
      for (const text of ['AVZ510', 'AVZ525', 's3:* (from Extra)', "'Hidden' has access"]) expect(out).toContain(text);
    });

    it('a pull request counts protection that was added by hand', async () => {
      start(false);
      edit((r) => {
        r.News.Properties = { ...r.News.Properties, KmsMasterKeyId: 'alias/aws/sns' };
        r.Jobs.DeletionPolicy = 'Retain';
      });
      save();
      const { html } = await ci('HEAD');
      expect(html).not.toMatch(/AVZ505|AVZ520/);
    });

    it('aws-viz review reads nested templates', async () => {
      start(true);
      edit((r) => r.Worker?.Properties.Policies.push('AdministratorAccess'));
      const { out } = await run(reviewCommands[0], [], {});
      for (const code of ['AVZ505', 'AVZ510', 'AVZ520']) expect(out).toContain(code);
    });

    it('a report names its folder, so that each project has a comment of its own', async () => {
      git('commit', '-q', '--allow-empty', '-m', 'first');
      const root = dir;
      dir = path.join(root, 'services', 'api');
      fs.mkdirSync(dir, { recursive: true });
      try {
        const base = start(false);
        expect((await ci(base)).comment.split('\n').slice(0, 2)).toEqual(['<!-- aws-viz-report: services/api -->', '## aws-viz report&#58; services&#47;api']);
        expect((await ci(base, { 'comment-id': 'blue --> x' })).comment.split('\n')[0]).toBe('<!-- aws-viz-report: blue%20-%2D%3E%20x -->');
      } finally {
        dir = root;
      }
    });
  });
});
