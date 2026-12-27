import { isMap, isScalar, isSeq } from 'yaml';
import type { Node, Pair, YAMLMap, YAMLSeq } from 'yaml';
import { clone, deepEqual, isPlainObject } from '../util.js';
import { emitLines, emitYaml, keyText, nodeToJs, pairLines, readYaml, YamlDoc } from './cfn.js';

/**
 * Edits to a YAML file that leave everything else byte-for-byte the same.
 * The parser is used only to find positions; the text between them is never rewritten.
 */
export type Edit =
  | { op: 'set'; path: string[]; value: unknown }
  | { op: 'delete'; path: string[] }
  /** Appends to the list at `path` (creating it if needed). */
  | { op: 'add'; path: string[]; value: unknown }
  /** Removes the item equal to `value` from the list at `path`. */
  | { op: 'remove'; path: string[]; value: unknown };

export class EditError extends Error {}

function getJs(root: unknown, path: string[]): unknown {
  let node = root;
  for (const p of path) {
    if (isPlainObject(node)) node = Object.prototype.hasOwnProperty.call(node, p) ? node[p] : undefined;
    else if (Array.isArray(node)) node = node[Number(p)];
    else return undefined;
  }
  return node;
}

/** What the data should be after an edit; used to check the text edit. */
export function applyEditToValue(root: unknown, edit: Edit): unknown {
  const out = isPlainObject(root) ? clone(root) : {};
  const walk = (path: string[]): Record<string, unknown> => {
    let node: Record<string, unknown> = out;
    for (const p of path) {
      if (!Object.hasOwn(node, p) || !isPlainObject(node[p])) node[p] = {};
      node = node[p] as Record<string, unknown>;
    }
    return node;
  };
  const key = edit.path[edit.path.length - 1];
  const parentPath = edit.path.slice(0, -1);
  switch (edit.op) {
    case 'set':
      if (edit.path.length === 0) return clone(edit.value);
      walk(parentPath)[key] = clone(edit.value);
      break;
    case 'delete': {
      const parent = getJs(out, parentPath);
      if (isPlainObject(parent)) delete parent[key];
      break;
    }
    case 'add': {
      const parent = walk(parentPath);
      if (!Array.isArray(parent[key])) parent[key] = [];
      (parent[key] as unknown[]).push(clone(edit.value));
      break;
    }
    case 'remove': {
      const list = getJs(out, edit.path);
      if (Array.isArray(list)) {
        const i = list.findIndex((x) => deepEqual(x, edit.value));
        if (i >= 0) list.splice(i, 1);
      }
      break;
    }
  }
  return out;
}

interface Found {
  node: Node | null;
  pair?: Pair;
  parent?: YAMLMap | YAMLSeq;
}

function find(doc: YamlDoc, path: string[]): Found | undefined {
  let node: Node | null = doc.contents as Node | null;
  let found: Found = { node };
  for (const p of path) {
    if (isMap(node)) {
      const pair = node.items.find((x) => keyText(x) === p);
      if (!pair) return undefined;
      found = { node: (pair.value as Node | null) ?? null, pair, parent: node };
      node = found.node;
    } else if (isSeq(node)) {
      const item = node.items[Number(p)] as Node | undefined;
      if (item === undefined) return undefined;
      found = { node: item, parent: node };
      node = item;
    } else return undefined;
  }
  return found;
}

const lineStart = (text: string, pos: number) => text.lastIndexOf('\n', pos - 1) + 1;
const columnOf = (text: string, pos: number) => pos - lineStart(text, pos);
function lineEnd(text: string, pos: number): number {
  // `pos` is just past a value. If the value already ended its line, stay there.
  if (pos > 0 && text[pos - 1] === '\n') return pos;
  const nl = text.indexOf('\n', pos);
  return nl < 0 ? text.length : nl + 1;
}
const indentLines = (lines: string[], col: number) => lines.map((l) => ' '.repeat(col) + l);
const isBlock = (n: unknown): n is YAMLMap | YAMLSeq => (isMap(n) || isSeq(n)) && !(n as { flow?: boolean }).flow && (n as YAMLMap).items.length > 0;

function keyEnd(text: string, pair: Pair): number {
  const key = pair.key as Node;
  const from = key.range ? key.range[1] : 0;
  const colon = text.indexOf(':', from);
  if (colon < 0) throw new EditError('key without a colon');
  return colon + 1;
}

function valueEnd(text: string, pair: Pair): number {
  const v = pair.value as Node | null;
  return v && v.range ? v.range[1] : keyEnd(text, pair);
}

function splice(text: string, from: number, to: number, insert: string): string {
  return text.slice(0, from) + insert + text.slice(to);
}

function setPairValue(text: string, pair: Pair, value: unknown): string {
  const key = pair.key as Node;
  if (!key.range) throw new EditError('key has no position');
  const col = columnOf(text, key.range[0]);
  const e = emitLines(value);
  const body = (e.inline !== '' ? ` ${e.inline}` : '') + (e.below.length > 0 ? '\n' + indentLines(e.below, col + 2).join('\n') : '');
  const end = valueEnd(text, pair);
  // A value that ended its own line (a block scalar) took the line break with it; put it back.
  const tail = end > 0 && text[end - 1] === '\n' && end > keyEnd(text, pair) ? '\n' : '';
  return splice(text, keyEnd(text, pair), end, body + tail);
}

function addPair(text: string, map: YAMLMap, key: string, value: unknown): string {
  const first = map.items[0].key as Node;
  const last = map.items[map.items.length - 1];
  if (!first.range) throw new EditError('key has no position');
  const col = columnOf(text, first.range[0]);
  // The first key of a map inside a list item sits after "- "; later keys line up with it.
  const at = lineEnd(text, valueEnd(text, last));
  const lines = indentLines(pairLines(key, value), col).join('\n');
  const needsBreak = at > 0 && text[at - 1] !== '\n';
  return splice(text, at, at, (needsBreak ? '\n' : '') + lines + '\n');
}

/** Rewrites the value at the nearest ancestor of `path` that sits in block style, from the expected data. */
function rewriteAt(text: string, doc: YamlDoc, expected: unknown, path: string[]): string {
  for (let depth = path.length; depth > 0; depth--) {
    const found = find(doc, path.slice(0, depth));
    if (!found || !found.pair || !isMap(found.parent) || (found.parent as { flow?: boolean }).flow) continue;
    return setPairValue(text, found.pair, getJs(expected, path.slice(0, depth)));
  }
  throw new EditError('no block-style value to rewrite');
}

function onlyWhitespaceBefore(text: string, pos: number): boolean {
  return /^[ \t]*$/.test(text.slice(lineStart(text, pos), pos));
}

function applyOne(text: string, doc: YamlDoc, current: unknown, edit: Edit): string {
  const parentPath = edit.path.slice(0, -1);

  if (edit.op === 'set') {
    if (edit.path.length === 0) return emitYaml(edit.value);
    // Find the deepest part of the path that exists.
    let depth = edit.path.length;
    let found: Found | undefined;
    for (; depth >= 0; depth--) {
      found = find(doc, edit.path.slice(0, depth));
      if (found) break;
    }
    if (!found) throw new EditError('document has no root');
    if (depth === edit.path.length) {
      if (!found.pair || !isMap(found.parent) || (found.parent as { flow?: boolean }).flow) {
        return rewriteAt(text, doc, applyEditToValue(current, edit), parentPath);
      }
      return setPairValue(text, found.pair, edit.value);
    }
    // Wrap the value in the missing part of the path.
    let nested: unknown = edit.value;
    for (let i = edit.path.length - 1; i > depth; i--) nested = { [edit.path[i]]: nested };
    const newKey = edit.path[depth];
    const container = found.node;
    if (isBlock(container) && isMap(container)) return addPair(text, container, newKey, nested);
    if (depth === 0) {
      if (container === null || (isMap(container) && container.items.length === 0)) {
        if (isPlainObject(current) && Object.keys(current).length > 0) throw new EditError('root is not a block map');
        const body = emitYaml({ [newKey]: nested });
        const kept = container === null ? text : '';
        return kept + (kept !== '' && !kept.endsWith('\n') ? '\n' : '') + body;
      }
      throw new EditError('root is not a block map');
    }
    // The container is empty, written in flow style, or not a map: rewrite just that value.
    return rewriteAt(text, doc, applyEditToValue(current, edit), edit.path.slice(0, depth));
  }

  if (edit.op === 'delete') {
    const found = find(doc, edit.path);
    if (!found || !found.pair || !isMap(found.parent)) return text;
    const keyNode = found.pair.key as Node;
    const map = found.parent;
    const fallback = () => rewriteAt(text, doc, applyEditToValue(current, edit), parentPath);
    if ((map as { flow?: boolean }).flow || !keyNode.range) return fallback();
    if (map.items.length === 1 && parentPath.length > 0) return fallback();
    if (!onlyWhitespaceBefore(text, keyNode.range[0])) return fallback();
    return splice(text, lineStart(text, keyNode.range[0]), lineEnd(text, valueEnd(text, found.pair)), '');
  }

  if (edit.op === 'add') {
    const found = find(doc, edit.path);
    if (!found || !isSeq(found.node) || !isBlock(found.node)) {
      if (!found) return applyOne(text, doc, current, { op: 'set', path: edit.path, value: [edit.value] });
      return rewriteAt(text, doc, applyEditToValue(current, edit), edit.path);
    }
    const seq = found.node;
    const firstItem = seq.items[0] as Node;
    const lastItem = seq.items[seq.items.length - 1] as Node;
    if (!firstItem.range || !lastItem.range) throw new EditError('list item has no position');
    const dash = text.lastIndexOf('-', firstItem.range[0]);
    if (dash < lineStart(text, firstItem.range[0]) || !onlyWhitespaceBefore(text, dash)) {
      return rewriteAt(text, doc, applyEditToValue(current, edit), edit.path);
    }
    const col = columnOf(text, dash);
    const at = lineEnd(text, lastItem.range[1]);
    const e = emitLines([edit.value]);
    const needsBreak = at > 0 && text[at - 1] !== '\n';
    return splice(text, at, at, (needsBreak ? '\n' : '') + indentLines(e.below, col).join('\n') + '\n');
  }

  // remove
  const found = find(doc, edit.path);
  const list = getJs(current, edit.path);
  if (!found || !isSeq(found.node) || !Array.isArray(list)) return text;
  const index = list.findIndex((x) => deepEqual(x, edit.value));
  if (index < 0) return text;
  const rest = list.filter((_, i) => i !== index);
  void rest;
  const seq = found.node;
  const item = seq.items[index] as Node;
  const fallback = () => rewriteAt(text, doc, applyEditToValue(current, edit), edit.path);
  if (!isBlock(seq) || !item || !item.range || list.length === 1) return fallback();
  const dash = text.lastIndexOf('-', item.range[0]);
  if (dash < lineStart(text, item.range[0]) || !onlyWhitespaceBefore(text, dash)) return fallback();
  return splice(text, lineStart(text, dash), lineEnd(text, item.range[1]), '');
}

/**
 * Applies edits one at a time. After each, the result is parsed again and compared with what the edit
 * should have produced. If they differ, nothing is returned: an EditError is thrown instead.
 */
export function applyEdits(text: string, edits: Edit[]): string {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  let working = eol === '\r\n' ? text.replace(/\r\n/g, '\n') : text;
  for (const edit of edits) {
    const before = readYaml(working);
    if (before.errors.length > 0) throw new EditError(`template is not valid YAML: ${before.errors[0]}`);
    const expected = applyEditToValue(before.value, edit);
    const next = applyOne(working, before.doc, before.value, edit);
    const after = readYaml(next);
    if (after.errors.length > 0 || !deepEqual(normalise(after.value), normalise(expected))) {
      throw new EditError(`edit at /${edit.path.join('/')} did not produce the intended template`);
    }
    working = next;
  }
  return eol === '\r\n' ? working.replace(/\n/g, '\r\n') : working;
}

function normalise(v: unknown): unknown {
  return v === null || v === undefined ? {} : v;
}

export { nodeToJs, isScalar };
