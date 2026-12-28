import type { KindDefinition } from '../kinds/registry.js';

/** Writes draw.io files as plain, uncompressed XML. Everything that comes from outside is escaped. */

export interface DrawioShape {
  id: string;
  label: string;
  /** A second line under the label, shown smaller. Used for the type of a generic box. */
  sublabel?: string;
  style: string;
  x: number;
  y: number;
  width: number;
  height: number;
  /** Written as attributes of an `<object>` wrapper, which is where aws-viz reads settings from. */
  properties?: Record<string, string>;
}

export interface DrawioEdge {
  id: string;
  from: string;
  to: string;
  /** Lines are separated by `\n`. */
  label: string;
  style: string;
  properties?: Record<string, string>;
}

export interface DrawioPage {
  id: string;
  name: string;
  shapes: DrawioShape[];
  edges: DrawioEdge[];
}

// Characters XML 1.0 does not allow at all.
const INVALID_XML = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g;

/** Escapes a value for use inside a double-quoted XML attribute. */
export function escapeAttribute(value: string): string {
  return value
    .replace(INVALID_XML, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
    .replace(/\t/g, '&#9;')
    .replace(/\n/g, '&#10;')
    .replace(/\r/g, '&#13;');
}

/** Labels are HTML in draw.io (`html=1`), so text is escaped for HTML first. */
export function htmlText(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .split(/\r?\n/)
    .join('<br>');
}

/** A cell ID made only of characters that are safe everywhere draw.io uses IDs. */
export function cellId(prefix: string, name: string): string {
  return `${prefix}-${name.replace(/[^A-Za-z0-9_.-]/g, '_')}`;
}

const PROPERTY_NAME = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
const RESERVED = new Set(['id', 'label', 'placeholders', 'placeholder', 'tooltip', 'link', 'tags']);

const AWS_COLOURS: Array<[RegExp, string]> = [
  [/^aws\.lambda\./, '#D05C17'],
  [/^aws\.dynamodb\./, '#3334B9'],
  [/^aws\.s3\./, '#277116'],
  [/^aws\.(sqs|sns)\./, '#BC1356'],
  [/^aws\.events\.schedule$/, '#BC1356'],
  [/^aws\.events\./, '#B0084D'],
  [/^aws\.apigateway\./, '#5A30B5'],
];

/** The style draw.io itself writes for the first shape of a kind, as in the sample diagrams. */
export function styleForKind(kind: KindDefinition): string {
  const first = kind.shapes[0];
  const colour = AWS_COLOURS.find(([re]) => re.test(kind.kind))?.[1] ?? '#232F3E';
  const common = `outlineConnect=0;fontColor=#232F3E;gradientColor=none;fillColor=${colour};strokeColor=none;dashed=0;verticalLabelPosition=bottom;verticalAlign=top;align=center;html=1;fontSize=12;fontStyle=0;aspect=fixed;pointerEvents=1;`;
  if (first === undefined) return GENERIC_STYLE;
  // draw.io writes `sketch=0` first for the shapes of its newer libraries; the bus is one of them.
  if (typeof first === 'string') return `${/^aws\.events\.bus$/.test(kind.kind) ? 'sketch=0;' : ''}${common}shape=${first};`;
  if ('resIcon' in first) {
    return `sketch=0;outlineConnect=0;fontColor=#232F3E;gradientColor=none;fillColor=${colour};strokeColor=#ffffff;dashed=0;verticalLabelPosition=bottom;verticalAlign=top;align=center;html=1;fontSize=12;fontStyle=0;aspect=fixed;shape=mxgraph.aws4.resourceIcon;resIcon=${first.resIcon};`;
  }
  return `sketch=0;outlineConnect=0;fontColor=#232F3E;gradientColor=none;html=1;whiteSpace=wrap;fontSize=12;fontStyle=0;shape=mxgraph.aws4.group;grIcon=${first.grIcon};strokeColor=#232F3E;fillColor=none;verticalAlign=top;align=left;spacingLeft=30;dashed=0;`;
}

export const GENERIC_STYLE = 'rounded=1;whiteSpace=wrap;html=1;fillColor=#f5f5f5;strokeColor=#666666;fontColor=#333333;fontSize=12;';
export const EDGE_STYLE = 'edgeStyle=orthogonalEdgeStyle;rounded=0;orthogonalLoop=1;jettySize=auto;html=1;startArrow=none;startFill=0;strokeColor=#000000;';
/** An arrow that still has to be confirmed. */
export const LIKELY_EDGE_STYLE = `${EDGE_STYLE}dashed=1;dashPattern=8 4;strokeColor=#B85450;fontColor=#B85450;`;

function wrapped(id: string, label: string, properties: Record<string, string> | undefined, cellAttributes: string, geometry: string): string {
  const entries = Object.entries(properties ?? {})
    .filter(([k]) => PROPERTY_NAME.test(k) && !RESERVED.has(k))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (entries.length === 0) return `        <mxCell id="${escapeAttribute(id)}" value="${escapeAttribute(label)}" ${cellAttributes}>\n          ${geometry}\n        </mxCell>`;
  const attributes = entries.map(([k, v]) => ` ${k}="${escapeAttribute(v)}"`).join('');
  return `        <object label="${escapeAttribute(label)}"${attributes} id="${escapeAttribute(id)}">\n          <mxCell ${cellAttributes}>\n            ${geometry}\n          </mxCell>\n        </object>`;
}

/** `parent` is the layer the cell goes on: `1` in a new file, and whatever the layer is called in an existing one. */
export function shapeXml(shape: DrawioShape, parent = '1'): string {
  const label = shape.sublabel !== undefined ? `${htmlText(shape.label)}<br><font style="font-size: 10px;" color="#666666">${htmlText(shape.sublabel)}</font>` : htmlText(shape.label);
  const geometry = `<mxGeometry x="${Math.round(shape.x)}" y="${Math.round(shape.y)}" width="${Math.round(shape.width)}" height="${Math.round(shape.height)}" as="geometry"/>`;
  return wrapped(shape.id, label, shape.properties, `style="${escapeAttribute(shape.style)}" vertex="1" parent="${escapeAttribute(parent)}"`, geometry);
}

export function edgeXml(edge: DrawioEdge, parent = '1'): string {
  return wrapped(edge.id, htmlText(edge.label), edge.properties, `style="${escapeAttribute(edge.style)}" edge="1" parent="${escapeAttribute(parent)}" source="${escapeAttribute(edge.from)}" target="${escapeAttribute(edge.to)}"`, '<mxGeometry relative="1" as="geometry"/>');
}

/** The text of a `.drawio` file with one `<diagram>` per page. */
export function writeDrawio(pages: DrawioPage[]): string {
  const out: string[] = ['<mxfile host="aws-viz" compressed="false">'];
  for (const page of pages) {
    const right = Math.max(850, ...page.shapes.map((s) => s.x + s.width + 40));
    const bottom = Math.max(1100, ...page.shapes.map((s) => s.y + s.height + 60));
    out.push(`  <diagram id="${escapeAttribute(page.id)}" name="${escapeAttribute(page.name)}">`);
    out.push(`    <mxGraphModel dx="1200" dy="800" grid="1" gridSize="10" guides="1" tooltips="1" connect="1" arrows="1" fold="1" page="1" pageScale="1" pageWidth="${Math.round(right)}" pageHeight="${Math.round(bottom)}" math="0" shadow="0">`);
    out.push('      <root>');
    out.push('        <mxCell id="0"/>');
    out.push('        <mxCell id="1" parent="0"/>');
    for (const shape of page.shapes) out.push(shapeXml(shape));
    for (const edge of page.edges) out.push(edgeXml(edge));
    out.push('      </root>');
    out.push('    </mxGraphModel>');
    out.push('  </diagram>');
  }
  out.push('</mxfile>');
  return out.join('\n') + '\n';
}
