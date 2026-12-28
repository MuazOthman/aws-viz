import { Document, isAlias, isMap, isScalar, isSeq, parseDocument, stringify } from 'yaml';
import type { Node, Pair } from 'yaml';
import { isPlainObject } from '../util.js';

export type YamlDoc = Document.Parsed;

export interface ReadResult {
  doc: YamlDoc;
  value: unknown;
  errors: string[];
}

function fnName(tag: string): string {
  const name = tag.slice(1);
  return name === 'Ref' || name === 'Condition' ? name : `Fn::${name}`;
}

/** Converts a parsed YAML node to plain data, turning short tags such as `!Ref` into `{ Ref: ... }`. */
export function nodeToJs(node: unknown, doc: YamlDoc, depth = 0): unknown {
  if (node === null || node === undefined || depth > 200) return null;
  if (isAlias(node)) return nodeToJs(node.resolve(doc), doc, depth + 1);
  let value: unknown;
  const n = node as Node;
  if (isScalar(n)) value = n.value;
  else if (isMap(n)) {
    const out: Record<string, unknown> = {};
    for (const pair of n.items) out[keyText(pair)] = nodeToJs(pair.value, doc, depth + 1);
    value = out;
  } else if (isSeq(n)) value = n.items.map((x) => nodeToJs(x, doc, depth + 1));
  else return null;
  const tag = (n as { tag?: string }).tag;
  if (typeof tag === 'string' && /^![A-Za-z]/.test(tag)) {
    const name = fnName(tag);
    if (name === 'Fn::GetAtt' && typeof value === 'string') {
      const dot = value.indexOf('.');
      value = dot > 0 ? [value.slice(0, dot), value.slice(dot + 1)] : [value];
    }
    return { [name]: value };
  }
  return value;
}

export function keyText(pair: Pair): string {
  const k = pair.key;
  return isScalar(k) ? String(k.value) : String(k);
}

/** Reads a template. Never throws; syntax problems are returned as messages with line numbers. */
export function readYaml(text: string): ReadResult {
  const doc = parseDocument(text, { uniqueKeys: false, logLevel: 'silent' });
  const errors = doc.errors.map((e) => `line ${e.linePos?.[0].line ?? '?'}: ${e.message.split('\n')[0]}`);
  let value: unknown = null;
  try {
    value = nodeToJs(doc.contents, doc);
  } catch (e) {
    errors.push((e as Error).message);
  }
  return { doc, value, errors };
}

function scalarText(v: unknown): string {
  if (typeof v === 'string') {
    if (/[\n\r]/.test(v)) return JSON.stringify(v);
    return stringify(v, { lineWidth: 0, version: '1.1' }).replace(/\n$/, '');
  }
  if (v === null || v === undefined) return 'null';
  return String(v);
}

function keyOut(k: string): string {
  return /[\n\r]/.test(k) ? JSON.stringify(k) : stringify(k, { lineWidth: 0, version: '1.1' }).replace(/\n$/, '');
}

function shortTag(v: unknown): { tag: string; value: unknown } | undefined {
  if (!isPlainObject(v)) return undefined;
  const keys = Object.keys(v);
  if (keys.length !== 1) return undefined;
  const k = keys[0];
  const inner = v[k];
  if (k === 'Ref' && typeof inner === 'string') return { tag: '!Ref', value: inner };
  if (k === 'Condition' && typeof inner === 'string') return { tag: '!Condition', value: inner };
  if (!k.startsWith('Fn::')) return undefined;
  const name = k.slice(4);
  if (!/^[A-Za-z0-9]+$/.test(name)) return undefined;
  if (name === 'GetAtt' && Array.isArray(inner) && inner.length === 2 && inner.every((x) => typeof x === 'string')) {
    return { tag: '!GetAtt', value: inner.join('.') };
  }
  return { tag: `!${name}`, value: inner };
}

/**
 * Writes a value as YAML lines, with CloudFormation short tags. The first element is what follows
 * `key:` on the same line ('' when the value starts on the next line); the rest are the lines below,
 * without indentation.
 */
export function emitLines(v: unknown): { inline: string; below: string[] } {
  const tagged = shortTag(v);
  // Two short tags can't follow each other (`!ImportValue !Sub x`), so the outer one is written in full.
  if (tagged && !shortTag(tagged.value)) {
    const inner = emitLines(tagged.value);
    return { inline: inner.inline === '' ? tagged.tag : `${tagged.tag} ${inner.inline}`, below: inner.below };
  }
  if (Array.isArray(v)) {
    if (v.length === 0) return { inline: '[]', below: [] };
    const below: string[] = [];
    for (const item of v) {
      const e = emitLines(item);
      if (e.inline !== '') {
        below.push(`- ${e.inline}`);
        for (const line of e.below) below.push(`  ${line}`);
      } else {
        e.below.forEach((line, i) => below.push(i === 0 ? `- ${line}` : `  ${line}`));
      }
    }
    return { inline: '', below };
  }
  if (isPlainObject(v)) {
    const keys = Object.keys(v).filter((k) => v[k] !== undefined);
    if (keys.length === 0) return { inline: '{}', below: [] };
    const below: string[] = [];
    for (const k of keys) below.push(...pairLines(k, v[k]));
    return { inline: '', below };
  }
  return { inline: scalarText(v), below: [] };
}

export function pairLines(key: string, value: unknown): string[] {
  const e = emitLines(value);
  const lines = [e.inline === '' ? `${keyOut(key)}:` : `${keyOut(key)}: ${e.inline}`];
  for (const line of e.below) lines.push(`  ${line}`);
  return lines;
}

/** A value on one line, for use inside `{ ... }` or `[ ... ]`. */
export function emitFlow(v: unknown): string {
  const plain = (text: string) => (/^[A-Za-z0-9_$.][\w$./:-]*$/.test(text) && !text.endsWith(':') ? text : undefined);
  const scalar = (x: unknown) => (typeof x === 'string' ? (plain(scalarText(x)) ?? JSON.stringify(x)) : scalarText(x));
  const tagged = shortTag(v);
  if (tagged && !shortTag(tagged.value)) return `${tagged.tag} ${emitFlow(tagged.value)}`;
  if (Array.isArray(v)) return `[${v.map(emitFlow).join(', ')}]`;
  if (isPlainObject(v)) {
    const keys = Object.keys(v).filter((k) => v[k] !== undefined);
    return keys.length === 0 ? '{}' : `{ ${keys.map((k) => flowPair(k, v[k])).join(', ')} }`;
  }
  return scalar(v);
}

export function flowPair(key: string, value: unknown): string {
  const k = keyOut(key);
  return `${/^[A-Za-z0-9_$.][\w$./:-]*$/.test(k) && !k.endsWith(':') ? k : JSON.stringify(key)}: ${emitFlow(value)}`;
}

/** A whole document, for a template that does not exist yet. */
export function emitYaml(value: unknown): string {
  const e = emitLines(value);
  return (e.inline !== '' ? [e.inline, ...e.below] : e.below).join('\n') + '\n';
}
