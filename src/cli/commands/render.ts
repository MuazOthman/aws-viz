import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { diffModels, formatModelDiff } from '../../core/diff';
import { formatChangeSet } from '../../core/format';
import { defaultCatalog } from '../../core/kinds';
import type { AppModel, ChangeSet } from '../../core/model';
import { changeSetFromModels, listPages, pageOrder, renderHtmlReport, renderMermaid, renderSvg } from '../../core/render';
import { planProject, readDiagram, resolveInside } from '../../node/project';
import { Command, EXIT } from '../command';

const FORMATS = ['svg', 'mermaid', 'html'] as const;
type Format = (typeof FORMATS)[number];

const EMPTY_DIAGRAM = '<mxfile><diagram id="empty" name="Page-1"><mxGraphModel><root/></mxGraphModel></diagram></mxfile>';

function git(cwd: string, args: string[]): { ok: boolean; out: string } {
  const r = spawnSync('git', args, { cwd, encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024 });
  return { ok: r.status === 0, out: r.status === 0 ? r.stdout : r.stderr ?? '' };
}

const render: Command = {
  name: 'render',
  summary: 'Draw the diagram as SVG, Mermaid or an HTML report',
  usage: 'aws-viz render [diagram...] [--format svg|mermaid|html] [--page <id-or-name>] [--out <file>] [--diff <git-ref>]',
  flags: {
    format: { type: 'string', value: 'svg|mermaid|html', doc: 'svg (default), mermaid or html. Taken from the extension of --out when not given.' },
    page: { type: 'string', value: 'id-or-name', doc: 'The page to draw. Defaults to the first page.' },
    out: { type: 'string', value: 'file', doc: 'Write to this file in the project folder instead of printing.' },
    diff: { type: 'string', value: 'git-ref', doc: 'Mark what changed since this commit, branch or tag.' },
    plugins: { type: 'boolean', doc: 'Load the plugins named in the config. Plugins run code.' },
  },
  help: 'The pictures use plain shapes, not the AWS icons, and hold no script and no link to anything outside the file. Mermaid always shows the whole model; --page applies to svg and html.',
  run(ctx) {
    const out = typeof ctx.flags['out'] === 'string' ? ctx.flags['out'] : undefined;
    const extension = out === undefined ? undefined : /\.html?$/i.test(out) ? 'html' : /\.(mmd|mermaid)$/i.test(out) ? 'mermaid' : /\.svg$/i.test(out) ? 'svg' : undefined;
    const wanted = typeof ctx.flags['format'] === 'string' ? ctx.flags['format'].toLowerCase() : extension ?? 'svg';
    if (!(FORMATS as readonly string[]).includes(wanted)) {
      ctx.err(`Unknown format '${wanted}'. Use svg, mermaid or html.\n`);
      return EXIT.problems;
    }
    const format = wanted as Format;
    const trusted = ctx.flags['plugins'] === true;
    const after = planProject({ root: ctx.cwd, ...(ctx.args.length > 0 ? { diagrams: ctx.args } : {}), ...(trusted ? { plugins: true } : {}) });
    const catalog = defaultCatalog();
    const model: AppModel = after.model;

    let before: AppModel | undefined;
    let changeSet: ChangeSet | undefined;
    let planText: string | undefined;
    const ref = typeof ctx.flags['diff'] === 'string' ? ctx.flags['diff'] : undefined;
    if (ref !== undefined) {
      // A ref is passed to git as one argument; one that looks like an option is refused.
      if (ref === '' || ref.startsWith('-') || /[\s:]/.test(ref)) {
        ctx.err(`'${ref}' is not a Git commit, branch or tag.\n`);
        return EXIT.problems;
      }
      const prefix = git(ctx.cwd, ['rev-parse', '--show-prefix']);
      if (!prefix.ok) {
        ctx.err('This folder is not in a Git repository.\n');
        return EXIT.problems;
      }
      if (!git(ctx.cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).ok) {
        ctx.err(`Git does not know '${ref}'.\n`);
        return EXIT.problems;
      }
      const diagrams = after.changeSet.summary.diagrams;
      const diagramText: Record<string, string> = {};
      for (const file of diagrams) {
        const shown = git(ctx.cwd, ['show', `${ref}:${prefix.out.trim()}${file}`]);
        // A diagram that did not exist at that commit is compared with an empty one.
        diagramText[file] = shown.ok ? shown.out : EMPTY_DIAGRAM;
      }
      before = planProject({ root: ctx.cwd, diagrams, diagramText, ...(trusted ? { plugins: true } : {}) }).model;
      changeSet = changeSetFromModels(before, model, catalog);
      planText = `${diagrams.join(', ')} compared with ${ref}\n\n${formatModelDiff(diffModels(before, model), before, model, catalog)}`;
    }

    // The model does not keep the order of pages, so it is read from the files: "the first page" is the first drawn.
    const order = pageOrder(after.changeSet.summary.diagrams.map((file) => ({ file, text: readDiagram(resolveInside(ctx.cwd, file)) })));
    const pageFlag = typeof ctx.flags['page'] === 'string' ? ctx.flags['page'] : undefined;
    let page: { file: string; pageId: string } | undefined;
    if (pageFlag !== undefined) {
      const pages = listPages([model, before], order);
      const found = pages.find((p) => p.pageId === pageFlag) ?? pages.find((p) => p.pageName === pageFlag);
      if (!found) {
        ctx.err(`No page '${pageFlag}' in the diagram. Pages: ${pages.map((p) => (p.pageName !== undefined ? `${p.pageName} (${p.pageId})` : p.pageId)).join(', ') || 'none'}.\n`);
        return EXIT.problems;
      }
      page = { file: found.file, pageId: found.pageId };
    }

    let text: string;
    if (format === 'mermaid') {
      text = renderMermaid(model, { catalog, ...(changeSet ? { changeSet } : {}), ...(before ? { before } : {}) });
    } else if (format === 'svg') {
      text = renderSvg(model, { catalog, showDiagnostics: true, pageOrder: order, ...(page ?? {}), ...(changeSet ? { changeSet } : {}), ...(before ? { before } : {}) });
    } else {
      // Without --diff the report shows the plan: what `aws-viz generate` would change.
      text = renderHtmlReport({
        title: `aws-viz: ${after.changeSet.summary.diagrams.join(', ')}`,
        model,
        catalog,
        changeSet: changeSet ?? after.changeSet,
        planText: planText ?? formatChangeSet(after.changeSet, model),
        ...(before ? { before } : {}),
        pageOrder: order,
        ...(page ?? {}),
      });
    }

    if (out === undefined) {
      ctx.out(text);
      return EXIT.ok;
    }
    const target = resolveInside(ctx.cwd, out);
    if (after.changeSet.summary.diagrams.some((d) => path.resolve(ctx.cwd, d) === path.resolve(target))) {
      ctx.err(`'${out}' is the diagram itself. Choose another file.\n`);
      return EXIT.problems;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
    ctx.out(`Wrote ${out}.\n`);
    return EXIT.ok;
  },
};

export const commands: Command[] = [render];
