/**
 * Escaping for text that comes from a diagram (labels, names, messages) and ends up in a pull request
 * comment. Such text is untrusted: a pull request from a fork can put anything in it.
 */

/** Zero-width space: put after `@` and `#`, so GitHub never reads a mention or an issue reference. */
export const ZWSP = '\u200b';
const ZWSP_ENTITY = '&#8203;';

/** GitHub refuses a comment longer than this many characters. */
export const GITHUB_COMMENT_LIMIT = 65536;

/** Length of the text in UTF-8 bytes: never less than its length in characters, so a safe measure for the limit. */
export function utf8Length(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length && text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

// Control characters, line and paragraph separators, characters that change the direction of text
// (they can make text read differently from what it is), invisible characters, and lone surrogates.
// eslint-disable-next-line no-control-regex
const INVISIBLE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/** Removes what a reader cannot see. Line breaks and tabs stay. */
export function stripInvisible(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(INVISIBLE, '');
}

function clipChars(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length > max ? chars.slice(0, Math.max(1, max - 1)).join('') + '…' : text;
}

/**
 * Untrusted text as one line of inert Markdown, safe in running text and in a table cell.
 *
 * Every ASCII character that Markdown or HTML gives a meaning is written as a numeric character
 * reference, which CommonMark never reads as structure: no HTML, comments, tables, code, links, images,
 * emphasis or headings can come out of it. GitHub also links text after Markdown is done (`@name`,
 * `#123`, `GH-123`, addresses), so those are broken up with a zero-width space as well.
 */
export function escapeInline(text: string, max = 200): string {
  const line = clipChars(stripInvisible(text).replace(/\s+/g, ' ').trim(), max);
  let out = '';
  for (const ch of line) {
    const code = ch.codePointAt(0) ?? 0;
    if (code === 0x20 || (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || code > 0x7f) out += ch;
    else if (ch === '@' || ch === '#') out += `&#${code};${ZWSP_ENTITY}`;
    else out += `&#${code};`;
  }
  return (
    out
      // "http&#58;" stays unlinked by Markdown; the space also stops anything that looks for addresses later.
      .replace(/&#58;(?=&#47;&#47;)/g, `&#58;${ZWSP_ENTITY}`)
      .replace(/\b(www)(?=&#46;)/gi, `$1${ZWSP_ENTITY}`)
      .replace(/\b(GH)(?=&#45;\d)/gi, `$1${ZWSP_ENTITY}`)
  );
}

/**
 * Extra care for Markdown that another part of aws-viz already escaped (`permissionDiffMarkdown`,
 * `costMarkdown`): makes sure `@` and `#` that came from labels cannot become mentions or references,
 * that no HTML comment, code fence or (unless `html` is set) HTML tag is left, and that nothing invisible is.
 */
export function hardenMarkdown(markdown: string, options: { html?: boolean } = {}): string {
  const text = (options.html ? stripInvisible(markdown) : stripInvisible(markdown).replace(/:/g, '&#58;'))
    // Backslash escapes become character references, which nothing later can undo.
    .replace(/\\([\\`|*_~[\](){}#!<>&@])/g, (_m, ch: string) => `&#${ch.charCodeAt(0)};`)
    .replace(/&#64;(?!&#8203;)/g, `&#64;${ZWSP_ENTITY}`)
    .replace(/@/g, `&#64;${ZWSP_ENTITY}`)
    .replace(/&#35;(?!&#8203;)/g, `&#35;${ZWSP_ENTITY}`)
    .replace(/&#58;(?=\/\/|&#47;&#47;)/g, `&#58;${ZWSP_ENTITY}`)
    .replace(/\b(www)(?=\.|&#46;)/gi, `$1${ZWSP_ENTITY}`)
    .replace(/\b(GH)(?=(-|&#45;)\d)/gi, `$1${ZWSP_ENTITY}`)
    .replace(/`{3,}|~{3,}/g, (run) => Array.from(run, (c) => `&#${c.charCodeAt(0)};`).join(''))
    .replace(/<!--|-->/g, (m) => m.replace('<', '&lt;').replace('>', '&gt;'));
  // `html: true` is for text that has `<details>` of its own (the cost table).
  return options.html ? text : text.replace(/<(?=[A-Za-z/!?])/g, '&lt;');
}

/**
 * Untrusted text as a fenced code block. Inside a fence nothing is Markdown or HTML and nothing is
 * linked; the only way out is a line of backticks at least as long as the fence, so the fence is made
 * longer than any run of backticks in the text.
 */
export function codeFence(lines: string[], language = 'text'): { open: string; lines: string[]; close: string } {
  const clean = lines.map((l) => stripInvisible(l).replace(/\n/g, ' '));
  let longest = 0;
  for (const l of clean) for (const run of l.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return { open: `${fence}${language}`, lines: clean, close: fence };
}

/** An address that may be linked: https, a plain host and a plain path. Anything else is left out. */
export function safeUrl(url: string | undefined): string | undefined {
  if (url === undefined || url.length > 300) return undefined;
  return /^https:\/\/[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?(?::\d{1,5})?(?:\/[A-Za-z0-9._~/-]*)?$/.test(url) ? url : undefined;
}
