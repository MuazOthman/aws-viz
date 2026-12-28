/** One self-contained HTML page that shows a plan: the picture before and after, and the tables behind it. */
import type { Catalog } from '../kinds/registry.js';
import type { AppModel, ChangeSet, Grant, Rect } from '../model.js';
import { escapeText, escapeXml, PageRef } from './shared.js';
import { measureSvg, renderSvg, RenderOptions } from './svg.js';

export interface HtmlReportInput {
  title?: string;
  model: AppModel;
  /** The earlier model. With it, the page compares two pictures. */
  before?: AppModel;
  changeSet?: ChangeSet;
  planText?: string;
  review?: Array<{ code: string; severity: string; message: string; hint?: string }>;
  cost?: { summary: string; rows: Array<{ name: string; low: string; medium: string; high: string; note?: string }>; assumptions: string[]; priceDate?: string };
  catalog?: Catalog;
  /** The page to draw, as in `RenderOptions`. Default: the first page. */
  file?: string;
  pageId?: string;
  pageOrder?: PageRef[];
}

/** Forbids every request: the page can only show what is written in it. */
export const REPORT_CSP = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:";

// The style and the script are written without "<" and "&", so the page is also well-formed XML.
const STYLE = [
  ':root{color-scheme:light dark;--bg:#ffffff;--ink:#1f2328;--muted:#59636e;--line:#d1d9e0;--soft:#f6f8fa;--add:#1a7f37;--remove:#cf222e}',
  '@media (prefers-color-scheme:dark){:root{--bg:#0d1117;--ink:#f0f6fc;--muted:#9198a1;--line:#3d444d;--soft:#151b23;--add:#3fb950;--remove:#f85149}}',
  "body{margin:0 auto;padding:24px;max-width:1100px;background:var(--bg);color:var(--ink);font:14px/1.5 system-ui,-apple-system,'Segoe UI',Helvetica,Arial,sans-serif}",
  'h1{font-size:22px;margin:0 0 4px}h2{font-size:16px;margin:32px 0 8px;padding-bottom:4px;border-bottom:1px solid var(--line)}h3{font-size:13px;margin:12px 0 4px;color:var(--muted);font-weight:600}',
  'p{margin:4px 0}.muted{color:var(--muted)}',
  'pre{margin:0;padding:12px;background:var(--soft);border:1px solid var(--line);border-radius:6px;overflow:auto;font:12px/1.45 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;white-space:pre}',
  'table{border-collapse:collapse;width:100%}th,td{text-align:left;vertical-align:top;padding:6px 10px;border-bottom:1px solid var(--line);overflow-wrap:anywhere}th{font-size:12px;color:var(--muted);font-weight:600}',
  'td.num{white-space:nowrap}td.sign{width:1.5em;font-weight:700}tr.added td.sign{color:var(--add)}tr.removed td.sign{color:var(--remove)}',
  'code{font:12px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}',
  '.pane{border:1px solid var(--line);border-radius:6px;overflow:hidden;background:var(--bg)}.pane svg{display:block;width:100%;height:auto}',
  '.compare .pane{margin-bottom:12px}.control{display:none}',
  '.js .compare{position:relative;border:1px solid var(--line);border-radius:6px;overflow:hidden;--split:50%}',
  '.js .compare h3{position:absolute;top:8px;margin:0;padding:1px 8px;z-index:2;background:var(--bg);border:1px solid var(--line);border-radius:10px}',
  '.js .compare .before h3{left:8px}.js .compare .after h3{right:8px}',
  '.js .compare .pane{margin:0;border:0;border-radius:0}',
  '.js .compare .before{position:absolute;top:0;left:0;width:100%;height:100%;clip-path:inset(0 calc(100% - var(--split)) 0 0)}',
  '.js .compare .divider{position:absolute;top:0;bottom:0;left:var(--split);width:2px;margin-left:-1px;background:var(--ink);opacity:.6;z-index:1}',
  '.js .control{display:flex;gap:10px;align-items:center;margin-top:8px}.js .control input{flex:1}',
].join('\n');

const SCRIPT = [
  '(function(){',
  "document.documentElement.className='js';",
  "var boxes=document.querySelectorAll('.compare');",
  'Array.prototype.forEach.call(boxes,function(box){',
  "var input=box.parentNode.querySelector('input[type=range]');",
  'if(!input)return;',
  "var set=function(){box.style.setProperty('--split',input.value+'%');};",
  "input.addEventListener('input',set);set();",
  '});',
  '})();',
].join('\n');

const e = escapeXml;

function table(headers: string[], rows: string[]): string {
  return `<table>\n<thead><tr>${headers.map((h) => `<th scope="col">${e(h)}</th>`).join('')}</tr></thead>\n<tbody>\n${rows.join('\n')}\n</tbody>\n</table>`;
}

function grantRows(sign: string, cls: string, grants: Grant[], name: (id: string) => string): string[] {
  return grants.map((g) => {
    const on = g.target !== undefined ? `${name(g.target)}${g.scope ? `/${g.scope}` : ''}` : '';
    const resources = (g.resources ?? []).map((r) => `<code>${e(r)}</code>`).join('<br />');
    const conditions = g.conditions && Object.keys(g.conditions).length > 0 ? `<br /><span class="muted">when </span><code>${e(JSON.stringify(g.conditions))}</code>` : '';
    return `<tr class="${cls}"><td class="sign">${sign}</td><td>${e(name(g.principal))}</td><td>${(g.actions ?? []).map((a) => `<code>${e(a)}</code>`).join(', ')}</td><td>${on !== '' ? `${e(on)}<br />` : ''}${resources}${conditions}</td></tr>`;
  });
}

function union(a: Rect, b: Rect): Rect {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, width: Math.max(a.x + a.width, b.x + b.width) - x, height: Math.max(a.y + a.height, b.y + b.height) - y };
}

/**
 * Builds the report as one HTML file. It makes no request of any kind: styles, the script and the
 * pictures are inside the file, a Content-Security-Policy forbids the network, and all text is escaped.
 */
export function renderHtmlReport(input: HtmlReportInput): string {
  const title = input.title !== undefined && input.title.trim() !== '' ? input.title : 'aws-viz report';
  const { model, before, changeSet, catalog } = input;
  const out: string[] = [];
  const where: RenderOptions = { ...(input.file !== undefined ? { file: input.file } : {}), ...(input.pageId !== undefined ? { pageId: input.pageId } : {}), ...(input.pageOrder ? { pageOrder: input.pageOrder } : {}) };
  const afterOptions: RenderOptions = { ...where, showDiagnostics: true, ...(changeSet ? { changeSet } : {}), ...(before ? { before } : {}), ...(catalog ? { catalog } : {}) };

  out.push('<section id="diagram">', '<h2>Diagram</h2>');
  if (before) {
    const beforeOptions: RenderOptions = { ...where, ...(catalog ? { catalog } : {}) };
    // Both pictures get the same frame, so that the slider compares like with like.
    const viewBox = union(measureSvg(before, beforeOptions), measureSvg(model, afterOptions));
    out.push(
      '<div class="compare">',
      `<div class="pane after"><h3>After</h3>\n${renderSvg(model, { ...afterOptions, viewBox })}</div>`,
      `<div class="pane before"><h3>Before</h3>\n${renderSvg(before, { ...beforeOptions, viewBox })}</div>`,
      '<div class="divider"></div>',
      '</div>',
      '<div class="control"><label for="split">Before</label><input id="split" type="range" min="0" max="100" value="50" aria-label="How much of the earlier diagram to show" /><span>After</span></div>',
    );
  } else {
    out.push(`<div class="pane">\n${renderSvg(model, afterOptions)}</div>`);
  }
  out.push('</section>');

  if (input.planText !== undefined && input.planText.trim() !== '') {
    out.push('<section id="plan">', '<h2>Plan</h2>', `<pre>${escapeText(input.planText)}</pre>`, '</section>');
  }

  if (changeSet) {
    const names = new Map<string, string>();
    for (const r of before?.resources ?? []) names.set(r.id, r.logicalId);
    for (const r of model.resources) names.set(r.id, r.logicalId);
    const name = (id: string) => names.get(id) ?? id;
    const added = changeSet.permissions?.added ?? [];
    const removed = changeSet.permissions?.removed ?? [];
    out.push('<section id="permissions">', '<h2>Permission changes</h2>');
    if (added.length + removed.length === 0) out.push('<p class="muted">No permission changes.</p>');
    else {
      out.push(`<p class="muted">${added.length} added, ${removed.length} removed.</p>`);
      out.push(table(['', 'Who', 'May', 'On'], [...grantRows('+', 'added', added, name), ...grantRows('\u2212', 'removed', removed, name)]));
    }
    out.push('</section>');
  }

  if (input.cost) {
    const c = input.cost;
    out.push('<section id="cost">', '<h2>Cost</h2>', `<p>${e(c.summary)}</p>`);
    if (c.rows.length > 0) {
      out.push(
        table(
          ['Resource', 'Low', 'Medium', 'High', 'Note'],
          c.rows.map((r) => `<tr><td>${e(r.name)}</td><td class="num">${e(r.low)}</td><td class="num">${e(r.medium)}</td><td class="num">${e(r.high)}</td><td>${e(r.note ?? '')}</td></tr>`),
        ),
      );
    }
    if (c.assumptions.length > 0) out.push('<h3>Assumptions</h3>', `<ul>${c.assumptions.map((a) => `<li>${e(a)}</li>`).join('')}</ul>`);
    if (c.priceDate !== undefined && c.priceDate !== '') out.push(`<p class="muted">Prices as of ${e(c.priceDate)}.</p>`);
    out.push('</section>');
  }

  if (input.review) {
    out.push('<section id="findings">', '<h2>Findings</h2>');
    if (input.review.length === 0) out.push('<p class="muted">No findings.</p>');
    else {
      out.push(
        table(
          ['Severity', 'Code', 'Finding'],
          input.review.map((f) => `<tr><td>${e(f.severity)}</td><td><code>${e(f.code)}</code></td><td>${e(f.message)}${f.hint ? `<br /><span class="muted">${e(f.hint)}</span>` : ''}</td></tr>`),
        ),
      );
    }
    out.push('</section>');
  }

  const summary = `${model.resources.length} resource${model.resources.length === 1 ? '' : 's'}, ${model.connections.length} connection${model.connections.length === 1 ? '' : 's'}`;
  return [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8" />',
    `<meta http-equiv="Content-Security-Policy" content="${REPORT_CSP}" />`,
    '<meta name="viewport" content="width=device-width, initial-scale=1" />',
    '<meta name="referrer" content="no-referrer" />',
    `<title>${e(title)}</title>`,
    `<style>\n${STYLE}\n</style>`,
    '</head>',
    '<body>',
    `<h1>${e(title)}</h1>`,
    `<p class="muted">${summary}</p>`,
    ...out,
    `<script>\n${SCRIPT}\n</script>`,
    '</body>',
    '</html>',
    '',
  ].join('\n');
}
