import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { buildHistory, formatHistory, HistoryVersion, renderHistoryHtml } from '../../core/history/index.js';
import { formatDiagnostics } from '../../core/diagnostics.js';
import type { AppModel } from '../../core/model.js';
import { extractDrawioFromPng } from '../../core/parser/drawio.js';
import { formatPatterns, getPattern, listPatterns } from '../../core/patterns/index.js';
import { pageOrder } from '../../core/render/index.js';
import { diagramPath, findDiagrams, loadCatalog, loadConfig, planProject, ProjectError, resolveInside, toPosix } from '../../node/project.js';
import { Command, CommandContext, EXIT } from '../command.js';

const patterns: Command = {
  name: 'patterns',
  summary: 'List the ready-made architectures',
  usage: 'aws-viz patterns [name] [--json]',
  flags: { json: { type: 'boolean', doc: 'Print machine-readable JSON.' } },
  help: "With a name, prints the diagram of that pattern. Start a project from one with 'aws-viz init --pattern <name>'.",
  run(ctx) {
    const name = ctx.args[0];
    if (name !== undefined) {
      const pattern = getPattern(name);
      if (!pattern) {
        ctx.err(`'${name}' is not a pattern. The patterns are: ${listPatterns().map((p) => p.name).join(', ')}.\n`);
        return EXIT.problems;
      }
      ctx.out(ctx.flags['json'] ? JSON.stringify(pattern, null, 2) + '\n' : pattern.diagram);
      return EXIT.ok;
    }
    if (ctx.flags['json']) ctx.out(JSON.stringify(listPatterns().map(({ name: n, title, description }) => ({ name: n, title, description })), null, 2) + '\n');
    else ctx.out(`Patterns:\n${formatPatterns()}\nStart from one with 'aws-viz init --pattern <name>'.\n`);
    return EXIT.ok;
  },
};

// ---------------------------------------------------------------------------------------------
// history

const RECORD = '\u001e';
const FIELD = '\u001f';
const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const DEFAULT_MAX = 20;
const LIMIT_MAX = 500;

interface Commit {
  sha: string;
  date: string;
  author: string;
  subject: string;
  /** Where the diagram was at this commit, from the top of the repository. It moves when the file is renamed. */
  path: string;
}

/** Runs Git with a list of arguments. Nothing is ever passed through a shell. */
function git(cwd: string, args: string[]): { ok: boolean; out: Buffer; err: string } {
  const r = spawnSync('git', args, { cwd, maxBuffer: 256 * 1024 * 1024, windowsHide: true });
  return { ok: r.status === 0, out: r.stdout ?? Buffer.alloc(0), err: r.stderr ? r.stderr.toString('utf-8') : r.error ? r.error.message : '' };
}

/** Reads `git log -z --name-only` output written with the separators above. Records that are not as expected are left out. */
export function parseLog(text: string): Commit[] {
  const commits: Commit[] = [];
  for (const record of text.split(RECORD)) {
    const fields = record.split(FIELD);
    if (fields.length < 5) continue;
    const [sha, date, author, subject] = fields;
    // After the last field come the names of the files the commit changed, each ended by a NUL.
    const file = fields[fields.length - 1].split('\u0000').map((p) => p.replace(/^\n+/, '')).find((p) => p !== '');
    if (!SHA.test(sha.trim()) || file === undefined) continue;
    commits.push({ sha: sha.trim(), date: date.replace(/Z$/, '+00:00'), author, subject, path: file });
  }
  return commits;
}

const history: Command = {
  name: 'history',
  summary: 'Step through how the diagram changed in Git',
  usage: 'aws-viz history [diagram] [--max <n>] [--out history.html] [--json]',
  flags: {
    max: { type: 'string', value: 'n', doc: `Show the most recent n versions. Default ${DEFAULT_MAX}.` },
    out: { type: 'string', value: 'file', doc: 'Write one self-contained HTML page with a timeline, instead of printing text.' },
    json: { type: 'boolean', doc: 'Print machine-readable JSON.' },
    plugins: { type: 'boolean', doc: 'Load the plugins named in the config. Plugins run code.' },
  },
  help: 'Reads every commit that changed the diagram (following renames), oldest first, and says what changed in each:\nresources, arrows and permissions. Versions that cannot be read are left out, with a note.',
  run(ctx: CommandContext) {
    let max = DEFAULT_MAX;
    if (ctx.flags['max'] !== undefined) {
      const text = String(ctx.flags['max']);
      max = /^[0-9]{1,4}$/.test(text) ? Number(text) : NaN;
      if (!Number.isInteger(max) || max < 1 || max > LIMIT_MAX) {
        ctx.err(`--max must be a whole number from 1 to ${LIMIT_MAX}.\n`);
        return EXIT.problems;
      }
    }
    if (ctx.args.length > 1) {
      ctx.err('aws-viz history takes one diagram.\n');
      return EXIT.problems;
    }
    const config = loadConfig(ctx.cwd).config;
    const named = ctx.args[0] ?? config.diagrams[0] ?? findDiagrams(ctx.cwd)[0] ?? '';
    const diagram = named === '' ? '' : diagramPath(ctx.cwd, named);
    if (diagram === '') throw new ProjectError(`No diagram found in ${ctx.cwd}.`, 'Name a .drawio file.');
    // Refuses a path outside the project, and one that would be read as an option.
    resolveInside(ctx.cwd, diagram);
    if (diagram.startsWith('-')) throw new ProjectError(`'${diagram}' can't be used as the name of a diagram.`);

    if (!git(ctx.cwd, ['rev-parse', '--is-inside-work-tree']).ok) {
      ctx.err('This folder is not in a Git repository.\n');
      return EXIT.problems;
    }
    // One more than asked for: the oldest is only what the first version shown is compared with.
    const format = `${RECORD}%H${FIELD}%aI${FIELD}%an${FIELD}%s${FIELD}`;
    const log = git(ctx.cwd, ['log', '--follow', '-z', '--name-only', `--max-count=${max + 1}`, `--format=${format}`, '--', diagram]);
    if (!log.ok) {
      ctx.err(`git log failed: ${log.err.trim()}\n`);
      return EXIT.problems;
    }
    const commits = parseLog(log.out.toString('utf-8')).reverse();
    if (commits.length === 0) {
      ctx.err(`'${diagram}' has no commits.\n`);
      return EXIT.problems;
    }

    const notes: string[] = [];
    const { catalog, diagnostics } = loadCatalog(ctx.cwd, ctx.flags['plugins'] === true);
    // Without a plugin its resources are in no version, so a change to them would not show.
    if (diagnostics.length > 0) ctx.err(formatDiagnostics(diagnostics) + '\n');
    if (diagnostics.some((d) => d.severity === 'error')) return EXIT.problems;
    const isPng = diagram.toLowerCase().endsWith('.png');
    let latestText: string | undefined;
    /** The model of the diagram as it was at a commit, or undefined (with a note) if that version cannot be read. */
    const load = (c: Commit): AppModel | undefined => {
      const skip = (why: string) => {
        notes.push(`${c.sha.slice(0, 8)} was left out: ${why}`);
        return undefined;
      };
      const shown = git(ctx.cwd, ['show', `${c.sha}:${c.path}`]);
      if (!shown.ok) return skip('the diagram could not be read from Git.');
      const text = isPng ? extractDrawioFromPng(new Uint8Array(shown.out)) : shown.out.toString('utf-8');
      if (text === undefined) return skip('the picture holds no diagram.');
      try {
        const p = planProject({ root: ctx.cwd, diagrams: [diagram], diagramText: { [diagram]: text }, config, catalog });
        const unreadable = p.changeSet.diagnostics.find((d) => ['AVZ101', 'AVZ102', 'AVZ103'].includes(d.code));
        if (unreadable) return skip(unreadable.message);
        latestText = text;
        return p.model;
      } catch (e) {
        return skip((e as Error).message);
      }
    };

    const extra = commits.length > max ? commits.shift() : undefined;
    const baseline = extra ? load(extra) : undefined;
    const versions: HistoryVersion[] = [];
    for (const c of commits) {
      const model = load(c);
      if (model) versions.push({ ref: c.sha, date: c.date, ...(c.author ? { author: c.author } : {}), subject: c.subject, model });
    }
    const entries = buildHistory(versions, catalog, baseline ? { baseline } : {});

    for (const n of notes) ctx.err(`${n.replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ')}\n`);
    if (typeof ctx.flags['out'] === 'string' && ctx.flags['out'] !== '') {
      const target = resolveInside(ctx.cwd, toPosix(ctx.flags['out']));
      const html = renderHistoryHtml(entries, {
        title: `History of ${diagram}`,
        catalog,
        notes,
        ...(baseline ? { baseline } : {}),
        ...(latestText !== undefined ? { pageOrder: pageOrder([{ file: diagram, text: latestText }]) } : {}),
      });
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, html);
      ctx.out(`Wrote ${toPosix(path.relative(ctx.cwd, target))}: ${entries.length} version${entries.length === 1 ? '' : 's'} of ${diagram}.\n`);
      return EXIT.ok;
    }
    if (ctx.flags['json']) {
      ctx.out(JSON.stringify({ diagram, versions: entries.map(({ model: _model, ...rest }) => rest), skipped: notes }, null, 2) + '\n');
      return EXIT.ok;
    }
    ctx.out(`${diagram}: ${entries.length} version${entries.length === 1 ? '' : 's'}, oldest first\n\n${formatHistory(entries)}`);
    return EXIT.ok;
  },
};

/** `aws-viz patterns` and `aws-viz history`. */
export const commands: Command[] = [patterns, history];
