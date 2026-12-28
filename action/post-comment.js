#!/usr/bin/env node
/**
 * Creates or updates the aws-viz comment on a pull request: one for each project folder or comment ID.
 *
 * It has no dependencies and takes everything from the environment and from files:
 *
 *   GITHUB_TOKEN        token that may write pull request comments
 *   GITHUB_REPOSITORY   owner/name
 *   ARTIFACT_DIR        folder with comment.md (and pr-number.txt, written by the report job)
 *   PR_NUMBER           the pull request, when the workflow knows it from its own event (trusted)
 *   EXPECTED_HEAD_SHA   commit the report was made for. Needed when PR_NUMBER is not given: the number
 *                       is then read from the artifact, which a pull request from a fork controls, so it
 *                       is only believed if that pull request's head is this commit.
 *   UNTRUSTED           'true' when the report was made by a workflow that ran code from a fork; 'auto' to decide
 *                       by RUN_REPOSITORY, the repository the run was for as GitHub's event names it (trusted)
 *   GITHUB_API_URL      default https://api.github.com
 *   BOT_LOGIN           the account the token belongs to: only its comment is updated. Default: github-actions[bot],
 *                       or else what GitHub says about the token
 *
 * The files are data. Nothing in them is run, used as a path, or put in a command.
 */

import nodeFs, { realpathSync } from 'fs';
import nodePath from 'path';
const MARKER = '<!-- aws-viz-report -->';
/** The first line of a comment: `MARKER`, or the same with the ID of the report (`commentMarker` in src/core/report). */
const MARKER_LINE = /^<!-- aws-viz-report(?:: [A-Za-z0-9._/%-]{1,300})? -->(?=\n|$)/;
/** GitHub refuses a longer comment. */
const MAX_COMMENT = 65536;
/** Nothing larger is even read. */
const MAX_FILE_BYTES = 4 * MAX_COMMENT;
const FILES = { comment: 'comment.md', prNumber: 'pr-number.txt', result: 'result.json' };
const DEFAULT_BOT = 'github-actions[bot]';
const UNTRUSTED_NOTE =
  '> This report was made by a workflow run on a pull request from a fork. aws-viz wrote it from the diagram in that pull request; nobody has checked it.';

class RefusedError extends Error {}

/** A pull request number: digits only, no sign, no spaces, not zero, at most 10 digits. */
function parsePrNumber(text) {
  if (typeof text !== 'string') return undefined;
  const trimmed = text.replace(/^\s+|\s+$/g, '');
  if (!/^[1-9][0-9]{0,9}$/.test(trimmed)) return undefined;
  return Number(trimmed);
}

/** The marker a comment starts with, or undefined. */
function markerOf(comment) {
  const match = MARKER_LINE.exec(comment);
  return match ? match[0] : undefined;
}

/**
 * Checks what came out of an artifact. Returns `{ ok: true, prNumber, body }` or `{ ok: false, error }`.
 * `untrusted` adds a line that says where the report came from, and makes every `@name` in it inert, so a
 * forged report cannot notify people.
 */
function validate(input) {
  const { prNumber, comment, untrusted } = input || {};
  const number = typeof prNumber === 'number' ? (Number.isSafeInteger(prNumber) && prNumber > 0 ? prNumber : undefined) : parsePrNumber(prNumber);
  if (number === undefined) return { ok: false, error: 'The pull request number is not a number.' };
  if (typeof comment !== 'string') return { ok: false, error: 'There is no comment.' };
  if (comment.length > MAX_COMMENT || Buffer.byteLength(comment, 'utf8') > MAX_FILE_BYTES) return { ok: false, error: 'The comment is too large.' };
  const marker = markerOf(comment);
  if (marker === undefined) return { ok: false, error: 'The comment does not start with the aws-viz marker.' };
  if (comment.indexOf('<!-- aws-viz-report', marker.length) !== -1) return { ok: false, error: 'The comment has the aws-viz marker more than once.' };
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(comment)) return { ok: false, error: 'The comment has control characters.' };
  let body = comment;
  if (untrusted) {
    const rest = comment.slice(marker.length).replace(/@(?=[A-Za-z0-9])/g, '@\u200b');
    body = `${marker}\n${UNTRUSTED_NOTE}\n${rest}`;
    if (body.length > MAX_COMMENT) return { ok: false, error: 'The comment is too large.' };
  }
  return { ok: true, prNumber: number, body };
}

/**
 * Reads one of the known files of the artifact. The name must be one of `FILES`: a name from anywhere
 * else is refused, as is anything that is not a plain file directly in the folder (a link, a folder).
 */
function readArtifactFile(dir, name, fs = nodeFs, path = nodePath) {
  if (!Object.values(FILES).includes(name)) throw new RefusedError(`'${String(name).slice(0, 40)}' is not a file of the report.`);
  const full = path.join(dir, name);
  let stat;
  try {
    stat = fs.lstatSync(full);
  } catch {
    return undefined;
  }
  if (!stat.isFile()) throw new RefusedError(`${name} is not a plain file.`);
  if (stat.size > MAX_FILE_BYTES) throw new RefusedError(`${name} is too large.`);
  return fs.readFileSync(full, 'utf8');
}

function apiBase(url) {
  const base = (url || 'https://api.github.com').replace(/\/+$/, '');
  if (!/^https:\/\/[A-Za-z0-9.-]+(:\d+)?(\/[A-Za-z0-9._/-]*)?$/.test(base)) throw new RefusedError('GITHUB_API_URL is not an https address.');
  return base;
}

/** The address of the GraphQL API: https://api.github.com/graphql, or https://<server>/api/graphql on GitHub Enterprise Server. */
function graphqlUrl(url) {
  return `${apiBase(url).replace(/\/v3$/, '')}/graphql`;
}

/**
 * Creates the comment, or updates the one that is there. The existing comment is found by the marker at
 * its start and by its author, so a comment somebody else wrote with the marker in it is left alone.
 * The author is `botLogin`. If that is not given, it is github-actions[bot], and if only other accounts have
 * comments with this marker, GitHub is asked whose the token is.
 *
 * `fetch` is injected, so this can be tested without a network.
 * Returns `{ action: 'created' | 'updated' | 'unchanged', id }`, with `unknownAuthor: true` if the next run will not
 * find the comment again, or `{ action: 'skipped', reason }` when the
 * pull request is closed or its head is not `expectedHeadSha`.
 */
async function postComment(options) {
  const { fetch, token, repo, body, expectedHeadSha } = options;
  const botLogin = options.botLogin || DEFAULT_BOT;
  if (typeof fetch !== 'function') throw new RefusedError('No fetch.');
  if (typeof token !== 'string' || token === '') throw new RefusedError('No token.');
  if (typeof repo !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) || repo.split('/').some((p) => p === '.' || p === '..')) throw new RefusedError('GITHUB_REPOSITORY is not owner/name.');
  const checked = validate({ prNumber: options.prNumber, comment: body });
  if (!checked.ok) throw new RefusedError(checked.error);
  const number = checked.prNumber;
  const base = `${apiBase(options.apiUrl)}/repos/${repo}`;
  const call = async (method, url, payload) => {
    const response = await fetch(url, {
      method,
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'x-github-api-version': '2022-11-28',
        'user-agent': 'aws-viz-action',
        ...(payload ? { 'content-type': 'application/json' } : {}),
      },
      ...(payload ? { body: JSON.stringify(payload) } : {}),
    });
    if (!response.ok) throw new Error(`GitHub answered ${response.status} to ${method} ${url.slice(apiBase(options.apiUrl).length)}.`);
    return response.json();
  };

  if (expectedHeadSha !== undefined) {
    if (typeof expectedHeadSha !== 'string' || !/^[0-9a-f]{40,64}$/.test(expectedHeadSha)) throw new RefusedError('EXPECTED_HEAD_SHA is not a commit ID.');
    const pr = await call('GET', `${base}/pulls/${number}`);
    // Not an error: the pull request got a newer commit while the report was made, or the number is not
    // the one the report belongs to. Either way nothing is posted.
    if (!pr || !pr.head || pr.head.sha !== expectedHeadSha) return { action: 'skipped', reason: 'the report is not for the head commit of that pull request' };
    if (pr.state !== 'open') return { action: 'skipped', reason: 'the pull request is not open' };
  }

  const marker = markerOf(checked.body);
  const mine = (c, login) => c.user.login === login;
  let existing;
  const others = [];
  for (let page = 1; page <= 30 && !existing; page++) {
    const comments = await call('GET', `${base}/issues/${number}/comments?per_page=100&page=${page}`);
    if (!Array.isArray(comments)) throw new Error('GitHub did not answer with a list of comments.');
    const marked = comments.filter((c) => c && typeof c.body === 'string' && markerOf(c.body) === marker && c.user && typeof c.user.login === 'string');
    existing = marked.find((c) => mine(c, botLogin));
    others.push(...marked);
    if (comments.length < 100) break;
  }
  if (!existing && !options.botLogin && others.length > 0) {
    const login = await tokenOwner(call, graphqlUrl(options.apiUrl));
    // An app may be named without '[bot]'. Only an app can have such a login, so nobody can pretend to be one.
    if (login !== undefined) existing = others.find((c) => mine(c, login) || (c.user.type === 'Bot' && mine(c, `${login}[bot]`)));
  }
  if (existing) {
    if (existing.body === checked.body) return { action: 'unchanged', id: existing.id };
    if (!Number.isSafeInteger(existing.id)) throw new Error('GitHub answered with a comment that has no ID.');
    await call('PATCH', `${base}/issues/comments/${existing.id}`, { body: checked.body });
    return { action: 'updated', id: existing.id };
  }
  const created = await call('POST', `${base}/issues/${number}/comments`, { body: checked.body });
  const author = created && created.user && created.user.login;
  // Asked now, while someone can still read the answer in the log: next time this comment has to be found.
  const unknownAuthor = typeof author === 'string' && author !== botLogin && (Boolean(options.botLogin) || ![author, author.replace(/\[bot\]$/, '')].includes(await tokenOwner(call, graphqlUrl(options.apiUrl))));
  return { action: 'created', id: created && created.id, ...(unknownAuthor ? { unknownAuthor } : {}) };
}

/** The login the token belongs to, or undefined if GitHub does not say. */
async function tokenOwner(call, url) {
  try {
    const answer = await call('POST', url, { query: '{ viewer { login } }' });
    const login = answer && answer.data && answer.data.viewer && answer.data.viewer.login;
    return typeof login === 'string' && login !== '' ? login : undefined;
  } catch {
    return undefined;
  }
}

/** Reads the environment and the files, checks them, and posts. */
async function main(env, deps = {}) {
  const fs = deps.fs || nodeFs;
  const path = deps.path || nodePath;
  const dir = env.ARTIFACT_DIR;
  if (!dir) throw new RefusedError('ARTIFACT_DIR is not set.');
  const comment = readArtifactFile(dir, FILES.comment, fs, path);
  if (comment === undefined) throw new RefusedError('The report has no comment.md.');
  const trustedNumber = env.PR_NUMBER !== undefined && env.PR_NUMBER !== '';
  const expectedHeadSha = env.EXPECTED_HEAD_SHA || undefined;
  // A number that comes from the artifact is only believed together with the commit it must belong to.
  if (!trustedNumber && !expectedHeadSha) throw new RefusedError('Without PR_NUMBER, EXPECTED_HEAD_SHA is needed.');
  const prNumber = trustedNumber ? env.PR_NUMBER : readArtifactFile(dir, FILES.prNumber, fs, path);
  // 'auto' trusts nothing but the name of this repository in GitHub's own event. The pull request the artifact names
  // is no proof: a fork can have the same head commit.
  const sameRepository = Boolean(env.GITHUB_REPOSITORY) && env.RUN_REPOSITORY === env.GITHUB_REPOSITORY;
  const checked = validate({ prNumber, comment, untrusted: env.UNTRUSTED === 'true' || (env.UNTRUSTED === 'auto' && !sameRepository) });
  if (!checked.ok) throw new RefusedError(checked.error);
  return postComment({
    fetch: deps.fetch || globalThis.fetch,
    token: env.GITHUB_TOKEN,
    repo: env.GITHUB_REPOSITORY,
    apiUrl: env.GITHUB_API_URL,
    botLogin: env.BOT_LOGIN,
    prNumber: checked.prNumber,
    body: checked.body,
    expectedHeadSha,
  });
}

export { MARKER, MAX_COMMENT, MAX_FILE_BYTES, FILES, UNTRUSTED_NOTE, RefusedError, markerOf, parsePrNumber, validate, readArtifactFile, postComment, main };

if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
  main(process.env).then(
    (result) => {
      // Fixed words only: nothing from the report is printed.
      process.stdout.write(`aws-viz: comment ${result.action}${result.reason ? ` (${result.reason})` : ''}.\n`);
      if (result.unknownAuthor) process.stdout.write("::warning title=aws-viz::The comment was written by another account than expected, so the next run will add a second one. Set the input 'comment-author' to the login of the account that github-token belongs to.\n");
    },
    (error) => {
      const refused = error instanceof RefusedError;
      const text = String((error && error.message) || error).replace(/[\r\n%]/g, ' ').slice(0, 300);
      process.stdout.write(`::error title=aws-viz::${refused ? 'Refused to post the comment' : 'Could not post the comment'}: ${text}\n`);
      process.exitCode = 1;
    },
  );
}
