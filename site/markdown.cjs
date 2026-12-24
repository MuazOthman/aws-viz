/**
 * A small Markdown to HTML converter for the documentation site.
 *
 * It covers what the docs use: headings (with anchors), paragraphs, lists, tables, fenced and indented
 * code, inline code, links, emphasis, strikethrough, blockquotes, images and rules.
 *
 * It never passes HTML through: every character of the input that is special in HTML is escaped, so a
 * document cannot add markup or script to the page. HTML comments are left out. The one exception is an
 * empty named anchor, `<a id="name"></a>`, which the generated reference pages use as link targets. Link targets are limited to http, https, mailto
 * and relative addresses. Not a full CommonMark implementation.
 *
 * CommonJS, so that both site/build.mjs and the jest tests can load it.
 */
'use strict';

const escapeHtml = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const SAFE_SCHEMES = new Set(['http', 'https', 'mailto']);

/** The address if a link may point to it, or undefined. Relative addresses and fragments are allowed. */
function safeUrl(url) {
  // Browsers ignore control characters and spaces inside a scheme, so they are removed before looking at it.
  // eslint-disable-next-line no-control-regex
  const clean = String(url).replace(/[\u0000-\u0020\u007f-\u009f\u200b\u2028\u2029\ufeff]/g, '');
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(clean);
  if (scheme && !SAFE_SCHEMES.has(scheme[1].toLowerCase())) return undefined;
  if (clean.startsWith('//')) return undefined;
  return clean;
}

/** GitHub-style heading IDs: lower case, punctuation removed, spaces to hyphens. */
function slugify(text) {
  const slug = text
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-');
  return slug === '' ? 'section' : slug;
}

function uniqueId(slug, used) {
  let id = slug;
  for (let n = 1; used.has(id); n++) id = `${slug}-${n}`;
  used.add(id);
  return id;
}

// ---------------------------------------------------------------------------------------------
// Inline

const PUNCTUATION = /[!-/:-@[-`{-~]/;

/** Index of the `]` that closes the `[` at `open`, or -1. Skips code spans and escapes. */
function closingBracket(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') i++;
    else if (c === '`') {
      const run = /^`+/.exec(text.slice(i))[0];
      const end = text.indexOf(run, i + run.length);
      i = end === -1 ? i + run.length - 1 : end + run.length - 1;
    } else if (c === '[') depth++;
    else if (c === ']' && --depth === 0) return i;
  }
  return -1;
}

/** Reads `(target "title")` at `start`. Returns the target, the title and the index after `)`. */
function linkTarget(text, start) {
  if (text[start] !== '(') return undefined;
  let i = start + 1;
  while (text[i] === ' ' || text[i] === '\n') i++;
  let target = '';
  if (text[i] === '<') {
    const end = text.indexOf('>', i);
    if (end === -1) return undefined;
    target = text.slice(i + 1, end);
    i = end + 1;
  } else {
    let depth = 0;
    for (; i < text.length; i++) {
      const c = text[i];
      if (c === '\\' && i + 1 < text.length) {
        target += text[++i];
        continue;
      }
      if (c === ' ' || c === '\n') break;
      if (c === '(') depth++;
      if (c === ')') {
        if (depth === 0) break;
        depth--;
      }
      target += c;
    }
  }
  while (text[i] === ' ' || text[i] === '\n') i++;
  let title;
  if (text[i] === '"' || text[i] === "'") {
    const quote = text[i];
    title = '';
    for (i++; i < text.length && text[i] !== quote; i++) {
      if (text[i] === '\\' && i + 1 < text.length && PUNCTUATION.test(text[i + 1])) i++;
      title += text[i];
    }
    if (text[i] !== quote) return undefined;
    i++;
    while (text[i] === ' ' || text[i] === '\n') i++;
  }
  if (text[i] !== ')') return undefined;
  return { target, title, end: i + 1 };
}

/** Text with the Markdown removed, for heading IDs, titles and alt text. */
function plainText(text, ctx) {
  return inline(text, { ...ctx, plain: true });
}

/**
 * Converts inline Markdown to HTML. With `ctx.plain` it returns plain text (not escaped) instead.
 */
function inline(text, ctx) {
  let out = '';
  const plain = ctx.plain === true;
  const put = (raw) => {
    out += plain ? raw : escapeHtml(raw);
  };
  const wrap = (tag, inner) => {
    out += plain ? inner : `<${tag}>${inner}</${tag}>`;
  };
  const isSpace = (c) => c === undefined || /\s/.test(c);
  const isWord = (c) => c !== undefined && /[\p{L}\p{N}]/u.test(c);

  for (let i = 0; i < text.length; ) {
    const c = text[i];
    const rest = text.slice(i);

    if (c === '\\') {
      if (text[i + 1] === '\n') {
        out += plain ? ' ' : '<br>\n';
        i += 2;
      } else if (text[i + 1] !== undefined && PUNCTUATION.test(text[i + 1])) {
        put(text[i + 1]);
        i += 2;
      } else {
        put(c);
        i++;
      }
      continue;
    }

    if (c === '`') {
      const run = /^`+/.exec(rest)[0];
      let end = text.indexOf(run, i + run.length);
      // The closing run must be exactly as long as the opening one.
      while (end !== -1 && (text[end + run.length] === '`' || text[end - 1] === '`')) {
        const next = /^`+/.exec(text.slice(end))[0].length;
        end = text.indexOf(run, end + next);
      }
      if (end === -1) {
        put(run);
        i += run.length;
        continue;
      }
      let code = text.slice(i + run.length, end).replace(/\n/g, ' ');
      if (code.length > 2 && code.startsWith(' ') && code.endsWith(' ') && code.trim() !== '') code = code.slice(1, -1);
      out += plain ? code : `<code>${escapeHtml(code)}</code>`;
      i = end + run.length;
      continue;
    }

    const image = c === '!' && text[i + 1] === '[';
    if ((c === '[' && !ctx.inLink) || image) {
      const open = image ? i + 1 : i;
      const close = closingBracket(text, open);
      if (close !== -1) {
        const label = text.slice(open + 1, close);
        let link = linkTarget(text, close + 1);
        if (!link) {
          // Reference style: [text][name], [text][] or [name].
          const ref = /^\[([^\]]*)\]/.exec(text.slice(close + 1));
          const name = (ref && ref[1] !== '' ? ref[1] : label).trim().replace(/\s+/g, ' ').toLowerCase();
          const definition = ctx.references ? ctx.references.get(name) : undefined;
          if (definition) link = { target: definition.target, title: definition.title, end: close + 1 + (ref ? ref[0].length : 0) };
        }
        if (link) {
          if (image) {
            const alt = plainText(label, ctx);
            const src = ctx.resolveImage ? ctx.resolveImage(link.target) : safeUrl(link.target);
            if (plain) out += alt;
            else if (src !== undefined && safeUrl(src) !== undefined) out += `<img src="${escapeHtml(src)}" alt="${escapeHtml(alt)}"${link.title ? ` title="${escapeHtml(link.title)}"` : ''}>`;
            else {
              // An image this site may not load (another site, or a scheme that is not allowed): show a link, or just its text.
              const href = safeUrl(link.target);
              out += href !== undefined && /^https?:/i.test(href) ? `<a href="${escapeHtml(href)}" rel="noreferrer">${escapeHtml(alt || href)}</a>` : escapeHtml(alt);
            }
          } else {
            const inner = inline(label, { ...ctx, inLink: true });
            const resolved = ctx.resolveLink ? ctx.resolveLink(link.target) : link.target;
            const href = resolved === undefined ? undefined : safeUrl(resolved);
            if (plain || href === undefined) out += inner;
            else out += `<a href="${escapeHtml(href)}"${/^https?:/i.test(href) ? ' rel="noreferrer"' : ''}${link.title ? ` title="${escapeHtml(link.title)}"` : ''}>${inner}</a>`;
          }
          i = link.end;
          continue;
        }
      }
      put(c);
      i++;
      continue;
    }

    if (c === '<' && rest.startsWith('<!--') && rest.indexOf('-->') !== -1) {
      i += rest.indexOf('-->') + 3;
      continue;
    }

    // The one piece of HTML that is understood: an empty anchor, `<a id="name"></a>`, which gives a place a
    // name that links can point to. It is written again from the name alone, never copied.
    if (c === '<') {
      const named = /^<a (?:id|name)="([A-Za-z][A-Za-z0-9_.:-]*)"><\/a>/.exec(rest);
      if (named) {
        if (!plain && ctx.ids && !ctx.ids.has(named[1])) {
          ctx.ids.add(named[1]);
          out += `<a id="${escapeHtml(named[1])}"></a>`;
        }
        i += named[0].length;
        continue;
      }
    }

    if (c === '<' && !ctx.inLink) {
      const auto = /^<((?:https?:\/\/|mailto:)[^\s<>]+)>/i.exec(rest);
      if (auto && safeUrl(auto[1]) !== undefined) {
        out += plain ? auto[1] : `<a href="${escapeHtml(safeUrl(auto[1]))}" rel="noreferrer">${escapeHtml(auto[1].replace(/^mailto:/i, ''))}</a>`;
        i += auto[0].length;
        continue;
      }
    }

    if ((c === 'h' || c === 'H') && !ctx.inLink && !isWord(text[i - 1])) {
      const bare = /^https?:\/\/[^\s<>]+/i.exec(rest);
      if (bare) {
        let url = bare[0].replace(/[.,;:!?'"*_~]+$/, '');
        while (url.endsWith(')') && url.split('(').length < url.split(')').length) url = url.slice(0, -1);
        out += plain ? url : `<a href="${escapeHtml(url)}" rel="noreferrer">${escapeHtml(url)}</a>`;
        i += url.length;
        continue;
      }
    }

    if (c === '*' || c === '_' || c === '~') {
      const run = new RegExp(`^\\${c}+`).exec(rest)[0];
      const length = c === '~' ? (run.length >= 2 ? 2 : 0) : Math.min(run.length, 2);
      const before = text[i - 1];
      const after = text[i + length];
      // An opening run is followed by text; `_` and `~` also do not open inside a word (snake_case stays as it is).
      const canOpen = length > 0 && !isSpace(after) && (c === '*' || !isWord(before));
      if (canOpen) {
        const marker = c.repeat(length);
        let end = -1;
        for (let j = i + length; j < text.length; j++) {
          if (text[j] === '\\') {
            j++;
            continue;
          }
          if (text[j] === '`') {
            const ticks = /^`+/.exec(text.slice(j))[0];
            const close = text.indexOf(ticks, j + ticks.length);
            if (close !== -1) j = close + ticks.length - 1;
            continue;
          }
          if (!text.startsWith(marker, j) || isSpace(text[j - 1])) continue;
          // `**a*b**`: a single marker inside a double one is not the end.
          if (length === 1 && (text[j + 1] === c || text[j - 1] === c)) {
            while (text[j + 1] === c) j++;
            continue;
          }
          if (c !== '*' && isWord(text[j + length])) continue;
          end = j;
          break;
        }
        if (end > i + length) {
          wrap(c === '~' ? 'del' : length === 2 ? 'strong' : 'em', inline(text.slice(i + length, end), ctx));
          i = end + length;
          continue;
        }
      }
      put(run.slice(0, Math.max(1, length)));
      i += Math.max(1, length);
      continue;
    }

    if (c === ' ' && /^ {2,}\n/.test(rest)) {
      out += plain ? ' ' : '<br>\n';
      i += /^ +\n/.exec(rest)[0].length;
      continue;
    }
    if (c === '\n') {
      out += plain ? ' ' : '\n';
      i++;
      continue;
    }
    put(c);
    i++;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Blocks

const FENCE = /^( {0,3})(`{3,}|~{3,})\s*([^`]*)$/;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const ITEM = /^( {0,3})([-*+]|\d{1,9}[.)])(?:( +)(.*)|$)/;
const QUOTE = /^ {0,3}>/;
const TABLE_RULE = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
const DEFINITION = /^ {0,3}\[([^\]]+)\]:\s*(?:<([^>]*)>|(\S+))(?:\s+(?:"([^"]*)"|'([^']*)'|\(([^)]*)\)))?\s*$/;

function tableCells(line) {
  let text = line.trim();
  if (text.startsWith('|')) text = text.slice(1);
  if (text.endsWith('|') && !text.endsWith('\\|')) text = text.slice(0, -1);
  const cells = [];
  let cell = '';
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\' && text[i + 1] === '|') {
      cell += '|';
      i++;
    } else if (text[i] === '|') {
      cells.push(cell.trim());
      cell = '';
    } else cell += text[i];
  }
  cells.push(cell.trim());
  return cells;
}

const startsBlock = (line) => FENCE.test(line) || HEADING.test(line) || RULE.test(line) || QUOTE.test(line) || ITEM.test(line);

function blocks(lines, ctx, tight) {
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === '') {
      i++;
      continue;
    }

    // An HTML comment is a note for whoever edits the file: it is left out.
    if (/^ {0,3}<!--/.test(line)) {
      const rest = lines.slice(i).join('\n');
      const end = rest.indexOf('-->');
      if (end !== -1) {
        const after = rest.slice(end + 3);
        const remaining = after.split('\n');
        lines = [...lines.slice(0, i), ...(remaining[0].trim() === '' ? remaining.slice(1) : remaining)];
        continue;
      }
    }

    const fence = FENCE.exec(line);
    if (fence) {
      const [, indent, marker, info] = fence;
      const body = [];
      i++;
      const close = new RegExp(`^ {0,3}${marker[0]}{${marker.length},}[ \\t]*$`);
      while (i < lines.length && !close.test(lines[i])) {
        body.push(lines[i].startsWith(indent) ? lines[i].slice(indent.length) : lines[i].trimStart());
        i++;
      }
      i++;
      const language = (info.trim().split(/\s+/)[0] || '').replace(/[^A-Za-z0-9_+#.-]/g, '');
      out.push(`<pre><code${language ? ` class="language-${language}"` : ''}>${escapeHtml(body.join('\n'))}${body.length > 0 ? '\n' : ''}</code></pre>`);
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      out.push(headingHtml(heading[1].length, heading[2] || '', ctx));
      i++;
      continue;
    }

    if (RULE.test(line)) {
      out.push('<hr>');
      i++;
      continue;
    }

    if (QUOTE.test(line)) {
      const inner = [];
      while (i < lines.length && (QUOTE.test(lines[i]) || (lines[i].trim() !== '' && inner.length > 0 && inner[inner.length - 1].trim() !== '' && !startsBlock(lines[i])))) {
        inner.push(lines[i].replace(/^ {0,3}> ?/, ''));
        i++;
      }
      out.push(`<blockquote>\n${blocks(inner, ctx, false)}\n</blockquote>`);
      continue;
    }

    const first = ITEM.exec(line);
    if (first) {
      const ordered = /\d/.test(first[2]);
      const items = [];
      let loose = false;
      while (i < lines.length) {
        const m = ITEM.exec(lines[i]);
        if (!m || /\d/.test(m[2]) !== ordered || RULE.test(lines[i])) break;
        const width = m[1].length + m[2].length + Math.min((m[3] || ' ').length, 4);
        const body = [m[4] || ''];
        i++;
        let blank = false;
        while (i < lines.length) {
          const l = lines[i];
          if (l.trim() === '') {
            blank = true;
            body.push('');
            i++;
            continue;
          }
          const indent = /^ */.exec(l)[0].length;
          if (indent >= width) {
            if (blank) loose = loose || !ITEM.test(l.slice(width));
            body.push(l.slice(width));
          } else if (!blank && !startsBlock(l)) body.push(l.trimStart());
          else break;
          blank = false;
          i++;
        }
        while (body.length > 0 && body[body.length - 1] === '') body.pop();
        // A blank line between two items of this list makes every item a paragraph.
        const next = blank && i < lines.length ? ITEM.exec(lines[i]) : null;
        if (next && /\d/.test(next[2]) === ordered && !RULE.test(lines[i])) loose = true;
        items.push(body);
      }
      const start = ordered && first[2].replace(/\D/g, '') !== '1' ? ` start="${Number(first[2].replace(/\D/g, ''))}"` : '';
      const rendered = items.map((body) => {
        const task = /^\[([ xX])\][ \t]+/.exec(body[0] || '');
        if (task) body[0] = body[0].slice(task[0].length);
        const box = task ? `<input type="checkbox" disabled${task[1] === ' ' ? '' : ' checked'}> ` : '';
        return `<li>${box}${blocks(body, ctx, !loose)}</li>`;
      });
      out.push(`<${ordered ? 'ol' : 'ul'}${start}>\n${rendered.join('\n')}\n</${ordered ? 'ol' : 'ul'}>`);
      continue;
    }

    if (line.includes('|') && i + 1 < lines.length && TABLE_RULE.test(lines[i + 1]) && lines[i + 1].includes('-')) {
      const head = tableCells(line);
      const rule = tableCells(lines[i + 1]);
      if (head.length === rule.length) {
        const align = rule.map((r) => (r.startsWith(':') && r.endsWith(':') ? 'center' : r.endsWith(':') ? 'right' : r.startsWith(':') ? 'left' : ''));
        const cell = (tag, text, n) => `<${tag}${align[n] ? ` class="align-${align[n]}"` : ''}>${inline(text, ctx)}</${tag}>`;
        const rows = [];
        i += 2;
        while (i < lines.length && lines[i].trim() !== '' && lines[i].includes('|') && !FENCE.test(lines[i])) {
          const cells = tableCells(lines[i]);
          rows.push(`<tr>${head.map((_, n) => cell('td', cells[n] || '', n)).join('')}</tr>`);
          i++;
        }
        // The wrapper lets a wide table scroll sideways; tabindex makes that reachable from the keyboard.
        out.push(`<div class="table" tabindex="0"><table>\n<thead><tr>${head.map((h, n) => cell('th', h, n)).join('')}</tr></thead>\n<tbody>\n${rows.join('\n')}\n</tbody>\n</table></div>`);
        continue;
      }
    }

    if (/^ {4}/.test(line)) {
      const body = [];
      while (i < lines.length && (/^ {4}/.test(lines[i]) || lines[i].trim() === '')) {
        body.push(lines[i].slice(4));
        i++;
      }
      while (body.length > 0 && body[body.length - 1].trim() === '') body.pop();
      out.push(`<pre><code>${escapeHtml(body.join('\n'))}\n</code></pre>`);
      continue;
    }

    // Paragraph, or a heading underlined with === or ---.
    const text = [line.trimStart()];
    i++;
    let setext = 0;
    while (i < lines.length && lines[i].trim() !== '') {
      if (/^ {0,3}=+[ \t]*$/.test(lines[i])) setext = 1;
      else if (/^ {0,3}-+[ \t]*$/.test(lines[i])) setext = 2;
      if (setext) {
        i++;
        break;
      }
      if (startsBlock(lines[i])) break;
      if (lines[i].includes('|') && i + 1 < lines.length && TABLE_RULE.test(lines[i + 1]) && lines[i + 1].includes('-')) break;
      text.push(lines[i].replace(/^ +/, ''));
      i++;
    }
    const paragraph = text.join('\n').trimEnd();
    if (setext) out.push(headingHtml(setext, paragraph.replace(/\s*\n/g, ' '), ctx));
    else if (tight) out.push(inline(paragraph, ctx));
    else out.push(`<p>${inline(paragraph, ctx)}</p>`);
  }
  return out.join('\n');
}

function headingHtml(level, text, ctx) {
  const plain = plainText(text, ctx).trim();
  const id = uniqueId(slugify(plain), ctx.ids);
  ctx.headings.push({ level, text: plain, id });
  const anchor = plain === '' ? '' : ` <a class="anchor" href="#${escapeHtml(id)}" aria-label="Link to the section ${escapeHtml(plain)}">#</a>`;
  return `<h${level} id="${escapeHtml(id)}">${inline(text, ctx)}${anchor}</h${level}>`;
}

/**
 * Converts a Markdown document.
 *
 * options.resolveLink(target): the address to link to instead, or undefined to show the text without a link.
 * options.resolveImage(target): the address to load the image from, or undefined when the page may not load it.
 *
 * Returns the HTML, the headings (level, text, id) and the title (the text of the first level-1 heading).
 */
function renderMarkdown(markdown, options = {}) {
  const source = String(markdown).replace(/^\ufeff/, '').replace(/\r\n?/g, '\n').replace(/\t/g, '    ');
  const references = new Map();
  const lines = [];
  let fence;
  for (const line of source.split('\n')) {
    const f = FENCE.exec(line);
    if (fence === undefined && f) fence = f[2];
    else if (fence !== undefined && new RegExp(`^ {0,3}${fence[0]}{${fence.length},}[ \\t]*$`).test(line)) fence = undefined;
    const definition = fence === undefined && !f ? DEFINITION.exec(line) : null;
    if (definition) {
      const name = definition[1].trim().replace(/\s+/g, ' ').toLowerCase();
      if (!references.has(name)) references.set(name, { target: definition[2] !== undefined ? definition[2] : definition[3], title: definition[4] || definition[5] || definition[6] });
      continue;
    }
    lines.push(line);
  }
  const ctx = { references, ids: new Set(options.reservedIds || []), headings: [], resolveLink: options.resolveLink, resolveImage: options.resolveImage };
  const html = blocks(lines, ctx, false);
  const top = ctx.headings.find((h) => h.level === 1);
  return { html, headings: ctx.headings, title: top ? top.text : undefined };
}

module.exports = { renderMarkdown, escapeHtml, slugify, safeUrl };
