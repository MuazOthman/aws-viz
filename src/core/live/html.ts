/** One self-contained HTML page: the diagram with live numbers on it, and the table behind them. */
import type { Catalog } from '../kinds/registry.js';
import type { AppModel } from '../model.js';
import { escapeXml, kindLabel, PageRef } from '../render/shared.js';
import { renderSvg, RenderOptions } from '../render/svg.js';
import { formatMetric, LiveSnapshot, liveOverlays, shortSeconds, shortSpend } from './metrics.js';
import { TracePath, traceOverlays } from './trace.js';
import { shortMs } from './metrics.js';

export interface LiveHtmlOptions {
  title?: string;
  catalog?: Catalog;
  /** A request to follow. Its numbered stops replace the numbers on the diagram. */
  trace?: TracePath;
  /** Reload the page from disk this often, for `--watch`. The page still makes no request to a network. */
  refreshSeconds?: number;
  file?: string;
  pageId?: string;
  pageOrder?: PageRef[];
}

/** Forbids every request and every script: the page can only show what is written in it. */
export const LIVE_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:";

// Written without "<" and "&", so the page is also well-formed XML.
const STYLE = [
  ':root{color-scheme:light dark;--bg:#ffffff;--ink:#1f2328;--muted:#59636e;--line:#d1d9e0;--soft:#f6f8fa;--ok:#1a7f37;--warning:#9a6700;--error:#cf222e}',
  '@media (prefers-color-scheme:dark){:root{--bg:#0d1117;--ink:#f0f6fc;--muted:#9198a1;--line:#3d444d;--soft:#151b23;--ok:#3fb950;--warning:#d29922;--error:#f85149}}',
  "body{margin:0 auto;padding:24px;max-width:1100px;background:var(--bg);color:var(--ink);font:14px/1.5 system-ui,-apple-system,'Segoe UI',Helvetica,Arial,sans-serif}",
  'h1{font-size:22px;margin:0 0 4px}h2{font-size:16px;margin:32px 0 8px;padding-bottom:4px;border-bottom:1px solid var(--line)}',
  'p{margin:4px 0}.muted{color:var(--muted)}ul{margin:4px 0;padding-left:20px}',
  'table{border-collapse:collapse;width:100%}th,td{text-align:left;vertical-align:top;padding:6px 10px;border-bottom:1px solid var(--line);overflow-wrap:anywhere}th{font-size:12px;color:var(--muted);font-weight:600}',
  'td.num{white-space:nowrap}code{font:12px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}',
  '.pane{border:1px solid var(--line);border-radius:6px;overflow:hidden;background:var(--bg)}.pane svg{display:block;width:100%;height:auto}',
  '.health{font-weight:600;white-space:nowrap}.health-ok{color:var(--ok)}.health-warning{color:var(--warning)}.health-error{color:var(--error)}.health-unknown{color:var(--muted)}',
].join('\n');

const e = escapeXml;
const HEALTH_WORD = { ok: 'OK', warning: 'Warning', error: 'Error', unknown: 'Unknown' } as const;

function table(headers: string[], rows: string[]): string {
  return `<table>\n<thead><tr>${headers.map((h) => `<th scope="col">${e(h)}</th>`).join('')}</tr></thead>\n<tbody>\n${rows.join('\n')}\n</tbody>\n</table>`;
}

const age = (seconds: number): string => `${shortSeconds(seconds)} old`;

/**
 * Builds the live page as one HTML file. It makes no request of any kind: styles and the picture are
 * inside the file, there is no script, a Content-Security-Policy forbids the network, and all text is escaped.
 */
export function renderLiveHtml(model: AppModel, snapshot: LiveSnapshot, options: LiveHtmlOptions = {}): string {
  const title = options.title !== undefined && options.title.trim() !== '' ? options.title : `aws-viz live${snapshot.stack ? `: ${snapshot.stack}` : ''}`;
  const where: RenderOptions = { ...(options.file !== undefined ? { file: options.file } : {}), ...(options.pageId !== undefined ? { pageId: options.pageId } : {}), ...(options.pageOrder ? { pageOrder: options.pageOrder } : {}), ...(options.catalog ? { catalog: options.catalog } : {}) };
  const trace = options.trace;
  const overlays = trace && trace.found ? traceOverlays(trace) : liveOverlays(snapshot);
  const out: string[] = [];

  out.push('<section id="diagram">', '<h2>Diagram</h2>');
  out.push(`<p class="muted">${trace && trace.found ? 'The numbers on the shapes are the stops of the request, in order, with the time spent at each.' : 'A leading ! marks a warning, and !! an error.'}</p>`);
  out.push(`<div class="pane">\n${renderSvg(model, { ...where, overlays })}</div>`, '</section>');

  if (trace) {
    out.push('<section id="trace">', `<h2>Request ${e(trace.traceId)}</h2>`);
    if (!trace.found) out.push(`<p>${e(trace.message ?? '')}</p>`);
    else {
      out.push(`<p class="muted">${e(shortMs(trace.durationMs))} in all.</p>`);
      if (trace.steps.length === 0) out.push('<p>No segment of this trace matches a shape of the diagram.</p>');
      else out.push(table(['#', 'Shape', 'Call', 'Started', 'Took', ''], trace.steps.map((s) => `<tr><td class="num">${s.order}</td><td>${e(s.logicalId ?? s.name)}</td><td>${e(s.operation ?? '')}</td><td class="num">+${e(shortMs(s.startMs))}</td><td class="num">${e(shortMs(s.durationMs))}</td><td>${e(s.problem ?? '')}</td></tr>`)));
      if (trace.notInDiagram.length > 0) {
        out.push('<h2>Not in the diagram</h2>', '<p class="muted">Parts of the request that match no shape.</p>');
        out.push(table(['Name', 'Call', 'Started', 'Took', ''], trace.notInDiagram.map((s) => `<tr><td>${e(s.name)}</td><td>${e(s.operation ?? '')}</td><td class="num">+${e(shortMs(s.startMs))}</td><td class="num">${e(shortMs(s.durationMs))}</td><td>${e(s.problem ?? '')}</td></tr>`)));
      }
    }
    out.push('</section>');
  }

  out.push('<section id="numbers">', '<h2>Numbers</h2>');
  const rows: string[] = [];
  for (const r of snapshot.resources) {
    const name = `${e(r.label)}<br /><span class="muted">${e(kindLabel(r.kind, options.catalog))}</span>`;
    const health = `<span class="health health-${r.health}">${HEALTH_WORD[r.health]}</span>${r.reasons.length > 0 ? `<br /><span class="muted">${r.reasons.map((x) => e(x)).join('<br />')}</span>` : ''}`;
    if (r.metrics.length === 0) {
      rows.push(`<tr><td>${name}</td><td>${health}</td><td class="muted">none</td><td></td><td></td></tr>`);
      continue;
    }
    r.metrics.forEach((m, i) => {
      rows.push(`<tr>${i === 0 ? `<td rowspan="${r.metrics.length}">${name}</td><td rowspan="${r.metrics.length}">${health}</td>` : ''}<td>${e(m.label)} <span class="muted">(${e(m.stat)})</span></td><td class="num">${e(formatMetric(m))}</td><td class="num muted">${e(age(m.ageSeconds))}</td></tr>`);
    });
  }
  if (rows.length === 0) out.push('<p class="muted">The diagram has no resources.</p>');
  else out.push(table(['Resource', 'Health', 'Metric', `Last ${snapshot.minutes} min`, 'Age'], rows));
  out.push('</section>');

  if (snapshot.spend) {
    const s = snapshot.spend;
    out.push('<section id="spend">', '<h2>Spend this month</h2>', `<p>${e(s.message)}</p>`);
    if (s.status === 'ok') {
      const spendRows = snapshot.resources.filter((r) => r.spend).map((r) => `<tr><td>${e(r.label)}</td><td class="num">${e(shortSpend(r.spend!.amount, r.spend!.currency))}</td></tr>`);
      for (const id of Object.keys(s.notInDiagram)) spendRows.push(`<tr><td>${e(id)} <span class="muted">(not a shape)</span></td><td class="num">${e(shortSpend(s.notInDiagram[id], s.currency))}</td></tr>`);
      spendRows.push(`<tr><td><strong>Total with these tags</strong></td><td class="num"><strong>${e(shortSpend(s.total, s.currency))}</strong></td></tr>`);
      out.push(table(['Resource', `${s.start} to today`], spendRows), `<p class="muted">Read from Cost Explorer ${e(age(s.ageSeconds))}.</p>`);
    }
    out.push('</section>');
  }

  if (snapshot.notes.length > 0) out.push('<section id="notes">', '<h2>Notes</h2>', `<ul>${snapshot.notes.map((n) => `<li>${e(n)}</li>`).join('')}</ul>`, '</section>');

  const oldest = snapshot.resources.reduce((max, r) => Math.max(max, r.ageSeconds), 0);
  const refresh = options.refreshSeconds !== undefined && Number.isFinite(options.refreshSeconds) && options.refreshSeconds >= 1 ? Math.round(options.refreshSeconds) : undefined;
  return [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8" />',
    `<meta http-equiv="Content-Security-Policy" content="${LIVE_CSP}" />`,
    '<meta name="viewport" content="width=device-width, initial-scale=1" />',
    '<meta name="referrer" content="no-referrer" />',
    ...(refresh !== undefined ? [`<meta http-equiv="refresh" content="${refresh}" />`] : []),
    `<title>${e(title)}</title>`,
    `<style>\n${STYLE}\n</style>`,
    '</head>',
    '<body>',
    `<h1>${e(title)}</h1>`,
    `<p class="muted">Read at ${e(snapshot.now)} for the last ${snapshot.minutes} minutes. The oldest number is ${e(age(oldest))}. Read with your own AWS CLI; nothing was sent anywhere else.</p>`,
    ...out,
    '</body>',
    '</html>',
    '',
  ].join('\n');
}
