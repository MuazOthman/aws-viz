import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { parse } from 'yaml';
import { commentMarker, COMMENT_MARKER } from '../core/report/index.js';

const ROOT = path.join(import.meta.dirname, '..', '..');
const post = await import(new URL('../../action/post-comment.js', import.meta.url).href);
const action = parse(fs.readFileSync(path.join(ROOT, 'action.yml'), 'utf-8'));
const postAction = parse(fs.readFileSync(path.join(ROOT, 'action/post-comment/action.yml'), 'utf-8'));
const script: string = action.runs.steps.find((s: { id?: string }) => s.id === 'report').run;

describe('the commit the action compares with', () => {
  let dir: string;
  const git = (cwd: string, ...args: string[]) => {
    const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'protocol.file.allow=always', ...args], { cwd, encoding: 'utf-8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const origin = () => path.join(dir, 'origin');
  const commit = (file: string) => {
    fs.writeFileSync(path.join(origin(), file), file);
    git(origin(), 'add', '-A');
    git(origin(), 'commit', '-q', '-m', file);
    return git(origin(), 'rev-parse', 'HEAD');
  };
  /** main: opened, moved. pr leaves it at `opened`. merge is what GitHub makes of both, on refs/pull/1/merge. */
  let opened: string;
  let moved: string;
  let head: string;
  let merge: string;

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-base-')));
    fs.mkdirSync(origin());
    fs.mkdirSync(path.join(dir, 'bin'));
    fs.writeFileSync(path.join(dir, 'bin', 'npx'), `#!/bin/bash\nprintf '%s\\n' "$@" > "${dir}/args"\n`, { mode: 0o755 });
    git(origin(), 'init', '-q', '-b', 'main');
    git(origin(), 'config', 'uploadpack.allowAnySHA1InWant', 'true');
    commit('first');
    opened = commit('opened');
    git(origin(), 'tag', 'v1.0');
    git(origin(), 'checkout', '-q', '-b', 'pr');
    head = commit('change');
    git(origin(), 'checkout', '-q', 'main');
    moved = commit('moved');
    git(origin(), 'checkout', '-q', '--detach');
    git(origin(), 'merge', '-q', '--no-ff', '-m', 'Merge', 'pr');
    merge = git(origin(), 'rev-parse', 'HEAD');
    git(origin(), 'update-ref', 'refs/pull/1/merge', merge);
    git(origin(), 'checkout', '-q', 'main');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  /** A checkout as actions/checkout makes it: a detached HEAD, no local branches. */
  const checkout = (sha: string, whole: boolean) => {
    const repo = path.join(dir, 'repo');
    fs.rmSync(repo, { recursive: true, force: true });
    fs.mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'unused');
    git(repo, 'remote', 'add', 'origin', pathToFileURL(origin()).href);
    if (whole) git(repo, 'fetch', '-q', 'origin', '+refs/heads/*:refs/remotes/origin/*', '+refs/tags/*:refs/tags/*', `+${sha}:refs/remotes/pull/1/merge`);
    else git(repo, 'fetch', '-q', '--no-tags', '--depth=1', 'origin', `+${sha}:refs/remotes/pull/1/merge`);
    git(repo, 'checkout', '-q', '--detach', 'refs/remotes/pull/1/merge');
    return repo;
  };
  const run = (repo: string, env: Record<string, string> = {}) => {
    fs.rmSync(path.join(dir, 'args'), { force: true });
    const r = spawnSync('bash', ['-c', script], {
      encoding: 'utf-8',
      env: {
        PATH: `${dir}/bin:${process.env.PATH}`, HOME: dir, GITHUB_WORKSPACE: repo, RUNNER_TEMP: dir, GITHUB_OUTPUT: `${dir}/out`, GITHUB_STEP_SUMMARY: `${dir}/summary`, GIT_TERMINAL_PROMPT: '0',
        AWS_VIZ_VERSION: '1.2.3', AWS_VIZ_WORKDIR: '.', AWS_VIZ_BASE: '', AWS_VIZ_PR_BASE_REF: 'main', AWS_VIZ_PR_BASE_SHA: opened, AWS_VIZ_PR_HEAD_SHA: head, AWS_VIZ_COMMENT_ID: '',
        AWS_VIZ_FAIL_ON: '', AWS_VIZ_LABELS: '', AWS_VIZ_APPROVAL_LABEL: '', AWS_VIZ_PR_NUMBER: '1', AWS_VIZ_PLUGINS: 'false', AWS_VIZ_OWN_CODE: 'false', ...env,
      },
    });
    const args = fs.existsSync(path.join(dir, 'args')) ? fs.readFileSync(path.join(dir, 'args'), 'utf-8').split('\n') : [];
    return { code: r.status, out: r.stdout + r.stderr, args, base: args.find((a) => a.startsWith('--base='))?.slice(7) };
  };

  it.each([true, false])('is the base branch in the merge commit, not the one from when the pull request was opened (whole history: %s)', (whole) => {
    const r = run(checkout(merge, whole));
    expect(r.base).toBe(moved);
    expect(r.code).toBe(0);
    expect(r.out).not.toContain('::warning');
  });

  it.each([true, false])('is where the branch left the base branch when its head is checked out (whole history: %s)', (whole) => {
    const r = run(checkout(head, whole));
    expect(r.base).toBe(opened);
    expect(r.out).not.toContain('::warning');
  });

  it.each([true, false])('follows a pull request that has merged the base branch itself (whole history: %s)', (whole) => {
    // The head is a merge commit too, but not the one GitHub made.
    git(origin(), 'checkout', '-q', 'pr');
    git(origin(), 'merge', '-q', '--no-ff', '-m', 'Merge main', 'main');
    const newer = git(origin(), 'rev-parse', 'HEAD');
    git(origin(), 'checkout', '-q', 'main');
    expect(run(checkout(newer, whole), { AWS_VIZ_PR_HEAD_SHA: newer }).base).toBe(moved);
  });

  it('falls back to the commit in the event, and says so', () => {
    const r = run(checkout(head, true), { AWS_VIZ_PR_BASE_REF: 'gone' });
    expect(r.base).toBe(opened);
    expect(r.out).toContain('::warning title=aws-viz::The commit the pull request starts from was not found');
  });

  it.each([true, false])('can be named as a branch, a tag or a commit (whole history: %s)', (whole) => {
    for (const [name, sha] of [['main', moved], ['origin/main', moved], ['v1.0', opened], [opened, opened]]) {
      const repo = checkout(merge, whole);
      expect([name, run(repo, { AWS_VIZ_BASE: name }).base]).toEqual([name, sha]);
      // A checkout with the whole history keeps it.
      expect(git(repo, 'rev-parse', '--is-shallow-repository')).toBe(String(!whole));
    }
  });

  it('stops with a message for a name nobody knows, and for one that is not a name', () => {
    const repo = checkout(merge, false);
    for (const [name, message] of [['nope', 'was not found in the checkout'], ['--upload-pack=x', 'is not a commit, branch or tag'], ['a;b', 'is not a commit, branch or tag']]) {
      const r = run(repo, { AWS_VIZ_BASE: name });
      expect(r.code).toBe(1);
      expect(r.args).toEqual([]);
      expect(r.out).toContain(message);
    }
    expect(run(repo, { AWS_VIZ_PR_HEAD_SHA: '' }).out).toContain('On events other than pull_request, set it.');
  });

  it('takes names from the pull request as text only', () => {
    const mark = path.join(dir, 'pwned');
    const repo = checkout(head, true);
    const r = run(repo, { AWS_VIZ_PR_BASE_REF: `x$(touch ${mark})`, AWS_VIZ_COMMENT_ID: `a"; touch ${mark}; "` });
    expect(fs.existsSync(mark)).toBe(false);
    expect(r.args).toContain(`--comment-id=a"; touch ${mark}; "`);
  });
});

describe('the comment for each project', () => {
  const body = (id: string | undefined, text: string) => `${commentMarker(id)}\n${text}\n`;
  const bot = { login: 'github-actions[bot]', type: 'Bot' };
  /** Comments of one pull request. `viewer` is what GraphQL says about the token; undefined: it refuses. */
  function api(author: { login: string; type: string }, viewer?: string, seed: Array<{ id: number; body: string; user: { login: string; type: string } }> = []) {
    const comments = [...seed];
    const calls: string[] = [];
    const fetch = async (url: string, init: { method: string; body?: string }) => {
      calls.push(`${init.method} ${url}`);
      const reply = (status: number, value: unknown) => ({ ok: status < 300, status, json: async () => value });
      const sent = init.body ? JSON.parse(init.body) : undefined;
      if (url.endsWith('/graphql')) return viewer === undefined ? reply(403, {}) : reply(200, { data: { viewer: { login: viewer } } });
      if (init.method === 'GET') return reply(200, comments);
      if (init.method === 'POST') {
        comments.push({ id: 100 + comments.length, body: sent.body, user: author });
        return reply(201, comments.at(-1));
      }
      const c = comments.find((x) => url.endsWith(`/${x.id}`))!;
      c.body = sent.body;
      return reply(200, c);
    };
    return { comments, calls, fetch };
  }
  const send = (a: ReturnType<typeof api>, text: string, extra: Record<string, unknown> = {}) => post.postComment({ fetch: a.fetch, token: 't', repo: 'o/r', prNumber: 5, body: text, ...extra });

  it('is told apart by its marker', async () => {
    const a = api(bot);
    await send(a, body('services/a', 'A1'));
    await send(a, body('services/b', 'B1'));
    await send(a, body(undefined, 'root'));
    expect(await send(a, body('services/a', 'A2'))).toMatchObject({ action: 'updated' });
    expect(a.comments.map((c) => c.body.split('\n')[1])).toEqual(['A2', 'B1', 'root']);
  });

  it('has a marker that no ID can break, and that the script knows', () => {
    expect(commentMarker()).toBe(COMMENT_MARKER);
    expect(commentMarker('.')).toBe(COMMENT_MARKER);
    expect(commentMarker('services/api')).toBe('<!-- aws-viz-report: services/api -->');
    const ids = ['a b', 'a_b', 'a%20b', 'x --> <img src=x>', 'a--b', 'a---b', 'a-%2Db', 'a\nb', 'é', "it's (1)*!", '\ud800', 'x'.repeat(5000), 'x'.repeat(5001)];
    const markers = ids.map((id) => commentMarker(id));
    expect(new Set(markers).size).toBe(ids.length);
    for (const m of markers) {
      expect(m).toMatch(/^<!-- aws-viz-report: [A-Za-z0-9._/%-]+ -->$/);
      expect(m.slice(4, -3)).not.toContain('--');
      expect(post.markerOf(`${m}\nx`)).toBe(m);
      expect(post.validate({ prNumber: 1, comment: `${m}\nx`, untrusted: true })).toMatchObject({ ok: true, body: expect.stringContaining(`${m}\n${post.UNTRUSTED_NOTE}`) });
      expect(post.validate({ prNumber: 1, comment: `${m}\nx\n${COMMENT_MARKER}` }).ok).toBe(false);
    }
  });

  const app = { login: 'my-app[bot]', type: 'Bot' };
  it.each(['my-app[bot]', 'my-app'])('is updated with the token of an app, which GitHub calls %s', async (viewer) => {
    const a = api(app, viewer);
    expect(await send(a, body('x', '1'))).toEqual({ action: 'created', id: 100 });
    expect(await send(a, body('x', '2'))).toMatchObject({ action: 'updated', id: 100 });
    expect(a.comments).toHaveLength(1);
    expect(a.calls).toContain('POST https://api.github.com/graphql');
  });

  it('is updated with the token of an app that is named in comment-author', async () => {
    const a = api(app);
    expect(await send(a, body('x', '1'), { botLogin: 'my-app[bot]' })).toEqual({ action: 'created', id: 100 });
    expect(await send(a, body('x', '2'), { botLogin: 'my-app[bot]' })).toMatchObject({ action: 'updated' });
    expect(a.calls.some((c) => c.includes('graphql'))).toBe(false);
    for (const step of [action.runs.steps, postAction.runs.steps].map((s) => s.find((x: { run?: string }) => x.run?.includes('post-comment.js')))) expect(step.env['BOT_LOGIN']).toBe('${{ inputs.comment-author }}');
  });

  it('comes with a warning if it would not be found again', async () => {
    const a = api(app);
    expect(await send(a, body('x', '1'))).toMatchObject({ action: 'created', unknownAuthor: true });
    expect(await send(api(app), body('x', '1'), { botLogin: 'other[bot]' })).toMatchObject({ unknownAuthor: true });
  });

  it('never replaces a comment of someone else with the same marker', async () => {
    const mallory = { id: 1, body: body('x', 'fake'), user: { login: 'mallory', type: 'User' } };
    for (const viewer of [undefined, 'github-actions', 'github-actions[bot]']) {
      const a = api(bot, viewer, [{ ...mallory }]);
      expect(await send(a, body('x', '1'))).toEqual({ action: 'created', id: 101 });
      expect(a.comments[0].body).toBe(mallory.body);
    }
  });

  it('asks the API of a GitHub Enterprise server at its own address', async () => {
    const a = api(app, 'my-app[bot]');
    await send(a, body('x', '1'), { apiUrl: 'https://git.example.com/api/v3' });
    expect(a.calls).toContain('POST https://git.example.com/api/graphql');
  });

  it('says it comes from a fork only if it may', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-post-'));
    try {
      fs.writeFileSync(path.join(dir, 'comment.md'), body(undefined, 'hi @octocat'));
      const posted = async (env: Record<string, string>) => {
        const a = api(bot);
        await post.main({ ARTIFACT_DIR: dir, GITHUB_TOKEN: 't', GITHUB_REPOSITORY: 'o/r', PR_NUMBER: '5', UNTRUSTED: 'auto', ...env }, { fetch: a.fetch });
        return a.comments[0].body.includes(post.UNTRUSTED_NOTE);
      };
      expect(await posted({ RUN_REPOSITORY: 'o/r' })).toBe(false);
      expect(await posted({ RUN_REPOSITORY: 'mallory/r' })).toBe(true);
      expect(await posted({ RUN_REPOSITORY: '' })).toBe(true);
      expect(await posted({})).toBe(true);
      expect(await posted({ RUN_REPOSITORY: 'o/r', UNTRUSTED: 'true' })).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
