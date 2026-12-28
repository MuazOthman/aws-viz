import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parse, parseAllDocuments } from 'yaml';
import { buildPrComment, COMMENT_MARKER, GITHUB_COMMENT_LIMIT } from '../core/report/index.js';
import { defaultCatalog } from '../core/kinds/index.js';
import { changeSetFromModels } from '../core/render/index.js';
import { drawio, memoryProject } from '../testing.js';

const ROOT = path.join(import.meta.dirname, '..', '..');
const post = await import(new URL('../../action/post-comment.js', import.meta.url).href);
const text = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf-8');

type Step = { name?: string; uses?: string; run?: string; shell?: string; env?: Record<string, string>; with?: Record<string, unknown>; if?: string };
type Job = { steps: Step[]; permissions?: Record<string, string>; if?: string };
type Workflow = { name: string; on: Record<string, any>; permissions?: Record<string, string>; jobs: Record<string, Job> };

const action = parse(text('action.yml'));
const postAction = parse(text('action/post-comment/action.yml'));
const prDocs = parseAllDocuments(text('examples/workflows/aws-viz-pr.yml'));
const [reportWorkflow, commentWorkflow] = prDocs.map((d) => d.toJS() as Workflow);
const sameRepo = parse(text('examples/workflows/aws-viz-same-repo.yml')) as Workflow;
const stepsOf = (w: Workflow) => Object.values(w.jobs).flatMap((j) => j.steps);
const allSteps: Array<[string, Step]> = [
  ...(action.runs.steps as Step[]).map((s): [string, Step] => ['action.yml', s]),
  ...(postAction.runs.steps as Step[]).map((s): [string, Step] => ['action/post-comment/action.yml', s]),
  ...stepsOf(reportWorkflow).map((s): [string, Step] => ['aws-viz-pr.yml (report)', s]),
  ...stepsOf(commentWorkflow).map((s): [string, Step] => ['aws-viz-pr.yml (comment)', s]),
  ...stepsOf(sameRepo).map((s): [string, Step] => ['aws-viz-same-repo.yml', s]),
];
/** The versions the workflows of this repository use (.github/workflows/publish.yml). */
const PINS: Record<string, string> = { 'actions/checkout': 'v7', 'actions/setup-node': 'v7', 'actions/upload-artifact': 'v7', 'actions/download-artifact': 'v8' };

describe('action.yml and the example workflows', () => {
  it('parse as YAML', () => {
    expect(prDocs).toHaveLength(2);
    for (const d of prDocs) expect(d.errors).toEqual([]);
    expect(action.name).toBe('aws-viz');
    expect(action.runs.using).toBe('composite');
    expect(postAction.runs.using).toBe('composite');
    expect(allSteps.length).toBeGreaterThan(8);
  });

  it('has the inputs, with the defaults that were promised', () => {
    expect(Object.keys(action.inputs)).toEqual(expect.arrayContaining(['working-directory', 'base-ref', 'fail-on', 'version', 'comment']));
    // Empty: the script works out the base. The one in the event is out of date once the base branch has moved.
    expect(action.inputs['base-ref'].default).toBe('');
    expect(action.inputs['fail-on'].default).toBe('errors,stale,stateful-removal');
    expect(action.inputs['comment'].default).toBe('true');
    expect(action.inputs['version'].default).toMatch(/^\d+\.\d+\.\d+$/);
    expect(text('action.yml')).toMatch(/# OWNER: set this to the version being released/);
    const run = (action.runs.steps as Step[]).map((s) => s.run ?? '').join('\n');
    expect(run).toContain('npx --yes "@muazothman/aws-viz@${AWS_VIZ_VERSION}" "${args[@]}"');
    expect(run).toContain('ci report');
    expect(run).toContain('>> "$GITHUB_STEP_SUMMARY"');
  });

  it('never writes an expression into a script: inputs reach the shell through env only', () => {
    const scripts = allSteps.filter(([, s]) => s.run !== undefined);
    expect(scripts.length).toBeGreaterThanOrEqual(4);
    for (const [file, s] of scripts) {
      expect(`${file}: ${s.run}`).not.toMatch(/\$\{\{/);
      expect(s.shell ?? 'bash').toBe('bash');
      // Every variable the script reads that is not the runner's own is declared in env.
      for (const m of (s.run ?? '').matchAll(/\$\{?(AWS_VIZ_[A-Z_]+)/g)) expect(Object.keys(s.env ?? {})).toContain(m[1]);
    }
    // ...and no workflow file uses an expression anywhere but in `with`, `env`, `if`, `concurrency` and input defaults.
    for (const file of ['action.yml', 'action/post-comment/action.yml', 'examples/workflows/aws-viz-pr.yml', 'examples/workflows/aws-viz-same-repo.yml']) {
      for (const line of text(file).split('\n')) {
        if (!line.includes('${{') || /^\s*#/.test(line)) continue;
        expect(line).toMatch(/^\s*(default|value|if|group|name|path|run-id|github-token|node-version|artifact-dir|expected-head-sha|[A-Z_]+): /);
        expect(line).not.toMatch(/^\s*run:/);
      }
    }
  });

  it('has scripts that are valid bash', () => {
    for (const [file, s] of allSteps) {
      if (s.run === undefined) continue;
      const r = spawnSync('bash', ['-n'], { input: s.run, encoding: 'utf-8' });
      expect(`${file}: ${r.stderr}`).toBe(`${file}: `);
    }
  });

  describe('plugins', () => {
    const script = (action.runs.steps as Step[]).find((s) => s.run?.includes('ci report'))!;
    let dir: string;
    beforeEach(() => {
      dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-action-')));
      fs.mkdirSync(path.join(dir, 'bin'));
      fs.mkdirSync(path.join(dir, 'repo'));
      // Stand-ins that write down how they were called.
      for (const name of ['npx', 'npm']) fs.writeFileSync(path.join(dir, 'bin', name), `#!/bin/bash\necho "${name} $PWD $*" >> "${dir}/calls"\n`, { mode: 0o755 });
      spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: path.join(dir, 'repo') });
      spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'base'], { cwd: path.join(dir, 'repo') });
    });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    const run = (config: string | undefined, env: Record<string, string>, files: string[] = []) => {
      const repo = path.join(dir, 'repo');
      if (config !== undefined) fs.writeFileSync(path.join(repo, 'aws-viz.config.json'), config);
      for (const f of files) fs.writeFileSync(path.join(repo, f), '{}');
      const r = spawnSync('bash', ['-c', script.run!], {
        encoding: 'utf-8',
        env: { PATH: `${dir}/bin:${process.env.PATH}`, HOME: dir, GITHUB_WORKSPACE: repo, RUNNER_TEMP: dir, GITHUB_OUTPUT: `${dir}/out`, GITHUB_STEP_SUMMARY: `${dir}/summary`, AWS_VIZ_VERSION: '1.2.3', AWS_VIZ_WORKDIR: '.', AWS_VIZ_BASE: 'main', AWS_VIZ_PR_BASE_REF: '', AWS_VIZ_PR_BASE_SHA: '', AWS_VIZ_PR_HEAD_SHA: '', AWS_VIZ_COMMENT_ID: '', AWS_VIZ_FAIL_ON: '', AWS_VIZ_LABELS: '', AWS_VIZ_APPROVAL_LABEL: '', AWS_VIZ_PR_NUMBER: '1', AWS_VIZ_PLUGINS: 'auto', AWS_VIZ_OWN_CODE: 'false', ...env },
      });
      const calls = fs.existsSync(`${dir}/calls`) ? fs.readFileSync(`${dir}/calls`, 'utf-8') : '';
      return { code: r.status, out: r.stdout + r.stderr, on: / --plugins\b/.test(calls), // The folder is matched by name: on Windows, bash prints the same path in another form (/c/... for C:\...).
        installed: /^npm \S*[\\/]repo ci\b/m.test(calls), ran: calls.includes('npx ') };
    };
    const PACKAGE = JSON.stringify({ plugins: ['aws-viz-plugin-x'] });
    const FILE = JSON.stringify({ plugins: ['./x.js'] });
    const own = { AWS_VIZ_OWN_CODE: 'true' };

    it('are loaded for the repository itself, and never for a fork unless that was asked for', () => {
      expect(run(PACKAGE, {}, ['package-lock.json'])).toMatchObject({ code: 0, ran: true, on: false, installed: false });
      expect(run(PACKAGE, { AWS_VIZ_OWN_CODE: '' })).toMatchObject({ on: false, installed: false });
      expect(run(PACKAGE, { ...own, AWS_VIZ_PLUGINS: 'false' })).toMatchObject({ on: false, installed: false });
      expect(run(PACKAGE, own)).toMatchObject({ code: 0, on: true, installed: true });
      expect(action.inputs['plugins'].default).toBe('auto');
      expect(script.env!['AWS_VIZ_OWN_CODE']).toBe("${{ github.event_name == 'push' || (github.event.pull_request.head.repo.full_name && github.event.pull_request.head.repo.full_name == github.repository) }}");
    });

    it('that are files need no install', () => {
      expect(run(FILE, own, ['package-lock.json'])).toMatchObject({ on: true, installed: false });
    });

    it('that are packages without a lock file give a warning', () => {
      const r = run(PACKAGE, own);
      expect(r).toMatchObject({ code: 0, on: true, installed: false });
      expect(r.out).toContain('::warning title=aws-viz::The project names plugins');
    });

    it('change nothing for a project that names none, or whose config cannot be read', () => {
      expect(run(undefined, own, ['package-lock.json'])).toMatchObject({ code: 0, ran: true, on: false, installed: false });
      expect(run('{ nope', own)).toMatchObject({ code: 0, ran: true, on: false });
      expect(run('{"plugins":"x"}', own)).toMatchObject({ code: 0, ran: true, on: false });
    });

    it('take only the three values', () => {
      expect(run(PACKAGE, { ...own, AWS_VIZ_PLUGINS: 'yes' })).toMatchObject({ code: 1, ran: false });
    });
  });

  it('pins the actions it uses to the majors this repository uses', () => {
    const used = allSteps.map(([, s]) => s.uses).filter((u): u is string => u !== undefined);
    expect(used.length).toBeGreaterThanOrEqual(7);
    for (const u of used) {
      const [name, version] = u.split('@');
      if (name.startsWith('MuazOthman/aws-viz')) expect(version).toBe('v1');
      else expect(version).toBe(PINS[name]);
    }
    const publish = text('.github/workflows/publish.yml');
    for (const [name, version] of Object.entries(PINS)) if (publish.includes(`${name}@`)) expect(publish).toContain(`${name}@${version}`);
  });

  describe('the workflows for forks', () => {
    it('report: runs on pull_request, reads only, has no secrets, does not comment', () => {
      expect(Object.keys(reportWorkflow.on)).toEqual(['pull_request']);
      expect(reportWorkflow.permissions).toEqual({ contents: 'read' });
      for (const job of Object.values(reportWorkflow.jobs)) expect(job.permissions).toBeUndefined();
      const whole = JSON.stringify(reportWorkflow);
      expect(whole).not.toMatch(/secrets\.|pull_request_target|github\.token|write/);
      const steps = stepsOf(reportWorkflow);
      const checkout = steps.find((s) => s.uses?.startsWith('actions/checkout@'))!;
      expect(checkout.with).toMatchObject({ 'persist-credentials': false, 'fetch-depth': 0 });
      const viz = steps.find((s) => s.uses === 'MuazOthman/aws-viz@v1')!;
      expect(viz.with).toEqual({ comment: 'false' });
      expect(reportWorkflow.on['pull_request'].types).toEqual(expect.arrayContaining(['labeled', 'unlabeled', 'synchronize']));
    });

    it('comment: runs on workflow_run, may write comments, and never checks out or runs the pull request', () => {
      expect(Object.keys(commentWorkflow.on)).toEqual(['workflow_run']);
      expect(commentWorkflow.on['workflow_run'].workflows).toEqual([reportWorkflow.name]);
      expect(commentWorkflow.permissions).toEqual({});
      const jobs = Object.values(commentWorkflow.jobs);
      expect(jobs).toHaveLength(1);
      expect(jobs[0].permissions).toEqual({ actions: 'read', 'pull-requests': 'write' });
      const steps = jobs[0].steps;
      expect(steps.map((s) => s.uses)).toEqual(['actions/download-artifact@v8', 'MuazOthman/aws-viz/action/post-comment@v1']);
      for (const s of steps) {
        expect(s.run).toBeUndefined();
        expect(s.uses).not.toMatch(/checkout/);
      }
      const whole = JSON.stringify(commentWorkflow);
      expect(whole).not.toMatch(/checkout|head_branch|head_repository|pull_requests\[|secrets\.|npx|npm |"run":/);
      expect(steps[0].with).toMatchObject({ 'run-id': '${{ github.event.workflow_run.id }}' });
      expect(steps[1].with).toMatchObject({ 'expected-head-sha': '${{ github.event.workflow_run.head_sha }}' });
      // The action it uses takes the pull request number from the artifact only, and says the report is unverified.
      const step = (postAction.runs.steps as Step[]).find((s) => s.run !== undefined)!;
      expect(step.env).toMatchObject({ PR_NUMBER: '', UNTRUSTED: '${{ inputs.untrusted }}', EXPECTED_HEAD_SHA: '${{ inputs.expected-head-sha }}' });
      // 'auto' is unverified, unless GitHub's own event says the run was for this repository.
      expect(postAction.inputs['untrusted'].default).toBe('auto');
      expect(step.env).toMatchObject({ RUN_REPOSITORY: '${{ github.event.workflow_run.head_repository.full_name }}' });
      expect(postAction.inputs['expected-head-sha'].required).toBe(true);
      expect((postAction.runs.steps as Step[]).some((s) => /checkout|npx|npm /.test(`${s.uses ?? ''} ${s.run ?? ''}`))).toBe(false);
    });
  });

  it('same repository: one workflow, labelled as such, that skips forks and has the least permissions', () => {
    expect(text('examples/workflows/aws-viz-same-repo.yml').split('\n').slice(0, 3).join(' ')).toMatch(/SIMPLE variant.*do NOT accept pull requests\s+# from forks/);
    expect(Object.keys(sameRepo.on)).toEqual(['pull_request']);
    expect(sameRepo.permissions).toEqual({});
    const job = Object.values(sameRepo.jobs)[0];
    expect(job.permissions).toEqual({ contents: 'read', 'pull-requests': 'write' });
    expect(job.if).toContain('github.event.pull_request.head.repo.full_name == github.repository');
    expect(job.steps.find((s) => s.uses?.startsWith('actions/checkout@'))!.with).toMatchObject({ 'persist-credentials': false });
    // The action itself only comments on pull requests from the same repository.
    const commentStep = (action.runs.steps as Step[]).find((s) => s.run?.includes('post-comment.js'))!;
    expect(commentStep.if).toContain("inputs.comment == 'true'");
    expect(commentStep.if).toContain('github.event.pull_request.head.repo.full_name == github.repository');
    expect(fs.existsSync(path.join(ROOT, 'action', 'README.md'))).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------

describe('action/post-comment.js', () => {
  const good = `${COMMENT_MARKER}\n## aws-viz report\n\nhello\n`;

  it('uses the same marker and limit as the report', () => {
    expect(post.MARKER).toBe(COMMENT_MARKER);
    expect(post.MAX_COMMENT).toBe(GITHUB_COMMENT_LIMIT);
    const m = memoryProject({ 'app.drawio': drawio({ shapes: [{ id: 'f', type: 'function', label: 'A' }] }) }).plan().model;
    const comment = buildPrComment({ model: m, before: m, changeSet: changeSetFromModels(m, m, defaultCatalog()), planText: 'x', catalog: defaultCatalog() });
    expect(post.validate({ prNumber: '12', comment })).toEqual({ ok: true, prNumber: 12, body: comment });
  });

  describe('validate', () => {
    it('takes a pull request number of digits only', () => {
      expect(post.validate({ prNumber: '7\n', comment: good })).toMatchObject({ ok: true, prNumber: 7 });
      expect(post.validate({ prNumber: 7, comment: good })).toMatchObject({ ok: true, prNumber: 7 });
      for (const bad of ['1; rm -rf /', '1 2', '-1', '+1', '0', '01', '1.5', '1e3', '0x10', '', ' ', '１２', '12345678901', '$(id)', '`id`', '1\n2', '../1', '1/../../2', undefined, null, {}, [], -1, 1.5, NaN, Infinity]) {
        expect(post.validate({ prNumber: bad, comment: good })).toEqual({ ok: false, error: 'The pull request number is not a number.' });
      }
    });

    it('takes a comment that starts with the marker, once, and is not too large', () => {
      expect(post.validate({ prNumber: '1', comment: good }).ok).toBe(true);
      const refused = (comment: unknown) => post.validate({ prNumber: '1', comment });
      expect(refused(`hello\n${COMMENT_MARKER}\n`).error).toMatch(/does not start with/);
      expect(refused(` ${good}`).ok).toBe(false);
      expect(refused('<!-- aws-viz-report-->\nx').ok).toBe(false);
      expect(refused(`${COMMENT_MARKER} trailing\nx`).ok).toBe(false);
      expect(refused('').ok).toBe(false);
      expect(refused(undefined).error).toBe('There is no comment.');
      expect(refused({ toString: () => good }).ok).toBe(false);
      expect(refused(`${good}${COMMENT_MARKER}\n`).error).toMatch(/more than once/);
      expect(refused(`${COMMENT_MARKER}\n${'x'.repeat(post.MAX_COMMENT)}`).error).toBe('The comment is too large.');
      expect(refused(`${COMMENT_MARKER}\n${'x'.repeat(10 * 1024 * 1024)}`).error).toBe('The comment is too large.');
      expect(refused(`${COMMENT_MARKER}\nx\u0000y`).error).toMatch(/control characters/);
      expect(refused(`${COMMENT_MARKER}\nx\u001b[31my`).ok).toBe(false);
      expect(refused(`${COMMENT_MARKER}\n${'x'.repeat(post.MAX_COMMENT - COMMENT_MARKER.length - 1)}`).ok).toBe(true);
    });

    it('marks a report from a fork, and makes its mentions inert', () => {
      const v = post.validate({ prNumber: '1', comment: `${COMMENT_MARKER}\nhi @octocat and @org/team, mail a@b.c\n`, untrusted: true });
      expect(v.ok).toBe(true);
      expect(v.body.split('\n').slice(0, 2)).toEqual([COMMENT_MARKER, post.UNTRUSTED_NOTE]);
      expect(v.body).not.toMatch(/@[A-Za-z0-9]/);
      expect(v.body).toContain('@\u200boctocat');
      expect(post.validate({ prNumber: '1', comment: `${COMMENT_MARKER}\n${'x'.repeat(post.MAX_COMMENT - 100)}`, untrusted: true }).ok).toBe(false);
      // Checking the result again changes nothing: it is what gets posted.
      expect(post.validate({ prNumber: 1, comment: v.body })).toEqual({ ok: true, prNumber: 1, body: v.body });
    });
  });

  describe('files of the artifact', () => {
    let dir: string;
    beforeEach(() => {
      dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-artifact-')));
    });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    it('reads only the known names, and only plain files', () => {
      fs.writeFileSync(path.join(dir, 'comment.md'), good);
      expect(post.readArtifactFile(dir, 'comment.md')).toBe(good);
      expect(post.readArtifactFile(dir, 'pr-number.txt')).toBeUndefined();
      for (const name of ['../comment.md', '../../etc/passwd', '/etc/passwd', 'sub/comment.md', 'comment.md/..', '..', '.', '', 'COMMENT.MD', 'comment.md\u0000.txt', 'report.html', undefined, 42]) {
        expect(() => post.readArtifactFile(dir, name)).toThrow(post.RefusedError);
      }
      fs.writeFileSync(path.join(dir, 'secret'), 'token');
      fs.symlinkSync(path.join(dir, 'secret'), path.join(dir, 'pr-number.txt'));
      expect(() => post.readArtifactFile(dir, 'pr-number.txt')).toThrow(/not a plain file/);
      fs.mkdirSync(path.join(dir, 'result.json'));
      expect(() => post.readArtifactFile(dir, 'result.json')).toThrow(/not a plain file/);
      fs.writeFileSync(path.join(dir, 'comment.md'), Buffer.alloc(post.MAX_FILE_BYTES + 1, 120));
      expect(() => post.readArtifactFile(dir, 'comment.md')).toThrow(/too large/);
    });

    const SHA = 'a'.repeat(40);
    const env = (extra: Record<string, string> = {}) => ({ ARTIFACT_DIR: dir, GITHUB_TOKEN: 't', GITHUB_REPOSITORY: 'o/r', ...extra });
    const neverFetch = async () => {
      throw new Error('must not be called');
    };

    it('refuses hostile artifacts before anything is sent', async () => {
      const refused = async (files: Record<string, string>, extra: Record<string, string> = { EXPECTED_HEAD_SHA: SHA }) => {
        for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f), { recursive: true });
        for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content);
        await expect(post.main(env(extra), { fetch: neverFetch })).rejects.toBeInstanceOf(post.RefusedError);
      };
      await refused({ 'pr-number.txt': '5' });
      await refused({ 'comment.md': good });
      await refused({ 'comment.md': good, 'pr-number.txt': '1; rm -rf /' });
      await refused({ 'comment.md': good, 'pr-number.txt': '5\n6' });
      await refused({ 'comment.md': 'not the marker', 'pr-number.txt': '5' });
      await refused({ 'comment.md': `${COMMENT_MARKER}\n${'x'.repeat(70000)}`, 'pr-number.txt': '5' });
      await refused({ 'comment.md': Buffer.alloc(post.MAX_FILE_BYTES + 10, 120).toString(), 'pr-number.txt': '5' });
      // A number from the artifact is not believed without the commit it must belong to.
      await refused({ 'comment.md': good, 'pr-number.txt': '5' }, {});
      await refused({ 'comment.md': good, 'pr-number.txt': '5' }, { EXPECTED_HEAD_SHA: 'main' });
      await refused({ 'comment.md': good, 'pr-number.txt': '5' }, { EXPECTED_HEAD_SHA: SHA, GITHUB_REPOSITORY: 'o/r/../../x' });
      await refused({ 'comment.md': good, 'pr-number.txt': '5' }, { EXPECTED_HEAD_SHA: SHA, GITHUB_API_URL: 'http://api.github.com' });
      await refused({ 'comment.md': good, 'pr-number.txt': '5' }, { EXPECTED_HEAD_SHA: SHA, GITHUB_TOKEN: '' });
      await expect(post.main({ GITHUB_TOKEN: 't', GITHUB_REPOSITORY: 'o/r' }, { fetch: neverFetch })).rejects.toThrow(/ARTIFACT_DIR/);
    });

    it('posts a report from a fork only on the pull request whose head is the commit of the run', async () => {
      fs.writeFileSync(path.join(dir, 'comment.md'), `${COMMENT_MARKER}\nhi @octocat\n`);
      fs.writeFileSync(path.join(dir, 'pr-number.txt'), '5\n');
      const api = fakeGitHub({ pulls: { 5: { state: 'open', head: { sha: SHA } }, 6: { state: 'closed', head: { sha: SHA } } } });
      expect(await post.main(env({ EXPECTED_HEAD_SHA: SHA, UNTRUSTED: 'true' }), { fetch: api.fetch })).toMatchObject({ action: 'created' });
      expect(api.comments[5]).toHaveLength(1);
      expect(api.comments[5][0].body).toContain(post.UNTRUSTED_NOTE);
      expect(api.comments[5][0].body).toContain('@\u200boctocat');
      // Another commit: somebody else's pull request, or a newer push. Nothing is written.
      const other = fakeGitHub({ pulls: { 5: { state: 'open', head: { sha: 'b'.repeat(40) } } } });
      expect(await post.main(env({ EXPECTED_HEAD_SHA: SHA }), { fetch: other.fetch })).toMatchObject({ action: 'skipped' });
      expect(other.writes).toBe(0);
      fs.writeFileSync(path.join(dir, 'pr-number.txt'), '6');
      expect(await post.main(env({ EXPECTED_HEAD_SHA: SHA }), { fetch: api.fetch })).toMatchObject({ action: 'skipped' });
      expect(api.comments[6]).toBeUndefined();
      // A number the workflow knows from its own event wins over the file.
      expect(await post.main(env({ PR_NUMBER: '9' }), { fetch: api.fetch })).toMatchObject({ action: 'created' });
      expect(api.comments[9]).toHaveLength(1);
    });
  });

  interface FakeComment { id: number; body: string; user: { login: string; type: string } }
  function fakeGitHub(seed: { comments?: Record<number, FakeComment[]>; pulls?: Record<number, unknown>; failOn?: string } = {}) {
    const comments: Record<number, FakeComment[]> = seed.comments ?? {};
    const calls: Array<{ method: string; url: string; body?: any; headers: Record<string, string> }> = [];
    let nextId = 1000;
    const state = { comments, calls, writes: 0, fetch: undefined as unknown as (url: string, init: any) => Promise<any> };
    state.fetch = async (url: string, init: any) => {
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(init.body) : undefined;
      calls.push({ method, url, body, headers: init?.headers ?? {} });
      const reply = (status: number, json: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => json });
      if (seed.failOn && `${method} ${url}`.includes(seed.failOn)) return reply(403, { message: 'no' });
      const u = new URL(url);
      let m: RegExpExecArray | null;
      if ((m = /^\/repos\/o\/r\/pulls\/(\d+)$/.exec(u.pathname)) && method === 'GET') return seed.pulls?.[Number(m[1])] ? reply(200, seed.pulls[Number(m[1])]) : reply(404, {});
      if ((m = /^\/repos\/o\/r\/issues\/(\d+)\/comments$/.exec(u.pathname))) {
        const list = (comments[Number(m[1])] ??= []);
        if (method === 'GET') {
          const page = Number(u.searchParams.get('page') ?? '1');
          const per = Number(u.searchParams.get('per_page') ?? '30');
          return reply(200, list.slice((page - 1) * per, page * per));
        }
        if (method === 'POST') {
          state.writes++;
          const c = { id: nextId++, body: body.body, user: { login: 'github-actions[bot]', type: 'Bot' } };
          list.push(c);
          return reply(201, c);
        }
      }
      if ((m = /^\/repos\/o\/r\/issues\/comments\/(\d+)$/.exec(u.pathname)) && method === 'PATCH') {
        state.writes++;
        const c = Object.values(comments).flat().find((x) => x.id === Number(m![1]));
        if (!c) return reply(404, {});
        c.body = body.body;
        return reply(200, c);
      }
      return reply(404, {});
    };
    return state;
  }

  describe('postComment', () => {
    const bot = { login: 'github-actions[bot]', type: 'Bot' };
    const person = { login: 'mallory', type: 'User' };
    const base = (api: ReturnType<typeof fakeGitHub>, extra: Record<string, unknown> = {}) => ({ fetch: api.fetch, token: 'secret-token', repo: 'o/r', prNumber: 5, body: good, ...extra });

    it('creates the comment when there is none', async () => {
      const api = fakeGitHub({ comments: { 5: [{ id: 1, body: 'looks good', user: person }] } });
      const r = await post.postComment(base(api));
      expect(r).toEqual({ action: 'created', id: 1000 });
      expect(api.comments[5].map((c) => c.body)).toEqual(['looks good', good]);
      expect(api.calls.map((c) => `${c.method} ${c.url}`)).toEqual([
        'GET https://api.github.com/repos/o/r/issues/5/comments?per_page=100&page=1',
        'POST https://api.github.com/repos/o/r/issues/5/comments',
      ]);
      expect(api.calls[1].headers['authorization']).toBe('Bearer secret-token');
      expect(api.calls[1].body).toEqual({ body: good });
    });

    it('updates the comment when it is there, and never posts a second one', async () => {
      const api = fakeGitHub({ comments: { 5: [{ id: 1, body: 'hi', user: person }, { id: 2, body: `${COMMENT_MARKER}\nold report`, user: bot }] } });
      expect(await post.postComment(base(api))).toEqual({ action: 'updated', id: 2 });
      expect(api.comments[5]).toHaveLength(2);
      expect(api.comments[5][1].body).toBe(good);
      expect(api.calls[1]).toMatchObject({ method: 'PATCH', url: 'https://api.github.com/repos/o/r/issues/comments/2' });
      // Run again with the same report: nothing to write.
      expect(await post.postComment(base(api))).toEqual({ action: 'unchanged', id: 2 });
      expect(api.writes).toBe(1);
      for (let i = 0; i < 3; i++) await post.postComment(base(api, { body: `${good}run ${i}\n` }));
      expect(api.comments[5]).toHaveLength(2);
    });

    it('finds its comment on a later page', async () => {
      const list: FakeComment[] = Array.from({ length: 230 }, (_, k) => ({ id: k + 1, body: `c${k}`, user: person }));
      list[215] = { id: 216, body: `${COMMENT_MARKER}\nold`, user: bot };
      const api = fakeGitHub({ comments: { 5: list } });
      expect(await post.postComment(base(api))).toEqual({ action: 'updated', id: 216 });
      expect(api.calls.filter((c) => c.method === 'GET')).toHaveLength(3);
      expect(api.comments[5]).toHaveLength(230);
    });

    it("leaves alone a comment with the marker that somebody else wrote, or that only quotes the marker", async () => {
      const api = fakeGitHub({ comments: { 5: [{ id: 1, body: `${COMMENT_MARKER}\nfake report`, user: person }, { id: 2, body: `> ${COMMENT_MARKER}\nquoted`, user: bot }] } });
      expect(await post.postComment(base(api))).toMatchObject({ action: 'created' });
      expect(api.comments[5].map((c) => c.body)).toEqual([`${COMMENT_MARKER}\nfake report`, `> ${COMMENT_MARKER}\nquoted`, good]);
      const custom = fakeGitHub({ comments: { 5: [{ id: 3, body: `${COMMENT_MARKER}\nold`, user: { login: 'my-app[bot]', type: 'Bot' } }] } });
      expect(await post.postComment(base(custom, { botLogin: 'my-app[bot]' }))).toEqual({ action: 'updated', id: 3 });
    });

    it('refuses invalid input without calling GitHub', async () => {
      const api = fakeGitHub();
      const refuse = (extra: Record<string, unknown>) => expect(post.postComment(base(api, extra))).rejects.toBeInstanceOf(post.RefusedError);
      await refuse({ prNumber: '5; rm -rf /' });
      await refuse({ prNumber: 0 });
      await refuse({ body: 'no marker' });
      await refuse({ body: `${COMMENT_MARKER}\n${'x'.repeat(70000)}` });
      await refuse({ repo: 'o/r/issues/1' });
      await refuse({ repo: '../r' });
      await refuse({ repo: 'o/..' });
      await refuse({ token: '' });
      await refuse({ fetch: undefined });
      await refuse({ apiUrl: 'http://example.com' });
      await refuse({ apiUrl: 'https://example.com/?x=' });
      await refuse({ expectedHeadSha: 'HEAD' });
      expect(api.calls).toEqual([]);
    });

    it('fails when GitHub says no, without the token in the message', async () => {
      const api = fakeGitHub({ failOn: 'POST' });
      await expect(post.postComment(base(api))).rejects.toThrow('GitHub answered 403 to POST /repos/o/r/issues/5/comments.');
      await expect(post.postComment(base(api))).rejects.not.toThrow(/secret-token/);
      const enterprise = fakeGitHub();
      await expect(post.postComment(base(enterprise, { apiUrl: 'https://ghe.example.com/api/v3/' }))).rejects.toThrow(/404/);
      expect(enterprise.calls[0].url).toBe('https://ghe.example.com/api/v3/repos/o/r/issues/5/comments?per_page=100&page=1');
    });
  });
});
