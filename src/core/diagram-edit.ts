import { Diagnostics } from './diagnostics.js';
import { DiagramEdit } from './model.js';
import { inflatePage, parseDrawio, unwrapSvg } from './parser/drawio.js';

/**
 * Applies edits to the text of a draw.io file. Only the attributes concerned are changed; the rest of
 * the file is left as it is. Compressed pages are stored uncompressed afterwards, which draw.io reads.
 */
export class DiagramEditError extends Error {}

const escAttr = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/\n/g, '&#10;');

/** The rest of a tag after its name. A `>` in an attribute is legal XML and doesn't end the tag. */
const REST = `(?:"[^"]*"|'[^']*'|[^'">])*>`;
/** Matches the opening tags with one of these names, such as 'mxCell|object'. */
export const openTag = (names: string, flags = 'g'): RegExp => new RegExp(`<(${names})(?=[\\s/>])${REST}`, flags);

interface Attribute {
  start: number;
  end: number;
  /** As it is written, without the quotes. */
  value: string;
}

/** Finds an attribute of a tag, never text inside the value of another one. */
function findAttr(tag: string, name: string): Attribute | undefined {
  for (const m of tag.matchAll(/\s([^\s=/>"']+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    if (m[1] === name) return { start: m.index, end: m.index + m[0].length, value: m[2] ?? m[3] };
  }
  return undefined;
}

function setAttr(tag: string, name: string, value: string): string {
  const at = findAttr(tag, name);
  if (at) return `${tag.slice(0, at.start + 1)}${name}="${escAttr(value)}"${tag.slice(at.end)}`;
  return tag.replace(/\s*(\/?)>$/, (_m, slash: string) => ` ${name}="${escAttr(value)}"${slash ? ' /' : ''}>`);
}
function getAttr(tag: string, name: string): string | undefined {
  return findAttr(tag, name)?.value.replace(/"/g, '&quot;').replace(/>/g, '&gt;');
}
function removeAttr(tag: string, name: string): string {
  const at = findAttr(tag, name);
  return at ? tag.slice(0, at.start) + tag.slice(at.end) : tag;
}

function decompress(text: string): string {
  return text.replace(new RegExp(`(<diagram(?=[\\s/>])${REST})([^<]+)(</diagram>)`, 'g'), (whole, open: string, body: string, close: string) => {
    if (body.trim() === '') return whole;
    try {
      return `${open}${inflatePage(body.trim())}${close}`;
    } catch {
      throw new DiagramEditError('A compressed page could not be read, so the diagram was not changed.');
    }
  });
}

interface Located {
  /** Range of the page in the text. */
  pageStart: number;
  pageEnd: number;
  /** The opening tag that carries the id. */
  tagStart: number;
  tagEnd: number;
  tag: string;
  wrapper: boolean;
}

/** The opening tag that carries the id of a shape, or undefined if it is not between `start` and `end`. */
export function findShapeTag(text: string, start: number, end: number, cellId: string): RegExpExecArray | undefined {
  const re = openTag('mxCell|object|UserObject');
  re.lastIndex = start;
  const id = escAttr(cellId);
  for (let m = re.exec(text); m && m.index < end; m = re.exec(text)) if (getAttr(m[0], 'id') === id) return m;
  return undefined;
}

function locate(text: string, pageId: string, cellId: string): Located {
  let pageStart = 0;
  let pageEnd = text.length;
  const pages = [...text.matchAll(openTag('diagram'))];
  if (pages.length > 0) {
    const index = pages.findIndex((m, i) => (getAttr(m[0], 'id') ?? `page-${i + 1}`) === pageId);
    if (index < 0) throw new DiagramEditError(`Page '${pageId}' is not in the diagram.`);
    pageStart = pages[index].index!;
    const close = text.indexOf('</diagram>', pageStart);
    pageEnd = close < 0 ? text.length : close;
  }
  const m = findShapeTag(text, pageStart, pageEnd, cellId);
  if (!m) throw new DiagramEditError(`Shape '${cellId}' is not on page '${pageId}'.`);
  return { pageStart, pageEnd, tagStart: m.index, tagEnd: m.index + m[0].length, tag: m[0], wrapper: m[1] !== 'mxCell' };
}

/** The opening <svg> tag, whose `content` attribute holds the diagram in a `.drawio.svg` file. */
const SVG_TAG = /<svg\b(?:[^>"']|"[^"]*"|'[^']*')*>/;

/** For a `.drawio.svg` file, `source` is the SVG. Its diagram is edited; the picture stays as it is until draw.io saves the file. */
export function applyDiagramEdits(source: string, edits: DiagramEdit[], file = 'diagram.drawio'): string {
  const svg = SVG_TAG.exec(source);
  if (svg && !/<(?:mxfile|mxGraphModel)\b/.test(source.slice(0, svg.index))) {
    const inner = unwrapSvg(source);
    if (!inner) throw new DiagramEditError(`'${file}' is an SVG without an embedded draw.io diagram.`);
    const content = escAttr(applyDiagramEdits(inner, edits, file)).replace(/\r/g, '&#13;').replace(/\t/g, '&#9;');
    const tag = svg[0].replace(/(\scontent\s*=\s*)(?:"[^"]*"|'[^']*')/, (_m, name: string) => `${name}"${content}"`);
    return source.slice(0, svg.index) + tag + source.slice(svg.index + svg[0].length);
  }
  let text = decompress(source);
  for (const edit of edits) {
    if (!edit.shape) throw new DiagramEditError(`The edit '${edit.op}' needs a shape.`);
    const at = locate(text, edit.shape.pageId, edit.shape.cellId);
    const replaceTag = (tag: string) => {
      text = text.slice(0, at.tagStart) + tag + text.slice(at.tagEnd);
    };
    switch (edit.op) {
      case 'setLabel':
        replaceTag(setAttr(at.tag, at.wrapper ? 'label' : 'value', edit.value ?? ''));
        break;
      case 'setProperty': {
        if (!edit.key || !/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(edit.key)) throw new DiagramEditError(`'${edit.key}' can't be used as a property name.`);
        if (at.wrapper) {
          replaceTag(edit.value === undefined ? removeAttr(at.tag, edit.key) : setAttr(at.tag, edit.key, edit.value));
          break;
        }
        if (edit.value === undefined) break;
        // A plain cell has no properties: wrap it in <object>, as draw.io does.
        const selfClosing = /\/>$/.test(at.tag);
        const end = selfClosing ? at.tagEnd : text.indexOf('</mxCell>', at.tagEnd) + '</mxCell>'.length;
        if (!selfClosing && end < '</mxCell>'.length) throw new DiagramEditError('The diagram is damaged near a shape.');
        const label = getAttr(at.tag, 'value') ?? '';
        const inner = removeAttr(removeAttr(at.tag, 'id'), 'value') + text.slice(at.tagEnd, end);
        const id = getAttr(at.tag, 'id') ?? '';
        text = `${text.slice(0, at.tagStart)}<object label="${label}" id="${id}" ${edit.key}="${escAttr(edit.value)}">${inner}</object>${text.slice(end)}`;
        break;
      }
      case 'setParent': {
        const parentId = edit.value ?? '1';
        const parsed = parseDrawio(text, file, new Diagnostics());
        const page = parsed.pages.find((p) => p.id === edit.shape!.pageId);
        const cell = page?.cells.find((c) => c.id === edit.shape!.cellId);
        const parent = page?.cells.find((c) => c.id === parentId);
        // The cell tag is the wrapper's first child when there is a wrapper.
        let cellStart = at.tagStart;
        let cellTag = at.tag;
        if (at.wrapper) {
          const m = openTag('mxCell');
          m.lastIndex = at.tagEnd;
          const found = m.exec(text);
          if (!found) throw new DiagramEditError('The diagram is damaged near a shape.');
          cellStart = found.index;
          cellTag = found[0];
        }
        const cellEnd = cellStart + cellTag.length;
        let rest = text.slice(cellEnd);
        if (cell?.bounds) {
          const x = cell.bounds.x - (parent?.bounds?.x ?? 0);
          const y = cell.bounds.y - (parent?.bounds?.y ?? 0);
          rest = rest.replace(openTag('mxGeometry', ''), (g) => setAttr(setAttr(g, 'x', String(x)), 'y', String(y)));
        }
        text = text.slice(0, cellStart) + setAttr(cellTag, 'parent', parentId) + rest;
        break;
      }
      default:
        throw new DiagramEditError(`The edit '${edit.op}' is not supported yet.`);
    }
  }
  return text;
}
