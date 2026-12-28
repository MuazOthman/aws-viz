import { isMap, isScalar, isSeq, visit } from 'yaml';
import type { Node, Pair, YAMLMap, YAMLSeq } from 'yaml';
import { clone, deepEqual, isPlainObject } from '../util.js';
import { emitFlow, emitLines, emitYaml, flowPair, keyText, nodeToJs, pairLines, readYaml, YamlDoc } from './cfn.js';

/**
 * Edits to a YAML file that leave everything else byte-for-byte the same.
 * The parser is used only to find positions; the text between them is never rewritten.
 */
export type Edit =
  | { op: 'set'; path: string[]; value: unknown }
  | { op: 'delete'; path: string[] }
  /** Appends to the list at `path` (creating it if needed). A single value there becomes the first item. */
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
      // A number in a path can be the position of a list item.
      if (!Object.hasOwn(node, p) || (!isPlainObject(node[p]) && !Array.isArray(node[p]))) node[p] = {};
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
      if (!Array.isArray(parent[key])) parent[key] = parent[key] === undefined || parent[key] === null ? [] : [parent[key]];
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

const isFlow = (n: unknown): n is (YAMLMap | YAMLSeq) & { flow: true } => (isMap(n) || isSeq(n)) && (n as { flow?: boolean }).flow === true;

function keyEnd(text: string, pair: Pair): number {
  const key = pair.key as Node;
  const from = key.range ? key.range[1] : 0;
  const colon = text.indexOf(':', from);
  if (colon < 0 || text.slice(from, colon).trim() !== '') throw new EditError('key without a colon');
  return colon + 1;
}

/** Just past the last real character of a value. The parser's own end of a block takes in the comments after it. */
function nodeEnd(text: string, node: Node): number | undefined {
  if (isBlock(node)) {
    const last = node.items[node.items.length - 1] as Pair | Node;
    return isMap(node) ? valueEnd(text, last as Pair) : last ? nodeEnd(text, last as Node) : undefined;
  }
  // No value at all: the position given is that of whatever comes next.
  if (!node.range || (node.range[0] === node.range[1] && !node.tag)) return undefined;
  return node.range[1];
}

function valueEnd(text: string, pair: Pair): number {
  const v = pair.value as Node | null;
  return (v && nodeEnd(text, v)) ?? keyEnd(text, pair);
}

/** The end of the comments that follow a block, up to the last one that is indented by at least `col`. */
function commentsAfter(text: string, at: number, col: number): number {
  let end = at;
  let pos = at;
  while (pos < text.length) {
    const nl = text.indexOf('\n', pos);
    const next = nl < 0 ? text.length : nl + 1;
    const line = text.slice(pos, next);
    const indent = line.length - line.trimStart().length;
    if (line.trim() !== '') {
      if (line[indent] !== '#' || indent < col) break;
      end = next;
    }
    pos = next;
  }
  return end;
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
  const at = commentsAfter(text, lineEnd(text, valueEnd(text, last)), col);
  const lines = indentLines(pairLines(key, value), col).join('\n');
  const needsBreak = at > 0 && text[at - 1] !== '\n';
  return splice(text, at, at, (needsBreak ? '\n' : '') + lines + '\n');
}

/** Where an entry of a flow collection starts and ends in the text, its tag included. */
function flowSpans(text: string, node: YAMLMap | YAMLSeq): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  let from = node.range![0] + 1;
  for (const item of node.items as Array<Pair | Node>) {
    const own = isMap(node) ? ((item as Pair).key as Node) : (item as Node);
    if (!own?.range) throw new EditError('entry has no position');
    let start = from;
    for (;;) {
      const skipped = /^(?:[\s,]+|#[^\n]*)/.exec(text.slice(start, own.range[0]));
      if (!skipped) break;
      start += skipped[0].length;
    }
    let end = own.range[1];
    if (isMap(node) && (item as Pair).value) end = valueEnd(text, item as Pair);
    spans.push({ start, end });
    from = end;
  }
  return spans;
}

/** Adds an entry to a `{ ... }` or `[ ... ]` that has some, without touching the others. */
function flowInsert(text: string, node: YAMLMap | YAMLSeq, entry: string): string {
  const spans = flowSpans(text, node);
  const last = spans[spans.length - 1];
  const rest = text.slice(last.end, node.range![1]);
  const ownLine = onlyWhitespaceBefore(text, last.start) && /^[ \t]*,?[ \t]*\n/.test(rest);
  return splice(text, last.end, last.end, (ownLine ? `,\n${' '.repeat(columnOf(text, last.start))}` : ', ') + entry);
}

function flowRemove(text: string, node: YAMLMap | YAMLSeq, index: number): string {
  const spans = flowSpans(text, node);
  const { start, end } = spans[index];
  const next = spans[index + 1]?.start;
  const previous = spans[index - 1]?.end;
  const [open, close] = [node.range![0] + 1, node.range![1] - 1];
  if (spans.length === 1 && /^[\s,]*$/.test(text.slice(open, start) + text.slice(end, close))) return splice(text, open, close, '');
  const plain = (from: number, to: number) => /^[\s,]*$/.test(text.slice(from, to));
  if (next !== undefined && plain(end, next)) return splice(text, start, next, '');
  if (next === undefined && previous !== undefined && plain(previous, start)) return splice(text, previous, end, '');
  // A comment is beside it: take only the entry and its comma.
  const comma = /^(?:\s+|#[^\n]*)*,/.exec(text.slice(end, node.range![1]));
  if (!comma) return splice(text, start, end, '');
  return text.slice(0, start) + comma[0].slice(0, -1) + text.slice(end + comma[0].length);
}

/** Replaces a value inside a flow collection, or gives one to a key that has none. */
function flowReplace(text: string, found: Found, value: unknown): string {
  if (found.pair) {
    if (!found.pair.value) throw new EditError('key without a colon');
    return splice(text, keyEnd(text, found.pair), valueEnd(text, found.pair), ` ${emitFlow(value)}`);
  }
  const parent = found.parent!;
  const span = flowSpans(text, parent)[(parent.items as unknown[]).indexOf(found.node)];
  return splice(text, span.start, span.end, emitFlow(value));
}

/** Refuses to write a value again from its parsed form if that would change how it was written. */
function mustBeLossless(text: string, node: Node | null): void {
  if (!node) return;
  const refuse = () => {
    throw new EditError("the value there can't be written again without changing your comments or numbers; write it as an indented block instead");
  };
  if (node.range && isFlow(node) && /(^|\s)#/.test(text.slice(node.range[0], node.range[1]).replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, ''))) refuse();
  visit(node, {
    Node: (_key, n) => {
      if (n !== node ? n.comment || n.commentBefore : n.commentBefore && isBlock(n)) refuse();
      if (isScalar(n) && typeof n.value !== 'string' && n.value !== null && n.range && text.slice(n.range[0], n.range[1]) !== String(n.value)) refuse();
    },
  });
}

/** Rewrites the value at the nearest ancestor of `path` that sits in block style, from the expected data. */
function rewriteAt(text: string, doc: YamlDoc, expected: unknown, path: string[]): string {
  for (let depth = path.length; depth > 0; depth--) {
    const found = find(doc, path.slice(0, depth));
    if (!found || !found.pair || !isMap(found.parent) || (found.parent as { flow?: boolean }).flow) continue;
    mustBeLossless(text, found.node);
    return setPairValue(text, found.pair, getJs(expected, path.slice(0, depth)));
  }
  throw new EditError('no block-style value to rewrite');
}

function onlyWhitespaceBefore(text: string, pos: number): boolean {
  return /^[ \t]*$/.test(text.slice(lineStart(text, pos), pos));
}

/**
 * Removes the lines of a block that starts at `start`. Comments after it that were indented as part of it
 * are not values of ours, so they stay, in line with what was around the block. With `whole` they go too.
 */
function cutBlock(text: string, start: number, end: number, whole: boolean): string {
  const col = columnOf(text, start);
  const inside = commentsAfter(text, end, col + 1);
  const kept = whole ? '' : text.slice(end, inside).replace(/^[ \t]+(?=#)/gm, ' '.repeat(col));
  return splice(text, lineStart(text, start), inside, kept);
}

/** Turns the single value of a key into a list of one, keeping its text. */
function pairToList(text: string, pair: Pair): string {
  const key = pair.key as Node;
  const from = keyEnd(text, pair);
  const end = valueEnd(text, pair);
  const pad = ' '.repeat(columnOf(text, key.range![0]) + 2);
  const lines = text.slice(from, end).replace(/\n$/, '').split('\n');
  const deeper = (l: string) => (l.trim() === '' ? l : `  ${l}`);
  if (lines[0].trim() !== '' && !lines[0].trim().startsWith('#')) {
    lines[0] = `\n${pad}- ${lines[0].trim()}`;
    return splice(text, from, end, [lines[0], ...lines.slice(1).map(deeper)].join('\n') + (text[end - 1] === '\n' ? '\n' : ''));
  }
  const first = lines.findIndex((l) => l.trim() !== '' && !l.trim().startsWith('#'));
  if (first < 0) throw new EditError('value has no position');
  const out = lines.map((l, i) => (i < first ? l : i === first ? l.replace(/^([ \t]*)/, '$1- ') : deeper(l)));
  return splice(text, from, end, out.join('\n') + (text[end - 1] === '\n' ? '\n' : ''));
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
      if (isFlow(found.parent)) return flowReplace(text, found, edit.value);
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
    if (isFlow(container) && isMap(container) && container.items.length > 0) return flowInsert(text, container, flowPair(newKey, nested));
    if (isFlow(found.parent)) return flowReplace(text, found, { [newKey]: nested });
    if (depth === 0) {
      if (container === null || (isMap(container) && container.items.length === 0)) {
        if (isPlainObject(current) && Object.keys(current).length > 0) throw new EditError('root is not a block map');
        const body = emitYaml({ [newKey]: nested });
        // An empty `{}` gives way; comments around it stay.
        const kept = container === null || !container.range ? text : splice(text, container.range[0], container.range[1], '').replace(/\n+$/, '\n').replace(/^\n$/, '');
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
    if (isFlow(map)) return flowRemove(text, map, map.items.indexOf(found.pair));
    if (!keyNode.range) return fallback();
    const end = lineEnd(text, valueEnd(text, found.pair));
    const only = map.items.length === 1 && parentPath.length > 0;
    const parent = only ? find(doc, parentPath) : undefined;
    if (only && (!parent?.pair || map.tag?.startsWith('!') || map.anchor)) return fallback();
    if (!onlyWhitespaceBefore(text, keyNode.range[0])) return fallback();
    const without = cutBlock(text, keyNode.range[0], end, edit.path.length === 2);
    if (!only) return without;
    // The last entry goes: the map stays, empty.
    const at = keyEnd(text, parent!.pair!);
    return splice(without, at, at, ' {}');
  }

  if (edit.op === 'add') {
    const found = find(doc, edit.path);
    if (!found || !isSeq(found.node) || !isBlock(found.node)) {
      if (!found) return applyOne(text, doc, current, { op: 'set', path: edit.path, value: [edit.value] });
      if (isFlow(found.node) && isSeq(found.node) && found.node.items.length > 0) return flowInsert(text, found.node, emitFlow(edit.value));
      const value = getJs(current, edit.path) ?? undefined;
      if (isFlow(found.parent)) {
        if (value === undefined || Array.isArray(value)) return flowReplace(text, found, [edit.value]);
        const from = keyEnd(text, found.pair!);
        const end = valueEnd(text, found.pair!);
        return splice(text, from, end, ` [${text.slice(from, end).trim()}, ${emitFlow(edit.value)}]`);
      }
      if (value !== undefined && !Array.isArray(value) && found.pair && isMap(found.parent)) {
        const listed = pairToList(text, found.pair);
        const read = readYaml(listed);
        if (read.errors.length > 0) throw new EditError(`the single value at ${edit.path.join('/')} could not be made a list; write it as a list`);
        return applyOne(listed, read.doc, read.value, edit);
      }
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
    // A list may start in the column of its key. A comment there belongs to what follows.
    const keyRange = found.pair && (found.pair.key as Node).range;
    const own = keyRange && columnOf(text, keyRange[0]) === col ? col + 1 : col;
    const at = commentsAfter(text, lineEnd(text, nodeEnd(text, lastItem) ?? lastItem.range[1]), own);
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
  const seq = found.node;
  const item = seq.items[index] as Node;
  const fallback = () => rewriteAt(text, doc, applyEditToValue(current, edit), edit.path);
  if (isFlow(seq)) return flowRemove(text, seq, index);
  if (!isBlock(seq) || !item || !item.range || (list.length === 1 && (!found.pair || seq.tag?.startsWith('!') || seq.anchor))) return fallback();
  const dash = text.lastIndexOf('-', item.range[0]);
  if (dash < lineStart(text, item.range[0]) || !onlyWhitespaceBefore(text, dash)) return fallback();
  const without = cutBlock(text, dash, lineEnd(text, nodeEnd(text, item) ?? item.range[1]), false);
  if (list.length > 1) return without;
  const at = keyEnd(text, found.pair!);
  return splice(without, at, at, ' []');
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
  return v === null || v === undefined ? {} : longForms(v);
}

/** `Fn::GetAtt: A.B` and `Fn::GetAtt: [A, B]` are the same; the short tag is read as the second. */
function longForms(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(longForms);
  if (!isPlainObject(v)) return v;
  return Object.fromEntries(
    Object.entries(v).map(([k, x]) => {
      const dot = k === 'Fn::GetAtt' && typeof x === 'string' ? x.indexOf('.') : -1;
      return [k, dot > 0 ? [(x as string).slice(0, dot), (x as string).slice(dot + 1)] : longForms(x)];
    }),
  );
}

/** The text of a new file, read back once to be sure that it says what it should. */
export function emitNew(value: unknown): string {
  const text = emitYaml(value);
  const read = readYaml(text);
  if (read.errors.length > 0) throw new EditError(`the new template would not be valid YAML: ${read.errors[0]}`);
  if (!deepEqual(normalise(read.value), normalise(clone(value)))) throw new EditError('the new template would not say what the diagram does');
  return text;
}

export { nodeToJs, isScalar };
