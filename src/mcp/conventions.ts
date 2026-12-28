import type { Catalog, ConnectionRule, KindDefinition, ShapeMatcher } from '../core/kinds/registry.js';
import { COMMON_SETTINGS } from '../core/kinds/registry.js';
import type { SettingSpec, SettingsSchema } from '../core/settings.js';

/** The exact draw.io style that makes a shape of this matcher. Other style keys (colours, fonts) are free. */
export function styleFor(shape: ShapeMatcher): string {
  if (typeof shape === 'string') return `shape=${shape};`;
  if ('resIcon' in shape) return `shape=mxgraph.aws4.resourceIcon;resIcon=${shape.resIcon};`;
  return `shape=mxgraph.aws4.group;grIcon=${shape.grIcon};`;
}

function settingJson(spec: SettingSpec): Record<string, unknown> {
  const out: Record<string, unknown> = { type: spec.type, doc: spec.doc };
  if ('default' in spec && spec.default !== undefined) out['default'] = spec.default;
  if ('enum' in spec && spec.enum) out['enum'] = spec.enum;
  if ('pattern' in spec && spec.pattern) out['pattern'] = spec.pattern;
  if ('min' in spec && spec.min !== undefined) out['min'] = spec.min;
  if ('max' in spec && spec.max !== undefined) out['max'] = spec.max;
  if (spec.example !== undefined) out['example'] = spec.example;
  return out;
}

const settingsJson = (schema: SettingsSchema): Record<string, unknown> =>
  Object.fromEntries(Object.keys(schema).sort().map((k) => [k, settingJson(schema[k])]));

function ruleJson(r: ConnectionRule): Record<string, unknown> {
  return {
    from: r.from,
    to: r.to,
    intent: r.intent,
    withNoLabel: r.defaultDoc,
    creates: r.creates,
    verbs: Object.fromEntries(Object.entries(r.verbs ?? {}).map(([verb, v]) => [verb, v.doc])),
    ...(r.words ? { otherWords: r.words } : {}),
    options: settingsJson(r.options),
    ...(r.filters ? { otherKeyValuePairs: r.filters === 'event-pattern' ? 'EventBridge event pattern: key=value, with detail.x.y for nested fields' : 'SNS filter policy on message attributes: key=value' } : {}),
  };
}

/** Everything the catalog knows, as data: kinds with their shapes and settings, and the arrows allowed between them. */
export function listServices(catalog: Catalog, kind?: string): Record<string, unknown> {
  const common = new Set(Object.keys(COMMON_SETTINGS));
  const kinds = catalog.kinds.filter((k) => kind === undefined || k.kind === kind);
  return {
    kinds: kinds.map((k) => ({
      kind: k.kind,
      title: k.title,
      summary: k.docs.summary,
      stateful: k.stateful,
      createsAResource: k.virtual !== true,
      nameOptional: k.nameOptional === true,
      drawioStyles: k.shapes.map(styleFor),
      settings: settingsJson(Object.fromEntries(Object.entries(k.settings).filter(([name]) => !common.has(name)))),
      connectsTo: catalog.rulesFrom(k.kind).map((r) => r.to).sort(),
      connectedFrom: catalog.rulesTo(k.kind).map((r) => r.from).sort(),
    })),
    settingsOfEveryShape: settingsJson(COMMON_SETTINGS),
    connections: catalog.rules.filter((r) => kind === undefined || r.from === kind || r.to === kind).map(ruleJson),
    note: 'Two kinds can be connected only in the directions listed under connections. Any other arrow is reported as AVZ301.',
  };
}

const title = (catalog: Catalog, kind: string): string => catalog.kind(kind)?.title ?? kind;

function firstStyle(catalog: Catalog, kind: string, fallback: string): string {
  const k: KindDefinition | undefined = catalog.kind(kind);
  return k && k.shapes.length > 0 ? styleFor(k.shapes[0]) : fallback;
}

/** A small, valid diagram built from the catalog: a function that reads a table. */
export function exampleDiagram(catalog: Catalog): string {
  const fn = firstStyle(catalog, 'aws.lambda.function', 'shape=mxgraph.aws4.lambda_function;');
  const table = firstStyle(catalog, 'aws.dynamodb.table', 'shape=mxgraph.aws4.table;');
  return [
    '<mxfile>',
    '  <diagram id="page1" name="Page-1">',
    '    <mxGraphModel>',
    '      <root>',
    '        <mxCell id="0"/>',
    '        <mxCell id="1" parent="0"/>',
    '        <object id="fn1" label="List Items" memory="256">',
    `          <mxCell style="${fn}" vertex="1" parent="1"><mxGeometry x="40" y="40" width="78" height="78" as="geometry"/></mxCell>`,
    '        </object>',
    `        <mxCell id="tb1" value="Items" style="${table}" vertex="1" parent="1"><mxGeometry x="240" y="40" width="78" height="78" as="geometry"/></mxCell>`,
    '        <mxCell id="e1" value="read" style="edgeStyle=orthogonalEdgeStyle;html=1;" edge="1" parent="1" source="fn1" target="tb1"><mxGeometry relative="1" as="geometry"/></mxCell>',
    '      </root>',
    '    </mxGraphModel>',
    '  </diagram>',
    '</mxfile>',
  ].join('\n');
}

/** How to draw for aws-viz, generated from the catalog so it can't fall out of date. */
export function describeConventions(catalog: Catalog): string {
  const out: string[] = [];
  out.push('# How to draw a diagram aws-viz understands', '');
  out.push('aws-viz reads a draw.io file (`.drawio`, XML) and turns it into an AWS SAM application. It recognises a fixed set of shapes, by the exact value of the `shape` (or `resIcon`) key of the style. Everything else on the page is treated as decoration and reported, never guessed.', '');
  out.push('## Shapes', '');
  out.push('Use exactly one of these style strings for a shape. You may append other style keys (size, colour, font).', '');
  for (const k of catalog.kinds) {
    out.push(`- **${k.title}** (\`${k.kind}\`): ${k.docs.summary}${k.stateful ? ' Holds data: aws-viz never removes it without the user confirming on the command line.' : ''}${k.virtual ? ' Creates no resource of its own.' : ''}`);
    for (const s of k.shapes) out.push(`  - \`${styleFor(s)}\``);
  }
  const containers = catalog.kinds.filter((k) => k.container);
  if (containers.length > 0) {
    out.push('', `Containers (${containers.map((k) => k.title).join(', ')}) hold other shapes: a shape is inside a container when its \`parent\` is the container's cell ID, not merely when it is drawn over it.`);
  }
  out.push('', '## Names', '');
  out.push('- The label of a shape is its name. Every shape needs one' + (catalog.kinds.some((k) => k.nameOptional) ? `, except: ${catalog.kinds.filter((k) => k.nameOptional).map((k) => k.title).join(', ')}.` : '.'));
  out.push('- The name in the template (the logical ID) is the label with spaces and punctuation removed: "Place Order" becomes `PlaceOrder`. Set the property `logicalId` to fix it.');
  out.push('- An HTTP endpoint is named by its route: `GET /items`, `POST /orders/{id}`, `ANY /{proxy+}`. One HTTP endpoint shape is one route with one function behind it.');
  out.push('- An endpoint with any other name is a WebSocket API; each of its arrows to a function is a route, labelled `$connect`, `$disconnect`, `$default` or a custom route key.');
  out.push('- A shape with the same name and kind on another page is the same resource. Only case and extra spaces are ignored. Never copy `logicalId` to a shape with another name: that is an error (AVZ211).');
  out.push('', '## Arrows', '');
  out.push('**Direction rule: an arrow points from the thing that acts to the thing it acts on.** From the event source to the function it triggers; from a function to the table, bucket, queue, topic, bus or function it uses; from a client to the endpoint it calls. An arrow drawn the other way round is an error (AVZ301), not a guess.', '');
  out.push('Arrows must be attached to a shape at both ends (`source` and `target` set). These are all the arrows that exist:', '');
  for (const r of catalog.rules) {
    const verbs = Object.keys(r.verbs ?? {});
    const options = Object.keys(r.options).sort();
    const parts = [`with no label: ${r.defaultDoc}`, `creates: ${r.creates}`];
    if (verbs.length > 0) parts.push(`verbs: ${verbs.map((v) => `\`${v}\``).join(', ')}`);
    if (r.words === 'http-route' || r.words === 'ws-route') parts.push('label may be a WebSocket route key');
    if (r.words === 's3-events') parts.push('label may list S3 event names such as `s3:ObjectCreated:*`');
    if (options.length > 0) parts.push(`options: ${options.map((o) => `\`${o}\` (${r.options[o].doc})`).join(' ')}`);
    if (r.filters === 'event-pattern') parts.push('any other `key=value` is part of the event pattern; use `detail.x.y=value` for nested fields. A rule needs at least one');
    if (r.filters === 'sns-filter') parts.push('any other `key=value` is a filter on message attributes');
    out.push(`- ${title(catalog, r.from)} → ${title(catalog, r.to)} — ${parts.join('; ')}.`);
  }
  out.push('', '## Arrow labels', '');
  out.push('```', 'label  = [ verb ] { sep option }', 'option = key "=" value', 'sep    = newline | ";"       (a comma also separates key=value pairs)', '```');
  out.push('- Examples: `read`, `write; prefix=out/`, `source=orders; detail-type=OrderPlaced; detail.status=paid`, `batch=5; partial=true`, `$connect`.');
  out.push('- Repeating a key adds values: `detail-type=A; detail-type=B` matches either. Quote a value that contains `;` or `,`.');
  out.push('- Prefer plain text in labels; formatting is removed before they are read.');
  out.push('', '## Properties', '');
  out.push('Settings are properties of the shape ("Edit Data" in draw.io). In the XML that is an `<object>` element around the `<mxCell>`, with the label in `label` and each property as an attribute. Groups are written with a dot: `env.LOG_LEVEL=debug`, `tags.team=payments`, `index.byEmail=email`.', '');
  out.push(`Every shape accepts: ${Object.keys(COMMON_SETTINGS).sort().map((k) => `\`${k}\``).join(', ')}.`, '');
  const common = new Set(Object.keys(COMMON_SETTINGS));
  for (const k of catalog.kinds) {
    const own = Object.keys(k.settings).filter((s) => !common.has(s)).sort();
    if (own.length === 0) continue;
    out.push(`- **${k.title}**: ${own.map((s) => {
      const spec = k.settings[s];
      const def = 'default' in spec && spec.default !== undefined ? `, default ${String(spec.default)}` : '';
      const allowed = 'enum' in spec && spec.enum ? `, one of ${spec.enum.join('|')}` : '';
      return `\`${s}\` (${spec.doc.replace(/\.$/, '')}${allowed}${def})`;
    }).join('; ')}.`);
  }
  out.push('', 'Never put secrets (passwords, keys, tokens) in a diagram: aws-viz reports them as AVZ207.');
  out.push('', '## A complete small example', '', '```xml', exampleDiagram(catalog), '```');
  out.push('', '## How to work', '');
  out.push('1. Draw or edit the diagram.');
  out.push('2. Call `validate_diagram`. Each diagnostic has a code, the shapes it is about (page and cell ID) and usually a hint. Fix every error and call it again until none is left.');
  out.push('3. Call `plan` and show the result to the user. Nothing is written yet.');
  out.push('4. Only after the user approves that plan, call `generate` with the `inputHash` of the plan as `confirm_hash`.');
  out.push('', '`list_services` returns the same catalog as JSON, with the type, range and default of every setting and option.');
  return out.join('\n') + '\n';
}
