/**
 * Ready-made architectures for `aws-viz init --pattern <name>`. Each is a complete diagram that plans
 * without errors or warnings. The same text is kept as a file in `Sample Files/patterns/`; a test keeps
 * the two equal, because the engine cannot read files and the published package needs the text inside it.
 */
import { EDGE_STYLE, styleForShape } from '../library/styles.js';
import { drawioFile, DrawEdge, DrawShape } from '../library/xml.js';

export interface Pattern {
  name: string;
  title: string;
  description: string;
  /** The text of a `.drawio` file. */
  diagram: string;
}

const STYLE = {
  function: styleForShape('mxgraph.aws4.lambda_function'),
  table: styleForShape('mxgraph.aws4.table'),
  bucket: styleForShape('mxgraph.aws4.bucket'),
  queue: styleForShape('mxgraph.aws4.queue'),
  topic: styleForShape('mxgraph.aws4.topic'),
  bus: styleForShape('mxgraph.aws4.eventbridge_custom_event_bus_resource'),
  schedule: styleForShape('mxgraph.aws4.event_time_based'),
  endpoint: styleForShape('mxgraph.aws4.endpoint'),
  client: styleForShape('mxgraph.aws4.client'),
};
type ShapeType = keyof typeof STYLE;

/** Shapes sit on a grid: a column every 180, a row every 150. */
const COLUMN = 180;
const ROW = 150;
const SIZES: Partial<Record<ShapeType, { width: number; height: number }>> = { bus: { width: 78, height: 69 } };

type ShapeDef = [id: string, type: ShapeType, label: string, column: number, row: number, props?: Record<string, string>];
type EdgeDef = [from: string, to: string, label?: string, route?: string];

function page(name: string, title: string, shapes: ShapeDef[], edges: EdgeDef[]): string {
  const drawn: DrawShape[] = shapes.map(([id, type, label, column, row, props]) => ({
    id,
    style: STYLE[type],
    label,
    x: 40 + column * COLUMN,
    y: 40 + row * ROW,
    ...(SIZES[type] ?? {}),
    ...(props ? { props } : {}),
  }));
  const arrows: DrawEdge[] = edges.map(([from, to, label, route], i) => ({ id: `e${i + 1}`, style: EDGE_STYLE + (route ?? ''), from, to, ...(label ? { label } : {}) }));
  return drawioFile([{ id: name, name: title, shapes: drawn, edges: arrows }]);
}

/** Two arrows between the same two shapes leave and arrive at different heights, so both can be read. */
const UPPER = 'exitX=0;exitY=0.25;exitDx=0;exitDy=0;entryX=1;entryY=0.25;entryDx=0;entryDy=0;';
const LOWER = 'exitX=0;exitY=0.75;exitDx=0;exitDy=0;entryX=1;entryY=0.75;entryDx=0;entryDy=0;';
const BELOW = 'exitX=0.5;exitY=1;exitDx=0;exitDy=0;entryX=0.5;entryY=1;entryDx=0;entryDy=0;';
const TOP_LOOP = 'exitX=0.5;exitY=0;exitDx=0;exitDy=0;entryX=0.5;entryY=0;entryDx=0;entryDy=0;';

export const PATTERNS: Pattern[] = [
  {
    name: 'http-api',
    title: 'HTTP API',
    description: 'A client calls three HTTP routes; each route has its own function, with read or write access to one table.',
    diagram: page(
      'http-api',
      'HTTP API',
      [
        ['client', 'client', '', 0, 1],
        ['list-route', 'endpoint', 'GET /items', 1, 0],
        ['get-route', 'endpoint', 'GET /items/{id}', 1, 1],
        ['create-route', 'endpoint', 'POST /items', 1, 2],
        ['list', 'function', 'List Items', 2, 0],
        ['get', 'function', 'Get Item', 2, 1],
        ['create', 'function', 'Create Item', 2, 2],
        ['items', 'table', 'Items', 3, 1, { partitionKey: 'id', sortKey: 'none', pitr: 'true' }],
      ],
      [
        ['client', 'list-route'],
        ['client', 'get-route'],
        ['client', 'create-route'],
        ['list-route', 'list'],
        ['get-route', 'get'],
        ['create-route', 'create'],
        ['list', 'items', 'read'],
        ['get', 'items', 'read'],
        ['create', 'items', 'write'],
      ],
    ),
  },
  {
    name: 'queue-worker',
    title: 'Queue and worker',
    description: 'A function accepts work over HTTP and puts it on a queue with a dead-letter queue; a worker takes batches, reports the messages that failed, and writes to a table.',
    diagram: page(
      'queue-worker',
      'Queue and worker',
      [
        ['route', 'endpoint', 'POST /orders', 0, 0],
        ['submit', 'function', 'Submit Order', 1, 0],
        ['queue', 'queue', 'Orders Queue', 2, 0, { dlq: 'true', maxReceives: '5' }],
        ['worker', 'function', 'Process Order', 3, 0],
        ['orders', 'table', 'Orders', 4, 0, { partitionKey: 'orderId', sortKey: 'none', pitr: 'true' }],
      ],
      [
        ['route', 'submit'],
        ['submit', 'queue', 'send'],
        ['queue', 'worker', 'batch=10; partial=true'],
        ['worker', 'orders', 'write'],
      ],
    ),
  },
  {
    name: 'fan-out',
    title: 'Fan-out',
    description: 'A function publishes to a topic; two queues each subscribe with a filter, and each has its own worker and dead-letter queue.',
    diagram: page(
      'fan-out',
      'Fan-out',
      [
        ['route', 'endpoint', 'POST /orders', 0, 1],
        ['publish', 'function', 'Publish Order', 1, 1],
        ['topic', 'topic', 'Order Events', 2, 1],
        ['email-queue', 'queue', 'Email Queue', 3, 0, { dlq: 'true' }],
        ['billing-queue', 'queue', 'Billing Queue', 3, 2, { dlq: 'true' }],
        ['email', 'function', 'Send Email', 4, 0],
        ['billing', 'function', 'Create Invoice', 4, 2],
      ],
      [
        ['route', 'publish'],
        ['publish', 'topic', 'publish'],
        ['topic', 'email-queue', 'type=placed\ntype=shipped\nraw=true'],
        ['topic', 'billing-queue', 'type=placed\nraw=true'],
        ['email-queue', 'email', 'batch=10; partial=true'],
        ['billing-queue', 'billing', 'batch=10; partial=true'],
      ],
    ),
  },
  {
    name: 'event-driven',
    title: 'Event-driven',
    description: 'Functions publish to a custom event bus and react to its events through rules with filters; events that cannot be delivered go to a queue.',
    diagram: page(
      'event-driven',
      'Event-driven',
      [
        ['route', 'endpoint', 'POST /orders', 0, 1],
        ['place', 'function', 'Place Order', 1, 1],
        ['bus', 'bus', 'Shop Events', 2, 1],
        ['receipt', 'function', 'Send Receipt', 3, 0],
        ['stock', 'function', 'Reserve Stock', 3, 2],
        ['failed', 'queue', 'Undelivered Events', 2, 3],
      ],
      [
        ['route', 'place'],
        ['place', 'bus', 'publish'],
        ['bus', 'receipt', 'source=shop.orders\ndetail-type=OrderPlaced\ndlq=Undelivered Events'],
        ['bus', 'stock', 'source=shop.orders\ndetail-type=OrderPlaced\ndetail-type=OrderCancelled\ndlq=Undelivered Events'],
        ['stock', 'bus', 'publish', 'exitX=0;exitY=0.75;exitDx=0;exitDy=0;entryX=0.5;entryY=1;entryDx=0;entryDy=0;'],
      ],
    ),
  },
  {
    name: 'image-resize',
    title: 'Image resizing',
    description: 'A client uploads to a bucket under in/; a function is started for each upload, writes the result to the same bucket under out/ and records it in a table. The events go through EventBridge, which avoids a circular dependency.',
    diagram: page(
      'image-resize',
      'Image resizing',
      [
        ['client', 'client', '', 0, 0],
        ['images', 'bucket', 'Images', 1, 0, { public: 'false' }],
        ['resize', 'function', 'Resize Image', 3, 0, { memory: '1024', timeout: '60' }],
        ['metadata', 'table', 'Image Metadata', 4, 0, { partitionKey: 'key', sortKey: 'none' }],
      ],
      [
        ['client', 'images', 'upload'],
        ['images', 'resize', 'prefix=in/', TOP_LOOP],
        ['resize', 'images', 'read\nprefix=in/', UPPER],
        ['resize', 'images', 'write\nprefix=out/', LOWER],
        ['resize', 'metadata', 'write'],
      ],
    ),
  },
  {
    name: 'websocket-chat',
    title: 'WebSocket chat',
    description: 'A WebSocket API with $connect, $disconnect and sendMessage routes. Connections are kept in a table; messages go through a queue to a function that sends them to everyone connected.',
    diagram: page(
      'websocket-chat',
      'WebSocket chat',
      [
        ['client', 'client', '', 0, 1],
        ['chat', 'endpoint', 'Chat', 1, 1],
        ['connect', 'function', 'On Connect', 2, 0],
        ['disconnect', 'function', 'On Disconnect', 2, 1],
        ['send', 'function', 'Send Message', 2, 2],
        ['connections', 'table', 'Connections', 4, 0, { partitionKey: 'connectionId', sortKey: 'none', ttl: 'expiresAt' }],
        ['messages', 'queue', 'Messages', 3, 2, { dlq: 'true' }],
        ['broadcast', 'function', 'Broadcast', 4, 2],
      ],
      [
        ['client', 'chat'],
        ['chat', 'connect', '$connect'],
        ['chat', 'disconnect', '$disconnect'],
        ['chat', 'send', 'sendMessage'],
        ['connect', 'connections', 'write'],
        ['disconnect', 'connections', 'write'],
        ['send', 'messages', 'send'],
        ['messages', 'broadcast', 'batch=10; partial=true'],
        ['broadcast', 'connections', 'readwrite'],
        // The messages go through a queue, so a slow or failing broadcast never holds up the sender.
        ['broadcast', 'chat', 'send', BELOW],
      ],
    ),
  },
  {
    name: 'scheduled-job',
    title: 'Scheduled job',
    description: 'A schedule starts a function every night; it reads a table and writes a report to a bucket.',
    diagram: page(
      'scheduled-job',
      'Scheduled job',
      [
        ['schedule', 'schedule', 'Every Night', 0, 0, { expression: 'cron(0 2 * * ? *)' }],
        ['report', 'function', 'Build Report', 1, 0, { timeout: '5m', memory: '512' }],
        ['orders', 'table', 'Orders', 2, 0, { partitionKey: 'orderId', sortKey: 'none' }],
        ['reports', 'bucket', 'Reports', 2, 1, { public: 'false', expireAfter: '365d' }],
      ],
      [
        ['schedule', 'report'],
        ['report', 'orders', 'read'],
        ['report', 'reports', 'write\nprefix=reports/'],
      ],
    ),
  },
  {
    name: 'stream-processor',
    title: 'Stream processor',
    description: 'Every change to a table goes through its stream to a function, which archives the changes in a bucket. The function reports the records that failed, so only those are retried.',
    diagram: page(
      'stream-processor',
      'Stream processor',
      [
        ['route', 'endpoint', 'PUT /orders/{id}', 0, 0],
        ['save', 'function', 'Save Order', 1, 0],
        ['orders', 'table', 'Orders', 2, 0, { partitionKey: 'orderId', sortKey: 'none', streamView: 'NEW_AND_OLD_IMAGES', pitr: 'true' }],
        ['archive', 'function', 'Archive Changes', 3, 0],
        ['history', 'bucket', 'Order History', 4, 0, { public: 'false', versioning: 'false' }],
      ],
      [
        ['route', 'save'],
        ['save', 'orders', 'write'],
        ['orders', 'archive', 'stream\nbatch=100\nretries=3\npartial=true'],
        ['archive', 'history', 'write\nprefix=changes/'],
      ],
    ),
  },
];

/** The patterns, by name. */
export function listPatterns(): Pattern[] {
  return [...PATTERNS].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

export function getPattern(name: string): Pattern | undefined {
  const wanted = name.trim().toLowerCase();
  return PATTERNS.find((p) => p.name === wanted);
}

/** One line per pattern, for `aws-viz patterns`. */
export function formatPatterns(patterns: Pattern[] = listPatterns()): string {
  const width = Math.max(0, ...patterns.map((p) => p.name.length));
  return patterns.map((p) => `  ${p.name.padEnd(width)}  ${p.description}`).join('\n') + '\n';
}
