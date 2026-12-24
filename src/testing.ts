/**
 * Helpers for building small draw.io diagrams in tests and examples.
 * Not part of the public API.
 */
import { normaliseConfig, Config } from './core/config';
import { defaultCatalog } from './core/kinds';
import type { Catalog } from './core/kinds';
import { plan, Plan, PlanInput } from './core/plan';

const SHAPES: Record<string, string> = {
  function: 'shape=mxgraph.aws4.lambda_function;',
  table: 'shape=mxgraph.aws4.table;',
  bucket: 'shape=mxgraph.aws4.bucket;',
  queue: 'shape=mxgraph.aws4.queue;',
  topic: 'shape=mxgraph.aws4.topic;',
  bus: 'shape=mxgraph.aws4.eventbridge_custom_event_bus_resource;',
  schedule: 'shape=mxgraph.aws4.event_time_based;',
  endpoint: 'shape=mxgraph.aws4.endpoint;',
  client: 'shape=mxgraph.aws4.client;',
  box: 'rounded=0;whiteSpace=wrap;html=1;',
  text: 'text;html=1;',
};

export interface TestShape {
  id: string;
  /** A short name from the table above, or a full draw.io style ending in `;`. */
  type: string;
  label?: string;
  props?: Record<string, string>;
  parent?: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  /** Extra style, for example `fillColor=#76608A;`. */
  style?: string;
}

export interface TestEdge {
  id?: string;
  from?: string;
  to?: string;
  label?: string;
  props?: Record<string, string>;
}

export interface TestPage {
  id?: string;
  name?: string;
  shapes: TestShape[];
  edges?: TestEdge[];
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/\n/g, '&#10;');

function cellXml(id: string, label: string, attrs: string, props: Record<string, string> | undefined, geometry: string): string {
  if (props && Object.keys(props).length > 0) {
    const p = Object.entries(props).map(([k, v]) => ` ${k}="${esc(v)}"`).join('');
    return `<object id="${esc(id)}" label="${esc(label)}"${p}><mxCell ${attrs}>${geometry}</mxCell></object>`;
  }
  return `<mxCell id="${esc(id)}" value="${esc(label)}" ${attrs}>${geometry}</mxCell>`;
}

/** Builds the text of a draw.io file from a short description. */
export function drawio(pages: TestPage | TestPage[]): string {
  const list = Array.isArray(pages) ? pages : [pages];
  const out = list.map((page, i) => {
    const cells = ['<mxCell id="0"/>', '<mxCell id="1" parent="0"/>'];
    page.shapes.forEach((s, n) => {
      const style = (SHAPES[s.type] ?? s.type) + (s.style ?? '');
      const geometry = `<mxGeometry x="${s.x ?? 40 + (n % 5) * 160}" y="${s.y ?? 40 + Math.floor(n / 5) * 140}" width="${s.width ?? 78}" height="${s.height ?? 78}" as="geometry"/>`;
      cells.push(cellXml(s.id, s.label ?? '', `style="${esc(style)}" vertex="1" parent="${esc(s.parent ?? '1')}"`, s.props, geometry));
    });
    (page.edges ?? []).forEach((e, n) => {
      const ends = `${e.from !== undefined ? ` source="${esc(e.from)}"` : ''}${e.to !== undefined ? ` target="${esc(e.to)}"` : ''}`;
      cells.push(cellXml(e.id ?? `e${n + 1}`, (e.label ?? '').replace(/\n/g, '<br>'), `style="edgeStyle=orthogonalEdgeStyle;html=1;" edge="1" parent="1"${ends}`, e.props, '<mxGeometry relative="1" as="geometry"/>'));
    });
    return `<diagram id="${esc(page.id ?? `page${i + 1}`)}" name="${esc(page.name ?? `Page-${i + 1}`)}"><mxGraphModel><root>${cells.join('')}</root></mxGraphModel></diagram>`;
  });
  return `<mxfile host="test">${out.join('')}</mxfile>`;
}

export interface MemoryProject {
  files: Record<string, string>;
  /** Plans from the diagram in `files[diagram]` and returns the plan. */
  plan(options?: Partial<PlanInput>): Plan;
  /** Plans and, unless blocked, writes the result into `files`. */
  generate(options?: Partial<PlanInput>): Plan;
}

/** An in-memory project: files are a plain object, so tests need no disk. */
export function memoryProject(files: Record<string, string>, config: unknown = undefined, catalog: Catalog = defaultCatalog(), diagram = 'app.drawio'): MemoryProject {
  const resolved: Config = normaliseConfig(config);
  const project: MemoryProject = {
    files,
    plan(options = {}) {
      return plan({ diagrams: [{ file: diagram, text: files[diagram] }], config: resolved, catalog, read: (p) => files[p], ...options });
    },
    generate(options = {}) {
      const p = project.plan(options);
      if (!p.blocked) {
        Object.assign(files, p.writes);
        for (const d of p.deletes) delete files[d];
      }
      return p;
    },
  };
  return project;
}

/** Rewrites an uncompressed draw.io file the way draw.io stores compressed pages. */
export function compressDrawio(text: string, markAttribute = true): string {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const pako = require('pako') as typeof import('pako');
  const out = text.replace(/(<diagram\b[^>]*>)([\s\S]*?)(<\/diagram>)/g, (_m, open: string, body: string, close: string) => {
    const deflated = pako.deflateRaw(new TextEncoder().encode(encodeURIComponent(body)));
    let binary = '';
    for (const b of deflated) binary += String.fromCharCode(b);
    return `${open}${btoa(binary)}${close}`;
  });
  return markAttribute ? out.replace('<mxfile ', '<mxfile compressed="true" ') : out;
}
