/**
 * A small writer for Terraform's language (HCL), so that no text from a diagram is ever pasted into
 * a file as it is. Strings are always quoted and escaped; names are always checked.
 */

/** An HCL expression that is written as it is: a reference such as `aws_sqs_queue.orders.arn`. */
export class Expr {
  constructor(readonly code: string) {}
}

export const expr = (code: string): Expr => new Expr(code);

export type HclValue = string | number | boolean | Expr | HclValue[] | { [key: string]: HclValue | undefined };

export interface Block {
  type: string;
  labels: string[];
  body: Item[];
  /** A comment above the block. */
  comment?: string;
}

export type Item = { attr: string; value: HclValue } | { block: Block } | { comment: string };

/** An attribute, or nothing when the value is undefined. */
export function attr(name: string, value: HclValue | undefined): Item[] {
  return value === undefined ? [] : [{ attr: name, value }];
}

/** A nested block. */
export function nested(type: string, body: Item[], labels: string[] = []): Item[] {
  return [{ block: { type, labels, body } }];
}

export function block(type: string, labels: string[], body: Item[], comment?: string): Block {
  return { type, labels, body, ...(comment ? { comment } : {}) };
}

/** The text between the quotes of an HCL string: `${` and `%{` would start a template, so they are doubled. */
export function hclStringBody(text: string): string {
  let out = '';
  const chars = [...text];
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    const code = ch.codePointAt(0)!;
    if ((ch === '$' || ch === '%') && chars[i + 1] === '{') out += ch + ch;
    else if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (code < 0x20 || code === 0x7f || code === 0x2028 || code === 0x2029) out += `\\u${code.toString(16).padStart(4, '0')}`;
    else if (code > 0xffff) out += `\\U${code.toString(16).padStart(8, '0')}`;
    else out += ch;
  }
  return out;
}

export function hclString(text: string): string {
  return `"${hclStringBody(text)}"`;
}

/** A template: literal text and expressions, as `"${a.b}/index/*"`. */
export function template(parts: Array<string | Expr>): Expr | string {
  if (parts.every((p) => typeof p === 'string')) return parts.join('');
  if (parts.length === 1 && parts[0] instanceof Expr) return parts[0];
  return new Expr(`"${parts.map((p) => (typeof p === 'string' ? hclStringBody(p) : `\${${p.code}}`)).join('')}"`);
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** A name for a resource, variable or output: letters, digits and underscores, not starting with a digit. */
export function hclName(text: string): string {
  let name = text.replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').toLowerCase();
  if (name === '' || /^[0-9]/.test(name)) name = `r_${name}`;
  return name;
}

function isMap(v: HclValue): v is { [key: string]: HclValue | undefined } {
  return typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Expr);
}

/** Writes a value. Lists and maps with content go over several lines, as `terraform fmt` leaves them. */
export function hclValue(value: HclValue, indent = ''): string {
  if (value instanceof Expr) return value.code.split('\n').join(`\n${indent}`);
  if (typeof value === 'string') return hclString(value);
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '0';
  if (typeof value === 'boolean') return String(value);
  const inner = `${indent}  `;
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    const items = value.map((v) => hclValue(v, inner));
    const oneLine = `[${items.join(', ')}]`;
    if (!oneLine.includes('\n') && oneLine.length <= 100 && value.every((v) => !isMap(v))) return oneLine;
    return `[\n${items.map((i) => `${inner}${i},\n`).join('')}${indent}]`;
  }
  const entries = Object.entries(value).filter((e): e is [string, HclValue] => e[1] !== undefined);
  if (entries.length === 0) return '{}';
  const keys = entries.map(([k]) => (IDENTIFIER.test(k) ? k : hclString(k)));
  return `{\n${alignedLines(keys, entries.map(([, v]) => hclValue(v, inner)), inner)}${indent}}`;
}

/** `name = value` lines, with the equals signs of neighbouring one-line values in a column, as `terraform fmt` does. */
function alignedLines(names: string[], values: string[], indent: string): string {
  let out = '';
  let i = 0;
  while (i < names.length) {
    // A value that spans lines stands alone; the one-line values between two of them form a group.
    if (values[i].includes('\n')) {
      out += `${indent}${names[i]} = ${values[i]}\n`;
      i++;
      continue;
    }
    let end = i;
    while (end < names.length && !values[end].includes('\n')) end++;
    const width = Math.max(...names.slice(i, end).map((n) => n.length));
    for (let k = i; k < end; k++) out += `${indent}${names[k].padEnd(width)} = ${values[k]}\n`;
    i = end;
  }
  return out;
}

/** A call such as `jsonencode({...})`. */
export function call(name: string, ...args: HclValue[]): Expr {
  return new Expr(`${name}(${args.map((a) => hclValue(a, '')).join(', ')})`);
}

function writeBody(items: Item[], indent: string): string {
  let out = '';
  let i = 0;
  let previous: 'attr' | 'block' | 'comment' | undefined;
  while (i < items.length) {
    const item = items[i];
    if ('attr' in item) {
      // Consecutive attributes form one aligned group.
      const names: string[] = [];
      const values: string[] = [];
      while (i < items.length && 'attr' in items[i]) {
        const a = items[i] as { attr: string; value: HclValue };
        names.push(a.attr);
        values.push(hclValue(a.value, indent));
        i++;
      }
      if (previous === 'block') out += '\n';
      out += alignedLines(names, values, indent);
      previous = 'attr';
      continue;
    }
    if ('comment' in item) {
      if (previous !== undefined && previous !== 'comment') out += '\n';
      out += `${indent}# ${commentText(item.comment)}\n`;
      previous = 'comment';
      i++;
      continue;
    }
    if (previous === 'attr' || previous === 'block') out += '\n';
    out += writeBlock(item.block, indent);
    previous = 'block';
    i++;
  }
  return out;
}

export function commentText(text: string): string {
  return text.replace(/[\r\n\u2028\u2029]+/g, ' ');
}

export function writeBlock(b: Block, indent = ''): string {
  const labels = b.labels.map((l) => ` ${hclString(l)}`).join('');
  const comment = b.comment ? b.comment.split('\n').map((l) => `${indent}# ${commentText(l)}\n`).join('') : '';
  if (b.body.length === 0) return `${comment}${indent}${b.type}${labels} {}\n`;
  return `${comment}${indent}${b.type}${labels} {\n${writeBody(b.body, `${indent}  `)}${indent}}\n`;
}

/** A whole file: a header comment and blocks separated by blank lines. */
export function writeFile(header: string[], blocks: Block[]): string {
  return [header.map((l) => (l === '' ? '#\n' : `# ${commentText(l)}\n`)).join(''), ...blocks.map((b) => writeBlock(b))].filter((x) => x !== '').join('\n');
}
