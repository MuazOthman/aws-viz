/** Writes draw.io XML from a short description. Pure: data in, text out. */

export interface DrawShape {
  id: string;
  /** A complete draw.io style. */
  style: string;
  label?: string;
  /** Custom properties ("Edit Data" in draw.io). With any, the cell is wrapped in an `<object>`. */
  props?: Record<string, string>;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  /** ID of the container the shape is in. */
  parent?: string;
}

export interface DrawEdge {
  id: string;
  style: string;
  label?: string;
  props?: Record<string, string>;
  from?: string;
  to?: string;
  parent?: string;
  /** For an arrow that is attached to nothing: where its ends are. */
  ends?: { x1: number; y1: number; x2: number; y2: number };
}

export interface DrawPage {
  id: string;
  name: string;
  shapes: DrawShape[];
  edges?: DrawEdge[];
}

/** Characters XML 1.0 does not allow at all. */
const FORBIDDEN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g;

/** Text that is safe inside a double-quoted XML attribute and as element content. */
export function xmlAttribute(value: string): string {
  return value
    .replace(FORBIDDEN, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/\r\n?|\n/g, '&#10;')
    .replace(/\t/g, '&#9;');
}

const a = xmlAttribute;
const PROPERTY_NAME = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
/** Attribute names draw.io keeps for itself on an `<object>`. */
const RESERVED = new Set(['id', 'label', 'placeholders', 'placeholder', 'tooltip', 'link', 'tags']);

function cell(id: string, label: string, attributes: string, props: Record<string, string> | undefined, geometry: string[], indent: string): string[] {
  const names = Object.keys(props ?? {});
  for (const name of names) {
    if (!PROPERTY_NAME.test(name) || RESERVED.has(name)) throw new Error(`'${name}' can't be used as the name of a property.`);
  }
  if (names.length > 0) {
    const properties = names.map((name) => ` ${name}="${a(props![name])}"`).join('');
    return [
      `${indent}<object label="${a(label)}"${properties} id="${a(id)}">`,
      `${indent}  <mxCell ${attributes}>`,
      ...geometry.map((line) => `${indent}    ${line}`),
      `${indent}  </mxCell>`,
      `${indent}</object>`,
    ];
  }
  return [`${indent}<mxCell id="${a(id)}" value="${a(label)}" ${attributes}>`, ...geometry.map((line) => `${indent}  ${line}`), `${indent}</mxCell>`];
}

/** The lines of the cells of a page: the two root cells, then shapes, then arrows. */
export function cellLines(page: Pick<DrawPage, 'shapes' | 'edges'>, indent = ''): string[] {
  const lines = [`${indent}<mxCell id="0"/>`, `${indent}<mxCell id="1" parent="0"/>`];
  for (const s of page.shapes) {
    const geometry = [`<mxGeometry${s.x !== undefined ? ` x="${s.x}"` : ''}${s.y !== undefined ? ` y="${s.y}"` : ''} width="${s.width ?? 78}" height="${s.height ?? 78}" as="geometry"/>`];
    lines.push(...cell(s.id, s.label ?? '', `style="${a(s.style)}" parent="${a(s.parent ?? '1')}" vertex="1"`, s.props, geometry, indent));
  }
  for (const e of page.edges ?? []) {
    const ends = `${e.from !== undefined ? ` source="${a(e.from)}"` : ''}${e.to !== undefined ? ` target="${a(e.to)}"` : ''}`;
    const geometry = e.ends
      ? [
          '<mxGeometry width="50" height="50" relative="1" as="geometry">',
          `  <mxPoint x="${e.ends.x1}" y="${e.ends.y1}" as="sourcePoint"/>`,
          `  <mxPoint x="${e.ends.x2}" y="${e.ends.y2}" as="targetPoint"/>`,
          '</mxGeometry>',
        ]
      : ['<mxGeometry relative="1" as="geometry"/>'];
    // Labels of arrows are HTML in draw.io: a line break is a <br>.
    const label = (e.label ?? '').replace(/\r\n?|\n/g, '<br>');
    lines.push(...cell(e.id, label, `style="${a(e.style)}" parent="${a(e.parent ?? '1')}"${ends} edge="1"`, e.props, geometry, indent));
  }
  return lines;
}

/** One `<mxGraphModel>` on a single line, as a library entry holds it. */
export function graphModel(page: Pick<DrawPage, 'shapes' | 'edges'>): string {
  return `<mxGraphModel><root>${cellLines(page)
    .map((l) => l.trim())
    .join('')}</root></mxGraphModel>`;
}

/** The text of a `.drawio` file, one cell per line so that changes read well in Git. */
export function drawioFile(pages: DrawPage[]): string {
  const lines = ['<mxfile host="aws-viz" compressed="false">'];
  for (const page of pages) {
    lines.push(
      `  <diagram id="${a(page.id)}" name="${a(page.name)}">`,
      '    <mxGraphModel dx="1000" dy="600" grid="1" gridSize="10" guides="1" tooltips="1" connect="1" arrows="1" fold="1" page="1" pageScale="1" pageWidth="850" pageHeight="1100" background="#ffffff" math="0" shadow="0">',
      '      <root>',
      ...cellLines(page, '        '),
      '      </root>',
      '    </mxGraphModel>',
      '  </diagram>',
    );
  }
  lines.push('</mxfile>');
  return lines.join('\n') + '\n';
}
