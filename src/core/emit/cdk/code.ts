/** A small printer for TypeScript values, so that generated code never depends on string pasting. */

/** TypeScript source that is printed as it is. */
export class Raw {
  constructor(readonly code: string) {}
}

export const raw = (code: string): Raw => new Raw(code);

/** A string literal that is safe whatever the text contains. */
export function tsString(text: string): string {
  let out = "'";
  for (const ch of text) {
    const code = ch.codePointAt(0)!;
    if (ch === "'") out += "\\'";
    else if (ch === '\\') out += '\\\\';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (code < 0x20 || code === 0x7f || code === 0x2028 || code === 0x2029) out += `\\u${code.toString(16).padStart(4, '0')}`;
    else out += ch;
  }
  return out + "'";
}

/** The text between the back-ticks of a template literal. */
export function tsTemplateText(text: string): string {
  let out = '';
  for (const ch of text) {
    const code = ch.codePointAt(0)!;
    if (ch === '`') out += '\\`';
    else if (ch === '\\') out += '\\\\';
    else if (ch === '$') out += '\\$';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (code < 0x20 || code === 0x7f || code === 0x2028 || code === 0x2029) out += `\\u${code.toString(16).padStart(4, '0')}`;
    else out += ch;
  }
  return out;
}

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Raw);
}

/**
 * Prints a value as TypeScript. Objects and lists go over several lines when they are long or nested.
 * `undefined` properties are left out.
 */
export function ts(value: unknown, indent = ''): string {
  if (value instanceof Raw) return value.code;
  if (typeof value === 'string') return tsString(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value === null || value === undefined) return 'undefined';
  const inner = `${indent}  `;
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    const items = value.map((v) => ts(v, inner));
    const oneLine = `[${items.join(', ')}]`;
    if (!oneLine.includes('\n') && indent.length + oneLine.length <= 110) return oneLine;
    return `[\n${items.map((i) => `${inner}${i},\n`).join('')}${indent}]`;
  }
  if (isRecord(value)) {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined);
    if (entries.length === 0) return '{}';
    const items = entries.map(([k, v]) => `${IDENTIFIER.test(k) ? k : tsString(k)}: ${ts(v, inner)}`);
    const oneLine = `{ ${items.join(', ')} }`;
    if (!oneLine.includes('\n') && indent.length + oneLine.length <= 110) return oneLine;
    return `{\n${items.map((i) => `${inner}${i},\n`).join('')}${indent}}`;
  }
  return 'undefined';
}

/** Text that is safe inside a `/* … *\/` or `//` comment. */
export function commentText(text: string): string {
  return text.replace(/\*\//g, '* /').replace(/[\r\n\u2028\u2029]+/g, ' ');
}
