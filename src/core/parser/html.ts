import { decodeHTML } from 'entities';

// Matches, in order: a comment, a script/style element, a tag, a run of text, a stray "<".
// Unterminated constructs run to the end of the input, so matching never backtracks over it.
const TOKENS =
  /<!--[\s\S]*?(?:-->|$)|<(script|style)\b[\s\S]*?(?:<\/\1\s*>|$)|<\/?([a-z][^\s/>]*)(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^'">])*(?:>|$)|[^<]+|</gi;

// Number of line breaks that separate a block element from its surroundings.
const BLOCK_BREAKS: Record<string, number> = {
  p: 2,
  pre: 2,
  h1: 2,
  h2: 2,
  h3: 2,
  h4: 2,
  h5: 2,
  h6: 2,
  hr: 2,
  ul: 2,
  ol: 2,
  div: 1,
  li: 1,
  table: 1,
  tr: 1,
};

/** Converts the HTML that draw.io stores in labels to plain text, with line breaks where the label has them. */
export function extractInnerText(html?: string): string {
  let text = '';
  let breaks = 0;
  let hasPendingSpace = false;
  let preDepth = 0;

  const append = (part: string) => {
    if (text !== '') text += breaks > 0 ? '\n'.repeat(breaks) : hasPendingSpace ? ' ' : '';
    text += part;
    breaks = 0;
    hasPendingSpace = false;
  };

  for (const [token, rawElement, tagName] of (html ?? '').matchAll(TOKENS)) {
    if (rawElement || token.startsWith('<!--')) continue;

    if (tagName) {
      const tag = tagName.toLowerCase();
      if (tag === 'pre') preDepth = Math.max(0, preDepth + (token.startsWith('</') ? -1 : 1));
      if (tag === 'br') breaks++;
      else breaks = Math.max(breaks, BLOCK_BREAKS[tag] ?? 0);
      continue;
    }

    if (preDepth > 0) {
      append(decodeHTML(token));
      continue;
    }

    // Collapse ordinary whitespace as a browser would, but keep non-breaking spaces.
    for (const part of decodeHTML(token).split(/([ \t\r\n\f]+)/)) {
      if (part === '') continue;
      if (/^[ \t\r\n\f]/.test(part)) {
        hasPendingSpace = true;
        continue;
      }
      append(part);
    }
  }
  return text;
}
