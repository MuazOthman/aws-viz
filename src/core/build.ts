import type { Config } from './config.js';
import { createContext } from './context.js';
import { Diagnostics } from './diagnostics.js';
import type { Catalog, ConnectionRule, KindDefinition } from './kinds/registry.js';
import { isHttpRoute, isS3Event, isWebSocketRouteKey, parseLabel } from './labels.js';
import type { LockFile } from './lock.js';
import { AppModel, Connection, Container, Resource, SettingSource, ShapeRef } from './model.js';
import { normaliseLabel, toLogicalId, uniqueName } from './names.js';
import type { Cell, Page, ParsedDiagram } from './parser/drawio.js';
import { validateSettings } from './settings.js';
import { compareStrings, isPlainObject, nearest, shortHash, uniq } from './util.js';

export interface BuildInput {
  diagrams: ParsedDiagram[];
  config: Config;
  catalog: Catalog;
  lock?: LockFile;
  diagnostics: Diagnostics;
  /** Build the model as it is in one environment (see `environments` in the config). */
  environment?: string;
  /** Parameters and resources that people added to the template, if it is one people edit. A `!Ref` to them works. */
  declared?: Set<string>;
}

const META_PROPERTIES = new Set(['aws-viz.kind', 'aws-viz.ignore', 'logicalId']);
const CONTAINER_KEYWORDS = new Set(['stack', 'group']);
const SECRET_KEY = /(pass(word|wd)?|secret|token|api[-_]?key|private[-_]?key|credential)/i;
const SECRET_VALUE = /(AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY|gh[pousr]_[A-Za-z0-9]{30,}|xox[abprs]-[A-Za-z0-9-]{10,}|sk_live_[A-Za-z0-9]{16,})/;

interface Candidate {
  key: string;
  kind: KindDefinition;
  label: string;
  explicitId?: string;
  cells: Array<{ cell: Cell; ref: ShapeRef }>;
}

const shapeKey = (file: string, page: string, cell: string) => `${file}\u0000${page}\u0000${cell}`;

function refOf(file: string, page: Page, cell: Cell): ShapeRef {
  const ref: ShapeRef = { file, pageId: page.id, cellId: cell.id, pageName: page.name, pageIndex: page.index };
  if (cell.bounds) ref.bounds = cell.bounds;
  return ref;
}

function parseIgnore(text: string): { ignored: Record<string, string>; bad: string[] } {
  const ignored: Record<string, string> = {};
  const bad: string[] = [];
  for (const part of text.split(/[;\n]/)) {
    const t = part.trim();
    if (!t) continue;
    const m = /^(AVZ\d{3})\s*[:=-]\s*(\S.*)$/.exec(t);
    if (m) ignored[m[1]] = m[2].trim();
    else bad.push(t);
  }
  return { ignored, bad };
}

function looksSecret(key: string, value: string): boolean {
  if (SECRET_VALUE.test(value)) return true;
  const name = key.includes('.') ? key.slice(key.lastIndexOf('.') + 1) : key;
  if (!SECRET_KEY.test(name)) return false;
  // A reference to a secret is fine; a literal value is not.
  return value !== '' && !/^(arn:|\{\{resolve:|\$\{|true$|false$|\d+$)/i.test(value) && !/(Name|Arn|Id|Path|Ref)$/.test(name);
}

/** Builds the model from parsed diagrams, the config and the lock file. Pure: no file access. */
export function buildModel(input: BuildInput): AppModel {
  const { diagrams, config, catalog, lock, diagnostics } = input;
  const model: AppModel = {
    schemaVersion: 1,
    resources: [],
    connections: [],
    containers: [],
    diagnostics: [],
    unused: [],
    stats: { files: diagrams.length, pages: 0, shapes: 0, arrows: 0 },
  };

  // ---- 1. Recognise every shape -------------------------------------------------------------
  const candidates = new Map<string, Candidate>();
  const cellOwner = new Map<string, string>(); // shapeKey → candidate key
  const containerCells = new Map<string, Container>(); // shapeKey → container
  const containerRaw = new Map<Container, Record<string, string>>(); // settings as written, for kinds that check them
  const notManaged = new Map<string, string>(); // shapeKey → why
  const edges: Array<{ file: string; page: Page; cell: Cell }> = [];
  const cellIndex = new Map<string, { file: string; page: Page; cell: Cell }>();

  for (const diagram of [...diagrams].sort((a, b) => compareStrings(a.file, b.file))) {
    for (const page of diagram.pages) {
      model.stats.pages++;
      for (const cell of page.cells) {
        const key = shapeKey(diagram.file, page.id, cell.id);
        cellIndex.set(key, { file: diagram.file, page, cell });
        if (cell.type === 'edge') {
          model.stats.arrows++;
          edges.push({ file: diagram.file, page, cell });
          continue;
        }
        if (cell.type !== 'vertex') continue;
        model.stats.shapes++;
        const ref = refOf(diagram.file, page, cell);
        const declared = cell.properties['aws-viz.kind'];
        let kind: KindDefinition | undefined;
        if (declared !== undefined) {
          if (CONTAINER_KEYWORDS.has(declared)) {
            const c: Container = {
              id: `g_${shortHash(key)}`,
              kind: declared,
              label: cell.label,
              logicalId: toLogicalId(cell.label) || `Group${shortHash(key, 4)}`,
              settings: Object.fromEntries(Object.entries(cell.properties).filter(([k]) => !META_PROPERTIES.has(k))),
              shapes: [ref],
            };
            containerCells.set(key, c);
            continue;
          }
          kind = catalog.kind(declared);
          if (!kind) {
            const guess = nearest(declared, catalog.kinds.map((k) => k.kind));
            diagnostics.add({
              code: 'AVZ212',
              message: `'${declared}' in aws-viz.kind is not a kind aws-viz knows.`,
              hint: guess ? `Did you mean '${guess}'?` : "Run 'aws-viz kinds' to list them.",
              shapes: [ref],
            });
            model.unused.push({ shape: ref, what: 'unknown-aws-shape', detail: declared });
            notManaged.set(key, `'${cell.label || declared}' has an unknown kind`);
            continue;
          }
        } else {
          const found = catalog.recognise(cell.style);
          if (found.kind) kind = catalog.kind(found.kind);
          else if (found.awsShape !== undefined) {
            const guess = nearest(found.awsShape, catalog.shapeNames);
            const guessKind = guess ? catalog.kind(catalog.kindOfShapeName(guess) ?? '') : undefined;
            diagnostics.add({
              code: 'AVZ201',
              message: `The AWS shape '${found.awsShape}'${cell.label ? ` ("${cell.label}")` : ''} is not supported, so it is ignored.`,
              hint: guessKind
                ? `The nearest supported shape is '${guess}' (${guessKind.title}). You can also set the property aws-viz.kind.`
                : 'Set the property aws-viz.kind on the shape to say what it is.',
              shapes: [ref],
            });
            model.unused.push({ shape: ref, what: 'unknown-aws-shape', detail: found.awsShape });
            notManaged.set(key, `'${cell.label || found.awsShape}' is not a supported shape`);
            continue;
          }
        }
        if (!kind) {
          model.unused.push({ shape: ref, what: 'decoration', detail: cell.label });
          notManaged.set(key, cell.label ? `'${cell.label}' is not an AWS shape` : 'it is not an AWS shape');
          continue;
        }
        if (kind.container) {
          const written = Object.fromEntries(Object.entries(cell.properties).filter(([k, v]) => !META_PROPERTIES.has(k) && !k.startsWith('x-') && v !== ''));
          const checked = validateSettings(kind.settings, written);
          for (const p of checked.problems) {
            diagnostics.add({ code: 'AVZ203', message: `${kind.title} '${cell.label}': ${p.message}`, ...(p.hint ? { hint: p.hint } : {}), shapes: [ref] });
          }
          const settings: Record<string, unknown> = { ...checked.values };
          for (const [k, spec] of Object.entries(kind.settings)) if (spec.type !== 'map' && spec.default !== undefined && !(k in settings)) settings[k] = spec.default;
          const container: Container = {
            id: `g_${shortHash(key)}`,
            kind: kind.kind,
            label: cell.label.replace(/[\r\n]+/g, ' ').trim(),
            logicalId: toLogicalId(cell.label) || kind.suffix,
            settings,
            shapes: [ref],
          };
          containerCells.set(key, container);
          containerRaw.set(container, written);
          continue;
        }
        const label = cell.label.replace(/[\r\n]+/g, ' ').trim() || (kind.nameOptional ? kind.title : '');
        const explicitId = cell.properties['logicalId']?.trim() || undefined;
        if (label === '' && !explicitId) {
          diagnostics.add({
            code: 'AVZ202',
            message: `A ${kind.title} has no name.`,
            hint: 'Double-click the shape in draw.io and type a name.',
            shapes: [ref],
          });
          model.unused.push({ shape: ref, what: 'unnamed', detail: kind.kind });
          notManaged.set(key, `a ${kind.title} has no name`);
          continue;
        }
        const candidateKey = explicitId ? `id|${explicitId}` : `${kind.kind}|${normaliseLabel(label) || label}`;
        let candidate = candidates.get(candidateKey);
        if (candidate && candidate.kind.kind !== kind.kind) {
          diagnostics.add({
            code: 'AVZ211',
            message: `logicalId '${explicitId}' is set on a ${candidate.kind.title} and on a ${kind.title}.`,
            shapes: [candidate.cells[0].ref, ref],
          });
          notManaged.set(key, `its logicalId is already used`);
          model.unused.push({ shape: ref, what: 'unnamed', detail: 'duplicate logicalId' });
          continue;
        }
        if (!candidate) {
          candidate = { key: candidateKey, kind, label: label || explicitId || '', cells: [] };
          if (explicitId) candidate.explicitId = explicitId;
          candidates.set(candidateKey, candidate);
        }
        candidate.cells.push({ cell, ref });
        cellOwner.set(key, candidateKey);
      }
    }
  }

  // ---- 2. Containers ------------------------------------------------------------------------
  const containerOf = (file: string, page: Page, cell: Cell): Container | undefined => {
    let parent = cell.parentId;
    for (let depth = 0; parent !== undefined && depth < 50; depth++) {
      const c = containerCells.get(shapeKey(file, page.id, parent));
      if (c) return c;
      parent = cellIndex.get(shapeKey(file, page.id, parent))?.cell.parentId;
    }
    return undefined;
  };
  for (const [key, container] of containerCells) {
    const at = cellIndex.get(key)!;
    const parent = containerOf(at.file, at.page, at.cell);
    if (parent) container.parentId = parent.id;
    model.containers.push(container);
  }
  model.containers.sort((a, b) => compareStrings(a.id, b.id));
  mergeSameBoxes(containerRaw, catalog, diagnostics);

  // ---- 3. Match candidates to the lock file -------------------------------------------------
  const lockResources = lock?.resources ?? {};
  const lockByShape = new Map<string, string>();
  for (const [id, r] of Object.entries(lockResources)) for (const s of r.shapes) lockByShape.set(shapeKey(s.file, s.page, s.cell), id);
  const assigned = new Map<string, { id: string; match: Resource['match'] }>();
  const takenLock = new Set<string>();
  const sortedCandidates = [...candidates.values()].sort((a, b) => compareStrings(a.key, b.key));
  for (const c of sortedCandidates) c.cells.sort((a, b) => compareStrings(shapeKey(a.ref.file, a.ref.pageId, a.ref.cellId), shapeKey(b.ref.file, b.ref.pageId, b.ref.cellId)));

  const tryAssign = (c: Candidate, lockId: string | undefined, match: Resource['match']) => {
    if (lockId === undefined || assigned.has(c.key) || takenLock.has(lockId)) return;
    if (lockResources[lockId].kind !== c.kind.kind) return;
    assigned.set(c.key, { id: lockId, match });
    takenLock.add(lockId);
  };
  const shapeMatches = (c: Candidate): string[] =>
    uniq(c.cells.map((x) => lockByShape.get(shapeKey(x.ref.file, x.ref.pageId, x.ref.cellId))).filter((x): x is string => x !== undefined)).sort();
  const nameMatches = (c: Candidate, id: string) => normaliseLabel(lockResources[id].label) === normaliseLabel(c.label);
  // Strongest evidence first, so a weaker match can never take a lock entry from a stronger one.
  for (const c of sortedCandidates) {
    if (c.explicitId) tryAssign(c, Object.keys(lockResources).sort().find((id) => lockResources[id].logicalId === c.explicitId), 'logicalId');
  }
  // A shape with an explicit logicalId is only ever the resource of that name; this is how `aws-viz rename` works.
  for (const c of sortedCandidates) if (!c.explicitId) for (const id of shapeMatches(c)) if (nameMatches(c, id)) tryAssign(c, id, 'shape');
  for (const c of sortedCandidates) if (!c.explicitId) for (const id of shapeMatches(c)) tryAssign(c, id, 'shape');
  for (const c of sortedCandidates) {
    if (c.explicitId) continue;
    tryAssign(c, Object.keys(lockResources).sort().find((id) => !takenLock.has(id) && lockResources[id].kind === c.kind.kind && nameMatches(c, id)), 'name');
  }

  // ---- 4. Names -----------------------------------------------------------------------------
  const takenNames = new Set<string>();
  const takenIds = new Set<string>();
  for (const a of assigned.values()) takenNames.add(lockResources[a.id].logicalId);
  // A new resource never reuses the ID of a lock entry, even one that is about to be removed.
  for (const id of Object.keys(lockResources)) takenIds.add(id);
  const resourceByCandidate = new Map<string, Resource>();
  const fresh = sortedCandidates.filter((c) => !assigned.has(c.key));
  // Explicit IDs are reserved before generated names are handed out.
  for (const c of fresh) if (c.explicitId) takenNames.add(c.explicitId);
  const wantedName = (c: Candidate) => c.explicitId ?? c.kind.nameOf?.(c.label) ?? toLogicalId(c.label);
  fresh.sort((a, b) => compareStrings(wantedName(a), wantedName(b)) || compareStrings(a.kind.kind, b.kind.kind) || compareStrings(a.key, b.key));

  const makeResource = (c: Candidate, id: string, logicalId: string, match: Resource['match']): Resource => {
    const r: Resource = {
      id,
      kind: c.kind.kind,
      label: c.label,
      logicalId,
      settings: {},
      settingSources: {},
      shapes: c.cells.map((x) => x.ref),
      match,
      ignored: {},
    };
    resourceByCandidate.set(c.key, r);
    model.resources.push(r);
    return r;
  };

  for (const c of sortedCandidates) {
    const a = assigned.get(c.key);
    if (!a) continue;
    const r = makeResource(c, a.id, lockResources[a.id].logicalId, a.match);
    if (a.match === 'name') {
      diagnostics.add({
        code: 'AVZ407',
        message: `'${c.label}' was matched to the existing ${c.kind.title} '${r.logicalId}' by name, because its shape is new.`,
        shapes: r.shapes,
      });
    }
  }
  for (const c of fresh) {
    const wanted = wantedName(c);
    if (wanted === '') {
      diagnostics.add({
        code: 'AVZ202',
        message: `The name '${c.label}' has no letters or digits, so it can't be used.`,
        shapes: c.cells.map((x) => x.ref),
      });
      for (const x of c.cells) {
        const key = shapeKey(x.ref.file, x.ref.pageId, x.ref.cellId);
        cellOwner.delete(key);
        notManaged.set(key, `'${c.label}' can't be used as a name`);
        model.unused.push({ shape: x.ref, what: 'unnamed', detail: c.kind.kind });
      }
      continue;
    }
    let logicalId = wanted;
    if (!c.explicitId) {
      const unique = uniqueName(wanted, c.kind.suffix, takenNames);
      logicalId = unique.name;
      if (unique.clashed) {
        diagnostics.add({
          code: 'AVZ205',
          message: `The name '${wanted}' is already used, so the ${c.kind.title} '${c.label}' is called '${logicalId}' in the template.`,
          hint: 'Rename one of the shapes, or set a logicalId property, to choose the name yourself.',
          shapes: c.cells.map((x) => x.ref),
        });
      }
    }
    takenNames.add(logicalId);
    const first = c.cells[0].ref;
    const seed = shapeKey(first.file, first.pageId, first.cellId);
    let id = `r_${shortHash(seed)}`;
    for (let n = 8; takenIds.has(id); n += 2) id = `r_${shortHash(seed, n)}`;
    takenIds.add(id);
    makeResource(c, id, logicalId, 'new');
  }
  model.resources.sort((a, b) => compareStrings(a.logicalId, b.logicalId) || compareStrings(a.id, b.id));

  // ---- 5. Settings --------------------------------------------------------------------------
  for (const c of sortedCandidates) {
    const r = resourceByCandidate.get(c.key);
    if (!r) continue;
    // Without a prototype, so that a property called 'constructor' is only that.
    const raw = Object.create(null) as Record<string, string>;
    const from = Object.create(null) as Record<string, ShapeRef>;
    const colours: Array<{ setting: string; value: string; ref: ShapeRef }> = [];
    for (const { cell, ref } of c.cells) {
      const at = cellIndex.get(shapeKey(ref.file, ref.pageId, ref.cellId))!;
      const container = containerOf(at.file, at.page, cell);
      if (container && r.containerId === undefined) r.containerId = container.id;
      const ignore = cell.properties['aws-viz.ignore'];
      if (ignore !== undefined) {
        const parsed = parseIgnore(ignore);
        Object.assign(r.ignored, parsed.ignored);
        for (const bad of parsed.bad) {
          diagnostics.add({
            code: 'AVZ209',
            message: `aws-viz.ignore on '${r.label}' has '${bad}', which is not a rule code followed by a reason.`,
            hint: "Write it as 'AVZ312: retries are handled by the caller'.",
            shapes: [ref],
          });
        }
      }
      for (const [k, v] of Object.entries(cell.properties)) {
        if (META_PROPERTIES.has(k) || k.startsWith('x-')) continue;
        // An empty property is the same as no property.
        if (v === '') continue;
        if (looksSecret(k, v)) {
          diagnostics.add({
            code: 'AVZ207',
            message: `The property '${k}' on '${r.label}' looks like it contains a secret.`,
            hint: 'Keep secrets out of diagrams. Store the value in Secrets Manager or Parameter Store and refer to it by name.',
            shapes: [ref],
          });
          continue;
        }
        if (k in raw && raw[k] !== v) {
          diagnostics.add({
            code: 'AVZ204',
            message: `'${r.label}' has ${k}=${raw[k]} on one shape and ${k}=${v} on another.`,
            hint: 'Shapes with the same name are the same resource, so their settings must agree.',
            shapes: [from[k], ref],
          });
          continue;
        }
        raw[k] = v;
        from[k] = ref;
      }
      // Colour mappings from aws-viz 0.0.x.
      const fill = (cell.style['fillColor'] ?? '').replace(/^#/, '').toLowerCase();
      const colourSettings: Array<[string, Record<string, string> | undefined, string]> = [
        ['runtime', config.legacy.runtimeColorMapping, 'aws.lambda.function'],
        ['apiType', config.legacy.apiTypeColorMapping, 'aws.apigateway.endpoint'],
      ];
      for (const [setting, mapping, kind] of colourSettings) {
        if (!mapping || r.kind !== kind || fill === '') continue;
        for (const [colour, value] of Object.entries(mapping)) {
          if (colour.replace(/^#/, '').toLowerCase() !== fill) continue;
          colours.push({ setting, value: setting === 'apiType' ? value.toLowerCase() : value, ref });
          if (setting in r.settings) continue;
          r.settings[setting] = colours[colours.length - 1].value;
          r.settingSources[setting] = 'legacy';
        }
      }
    }
    for (const c1 of colours) {
      const c2 = colours.find((x) => x.setting === c1.setting)!;
      // A property on the shape wins over its colour, so then the colours don't matter.
      if (c1.value === c2.value || c1.setting in raw) continue;
      diagnostics.add({
        code: 'AVZ204',
        message: `'${r.label}' has a colour that means ${c1.setting}=${c2.value} on one shape and one that means ${c1.setting}=${c1.value} on another.`,
        hint: `Shapes with the same name are the same resource. Give them the same colour, or set ${c1.setting} on one of them.`,
        shapes: [c2.ref, c1.ref],
      });
    }
    const layer = (values: Record<string, unknown>, source: SettingSource, report: boolean, what: string) => {
      const checked = validateSettings(c.kind.settings, values);
      if (report) {
        for (const p of checked.problems) {
          diagnostics.add({
            code: 'AVZ203',
            message: `${what}: ${p.message}`,
            ...(p.hint ? { hint: p.hint } : {}),
            shapes: from[p.key] ? [from[p.key]] : r.shapes,
          });
        }
      }
      for (const [k, v] of Object.entries(checked.values)) {
        if (isPlainObject(v) && isPlainObject(r.settings[k]) && r.settingSources[k] !== undefined) {
          r.settings[k] = { ...v, ...(r.settings[k] as Record<string, unknown>) };
          continue;
        }
        if (source === 'shape' || !(k in r.settings)) {
          r.settings[k] = v;
          r.settingSources[k] = source;
        }
      }
    };
    layer(raw, 'shape', true, `${c.kind.title} '${r.label}'`);
    const container = model.containers.find((x) => x.id === r.containerId);
    if (container) {
      const inherited: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(container.settings)) {
        const base = k.includes('.') ? k.slice(0, k.indexOf('.')) : k;
        if (base in c.kind.settings && base !== 'logicalId' && base !== 'external') inherited[k] = v;
      }
      layer(inherited, 'container', false, '');
    }
    // Values for one environment override everything else for the resources they name.
    const environment = input.environment ? config.environments[input.environment] : undefined;
    if (environment) {
      for (const [name, values] of Object.entries(environment.resources ?? {})) {
        if (name !== r.logicalId && normaliseLabel(name) !== normaliseLabel(r.label)) continue;
        const checked = validateSettings(c.kind.settings, flatten(values));
        for (const p of checked.problems) diagnostics.add({ code: 'AVZ203', message: `aws-viz.config.json, environment ${input.environment}, ${name}: ${p.message}`, ...(p.hint ? { hint: p.hint } : {}), shapes: r.shapes });
        for (const [k, v] of Object.entries(checked.values)) {
          r.settings[k] = v;
          r.settingSources[k] = 'environment';
        }
      }
      const envDefaults = environment.defaults?.[r.kind];
      if (envDefaults) layer(flatten(envDefaults), 'config', true, `aws-viz.config.json, environment ${input.environment}, defaults for ${r.kind}`);
    }
    const configured = config.defaults[r.kind];
    if (configured) layer(flatten(configured), 'config', true, `aws-viz.config.json, defaults for ${r.kind}`);
    for (const [k, spec] of Object.entries(c.kind.settings)) {
      if (spec.type !== 'map' && spec.default !== undefined && !(k in r.settings)) {
        r.settings[k] = spec.default;
        r.settingSources[k] = 'default';
      }
    }
    // Buses matching the 0.0.x ignore pattern are existing buses.
    if (r.kind === 'aws.events.bus' && config.legacy.ignoreBusNamePattern && !('external' in r.settings)) {
      if (new RegExp(config.legacy.ignoreBusNamePattern).test(r.label)) {
        // 0.0.x wrote `!Ref <name>` and left it to the user to declare the name, usually as a parameter.
        const declared = [r.label, r.logicalId].find((name) => input.declared?.has(name));
        r.settings['external'] = declared !== undefined ? `\${${declared}}` : r.label;
        r.settingSources['external'] = 'legacy';
        if (declared === undefined) {
          diagnostics.add({
            code: 'AVZ231',
            message: `'${r.label}' matches ignoreBusNamePattern, so aws-viz uses an existing event bus with exactly that name.`,
            hint: `If the bus has another name, ${input.declared ? `declare a parameter '${r.logicalId}' in the template that holds it, or ` : ''}set the property external on the shape to its name.`,
            shapes: r.shapes,
          }, r.ignored);
        }
      }
    }
  }

  // ---- 6. Shapes drawn over a container without being inside it --------------------------------
  for (const r of model.resources) {
    if (r.containerId !== undefined) continue;
    for (const s of r.shapes) {
      if (!s.bounds) continue;
      for (const c of model.containers) {
        const cs = c.shapes[0];
        if (cs.file !== s.file || cs.pageId !== s.pageId || !cs.bounds) continue;
        const inside =
          s.bounds.x >= cs.bounds.x &&
          s.bounds.y >= cs.bounds.y &&
          s.bounds.x + s.bounds.width <= cs.bounds.x + cs.bounds.width &&
          s.bounds.y + s.bounds.height <= cs.bounds.y + cs.bounds.height;
        if (!inside) continue;
        diagnostics.add(
          {
            code: 'AVZ206',
            message: `'${r.label}' is drawn over '${c.label || c.kind}' but isn't inside it, so it is treated as outside.`,
            hint: 'Drag the shape out and back into the container in draw.io, or apply the fix.',
            shapes: [s],
            fix: { title: `Put '${r.label}' inside '${c.label || c.kind}'`, edits: [{ op: 'setParent', shape: s, value: cs.cellId }] },
          },
          r.ignored,
        );
      }
    }
  }

  // ---- 7. Connections -----------------------------------------------------------------------
  const ctx = createContext(model, config, catalog, diagnostics);
  const byId = new Map(model.resources.map((r) => [r.id, r]));
  const connections = new Map<string, Connection>();
  const rules = new Map<string, ConnectionRule>();
  for (const { file, page, cell } of edges) {
    const ref = refOf(file, page, cell);
    if (cell.sourceId === undefined || cell.targetId === undefined) {
      diagnostics.add({
        code: 'AVZ110',
        message: `An arrow${cell.label ? ` labelled "${firstLine(cell.label)}"` : ''} is not attached at ${
          cell.sourceId === undefined && cell.targetId === undefined ? 'either end' : cell.sourceId === undefined ? 'its start' : 'its end'
        }, so it is ignored.`,
        hint: 'Drag the loose end onto a shape until the shape is highlighted.',
        shapes: [ref],
      });
      model.unused.push({ shape: ref, what: 'dangling-arrow' });
      continue;
    }
    const sourceKey = shapeKey(file, page.id, cell.sourceId);
    const targetKey = shapeKey(file, page.id, cell.targetId);
    const from = resourceByCandidate.get(cellOwner.get(sourceKey) ?? '');
    const to = resourceByCandidate.get(cellOwner.get(targetKey) ?? '');
    if (!from || !to) {
      const missing = !from ? sourceKey : targetKey;
      const why = notManaged.get(missing) ?? (containerCells.has(missing) ? 'it is a container' : cellIndex.has(missing) ? 'it is not an AWS shape' : 'the shape no longer exists');
      diagnostics.add({
        code: cellIndex.has(missing) ? 'AVZ111' : 'AVZ110',
        message: `An arrow${cell.label ? ` labelled "${firstLine(cell.label)}"` : ''} is ignored because ${why}.`,
        shapes: [ref],
      });
      model.unused.push({ shape: ref, what: cellIndex.has(missing) ? 'unsupported-connection' : 'dangling-arrow', detail: why });
      continue;
    }
    // An arrow that import could only guess at creates nothing until someone confirms it.
    if (cell.properties['x-aws-viz.confidence'] === 'likely') {
      diagnostics.add(
        {
          code: 'AVZ602',
          message: `The arrow '${from.label}' → '${to.label}' was guessed when the diagram was imported, so it is ignored until you confirm it.`,
          hint: "If it is right, remove the property x-aws-viz.confidence from the arrow (Edit Data). If not, delete the arrow.",
          shapes: [ref],
        },
        { ...from.ignored, ...to.ignored },
      );
      model.unused.push({ shape: ref, what: 'unsupported-connection', detail: 'guessed by import; not confirmed' });
      continue;
    }
    const rule = catalog.rule(from.kind, to.kind);
    if (!rule) {
      const fromTitle = ctx.kindOf(from).title;
      const toTitle = ctx.kindOf(to).title;
      const targets = uniq(catalog.rulesFrom(from.kind).map((x) => catalog.kind(x.to)?.title ?? x.to)).sort();
      const sources = uniq(catalog.rulesTo(to.kind).map((x) => catalog.kind(x.from)?.title ?? x.from)).sort();
      const reverse = catalog.rule(to.kind, from.kind);
      diagnostics.add(
        {
          code: 'AVZ301',
          message: `A ${fromTitle} can't be connected to a ${toTitle} ('${from.label}' → '${to.label}').`,
          hint:
            (reverse ? `The other direction is supported: did you mean '${to.label}' → '${from.label}'? ` : '') +
            `A ${fromTitle} can point at: ${targets.join(', ') || 'nothing'}. A ${toTitle} accepts arrows from: ${sources.join(', ') || 'nothing'}.`,
          shapes: [ref],
        },
        { ...from.ignored, ...to.ignored },
      );
      model.unused.push({ shape: ref, what: 'unsupported-connection', detail: `${from.kind} -> ${to.kind}` });
      continue;
    }
    const label = cell.label.trim();
    const propertyText = Object.entries(cell.properties)
      .filter(([k]) => !META_PROPERTIES.has(k) && !k.startsWith('x-'))
      .map(([k, v]) => `${k}=${v}`)
      .join('\n');
    const fullLabel = [label, propertyText].filter((x) => x !== '').join('\n');
    const id = `c_${shortHash(`${from.id}|${to.id}|${fullLabel.replace(/\s+/g, ' ')}`, 8)}`;
    const existing = connections.get(id);
    if (existing) {
      existing.shapes.push(ref);
      continue;
    }
    const connection: Connection = { id, from: from.id, to: to.id, intent: rule.intent, label: fullLabel, options: {}, filters: {}, grants: [], shapes: [ref] };
    interpretLabel(connection, rule, from, to, diagnostics);
    connections.set(id, connection);
    rules.set(id, rule);
  }
  model.connections.push(...[...connections.values()].sort((a, b) => compareStrings(byId.get(a.from)!.logicalId + '>' + byId.get(a.to)!.logicalId + a.label, byId.get(b.from)!.logicalId + '>' + byId.get(b.to)!.logicalId + b.label)));

  // ---- 8. Service-specific inference, grants and checks ------------------------------------------
  const full = createContext(model, config, catalog, diagnostics);
  for (const r of model.resources) full.kindOf(r).infer?.(r, full);
  for (const c of model.connections) rules.get(c.id)?.resolve?.(c, full);
  for (const r of model.resources) full.kindOf(r).validate?.(r, full);
  for (const c of model.containers) catalog.kind(c.kind)?.validateContainer?.(c, full);

  model.diagnostics = diagnostics.items;
  return model;
}

/** Boxes of one kind with one name are one resource in the template, such as a VPC drawn on two pages: their settings must agree. */
function mergeSameBoxes(written: Map<Container, Record<string, string>>, catalog: Catalog, diagnostics: Diagnostics): void {
  const groups = new Map<string, Container[]>();
  const where = (c: Container) => shapeKey(c.shapes[0].file, c.shapes[0].pageId, c.shapes[0].cellId);
  for (const c of [...written.keys()].sort((a, b) => compareStrings(where(a), where(b)))) {
    const key = `${c.kind}|${c.logicalId}`;
    (groups.get(key) ?? groups.set(key, []).get(key)!).push(c);
  }
  for (const boxes of groups.values()) {
    const kind = catalog.kind(boxes[0].kind)!;
    // A box that creates nothing, such as a subnet group, is only a place.
    if (boxes.length < 2 || !kind.emitContainer) continue;
    const values = new Map<string, { value: string; box: Container }>();
    for (const box of boxes) {
      for (const [k, value] of Object.entries(written.get(box)!)) {
        const first = values.get(k);
        if (!first) values.set(k, { value, box });
        else if (first.value !== value) {
          diagnostics.add({
            code: 'AVZ204',
            message: `The ${kind.title} '${box.label || box.logicalId}' has ${k}=${first.value} on one box and ${k}=${value} on another.`,
            hint: `Boxes with the same name are the same ${kind.title}, so their settings must agree. If they are different ones, give them different names.`,
            shapes: [...first.box.shapes, ...box.shapes],
          });
        }
      }
    }
    // A setting written on one of the boxes holds for all, as it does for shapes.
    const settings = validateSettings(kind.settings, Object.fromEntries([...values].map(([k, v]) => [k, v.value]))).values;
    for (const box of boxes) Object.assign(box.settings, settings);
  }
}

function firstLine(s: string): string {
  const line = s.split('\n')[0];
  return line.length > 40 ? `${line.slice(0, 40)}…` : line;
}

/** `{ env: { A: 1 } }` becomes `{ 'env.A': 1 }`, the way settings are written on shapes. */
function flatten(values: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(values)) {
    if (isPlainObject(v)) for (const [k2, v2] of Object.entries(v)) out[`${k}.${k2}`] = v2;
    else out[k] = v;
  }
  return out;
}

function interpretLabel(c: Connection, rule: ConnectionRule, from: Resource, to: Resource, diagnostics: Diagnostics): void {
  const parsed = parseLabel(c.label);
  const where = `the arrow '${from.label}' → '${to.label}'`;
  const ignored = { ...from.ignored, ...to.ignored };
  for (const p of parsed.problems) {
    diagnostics.add({ code: 'AVZ302', message: `On ${where}: ${p.message} (at character ${p.position + 1})`, shapes: c.shapes }, ignored);
  }
  const verbs = rule.verbs ?? {};
  const words: string[] = [];
  for (const w of parsed.words) {
    const lower = w.text.toLowerCase();
    if (Object.hasOwn(verbs, lower) && c.verb === undefined) {
      c.verb = lower;
      c.intent = verbs[lower].intent;
      continue;
    }
    const ok =
      rule.words === 'any' ||
      (rule.words === 'http-route' && (isHttpRoute(w.text) || isWebSocketRouteKey(w.text))) ||
      (rule.words === 'ws-route' && isWebSocketRouteKey(w.text)) ||
      (rule.words === 's3-events' && isS3Event(w.text));
    if (ok) {
      words.push(w.text);
      continue;
    }
    const allowed = Object.keys(verbs);
    const guess = nearest(lower, allowed);
    diagnostics.add(
      {
        code: 'AVZ302',
        message: `On ${where}: '${w.text}' is not understood (at character ${w.position + 1}).`,
        hint: guess
          ? `Did you mean '${guess}'?`
          : allowed.length > 0
          ? `This arrow accepts: ${allowed.join(', ')}${Object.keys(rule.options).length ? `; and the options ${Object.keys(rule.options).join(', ')}` : ''}.`
          : Object.keys(rule.options).length
          ? `This arrow accepts the options ${Object.keys(rule.options).join(', ')}, written as key=value.`
          : 'This arrow takes no label.',
        shapes: c.shapes,
      },
      ignored,
    );
  }
  if (words.length > 0) c.options['words'] = words;
  const optionValues: Record<string, unknown> = {};
  for (const [key, values] of Object.entries(parsed.pairs)) {
    const base = key.includes('.') ? key.slice(0, key.indexOf('.')) : key;
    if (Object.hasOwn(rule.options, key) || (Object.hasOwn(rule.options, base) && rule.options[base].type === 'map')) {
      if (values.length > 1 && rule.options[key]) {
        diagnostics.add({ code: 'AVZ302', message: `On ${where}: the option '${key}' is given ${values.length} times with different values.`, shapes: c.shapes }, ignored);
      }
      optionValues[key] = values[values.length - 1];
    } else if (rule.filters) {
      const name = key.startsWith('filter.') ? key.slice('filter.'.length) : key;
      c.filters[name] = uniq([...(Object.hasOwn(c.filters, name) ? c.filters[name] : []), ...values]);
    } else {
      const guess = nearest(key, Object.keys(rule.options));
      diagnostics.add(
        {
          code: 'AVZ302',
          message: `On ${where}: '${key}' is not an option of this arrow.`,
          hint: guess ? `Did you mean '${guess}'?` : `Options available: ${Object.keys(rule.options).sort().join(', ') || 'none'}.`,
          shapes: c.shapes,
        },
        ignored,
      );
    }
  }
  const checked = validateSettings(rule.options, optionValues);
  for (const p of checked.problems) diagnostics.add({ code: 'AVZ302', message: `On ${where}: ${p.message}`, ...(p.hint ? { hint: p.hint } : {}), shapes: c.shapes }, ignored);
  Object.assign(c.options, checked.values);
  for (const [k, spec] of Object.entries(rule.options)) {
    if (spec.type !== 'map' && spec.default !== undefined && !(k in c.options)) c.options[k] = spec.default;
  }
}
