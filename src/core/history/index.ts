/** How a diagram changed over time: one entry per version, each compared with the one before. */
import { diffModels, ModelDiff } from '../diff.js';
import { kindWord } from '../format.js';
import type { Catalog } from '../kinds/registry.js';
import type { AppModel, Rect } from '../model.js';
import { changeSetFromModels, escapeXml, PageRef } from '../render/shared.js';
import { measureSvg, renderSvg, RenderOptions } from '../render/svg.js';
import { REPORT_CSP } from '../render/html.js';

export interface HistoryVersion {
  /** The commit. */
  ref: string;
  /** When it was made, as text: an ISO date is best. */
  date: string;
  author?: string;
  subject: string;
  model: AppModel;
}

export interface HistoryEntry extends HistoryVersion {
  /** What changed since the version before. For the first version: since `baseline`, or since an empty diagram. */
  diff: ModelDiff;
  /** One line: "+2 functions, −1 queue, 3 permission changes". */
  summary: string;
}

export interface HistoryOptions {
  /** The version before the first one, when the history does not start at the beginning. */
  baseline?: AppModel;
}

export function emptyModel(): AppModel {
  return { schemaVersion: 1, resources: [], connections: [], containers: [], diagnostics: [], unused: [], stats: { files: 0, pages: 0, shapes: 0, arrows: 0 } };
}

const MINUS = '\u2212';

function plural(word: string, count: number): string {
  if (count === 1) return word;
  if (/(s|x|ch|sh)$/.test(word)) return `${word}es`;
  if (/[^aeiou]y$/.test(word)) return `${word.slice(0, -1)}ies`;
  return `${word}s`;
}

/** One line that says what a comparison found. */
export function summariseDiff(diff: ModelDiff, catalog?: Catalog): string {
  const parts: string[] = [];
  const byKind = (sign: string, kinds: string[]) => {
    const counts = new Map<string, number>();
    for (const kind of kinds) counts.set(kind, (counts.get(kind) ?? 0) + 1);
    const words = [...counts.keys()].map((kind) => ({ word: kindWord(kind, catalog), count: counts.get(kind)! }));
    for (const { word, count } of words.sort((a, b) => (a.word < b.word ? -1 : a.word > b.word ? 1 : 0))) parts.push(`${sign}${count} ${plural(word, count)}`);
  };
  byKind('+', diff.added.map((r) => r.kind));
  byKind(MINUS, diff.removed.map((r) => r.kind));
  const replaced = diff.replaced.length + diff.boxesReplaced.length;
  if (replaced > 0) parts.push(`${replaced} replaced`);
  if (diff.relabelled.length > 0) parts.push(`${diff.relabelled.length} renamed`);
  const settings = diff.changed.reduce((n, c) => n + c.settings.length, 0);
  if (settings > 0) parts.push(`${settings} ${plural('setting change', settings)}`);
  if (diff.connectionsAdded.length > 0) parts.push(`+${diff.connectionsAdded.length} ${plural('arrow', diff.connectionsAdded.length)}`);
  if (diff.connectionsRemoved.length > 0) parts.push(`${MINUS}${diff.connectionsRemoved.length} ${plural('arrow', diff.connectionsRemoved.length)}`);
  const boxes = diff.containers.length + diff.moved.length;
  if (boxes > 0) parts.push(`${boxes} ${plural('box change', boxes)}`);
  const permissions = diff.permissions.added.length + diff.permissions.removed.length;
  if (permissions > 0) parts.push(`${permissions} ${plural('permission change', permissions)}`);
  return parts.length > 0 ? parts.join(', ') : 'no change to the architecture';
}

/** Compares each version with the one before it. Versions are given oldest first, and stay in that order. */
export function buildHistory(versions: HistoryVersion[], catalog: Catalog, options: HistoryOptions = {}): HistoryEntry[] {
  let previous = options.baseline ?? emptyModel();
  return versions.map((v) => {
    const diff = diffModels(previous, v.model);
    previous = v.model;
    return { ...v, diff, summary: summariseDiff(diff, catalog) };
  });
}

/** Removes characters that would move the cursor or change colours when the text is printed. */
function printable(text: string): string {
  return text.replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029]/g, ' ').trim();
}

const shortRef = (ref: string) => (/^[0-9a-f]{12,}$/i.test(ref) ? ref.slice(0, 8) : ref);

/** The history as text, oldest first: one line for the commit and one for what changed. */
export function formatHistory(entries: HistoryEntry[]): string {
  if (entries.length === 0) return 'No versions.\n';
  const lines: string[] = [];
  for (const e of entries) {
    lines.push(`${printable(shortRef(e.ref))}  ${printable(e.date)}${e.author ? `  ${printable(e.author)}` : ''}  ${printable(e.subject)}`);
    lines.push(`    ${e.summary}`);
  }
  return lines.join('\n') + '\n';
}

export interface HistoryHtmlOptions {
  title?: string;
  catalog?: Catalog;
  /** The page to draw, as in `RenderOptions`. */
  file?: string;
  pageId?: string;
  pageOrder?: PageRef[];
  baseline?: AppModel;
  /** Shown under the title: versions that were left out, and why. */
  notes?: string[];
}

// Written without "<" and "&", so the page is also well-formed XML.
const STYLE = [
  ':root{color-scheme:light dark;--bg:#ffffff;--ink:#1f2328;--muted:#59636e;--line:#d1d9e0;--soft:#f6f8fa}',
  '@media (prefers-color-scheme:dark){:root{--bg:#0d1117;--ink:#f0f6fc;--muted:#9198a1;--line:#3d444d;--soft:#151b23}}',
  "body{margin:0 auto;padding:24px;max-width:1100px;background:var(--bg);color:var(--ink);font:14px/1.5 system-ui,-apple-system,'Segoe UI',Helvetica,Arial,sans-serif}",
  'h1{font-size:22px;margin:0 0 4px}h2{font-size:16px;margin:0 0 2px}p{margin:4px 0}.muted{color:var(--muted)}',
  'code{font:12px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}',
  '.step{margin:24px 0;padding-top:16px;border-top:1px solid var(--line)}.summary{font-weight:600}',
  '.pane{margin-top:8px;border:1px solid var(--line);border-radius:6px;overflow:hidden;background:var(--bg)}.pane svg{display:block;width:100%;height:auto}',
  '.control{display:none}ul.notes{color:var(--muted);padding-left:20px}',
  '.js .control{display:flex;gap:10px;align-items:center;margin:16px 0;position:sticky;top:0;padding:8px 0;background:var(--bg);z-index:1}',
  '.js .control input{flex:1}.js .control button{font:inherit;padding:4px 12px;border:1px solid var(--line);border-radius:6px;background:var(--soft);color:var(--ink);cursor:pointer}',
  '.js .control button:disabled{opacity:.4;cursor:default}.js .step{display:none;border-top:0;margin-top:0;padding-top:0}.js .step.current{display:block}',
].join('\n');

const SCRIPT = [
  '(function(){',
  "var steps=document.querySelectorAll('.step');",
  'if(steps.length===0)return;',
  "document.documentElement.className='js';",
  "var range=document.getElementById('at'),prev=document.getElementById('prev'),next=document.getElementById('next'),where=document.getElementById('where');",
  'var show=function(i){',
  'i=Math.max(0,Math.min(steps.length-1,i));',
  "Array.prototype.forEach.call(steps,function(s,n){s.className=n===i?'step current':'step';});",
  'range.value=String(i);prev.disabled=i===0;next.disabled=i===steps.length-1;',
  "where.textContent=(i+1)+' of '+steps.length;",
  '};',
  "range.addEventListener('input',function(){show(Number(range.value));});",
  "prev.addEventListener('click',function(){show(Number(range.value)-1);});",
  "next.addEventListener('click',function(){show(Number(range.value)+1);});",
  "document.addEventListener('keydown',function(e){if(e.target===range)return;if(e.key==='ArrowLeft')show(Number(range.value)-1);if(e.key==='ArrowRight')show(Number(range.value)+1);});",
  'show(steps.length-1);',
  '})();',
].join('\n');

function union(a: Rect, b: Rect): Rect {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, width: Math.max(a.x + a.width, b.x + b.width) - x, height: Math.max(a.y + a.height, b.y + b.height) - y };
}

/**
 * The history as one HTML file with a timeline to step through. Each step shows the diagram of that version
 * with what changed marked on it. The file makes no request of any kind: a Content-Security-Policy forbids
 * the network, and every piece of text from Git and from the diagrams is escaped.
 */
export function renderHistoryHtml(entries: HistoryEntry[], options: HistoryHtmlOptions = {}): string {
  const e = escapeXml;
  const title = options.title !== undefined && options.title.trim() !== '' ? options.title : 'Architecture history';
  const where: RenderOptions = {
    ...(options.file !== undefined ? { file: options.file } : {}),
    ...(options.pageId !== undefined ? { pageId: options.pageId } : {}),
    ...(options.pageOrder ? { pageOrder: options.pageOrder } : {}),
    ...(options.catalog ? { catalog: options.catalog } : {}),
  };
  // Every step is drawn in the same frame, so shapes that stay put do not jump between steps.
  const steps: Array<{ entry: HistoryEntry; render: RenderOptions }> = [];
  let previous = options.baseline ?? emptyModel();
  let frame: Rect | undefined;
  for (const entry of entries) {
    const render: RenderOptions = { ...where, changeSet: changeSetFromModels(previous, entry.model, options.catalog), before: previous };
    const box = measureSvg(entry.model, render);
    frame = frame ? union(frame, box) : box;
    steps.push({ entry, render });
    previous = entry.model;
  }
  const body: string[] = [];
  if (options.notes && options.notes.length > 0) body.push(`<ul class="notes">${options.notes.map((n) => `<li>${e(n)}</li>`).join('')}</ul>`);
  if (entries.length === 0) body.push('<p class="muted">No versions.</p>');
  else {
    body.push(
      '<div class="control">',
      '<button id="prev" type="button">Previous</button>',
      `<input id="at" type="range" min="0" max="${entries.length - 1}" step="1" value="${entries.length - 1}" aria-label="Which version to show" />`,
      '<button id="next" type="button">Next</button>',
      '<span id="where" class="muted"></span>',
      '</div>',
    );
  }
  steps.forEach(({ entry, render }, i) => {
    body.push(
      `<section class="step" id="step-${i + 1}">`,
      `<h2>${e(entry.subject)}</h2>`,
      `<p class="muted"><code>${e(shortRef(entry.ref))}</code> · ${e(entry.date)}${entry.author ? ` · ${e(entry.author)}` : ''}</p>`,
      `<p class="summary">${e(entry.summary)}</p>`,
      `<div class="pane">\n${renderSvg(entry.model, { ...render, ...(frame ? { viewBox: frame } : {}) })}</div>`,
      '</section>',
    );
  });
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
    `<p class="muted">${entries.length} version${entries.length === 1 ? '' : 's'}, oldest first</p>`,
    ...body,
    `<script>\n${SCRIPT}\n</script>`,
    '</body>',
    '</html>',
    '',
  ].join('\n');
}
