/**
 * The aws-viz shape library for draw.io: every kind aws-viz knows as a ready-made shape whose settings are
 * already filled in as properties, a few common recipes, and arrows with their labels written.
 *
 * The file format is draw.io's custom library: `<mxlibrary>` around a JSON array, each entry holding the
 * XML of an `mxGraphModel`. draw.io accepts that XML as it is, or deflated and base64-encoded.
 */
import * as pako from 'pako';
import type { Catalog, KindDefinition } from '../kinds/registry.js';
import { COMMON_SETTINGS } from '../kinds/registry.js';
import { EDGE_STYLE, styleForKind } from './styles.js';
import { DrawEdge, DrawShape, graphModel, xmlAttribute } from './xml.js';

export { styleForKind, styleForShape, EDGE_STYLE } from './styles.js';
export { drawioFile, graphModel, cellLines, xmlAttribute } from './xml.js';
export type { DrawShape, DrawEdge, DrawPage } from './xml.js';

export interface LibraryEntry {
  /** The name draw.io shows under the entry. */
  title: string;
  w: number;
  h: number;
  /** The cells of the entry. The first shape is the one the entry is about. */
  shapes: DrawShape[];
  edges: DrawEdge[];
  /** The kind the first shape is read as. Absent for arrows. */
  kind?: string;
  /** For arrows: the kinds it is meant to join, and what its label says. */
  arrow?: { from: string; to: string; label: string };
  /** What the shape needs around it before aws-viz accepts it: on its own it is reported as incomplete. */
  needs?: Need[];
}

/**
 * What a shape needs before aws-viz accepts it without comment: an arrow, a container around it, or a
 * setting only its owner can fill in (`code` is what aws-viz reports until then).
 */
export type Need = { arrowTo: string } | { arrowFrom: string } | { inside: string } | { setting: string; code: string };

/** Kinds that mean nothing alone. The library still offers them; the README says what to add. */
const NEEDS: Record<string, Need[]> = {
  'aws.cloudfront.distribution': [{ arrowTo: 'aws.s3.bucket' }],
  'aws.firehose.stream': [{ arrowTo: 'aws.s3.bucket' }],
  'aws.pipes.pipe': [{ arrowFrom: 'aws.sqs.queue' }, { arrowTo: 'aws.lambda.function' }],
  'aws.rds.cluster': [{ inside: 'aws.vpc' }],
  'aws.stepfunctions.workflow': [{ arrowTo: 'aws.lambda.function' }],
  'aws.ecs.service': [{ inside: 'aws.vpc' }],
  'aws.elb.loadbalancer': [{ inside: 'aws.vpc' }, { arrowTo: 'aws.ecs.service' }, { setting: 'certificate', code: 'AVZ360' }],
};

/** The name a new shape gets. An endpoint's name is its route, so it has to be one. */
const LABELS: Record<string, string> = {
  'aws.lambda.function': 'My Function',
  'aws.dynamodb.table': 'Items',
  'aws.s3.bucket': 'Files',
  'aws.sqs.queue': 'Jobs',
  'aws.sns.topic': 'Notifications',
  'aws.events.bus': 'Events',
  'aws.events.schedule': 'Every Day',
  'aws.apigateway.endpoint': 'GET /items',
  client: 'Client',
  'aws.vpc': 'VPC',
};

/**
 * Values written on a new shape besides the defaults its kind declares and the examples of settings it
 * requires. Each is what aws-viz would use anyway, or a placeholder to replace, so that dropping the
 * shape into a diagram changes nothing until a value is edited.
 */
const EXTRA: Record<string, Record<string, string>> = {
  'aws.lambda.function': { memory: '128', timeout: '29' },
  'aws.s3.bucket': { versioning: 'false' },
  'aws.sqs.queue': { fifo: 'false' },
  'aws.sns.topic': { fifo: 'false' },
  'aws.events.schedule': { expression: 'rate(1 day)' },
  'aws.ssm.parameter': { value: 'change-me' },
};

/** Shapes that are not square in draw.io's palette. */
const SIZES: Record<string, { w: number; h: number }> = {
  'aws.events.bus': { w: 78, h: 69 },
  'aws.ssm.parameter': { w: 75, h: 78 },
};
const CONTAINER_SIZE = { w: 320, h: 200 };

function defaultsOf(kind: KindDefinition): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, spec] of Object.entries(kind.settings)) {
    if (name in COMMON_SETTINGS || spec.type === 'map') continue;
    if (spec.default !== undefined) out[name] = String(spec.default);
    // A setting the kind cannot do without is filled in with the example its documentation gives.
    else if (/\bRequired\b/.test(spec.doc) && spec.example !== undefined) out[name] = spec.example;
  }
  return { ...out, ...(EXTRA[kind.kind] ?? {}) };
}

function sizeOf(kind: KindDefinition): { w: number; h: number } {
  return kind.container ? CONTAINER_SIZE : SIZES[kind.kind] ?? { w: 78, h: 78 };
}

function shapeOf(kind: KindDefinition, id: string, label: string, props: Record<string, string>, at: Partial<DrawShape> = {}): DrawShape {
  const size = sizeOf(kind);
  return { id, style: styleForKind(kind), label, ...(Object.keys(props).length > 0 ? { props } : {}), width: size.w, height: size.h, ...at };
}

interface Recipe {
  title: string;
  kind: string;
  label: string;
  props: Record<string, string>;
}

const RECIPES: Recipe[] = [
  { title: 'Queue with dead-letter queue', kind: 'aws.sqs.queue', label: 'Jobs', props: { dlq: 'true', maxReceives: '5' } },
  { title: 'FIFO queue', kind: 'aws.sqs.queue', label: 'Ordered Jobs', props: { fifo: 'true', dlq: 'true', maxReceives: '5' } },
  { title: 'Table with TTL and point-in-time recovery', kind: 'aws.dynamodb.table', label: 'Sessions', props: { partitionKey: 'PK', sortKey: 'SK', ttl: 'expiresAt', pitr: 'true' } },
  { title: 'Function (arm64, 512 MB)', kind: 'aws.lambda.function', label: 'My Function', props: { architecture: 'arm64', memory: '512', timeout: '29' } },
  { title: 'Schedule every 5 minutes', kind: 'aws.events.schedule', label: 'Every 5 Minutes', props: { expression: 'rate(5 minutes)' } },
  { title: 'Private bucket', kind: 'aws.s3.bucket', label: 'Private Files', props: { public: 'false', versioning: 'true', expireAfter: '90d' } },
];

interface ArrowRecipe {
  title: string;
  from: string;
  to: string;
  label: string;
}

const ARROWS: ArrowRecipe[] = [
  { title: 'Read-only access', from: 'aws.lambda.function', to: 'aws.dynamodb.table', label: 'read' },
  { title: 'Write-only access', from: 'aws.lambda.function', to: 'aws.dynamodb.table', label: 'write' },
  { title: 'Queue consumer with partial failures', from: 'aws.sqs.queue', to: 'aws.lambda.function', label: 'batch=10; partial=true' },
  { title: 'Filtered event rule', from: 'aws.events.bus', to: 'aws.lambda.function', label: 'source=orders; detail-type=OrderPlaced' },
  { title: 'Bucket trigger for a folder', from: 'aws.s3.bucket', to: 'aws.lambda.function', label: 'prefix=uploads/' },
];

/** Every entry of the library, in the order draw.io shows them: kinds, then recipes, then arrows. */
export function shapeLibraryEntries(catalog: Catalog): LibraryEntry[] {
  const entries: LibraryEntry[] = [];
  for (const kind of catalog.kinds) {
    if (kind.shapes.length === 0) continue;
    const size = sizeOf(kind);
    entries.push({ title: kind.title, ...size, shapes: [shapeOf(kind, '2', LABELS[kind.kind] ?? kind.title, defaultsOf(kind))], edges: [], kind: kind.kind, ...(NEEDS[kind.kind] ? { needs: NEEDS[kind.kind] } : {}) });
  }
  for (const recipe of RECIPES) {
    const kind = catalog.kind(recipe.kind);
    if (!kind) continue;
    entries.push({ title: recipe.title, ...sizeOf(kind), shapes: [shapeOf(kind, '2', recipe.label, recipe.props)], edges: [], kind: kind.kind });
  }
  const vpc = catalog.kind('aws.vpc');
  const fn = catalog.kind('aws.lambda.function');
  if (vpc && fn) {
    // Children are positioned relative to the container that holds them.
    entries.push({
      title: 'VPC with a function inside',
      ...CONTAINER_SIZE,
      shapes: [shapeOf(vpc, '2', 'VPC', defaultsOf(vpc), { x: 0, y: 0 }), shapeOf(fn, '3', 'My Function', defaultsOf(fn), { x: 121, y: 50, parent: '2' })],
      edges: [],
      kind: vpc.kind,
    });
  }
  for (const arrow of ARROWS) {
    if (!catalog.rule(arrow.from, arrow.to)) continue;
    entries.push({
      title: arrow.title,
      w: 160,
      h: 0,
      shapes: [],
      edges: [{ id: '2', style: EDGE_STYLE, label: arrow.label, ends: { x1: 0, y1: 0, x2: 160, y2: 0 } }],
      arrow: { from: arrow.from, to: arrow.to, label: arrow.label },
    });
  }
  return entries;
}

/** The XML of one entry: what draw.io inserts when the entry is dragged into a diagram. */
export function entryXml(entry: LibraryEntry): string {
  return graphModel({ shapes: entry.shapes, edges: entry.edges });
}

/** draw.io's encoding of a compressed entry: URL-encode, deflate without a header, base64. */
function compress(xml: string): string {
  const bytes = pako.deflateRaw(new TextEncoder().encode(encodeURIComponent(xml)));
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

export interface ShapeLibraryOptions {
  /** Store each entry deflated and base64-encoded, as draw.io does when compression is on. Default: plain XML. */
  compressed?: boolean;
}

/**
 * The text of the draw.io library file. The JSON is the text of the `<mxlibrary>` element, so its
 * `<`, `>` and `&` are escaped once more for XML, exactly as draw.io writes its own libraries.
 */
export function buildShapeLibrary(catalog: Catalog, options: ShapeLibraryOptions = {}): string {
  const entries = shapeLibraryEntries(catalog).map((entry) => {
    const xml = entryXml(entry);
    return { xml: options.compressed ? compress(xml) : xml, w: entry.w, h: entry.h, title: entry.title, aspect: 'fixed' };
  });
  const json = '[\n' + entries.map((e) => '  ' + JSON.stringify(e)).join(',\n') + '\n]';
  const text = json.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<mxlibrary title="${xmlAttribute('aws-viz')}">${text}</mxlibrary>\n`;
}
