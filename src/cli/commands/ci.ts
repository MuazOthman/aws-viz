import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { diffModels, formatModelDiff } from '../../core/diff';
import type { Catalog } from '../../core/kinds';
import type { AppModel, Diagnostic } from '../../core/model';
import { extractDrawioFromPng } from '../../core/parser/drawio';
import { changeSetFromModels, pageOrder, renderHtmlReport } from '../../core/render';
import type { HtmlReportInput } from '../../core/render';
import { annotations, buildPrComment, decideCheck, DEFAULT_APPROVAL_LABEL, DEFAULT_FAIL_ON, FAIL_ON, formatAnnotations, logLine, parseFailOn, safeUrl, splitFindings, summarise } from '../../core/report';
import { review } from '../../core/review';
import { loadCatalog, loadConfig, planProject, ProjectError, readDiagram, resolveInside } from '../../node/project';
import { Command, EXIT, list } from '../command';

const EMPTY_DIAGRAM = '<mxfile><diagram id="empty" name="Page-1"><mxGraphModel><root/></mxGraphModel></diagram></mxfile>';
const DEFAULT_OUT = '.aws-viz-report';
/** The files this command writes, and the only ones. */
export const REPORT_FILES = { comment: 'comment.md', html: 'report.html', result: 'result.json' } as const;

function git(cwd: string, args: string[]): { ok: boolean; out: Buffer; err: string } {
  const r = spawnSync('git', args, { cwd, maxBuffer: 64 * 1024 * 1024 });
  return { ok: r.status === 0, out: r.stdout ?? Buffer.alloc(0), err: String(r.stderr ?? '') };
}

/** Labels as `a,b` or, because a label can hold a comma, as a JSON list: `["a","b"]`. */
function readLabels(value: string | boolean | string[] | undefined): string[] {
  const values = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
  return values.flatMap((v) => {
    if (v.trim().startsWith('[')) {
      try {
        const parsed: unknown = JSON.parse(v);
        if (Array.isArray(parsed)) return parsed.filter((x): x is string => typeof x === 'string');
      } catch {
        // Not JSON after all: read as a plain list.
      }
    }
    return list(v);
  });
}

/** The cost module is loaded when it is there; the report is complete without it. */
function costFor(model: AppModel, before: AppModel, catalog: Catalog, env: NodeJS.ProcessEnv, wantedRegion: string | undefined): { markdown?: string; html?: HtmlReportInput['cost']; note?: string } {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const cost = require('../../core/cost') as typeof import('../../core/cost');
    const prices = cost.loadPrices();
    const has = (r: string | undefined): r is string => r !== undefined && Object.prototype.hasOwnProperty.call(prices.regions, r);
    const fromEnv = env['AWS_REGION'] || env['AWS_DEFAULT_REGION'];
    const region = has(wantedRegion) ? wantedRegion : has(fromEnv) ? fromEnv : cost.DEFAULT_COST_REGION;
    const now = cost.estimateCost(model, { region, catalog, prices });
    const earlier = cost.estimateCost(before, { region, catalog, prices });
    const range = now.totals.low !== now.totals.high;
    return {
      markdown: cost.costMarkdown(now, earlier),
      html: {
        summary: `About ${range ? `${cost.formatMoney(now.totals.low)} to ${cost.formatMoney(now.totals.high)}` : cost.formatMoney(now.totals.medium)} a month in ${now.region}; ${cost.formatMoney(earlier.totals.medium)} before this change at medium usage. An estimate, not a quote.`,
        rows: now.rows.map((r) => ({
          name: r.label !== r.logicalId ? `${r.logicalId} (${r.label})` : r.logicalId,
          low: r.estimated ? cost.formatMoney(r.low) : '',
          medium: r.estimated ? cost.formatMoney(r.medium) : 'not estimated',
          high: r.estimated ? cost.formatMoney(r.high) : '',
          ...(r.basis === 'range' ? { note: 'No usage given: low to high usage.' } : {}),
        })),
        assumptions: now.assumptions,
        priceDate: now.priceDate,
      },
    };
  } catch (e) {
    const missing = (e as { code?: string }).code === 'MODULE_NOT_FOUND';
    return { note: missing ? 'Cost is not part of this version of aws-viz, so the report has no cost section.' : 'The cost could not be estimated, so the report has no cost section.' };
  }
}

const report: Command = {
  name: 'ci',
  summary: 'Report on a pull request: comment, HTML report and check result',
  usage: 'aws-viz ci report --base <git-ref> [diagram...] [--out <folder>] [--labels a,b] [--fail-on errors,stale,stateful-removal] [--plugins]',
  flags: {
    base: { type: 'string', value: 'git-ref', doc: 'The commit, branch or tag the pull request is compared with.' },
    out: { type: 'string', value: 'folder', doc: `Folder in the project for comment.md, report.html and result.json. Default ${DEFAULT_OUT}.` },
    labels: { type: 'string', multiple: true, value: 'a,b', doc: 'Labels on the pull request, as a list with commas or a JSON list.' },
    'fail-on': { type: 'string', multiple: true, value: 'list', doc: `What fails the check: ${FAIL_ON.join(', ')}, or none. Default ${DEFAULT_FAIL_ON.join(',')}.` },
    'approval-label': { type: 'string', value: 'name', doc: `Label that approves removing stateful resources. Default ${DEFAULT_APPROVAL_LABEL}; '<name>:<LogicalId>' approves one.` },
    'run-url': { type: 'string', value: 'url', doc: 'Address of the workflow run, linked from the comment. Default: from the GITHUB_* variables.' },
    region: { type: 'string', value: 'name', doc: 'AWS region whose prices to use for the cost section.' },
    plugins: { type: 'boolean', doc: 'Load the plugins named in the config. Plugins run code: not for pull requests from people you do not trust.' },
  },
  help:
    'Compares the diagram in the working tree with the one at --base and writes three files into --out:\n' +
    '  comment.md   the pull request comment (Markdown, under the size GitHub accepts)\n' +
    '  report.html  the whole report as one file that needs no network\n' +
    '  result.json  { conclusion, reasons, summary }\n' +
    'It prints GitHub annotations for new findings and exits 1 when the check fails, otherwise 0.\n' +
    'It only reads the project: nothing but the three files is written. Without --plugins it runs no code\n' +
    'from the project, so it is safe on a pull request from a fork. With --plugins it runs the plugins as\n' +
    'they are in the working tree, which means code from the pull request.',
  run(ctx) {
    if (ctx.args[0] !== 'report') {
      ctx.err(`Usage: ${report.usage}\n`);
      return EXIT.problems;
    }
    const ref = typeof ctx.flags['base'] === 'string' ? ctx.flags['base'] : '';
    // A ref is passed to git as one argument; one that looks like an option is refused.
    if (ref === '' || ref.startsWith('-') || /[\s:]/.test(ref)) {
      ctx.err(ref === '' ? `--base is needed.\nUsage: ${report.usage}\n` : '--base is not a Git commit, branch or tag.\n');
      return EXIT.problems;
    }
    const { failOn, unknown } = ctx.flags['fail-on'] === undefined ? { failOn: DEFAULT_FAIL_ON, unknown: [] } : parseFailOn(list(ctx.flags['fail-on']));
    if (unknown.length > 0) {
      ctx.err(`--fail-on takes ${FAIL_ON.join(', ')} or none.\n`);
      return EXIT.problems;
    }

    // ---- Where the files go: a folder of its own inside the project, never through a link.
    const outName = typeof ctx.flags['out'] === 'string' && ctx.flags['out'] !== '' ? ctx.flags['out'] : DEFAULT_OUT;
    const outDir = resolveInside(ctx.cwd, outName);
    if (outDir === fs.realpathSync(ctx.cwd)) throw new ProjectError('--out must be a folder of its own, not the project folder.');
    const isLink = (p: string) => {
      try {
        return fs.lstatSync(p).isSymbolicLink();
      } catch {
        return false;
      }
    };
    if (isLink(outDir) || (fs.existsSync(outDir) && !fs.statSync(outDir).isDirectory())) throw new ProjectError(`'${outName}' is not a folder, or is a link. Choose another --out.`);

    const prefix = git(ctx.cwd, ['rev-parse', '--show-prefix']);
    if (!prefix.ok) {
      ctx.err('This folder is not in a Git repository.\n');
      return EXIT.problems;
    }
    if (!git(ctx.cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).ok) {
      ctx.err("Git does not know the commit given with --base. In a workflow, fetch it first: actions/checkout fetches one commit unless 'fetch-depth: 0' is set.\n");
      return EXIT.problems;
    }
    const pathPrefix = prefix.out.toString('utf-8').trim();

    // ---- The diagram now and at the base. Plugins are code from the pull request: loaded once, and only when asked.
    const { catalog, diagnostics: pluginDiagnostics } = loadCatalog(ctx.cwd, ctx.flags['plugins'] === true);
    const diagramArgs = ctx.args.slice(1);
    const after = planProject({ root: ctx.cwd, ...(diagramArgs.length > 0 ? { diagrams: diagramArgs } : {}), catalog, pluginDiagnostics });
    const diagrams = after.changeSet.summary.diagrams;
    const diagramText: Record<string, string> = {};
    for (const file of diagrams) {
      const shown = git(ctx.cwd, ['show', `${ref}:${pathPrefix}${file}`]);
      // A diagram that did not exist at the base is compared with an empty one.
      let text = EMPTY_DIAGRAM;
      if (shown.ok) text = file.toLowerCase().endsWith('.png') ? extractDrawioFromPng(new Uint8Array(shown.out)) ?? EMPTY_DIAGRAM : shown.out.toString('utf-8');
      diagramText[file] = text;
    }
    const before = planProject({ root: ctx.cwd, diagrams, diagramText, catalog, pluginDiagnostics: pluginDiagnostics.filter((d) => d.severity !== 'error') });
    const config = loadConfig(ctx.cwd).config;
    const changeSet = changeSetFromModels(before.model, after.model, catalog);

    // Removing a stateful resource is decided by the approval label, not by the plan's own refusal.
    const own = (d: Diagnostic) => d.code !== 'AVZ403' && d.code !== 'AVZ404';
    const findings = [...after.changeSet.diagnostics.filter(own), ...review({ model: after.model, config, catalog, template: after.template })];
    const findingsBefore = [...before.changeSet.diagnostics.filter(own), ...review({ model: before.model, config, catalog, template: before.template })];
    const fresh = splitFindings(findings, findingsBefore).fresh;
    const pendingFiles = after.changeSet.files.map((f) => f.path).sort();
    const labels = readLabels(ctx.flags['labels']);

    const env = ctx.env;
    const fromEnv = env['GITHUB_SERVER_URL'] && env['GITHUB_REPOSITORY'] && env['GITHUB_RUN_ID'] ? `${env['GITHUB_SERVER_URL']}/${env['GITHUB_REPOSITORY']}/actions/runs/${env['GITHUB_RUN_ID']}` : undefined;
    const runUrl = safeUrl(typeof ctx.flags['run-url'] === 'string' ? ctx.flags['run-url'] : fromEnv);
    const cost = costFor(after.model, before.model, catalog, env, typeof ctx.flags['region'] === 'string' ? ctx.flags['region'] : undefined);
    const planText = `${diagrams.join(', ')} compared with ${ref}\n\n${formatModelDiff(diffModels(before.model, after.model), before.model, after.model, catalog)}`;

    const parts = { model: after.model, before: before.model, changeSet, review: findings, reviewBefore: findingsBefore, pendingFiles };
    const summary = summarise(parts);
    // The note is this command's own words, so it can stand where the cost table would be.
    const costMarkdown = cost.markdown ?? `### Estimated monthly cost\n\n${cost.note ?? 'Not available.'}\n`;
    const comment = buildPrComment({ ...parts, planText, catalog, costMarkdown, ...(runUrl ? { runUrl } : {}) });
    const html = renderHtmlReport({
      title: `aws-viz: ${diagrams.join(', ')}`,
      model: after.model,
      before: before.model,
      changeSet,
      planText,
      review: findings,
      catalog,
      pageOrder: pageOrder(diagrams.map((file) => ({ file, text: readDiagram(resolveInside(ctx.cwd, file)) }))),
      ...(cost.html ? { cost: cost.html } : {}),
    });
    const approvalLabel = typeof ctx.flags['approval-label'] === 'string' ? ctx.flags['approval-label'] : undefined;
    const check = decideCheck({ changeSet, diagnostics: findings, newFindings: fresh, pendingFiles, labels }, { failOn, ...(approvalLabel ? { approvalLabel } : {}) });
    const { text: summaryText, ...counts } = summary;
    const result = { version: 1, conclusion: check.conclusion, reasons: check.reasons, summary: summaryText, counts, failOn };

    fs.mkdirSync(outDir, { recursive: true });
    const write = (name: string, text: string) => {
      const target = resolveInside(ctx.cwd, path.posix.join(outName.replace(/\\/g, '/'), name));
      if (isLink(target)) throw new ProjectError(`'${outName}/${name}' is a link. Remove it, or choose another --out.`);
      fs.writeFileSync(target, text);
    };
    write(REPORT_FILES.comment, comment);
    write(REPORT_FILES.html, html);
    write(REPORT_FILES.result, JSON.stringify(result, null, 2) + '\n');

    // Everything printed is either an encoded annotation or a line with fixed first words, so text from
    // the diagram cannot be read by GitHub as a workflow command.
    ctx.out(formatAnnotations(annotations(fresh.filter((d) => d.severity !== 'info'), { pathPrefix })));
    ctx.out(logLine(summaryText));
    if (cost.note) ctx.out(logLine(cost.note));
    ctx.out(logLine(`wrote ${Object.values(REPORT_FILES).join(', ')} to the report folder.`));
    for (const reason of check.reasons) ctx.out(logLine(`check failed: ${reason}`));
    if (check.conclusion === 'success') ctx.out(logLine('check passed.'));
    return check.conclusion === 'failure' ? EXIT.problems : EXIT.ok;
  },
};

export const commands: Command[] = [report];
