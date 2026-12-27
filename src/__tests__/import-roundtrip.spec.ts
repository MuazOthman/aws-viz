import * as fs from 'fs';
import * as path from 'path';
import { importToDrawio } from '../core/import/index.js';
import { defaultCatalog } from '../core/kinds/index.js';
import { LOCK_FILE_NAME } from '../core/lock.js';
import type { AppModel } from '../core/model.js';
import { normaliseLabel } from '../core/names.js';
import { stableStringify } from '../core/util.js';
import { readYaml } from '../core/yaml/cfn.js';
import { drawio, memoryProject, TestPage } from '../testing.js';

/**
 * The round trip: diagram → template (the engine) → diagram (import) → model, compared with the first model.
 *
 * What a template cannot give back is listed here, and nowhere else. The comparison below is exact apart
 * from these:
 *
 *  K1  Labels. A shape comes back named by its logical ID ("Get Items" returns as "GetItems"). The logical ID,
 *      and so everything generated, is the same. HTTP routes keep their label, because the route is the label.
 *  K2  Clients. A client is documentation and leaves nothing in a template, so a client and its arrow to an
 *      endpoint do not come back. A client that uploads to a bucket leaves a CORS rule; it comes back as one
 *      shape called "Client", whatever it was called.
 *  K3  Names in options. `dlq=<name>` comes back with the logical ID of the queue, not its label.
 *  K4  A WebSocket arrow without a label handles $default; it comes back labelled `$default`.
 *  K5  `async=true` on a function-to-function arrow is used only by handler code, so it does not come back.
 */
const catalog = defaultCatalog();
const SAMPLES = path.join(import.meta.dirname, '..', '..', 'Sample Files');

interface Comparable {
  resources: string[];
  settings: Record<string, Record<string, unknown>>;
  connections: string[];
  grants: string[];
}

function comparable(model: AppModel): Comparable {
  // K2: clients are compared separately.
  const resources = model.resources.filter((r) => r.kind !== 'client');
  const name = new Map(model.resources.map((r) => [r.id, r.logicalId]));
  const kept = new Set(resources.map((r) => r.id));
  // K3: a queue named in an option is compared by what it resolves to.
  const options = (o: Record<string, unknown>) => (typeof o['dlq'] === 'string' ? { ...o, dlq: normaliseLabel(o['dlq']) } : o);
  const connections = model.connections.filter((c) => kept.has(c.from) && kept.has(c.to));
  return {
    resources: resources.map((r) => `${r.kind} ${r.logicalId}`).sort(),
    settings: Object.fromEntries(resources.map((r) => [r.logicalId, options(r.settings)])),
    connections: connections.map((c) => stableStringify([name.get(c.from), name.get(c.to), c.intent, options(c.options), c.filters])).sort(),
    grants: connections.flatMap((c) => c.grants.map((g) => stableStringify([name.get(g.principal), g.actions, g.resources, g.conditions ?? null, name.get(g.target ?? ''), g.scope ?? null]))).sort(),
  };
}

function roundTrip(diagram: string) {
  const project = memoryProject({ 'app.drawio': diagram });
  const first = project.generate();
  expect(first.blocked).toBe(false);
  const template = project.files['template.yaml'];
  const read = readYaml(template);
  expect(read.errors).toEqual([]);
  const { drawio: imported, result } = importToDrawio(template, { catalog, file: 'template.yaml' });
  const second = memoryProject({ 'app.drawio': imported }).plan();
  return { project, first, second, imported, result, template };
}

describe('every sample diagram survives diagram → template → diagram', () => {
  const samples = fs.readdirSync(SAMPLES).filter((f) => f.endsWith('.drawio'));
  test('there are samples to check', () => expect(samples.length).toBeGreaterThanOrEqual(7));

  test.each(samples)('%s', (sample) => {
    const { first, second, result, project, imported } = roundTrip(fs.readFileSync(path.join(SAMPLES, sample), 'utf-8'));
    // Nothing in a template written by aws-viz is unknown, guessed or left out.
    expect(result.notes).toEqual([]);
    expect(result.resources.filter((r) => !r.managed)).toEqual([]);
    expect(result.connections.filter((c) => c.confidence !== 'certain')).toEqual([]);
    // The imported diagram is as valid as the original.
    expect(second.changeSet.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    expect(comparable(second.model)).toEqual(comparable(first.model));

    // K2, stated exactly: the only clients that return are upload clients, as one shape called "Client".
    const uploads = first.model.connections.filter((c) => c.intent === 'upload').map((c) => first.model.resources.find((r) => r.id === c.to)!.logicalId).sort();
    const returned = second.model.connections.filter((c) => c.intent === 'upload').map((c) => second.model.resources.find((r) => r.id === c.to)!.logicalId).sort();
    expect(returned).toEqual([...new Set(uploads)]);
    expect(second.model.resources.filter((r) => r.kind === 'client').map((r) => r.label)).toEqual(uploads.length > 0 ? ['Client'] : []);

    // Import, then generate into the project that already has the template: nothing in the template changes.
    const again = memoryProject({ ...project.files, 'app.drawio': imported }).plan();
    expect(again.changeSet.conflicts).toEqual([]);
    expect(again.changeSet.files.map((f) => f.path)).toEqual([LOCK_FILE_NAME]);
    // The only resource changes are clients that left no trace (K2); they are virtual, so no file changes.
    const lostClients = first.model.resources.filter((r) => r.kind === 'client' && !(uploads.length > 0 && r.logicalId === 'Client')).map((r) => r.logicalId).sort();
    expect(again.changeSet.resources.filter((r) => r.op !== 'relabel').map((r) => `${r.op} ${r.kind} ${r.logicalId}`).sort()).toEqual(
      lostClients.map((id) => `remove client ${id}`).concat(uploads.length > 0 && !first.model.resources.some((r) => r.kind === 'client' && r.logicalId === 'Client') ? ['add client Client'] : []).sort(),
    );
    expect(again.changeSet.permissions).toEqual({ added: [], removed: [] });

    // The same without a lock file, as when a template is imported for the first time.
    const fresh: Record<string, string> = { ...project.files, 'app.drawio': imported };
    delete fresh[LOCK_FILE_NAME];
    const adopted = memoryProject(fresh).plan();
    expect(adopted.changeSet.files.map((f) => f.path)).toEqual([LOCK_FILE_NAME]);
    // Shapes with no resource of their own name (schedules, HTTP routes, clients) are listed as new by the
    // planner, because nothing in the template carries their name. Nothing is written for them.
    expect(adopted.changeSet.resources.every((r) => r.op === 'add' && ['aws.events.schedule', 'aws.apigateway.endpoint', 'client'].includes(r.kind) && r.details.length === 0)).toBe(true);
    expect(adopted.changeSet.resources.map((r) => r.logicalId).filter((id) => read(project.files['template.yaml'], id))).toEqual([]);
  });

  function read(template: string, id: string): boolean {
    const value = readYaml(template).value as { Resources: Record<string, unknown> };
    return id in value.Resources;
  }
});

describe('settings and labels survive the round trip', () => {
  const cases: Record<string, TestPage> = {
    'read and write arrows, table keys, indexes and stream options': {
      shapes: [
        { id: 'f1', type: 'function', label: 'Get Items', props: { runtime: 'nodejs22.x', memory: '512', timeout: '45', architecture: 'arm64', 'env.LOG_LEVEL': 'debug', 'env.FEATURE': 'a b; c', 'tags.team': 'payments', description: 'Reads <items> & "more"' } },
        { id: 'f2', type: 'function', label: 'Put Items', props: { concurrency: '3' } },
        { id: 'f3', type: 'function', label: 'On Change' },
        { id: 't', type: 'table', label: 'Items', props: { partitionKey: 'userId', sortKey: 'createdAt:N', ttl: 'expiresAt', 'index.byEmail': 'email', 'index.byAge': 'age:N,userId', pitr: 'true', streamView: 'NEW_IMAGE', 'tags.owner': 'core' } },
        { id: 't2', type: 'table', label: 'Counters', props: { partitionKey: 'id', sortKey: 'none', billing: 'provisioned', readCapacity: '7', writeCapacity: '2' } },
        { id: 't3', type: 'table', label: 'Plain' },
        { id: 'q', type: 'queue', label: 'Failed Batches' },
      ],
      edges: [
        { from: 'f1', to: 't', label: 'read' },
        { from: 'f2', to: 't', label: 'write' },
        { from: 'f2', to: 't2' },
        { from: 'f3', to: 't3', label: 'readwrite' },
        { from: 't', to: 'f3', label: 'batch=25\nwindow=5\nstart=LATEST\nretries=3\npartial=true\ndlq=Failed Batches' },
      ],
    },
    'buckets: prefixes, delete, list, triggers with filters, settings': {
      shapes: [
        { id: 'b', type: 'bucket', label: 'Uploads', props: { versioning: 'true', expireAfter: '90d', public: 'false', 'tags.class': 'raw' } },
        { id: 'b2', type: 'bucket', label: 'Archive' },
        { id: 'f1', type: 'function', label: 'Resize' },
        { id: 'f2', type: 'function', label: 'Audit' },
        { id: 'f3', type: 'function', label: 'Sweep' },
      ],
      edges: [
        { from: 'b', to: 'f1', label: 'prefix=in/\nsuffix=.jpg' },
        { from: 'f1', to: 'b', label: 'write\nprefix=out/' },
        { from: 'f1', to: 'b2', label: 'read' },
        { from: 'f2', to: 'b2', label: 'read\nprefix=logs/\nlist=true' },
        { from: 'f3', to: 'b2', label: 'delete=true; list=true' },
        { from: 'b2', to: 'f2', label: 's3:ObjectRemoved:*\nprefix=tmp/' },
      ],
    },
    'queues: fifo, visibility, retention, dead-letter queues, consumer options': {
      shapes: [
        { id: 'q1', type: 'queue', label: 'Orders', props: { dlq: 'true', maxReceives: '3', visibility: '120', retention: '4d' } },
        { id: 'q2', type: 'queue', label: 'Jobs', props: { fifo: 'true', dlq: 'true' } },
        { id: 'q3', type: 'queue', label: 'Emails', props: { dlq: 'Parked Emails' } },
        { id: 'q4', type: 'queue', label: 'Parked Emails' },
        { id: 'f1', type: 'function', label: 'Handle Orders', props: { timeout: '60' } },
        { id: 'f2', type: 'function', label: 'Run Jobs' },
        { id: 'f3', type: 'function', label: 'Send Emails' },
      ],
      edges: [
        { from: 'q1', to: 'f1', label: 'batch=5\nwindow=10\npartial=true\nconcurrency=4' },
        { from: 'q2', to: 'f2' },
        { from: 'q3', to: 'f3' },
        { from: 'f1', to: 'q2' },
        { from: 'f1', to: 'q3', label: 'send' },
      ],
    },
    'topics and buses: filters, raw delivery, retries, the default bus': {
      shapes: [
        { id: 't', type: 'topic', label: 'Order Events' },
        { id: 't2', type: 'topic', label: 'Ticks', props: { fifo: 'true' } },
        { id: 'q', type: 'queue', label: 'Billing', props: { dlq: 'true' } },
        { id: 'q2', type: 'queue', label: 'Undelivered' },
        { id: 'bus', type: 'bus', label: 'Shop' },
        { id: 'def', type: 'bus', label: 'default' },
        { id: 'f1', type: 'function', label: 'Notify' },
        { id: 'f2', type: 'function', label: 'Publisher' },
        { id: 'f3', type: 'function', label: 'On Paid' },
        { id: 'f4', type: 'function', label: 'On Aws Event' },
      ],
      edges: [
        { from: 't', to: 'f1', label: 'type=created\ntype=updated\nregion=eu' },
        { from: 't', to: 'q', label: 'raw=true\nkind=invoice' },
        { from: 'f2', to: 't' },
        { from: 'f2', to: 't2', label: 'publish' },
        { from: 'f2', to: 'bus' },
        { from: 'f2', to: 'def' },
        { from: 'bus', to: 'f3', label: 'source=orders\ndetail-type=OrderPaid\ndetail.status=paid\ndetail.customer.tier=gold\nretries=2\ndlq=Undelivered' },
        { from: 'def', to: 'f4', label: 'source=aws.ec2' },
      ],
    },
    'APIs, schedules and functions that call each other': {
      shapes: [
        { id: 'ws', type: 'endpoint', label: 'Chat' },
        { id: 'h1', type: 'endpoint', label: 'GET /items/{id}' },
        { id: 'h2', type: 'endpoint', label: 'any /{proxy+}' },
        { id: 's1', type: 'schedule', label: 'Every Five', props: { expression: 'rate(5 minutes)' } },
        { id: 's2', type: 'schedule', label: 'Nightly', props: { expression: 'cron(0 2 * * ? *)', timezone: 'Asia/Dubai' } },
        { id: 'f1', type: 'function', label: 'On Connect' },
        { id: 'f2', type: 'function', label: 'On Message' },
        { id: 'f3', type: 'function', label: 'Get Item' },
        { id: 'f4', type: 'function', label: 'Fallback' },
        { id: 'f5', type: 'function', label: 'Cleanup' },
      ],
      edges: [
        { from: 'ws', to: 'f1', label: '$connect' },
        { from: 'ws', to: 'f1', label: '$disconnect' },
        { from: 'ws', to: 'f2', label: 'sendMessage' },
        { from: 'f2', to: 'ws', label: 'send' },
        { from: 'h1', to: 'f3' },
        { from: 'h2', to: 'f4' },
        { from: 's1', to: 'f5' },
        { from: 's2', to: 'f5' },
        { from: 's2', to: 'f4' },
        { from: 'f3', to: 'f5', label: 'invoke' },
      ],
    },
  };

  test.each(Object.keys(cases))('%s', (name) => {
    const { first, second, result } = roundTrip(drawio(cases[name]));
    expect(result.notes).toEqual([]);
    expect(result.resources.filter((r) => !r.managed)).toEqual([]);
    expect(result.connections.filter((c) => c.confidence !== 'certain')).toEqual([]);
    expect(second.changeSet.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    expect(comparable(second.model)).toEqual(comparable(first.model));
    // K1: the label is the logical ID, except for HTTP routes.
    for (const r of second.model.resources) {
      const original = first.model.resources.find((x) => x.logicalId === r.logicalId)!;
      if (r.kind === 'aws.apigateway.endpoint' && original.settings['apiType'] === 'http') expect(r.label.toLowerCase()).toBe(original.label.toLowerCase());
      else if (r.label !== 'default') expect(r.label).toBe(r.logicalId);
    }
    // The templates the two diagrams generate are the same, value for value.
    expect(second.template).toEqual(first.template);
  });

  test('the generated template is the same when the diagram has every kind at once (web-app1 plus settings)', () => {
    const all: TestPage = { shapes: Object.values(cases).flatMap((c, i) => c.shapes.map((s) => ({ ...s, id: `p${i}${s.id}` }))), edges: Object.values(cases).flatMap((c, i) => (c.edges ?? []).map((e) => ({ ...e, from: `p${i}${e.from}`, to: `p${i}${e.to}` }))) };
    const { first, second, result } = roundTrip(drawio(all));
    expect(result.notes).toEqual([]);
    expect(comparable(second.model)).toEqual(comparable(first.model));
    expect(second.template).toEqual(first.template);
  });
});

describe('known differences, one test each', () => {
  test('K2: a client that only documents an endpoint does not come back; an upload client comes back as "Client"', () => {
    const { first, second } = roundTrip(
      drawio({
        shapes: [
          { id: 'c', type: 'client', label: 'Browser' },
          { id: 'e', type: 'endpoint', label: 'GET /a' },
          { id: 'f', type: 'function', label: 'A' },
          { id: 'b', type: 'bucket', label: 'Files' },
        ],
        edges: [
          { from: 'c', to: 'e' },
          { from: 'e', to: 'f' },
          { from: 'c', to: 'b', label: 'upload' },
        ],
      }),
    );
    expect(first.model.resources.filter((r) => r.kind === 'client').map((r) => r.label)).toEqual(['Browser']);
    expect(second.model.resources.filter((r) => r.kind === 'client').map((r) => r.label)).toEqual(['Client']);
    expect(second.model.connections.filter((c) => c.intent === 'document')).toEqual([]);
    expect(second.model.connections.filter((c) => c.intent === 'upload')).toHaveLength(1);
    expect(second.template).toEqual(first.template);
  });

  test('K4: a WebSocket arrow without a label comes back labelled $default', () => {
    const { first, second } = roundTrip(
      drawio({
        shapes: [{ id: 'ws', type: 'endpoint', label: 'Chat' }, { id: 'f', type: 'function', label: 'Any' }, { id: 'g', type: 'function', label: 'Connect' }],
        edges: [{ from: 'ws', to: 'f' }, { from: 'ws', to: 'g', label: '$connect' }],
      }),
    );
    expect(first.model.connections.map((c) => c.options['words'])).toEqual([undefined, ['$connect']]);
    expect(second.model.connections.map((c) => c.options['words'])).toEqual([['$default'], ['$connect']]);
    expect(second.template).toEqual(first.template);
  });

  test('K5: async=true on an invoke arrow does not come back', () => {
    const { first, second } = roundTrip(drawio({ shapes: [{ id: 'a', type: 'function', label: 'A' }, { id: 'b', type: 'function', label: 'B' }], edges: [{ from: 'a', to: 'b', label: 'invoke\nasync=true' }] }));
    expect(first.model.connections[0].options['async']).toBe(true);
    expect(second.model.connections[0].options['async']).toBeUndefined();
    expect(second.template).toEqual(first.template);
  });
});
