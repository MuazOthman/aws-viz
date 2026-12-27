import { XMLParser, XMLValidator } from 'fast-xml-parser';
import * as pako from 'pako';
import { Diagnostics } from '../diagnostics.js';
import { Rect } from '../model.js';
import { extractInnerText } from './html.js';

export interface Cell {
  id: string;
  parentId?: string;
  type: 'vertex' | 'edge' | 'other';
  /** Plain text, with HTML removed. */
  label: string;
  style: Record<string, string>;
  styleText: string;
  /** Custom properties from an <object> or <UserObject> wrapper. */
  properties: Record<string, string>;
  sourceId?: string;
  targetId?: string;
  /** Absolute position on the page. */
  bounds?: Rect;
  points?: Array<{ x: number; y: number }>;
}

export interface Page {
  id: string;
  name: string;
  index: number;
  cells: Cell[];
}

export interface ParsedDiagram {
  file: string;
  pages: Page[];
}

export const LIMITS = {
  /** Largest file accepted, in characters. */
  fileSize: 20 * 1024 * 1024,
  /** Largest page after decompression, in bytes. */
  pageSize: 50 * 1024 * 1024,
};

const ARRAYS = new Set(['diagram', 'mxCell', 'object', 'UserObject', 'mxPoint']);
const xml = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  parseAttributeValue: false,
  parseTagValue: false,
  // Decodes numeric references such as &#10; (a line break in a label), which draw.io writes in attributes.
  htmlEntities: true,
  isArray: (name) => ARRAYS.has(name),
});

type Node = Record<string, unknown>;

/** Attributes of an <object> wrapper that are draw.io's own, not user settings. */
const RESERVED_PROPERTIES = new Set(['id', 'label', 'placeholders', 'placeholder', 'tooltip', 'link', 'tags']);

export function parseStyle(style: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (style ?? '').split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq < 0) out[trimmed] = '';
    else out[trimmed.slice(0, eq)] = trimmed.slice(eq + 1);
  }
  return out;
}

function attr(node: Node | undefined, name: string): string | undefined {
  const v = node?.[`@_${name}`];
  return typeof v === 'string' ? v : undefined;
}

function num(v: string | undefined): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function base64ToBytes(text: string): Uint8Array {
  const binary = atob(text.replace(/\s+/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Inflates a compressed page in chunks, stopping at the size limit. */
export function inflatePage(text: string): string {
  const inflator = new pako.Inflate({ raw: true });
  const decoder = new TextDecoder('utf-8');
  let total = 0;
  let result = '';
  inflator.onData = (chunk: Uint8Array) => {
    total += chunk.length;
    if (total > LIMITS.pageSize) throw new SizeLimitError();
    result += decoder.decode(chunk, { stream: true });
  };
  inflator.push(base64ToBytes(text), true);
  if (inflator.err) throw new Error(inflator.msg || 'inflate failed');
  result += decoder.decode();
  return decodeURIComponent(result);
}

class SizeLimitError extends Error {}

function checkXml(text: string, file: string, diagnostics: Diagnostics, what: string): boolean {
  if (/<!ENTITY/i.test(text)) {
    diagnostics.add({
      code: 'AVZ101',
      file,
      message: `${what} declares custom XML entities, which aws-viz does not expand.`,
      hint: 'Remove the <!DOCTYPE> block and save the diagram again from draw.io.',
    });
    return false;
  }
  const valid = XMLValidator.validate(text);
  if (valid !== true) {
    diagnostics.add({
      code: 'AVZ101',
      file,
      line: valid.err.line,
      message: `${what} is not valid XML: ${valid.err.msg}`,
    });
    return false;
  }
  return true;
}

function readGeometry(cell: Node): { bounds?: Rect; relative: boolean; points?: Array<{ x: number; y: number }> } {
  const g = cell['mxGeometry'] as Node | undefined;
  if (!g || typeof g !== 'object') return { relative: false };
  const relative = attr(g, 'relative') === '1';
  const bounds = { x: num(attr(g, 'x')), y: num(attr(g, 'y')), width: num(attr(g, 'width')), height: num(attr(g, 'height')) };
  const arr = g['Array'] as Node | undefined;
  const pts = arr && typeof arr === 'object' ? (arr['mxPoint'] as Node[] | undefined) : undefined;
  const points = Array.isArray(pts) ? pts.map((p) => ({ x: num(attr(p, 'x')), y: num(attr(p, 'y')) })) : undefined;
  return { bounds, relative, points };
}

/** draw.io stores labels as HTML when `html=1`; otherwise they are plain text whose line breaks matter. */
function labelText(raw: string | undefined, style: Record<string, string>): string {
  if (raw === undefined) return '';
  if (style['html'] === '1' || /<[a-zA-Z!/]/.test(raw)) return extractInnerText(raw);
  return raw.replace(/\r\n?/g, '\n').trim();
}

function readCells(root: Node): Cell[] {
  interface Raw {
    cell: Cell;
    relative: boolean;
    isEdgeLabel: boolean;
  }
  const raw: Raw[] = [];
  const push = (mx: Node, wrapper?: Node) => {
    const id = attr(wrapper, 'id') ?? attr(mx, 'id');
    if (id === undefined) return;
    const styleText = attr(mx, 'style') ?? '';
    const style = parseStyle(styleText);
    const properties: Record<string, string> = {};
    if (wrapper) {
      for (const key of Object.keys(wrapper)) {
        if (!key.startsWith('@_')) continue;
        const name = key.slice(2);
        if (RESERVED_PROPERTIES.has(name)) continue;
        const value = wrapper[key];
        if (typeof value === 'string') properties[name] = value.trim();
      }
    }
    const type = attr(mx, 'edge') === '1' ? 'edge' : attr(mx, 'vertex') === '1' ? 'vertex' : 'other';
    const geometry = readGeometry(mx);
    const cell: Cell = {
      id,
      type,
      label: labelText(attr(wrapper, 'label') ?? attr(mx, 'value'), style),
      style,
      styleText,
      properties,
    };
    const parentId = attr(mx, 'parent');
    if (parentId !== undefined) cell.parentId = parentId;
    const source = attr(mx, 'source');
    const target = attr(mx, 'target');
    if (source !== undefined) cell.sourceId = source;
    if (target !== undefined) cell.targetId = target;
    if (type === 'vertex' && geometry.bounds) cell.bounds = geometry.bounds;
    if (type === 'edge' && geometry.points && geometry.points.length > 0) cell.points = geometry.points;
    raw.push({ cell, relative: geometry.relative, isEdgeLabel: 'edgeLabel' in style });
  };

  for (const mx of (root['mxCell'] as Node[] | undefined) ?? []) push(mx);
  for (const tag of ['object', 'UserObject']) {
    for (const wrapper of (root[tag] as Node[] | undefined) ?? []) {
      const inner = (wrapper['mxCell'] as Node[] | undefined)?.[0];
      if (inner) push(inner, wrapper);
    }
  }

  // Sort by ID so that the order of shapes in the file never changes the result.
  raw.sort((a, b) => (a.cell.id < b.cell.id ? -1 : a.cell.id > b.cell.id ? 1 : 0));
  const byId = new Map<string, Raw>();
  for (const r of raw) if (!byId.has(r.cell.id)) byId.set(r.cell.id, r);

  // Labels drawn as a child of an arrow belong to the arrow.
  const cells: Cell[] = [];
  for (const r of byId.values()) {
    const parent = r.cell.parentId !== undefined ? byId.get(r.cell.parentId) : undefined;
    if (r.cell.type === 'vertex' && parent?.cell.type === 'edge' && (r.isEdgeLabel || r.relative)) {
      if (r.cell.label) parent.cell.label = parent.cell.label ? `${parent.cell.label}\n${r.cell.label}` : r.cell.label;
      continue;
    }
    cells.push(r.cell);
  }

  // Child positions are relative to their container; make them absolute.
  const absolute = new Map<string, Rect | undefined>();
  const resolve = (cell: Cell, depth: number): Rect | undefined => {
    if (absolute.has(cell.id)) return absolute.get(cell.id);
    let bounds = cell.bounds ? { ...cell.bounds } : undefined;
    const parent = cell.parentId !== undefined ? byId.get(cell.parentId)?.cell : undefined;
    if (bounds && parent && parent.type === 'vertex' && depth < 50) {
      const p = resolve(parent, depth + 1);
      if (p) bounds = { ...bounds, x: bounds.x + p.x, y: bounds.y + p.y };
    }
    absolute.set(cell.id, bounds);
    return bounds;
  };
  for (const cell of cells) {
    const b = resolve(cell, 0);
    if (b) cell.bounds = b;
  }
  return cells;
}

/** Finds the draw.io XML stored inside a `.drawio.svg` file. */
export function unwrapSvg(text: string): string | undefined {
  let parsed: Node;
  try {
    parsed = xml.parse(text) as Node;
  } catch {
    return undefined;
  }
  const svg = parsed['svg'] as Node | undefined;
  return attr(svg, 'content');
}

/** Finds the draw.io XML stored in the text chunks of a `.drawio.png` file. */
export function extractDrawioFromPng(bytes: Uint8Array): string | undefined {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length < 8 || signature.some((b, i) => bytes[i] !== b)) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const latin1 = (from: number, to: number) => {
    let s = '';
    for (let i = from; i < to; i++) s += String.fromCharCode(bytes[i]);
    return s;
  };
  let offset = 8;
  while (offset + 8 <= bytes.length) {
    const length = view.getUint32(offset);
    const type = latin1(offset + 4, offset + 8);
    const start = offset + 8;
    const end = start + length;
    if (end > bytes.length) break;
    if (type === 'tEXt' || type === 'zTXt') {
      let nul = start;
      while (nul < end && bytes[nul] !== 0) nul++;
      if (latin1(start, nul) === 'mxfile') {
        try {
          const raw =
            type === 'tEXt'
              ? latin1(nul + 1, end)
              : new TextDecoder().decode(pako.inflate(bytes.subarray(nul + 2, end)));
          return decodeURIComponent(raw);
        } catch {
          return undefined;
        }
      }
    }
    if (type === 'IEND') break;
    offset = end + 4;
  }
  return undefined;
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const b of bytes) {
    crc ^= b;
    for (let k = 0; k < 8; k++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Replaces the draw.io XML in a `.drawio.png` file. The picture itself stays as it is. */
export function embedDrawioInPng(bytes: Uint8Array, drawio: string): Uint8Array {
  if (extractDrawioFromPng(bytes) === undefined) throw new Error('The PNG has no embedded draw.io diagram.');
  const data = new TextEncoder().encode(`tEXtmxfile\0${encodeURIComponent(drawio)}`);
  const chunk = new Uint8Array(data.length + 8);
  const header = new DataView(chunk.buffer);
  header.setUint32(0, data.length - 4);
  chunk.set(data, 4);
  header.setUint32(data.length + 4, crc32(data));
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const text = (from: number, length: number) => String.fromCharCode(...bytes.subarray(from, from + length));
  for (let offset = 8; offset + 8 <= bytes.length; ) {
    const end = offset + 12 + view.getUint32(offset);
    if (['tEXt', 'zTXt'].includes(text(offset + 4, 4)) && text(offset + 8, 7) === 'mxfile\0') {
      const out = new Uint8Array(bytes.length - (end - offset) + chunk.length);
      out.set(bytes.subarray(0, offset));
      out.set(chunk, offset);
      out.set(bytes.subarray(end), offset + chunk.length);
      return out;
    }
    offset = end;
  }
  throw new Error('The PNG has no embedded draw.io diagram.');
}

/**
 * Reads the text of a draw.io file: `.drawio`, `.xml`, `.dio` or `.drawio.svg`, compressed or not.
 * Never throws on bad input: problems are reported as diagnostics and an empty result is returned.
 */
export function parseDrawio(text: string, file: string, diagnostics: Diagnostics): ParsedDiagram {
  const result: ParsedDiagram = { file, pages: [] };
  if (text.length > LIMITS.fileSize) {
    diagnostics.add({ code: 'AVZ103', file, message: `'${file}' is larger than ${LIMITS.fileSize / 1024 / 1024} MB.` });
    return result;
  }
  if (!checkXml(text, file, diagnostics, `'${file}'`)) return result;

  let parsed: Node;
  try {
    parsed = xml.parse(text) as Node;
  } catch (e) {
    diagnostics.add({ code: 'AVZ101', file, message: `'${file}' could not be read: ${(e as Error).message}` });
    return result;
  }

  if (parsed['svg'] !== undefined && parsed['mxfile'] === undefined) {
    const inner = unwrapSvg(text);
    if (!inner) {
      diagnostics.add({
        code: 'AVZ101',
        file,
        message: `'${file}' is an SVG without an embedded draw.io diagram.`,
        hint: 'Export it from draw.io with "Include a copy of my diagram" turned on.',
      });
      return result;
    }
    return parseDrawio(inner, file, diagnostics);
  }

  let diagrams: Node[];
  const mxfile = parsed['mxfile'] as Node | undefined;
  if (mxfile && typeof mxfile === 'object') {
    diagrams = ((mxfile['diagram'] as unknown[] | undefined) ?? []).map((d) =>
      typeof d === 'string' ? ({ '#text': d } as Node) : (d as Node),
    );
  } else if (parsed['mxGraphModel'] !== undefined) {
    diagrams = [{ mxGraphModel: parsed['mxGraphModel'] }];
  } else {
    diagnostics.add({
      code: 'AVZ101',
      file,
      message: `'${file}' is not a draw.io document: it has no <mxfile> element.`,
    });
    return result;
  }

  diagrams.forEach((diagram, index) => {
    const id = attr(diagram, 'id') ?? `page-${index + 1}`;
    const name = attr(diagram, 'name') ?? `Page-${index + 1}`;
    let model = diagram['mxGraphModel'] as Node | undefined;
    const text = diagram['#text'];
    // Compression is detected from the content: a page with text and no model is compressed.
    if ((model === undefined || typeof model !== 'object') && typeof text === 'string' && text.trim() !== '') {
      let inflated: string;
      try {
        inflated = inflatePage(text);
      } catch (e) {
        if (e instanceof SizeLimitError) {
          diagnostics.add({
            code: 'AVZ103',
            file,
            message: `Page "${name}" is larger than ${LIMITS.pageSize / 1024 / 1024} MB after decompression.`,
          });
        } else {
          diagnostics.add({
            code: 'AVZ102',
            file,
            message: `Page "${name}" could not be decompressed.`,
            hint: 'Save the diagram again from draw.io, or turn off compression in File > Properties.',
          });
        }
        return;
      }
      if (!checkXml(inflated, file, diagnostics, `Page "${name}"`)) return;
      try {
        model = (xml.parse(inflated) as Node)['mxGraphModel'] as Node | undefined;
      } catch (e) {
        diagnostics.add({ code: 'AVZ101', file, message: `Page "${name}" could not be read: ${(e as Error).message}` });
        return;
      }
    }
    const root = model && typeof model === 'object' ? (model['root'] as Node | undefined) : undefined;
    const cells = root && typeof root === 'object' ? readCells(root) : [];
    result.pages.push({ id, name, index, cells });
  });
  return result;
}
