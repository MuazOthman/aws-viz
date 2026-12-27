/**
 * Parser for arrow labels (section 5.3 of the plan):
 *
 *   label   = [ verb ] { sep option } ;
 *   verb    = "read" | "write" | "readwrite" | "publish" | "invoke" | "stream" | route | s3event ;
 *   route   = method path | "$connect" | "$disconnect" | "$default" | word ;
 *   option  = key "=" value ;
 *   sep     = newline | ";" ;
 *
 * Commas are also accepted between `key=value` pairs, as aws-viz 0.0.x did. Repeated keys add up.
 */

import { isReservedName } from './util.js';

export interface LabelProblem {
  message: string;
  /** Character position in the label, for error messages. */
  position: number;
  text: string;
}

export interface ParsedLabel {
  /** Words that are not `key=value`, in order: verbs, route keys, S3 event names. */
  words: Array<{ text: string; position: number }>;
  /** Every `key=value`, with repeated keys collected. */
  pairs: Record<string, string[]>;
  problems: LabelProblem[];
}

function unquote(s: string): string {
  const t = s.trim();
  if (t.length >= 2 && ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")))) {
    return t.slice(1, -1);
  }
  return t.replace(/"/g, '');
}

/**
 * Where the text quoted from `start` ends, or -1 if the character there opens nothing. An apostrophe only
 * quotes a whole value, so the one in `prefix=men's/` is a letter like any other.
 */
function closingQuote(label: string, start: number): number {
  if (label[start] === '"') return label.indexOf('"', start + 1);
  let before = start - 1;
  while (label[before] === ' ' || label[before] === '\t') before--;
  if (before >= 0 && !'=:,;\n\r([{'.includes(label[before])) return -1;
  for (let end = label.indexOf("'", start + 1); end >= 0; end = label.indexOf("'", end + 1)) {
    let after = end + 1;
    while (label[after] === ' ' || label[after] === '\t') after++;
    if (after >= label.length || ':,;\n\r)]}'.includes(label[after])) return end;
  }
  return -1;
}

/** Splits on separators that are outside quotes and brackets, keeping each part's position. */
function split(label: string, separators: string): Array<{ text: string; position: number }> {
  const parts: Array<{ text: string; position: number }> = [];
  let start = 0;
  let depth = 0;
  for (let i = 0; i <= label.length; i++) {
    const ch = label[i];
    if (i < label.length) {
      if (ch === '"' || ch === "'") {
        const end = closingQuote(label, i);
        if (end > 0) i = end;
        continue;
      }
      if (ch === '(' || ch === '[' || ch === '{') depth++;
      if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
      if (depth > 0 || !separators.includes(ch)) continue;
    }
    const text = label.slice(start, i);
    if (text.trim() !== '') parts.push({ text: text.trim(), position: start + (text.length - text.trimStart().length) });
    start = i + 1;
  }
  return parts;
}

export function parseLabel(label: string): ParsedLabel {
  const result: ParsedLabel = { words: [], pairs: {}, problems: [] };
  const pairs = new Map<string, Set<string>>();
  for (const statement of split(label ?? '', '\n\r;')) {
    // A comma separates key=value pairs, but is part of a plain word such as "GET /a,b".
    const pieces = statement.text.includes('=') ? split(statement.text, ',') : [statement];
    for (const piece of pieces) {
      const position = statement === piece ? piece.position : statement.position + piece.position;
      const eq = piece.text.indexOf('=');
      if (eq < 0) {
        result.words.push({ text: unquote(piece.text), position });
        continue;
      }
      const key = piece.text.slice(0, eq).trim();
      const value = unquote(piece.text.slice(eq + 1));
      if (key === '' || /\s/.test(key)) {
        result.problems.push({ message: `'${piece.text}' is not a key=value option.`, position, text: piece.text });
        continue;
      }
      if (value === '') {
        result.problems.push({ message: `Option '${key}' has no value.`, position, text: piece.text });
        continue;
      }
      if (isReservedName(key)) {
        result.problems.push({ message: `'${key}' can't be used as a name.`, position, text: piece.text });
        continue;
      }
      (pairs.get(key) ?? pairs.set(key, new Set()).get(key)!).add(value);
    }
  }
  for (const [key, values] of pairs) result.pairs[key] = [...values];
  return result;
}

const HTTP_METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS', 'ANY'];

/** `GET /items`, in any case. `ANY` matches every method. */
export function isHttpRoute(text: string): boolean {
  return parseHttpRoute(text) !== undefined;
}

export function parseHttpRoute(text: string): { method: string; path: string } | undefined {
  const m = /^\s*([A-Za-z]+)\s+(\/\S*)\s*$/.exec(text);
  if (!m) return undefined;
  const method = m[1].toUpperCase();
  if (!HTTP_METHODS.includes(method)) return undefined;
  return { method, path: m[2] };
}

/** The HTTP route of an endpoint: its name, or else the label of its arrow. */
export function routeOf(endpoint: { label: string; route?: { method: string; path: string } }): { method: string; path: string } | undefined {
  return endpoint.route ?? parseHttpRoute(endpoint.label);
}

/** `$connect`, `$disconnect`, `$default`, or a custom route key made of one word. */
export function isWebSocketRouteKey(text: string): boolean {
  return /^\$(connect|disconnect|default)$/.test(text) || /^[A-Za-z0-9_.\-/]+$/.test(text);
}

export function isS3Event(text: string): boolean {
  return /^s3:[A-Za-z]+(:[A-Za-z*]+)?$/.test(text);
}

/** Kept for code that imported it from aws-viz 0.0.x. Repeated keys now add up. */
export function parseSimpleFilters(s: string): Record<string, string[]> {
  return parseLabel(s).pairs;
}
