import type { Config } from './config.js';
import { createContext } from './context.js';
import { Diagnostics } from './diagnostics.js';
import type { Catalog, ConnectionRule, KindDefinition } from './kinds/registry.js';
import { isHttpRoute, isS3Event, isWebSocketRouteKey, parseHttpRoute, parseLabel } from './labels.js';
import { LockFile, recordedTypes, rememberExisting, rememberRecorded } from './lock.js';
import { managedModel } from './managed.js';
import { AppModel, Connection, Container, Diagnostic, Resource, SettingSource, ShapeRef } from './model.js';
import { cleanString, labelKey, LOGICAL_ID_PATTERN, normaliseLabel, toLogicalId, uniqueName } from './names.js';
import type { Cell, Page, ParsedDiagram } from './parser/drawio.js';
import { flattenSettings, validateSettings } from './settings.js';
import { writesKind } from './targets/writes.js';
import { compareStrings, isPlainObject, nearest, pathOf, shortHash, uniq } from './util.js';

export interface BuildInput {
  diagrams: ParsedDiagram[];
  config: Config;
  catalog: Catalog;
  lock?: LockFile;
  /** Without a lock file: logical ID → type of what the template already has, so that those names are kept. */
  existing?: Record<string, string>;
  /** Without a lock file: what the templates have, by JSON pointer, to see which of two similar names is whose. */
  existingValues?: Record<string, unknown>;
  diagnostics: Diagnostics;
  /** Build the model as it is in one environment (see `environments` in the config). */
  environment?: string;
  /** Parameters and resources that people added to the template, if it is one people edit. A `!Ref` to them works. */
  declared?: Set<string>;
}

/** On an arrow or a shape: JSON pointer of what it stands for in the template, which aws-viz shows and leaves as it is. */
export const EXISTING_PROPERTY = 'aws-viz.existing';
/** On an arrow: name of the event in the template that it stands for. */
export const EVENT_PROPERTY = 'aws-viz.event';
/** Set by `import --update` on shapes that match nothing in the template. They are marked, never deleted. */
export const UNMATCHED_PROPERTY = 'aws-viz.unmatched';

const META_PROPERTIES = new Set(['aws-viz.kind', 'aws-viz.ignore', 'logicalId', EXISTING_PROPERTY, EVENT_PROPERTY, UNMATCHED_PROPERTY]);
const CONTAINER_KEYWORDS = new Set(['stack', 'group']);
const SECRET_KEY = /(pass(word|wd)?|secret|token|api[-_]?key|private[-_]?key|credential)/i;
const SECRET_VALUE = /(AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY|gh[pousr]_[A-Za-z0-9]{30,}|xox[abprs]-[A-Za-z0-9-]{10,}|sk_live_[A-Za-z0-9]{16,})/;

interface Candidate {
  key: string;
  kind: KindDefinition;
  label: string;
  explicitId?: string;
  /** What it stands for in the template, if it only shows something that is there. */
  existing?: string;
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
  if (value === '' || /^(arn:|\{\{resolve:|\$\{|true$|false$|\d+$)/i.test(value)) return false;
  // Where to find a secret is no secret: tokenUrl, SECRET_NAME. An address can still hold a password.
  const pointsAtOne = /(Name|Arn|Id|Path|Ref|Ur[li])$/.test(name) || /[-_](name|arn|id|path|ref|ur[li])$/i.test(name);
  return !pointsAtOne || /\/\/[^/@\s]*:[^/@\s]+@/.test(value);
}

/** Secrets in the config would reach the template just as those on a shape would. */
function checkConfigSecrets(config: Config, diagnostics: Diagnostics): void {
  const checkValue = (k: string, v: unknown, where: string) => {
    if ((typeof v !== 'string' && typeof v !== 'number') || !looksSecret(k, String(v))) return;
    diagnostics.add({
      code: 'AVZ207',
      file: 'aws-viz.config.json',
      message: `aws-viz.config.json, ${where}: '${k}' looks like it contains a secret.`,
      hint: 'Keep secrets out of the config. Store the value in Secrets Manager or Parameter Store and refer to it by name.',
    });
  };
  const check = (values: Record<string, unknown>, where: string) => {
    for (const [k, v] of Object.entries(flattenSettings(values))) checkValue(k, v, where);
  };
  /** The legacy options are pieces of the template, so a value can be at any depth. */
  const checkDeep = (value: unknown, path: string[], where: string) => {
    if (Array.isArray(value)) for (const v of value) checkDeep(v, path, where);
    else if (isPlainObject(value)) for (const [k, v] of Object.entries(value)) checkDeep(v, [...path, k], where);
    else checkValue(path.join('.'), value, where);
  };
  for (const [kind, values] of Object.entries(config.defaults)) check(values, `defaults for ${kind}`);
  for (const [name, environment] of Object.entries(config.environments)) {
    for (const [kind, values] of Object.entries(environment.defaults ?? {})) check(values, `environment ${name}, defaults for ${kind}`);
    for (const [resource, values] of Object.entries(environment.resources ?? {})) check(values, `environment ${name}, ${resource}`);
  }
  for (const key of ['additionalGlobalEnvironmentVariables', 'globals'] as const) checkDeep(config.legacy[key], [], `legacy.${key}`);
}

/** Shapes of one kind with the same key are one resource. A route is its method and path, whose case counts. */
function identityOf(kind: string, label: string): string {
  const route = kind === 'aws.apigateway.endpoint' ? parseHttpRoute(label) : undefined;
  return route ? `${route.method} ${route.path}` : labelKey(label);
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
  if (input.existingValues) rememberExisting(model, input.existingValues);
  else if (lock) rememberRecorded(model, lock);

  /** Whether a box creates something of its own in the template, under its logical ID. */
  const createsResources = (c: Container) => c.kind === 'stack' || catalog.kind(c.kind)?.emitContainer !== undefined;

  /** Whether the target has it in its output. What a box that is left out creates is no reason to stop. */
  const target = catalog.target(config.target);
  const isWritten = (c: Container) => writesKind(target, c.kind === 'stack' ? 'stack' : catalog.kind(c.kind)!);

  // ---- 1. Recognise every shape -------------------------------------------------------------
  const candidates = new Map<string, Candidate>();
  /** Shapes that only show what the template has. They take no name and no lock entry from the others. */
  const shownOnly = new Map<string, Candidate>();
  const cellOwner = new Map<string, string>(); // shapeKey → candidate key
  const containerCells = new Map<string, Container>(); // shapeKey → container
  const containerRaw = new Map<Container, Record<string, string>>(); // settings as written, for kinds that check them
  const notManaged = new Map<string, string>(); // shapeKey → why
  const explicitBoxes = new Map<string, Container>(); // logicalId property → the first box that has it
  const boxesWithId = new Set<Container>();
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
        let explicitId = cell.properties['logicalId']?.trim() || undefined;
        if (explicitId !== undefined && !LOGICAL_ID_PATTERN.test(explicitId)) {
          diagnostics.add({
            code: 'AVZ203',
            message: `The logicalId '${explicitId}'${cell.label ? ` on '${firstLine(cell.label)}'` : ''} can't be used: it must start with a letter and have only letters and digits.`,
            ...(toLogicalId(explicitId) ? { hint: `For example logicalId=${toLogicalId(explicitId)}.` } : {}),
            shapes: [ref],
          });
          explicitId = undefined;
        }
        /** The properties of a box, without the ones that look like secrets. */
        const boxProperties = () => {
          const out = Object.entries(cell.properties).filter(([k, v]) => {
            if (META_PROPERTIES.has(k) || k.startsWith('x-')) return false;
            if (!looksSecret(k, v)) return true;
            diagnostics.add({
              code: 'AVZ207',
              message: `The property '${k}' on the box '${firstLine(cell.label)}' looks like it contains a secret.`,
              hint: 'Keep secrets out of diagrams. Store the value in Secrets Manager or Parameter Store and refer to it by name.',
              shapes: [ref],
            });
            return false;
          });
          return Object.fromEntries(out);
        };
        const addBox = (c: Container) => {
          containerCells.set(key, c);
          if (explicitId === undefined || !createsResources(c)) return;
          const other = explicitBoxes.get(explicitId);
          // A VPC can be drawn on several pages. A stack box is always a stack of its own.
          if (other && (other.kind !== c.kind || c.kind === 'stack' || labelKey(other.label) !== labelKey(c.label))) {
            diagnostics.add({ code: 'AVZ211', ...(isWritten(c) ? {} : { severity: 'warning' as const }), message: `The boxes '${other.label}' and '${c.label}' both have logicalId=${explicitId}.`, hint: 'If one is a copy of the other, remove the property logicalId from the copy.', shapes: [other.shapes[0], ref] });
            return;
          }
          explicitBoxes.set(explicitId, other ?? c);
          boxesWithId.add(c);
          c.logicalId = explicitId;
          if (c.kind === 'stack') c.stackId = explicitId;
        };
        let kind: KindDefinition | undefined;
        if (declared !== undefined) {
          if (CONTAINER_KEYWORDS.has(declared)) {
            const c: Container = {
              id: `g_${shortHash(key)}`,
              kind: declared,
              label: cell.label,
              logicalId: toLogicalId(cell.label) || `Group${shortHash(key, 4)}`,
              settings: boxProperties(),
              shapes: [ref],
            };
            addBox(c);
            continue;
          }
          kind = catalog.kind(declared);
          if (!kind) {
            const guess = nearest(declared, catalog.kinds.map((k) => k.kind));
            diagnostics.add({
              code: 'AVZ212',
              message: `'${declared}' in aws-viz.kind is not a kind aws-viz knows.`,
              hint: guess ? `Did you mean '${guess}'?` : 'docs/services.md lists the kinds.',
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
        if (kind.container && cell.properties[EXISTING_PROPERTY]) {
          const existing = cell.properties[EXISTING_PROPERTY];
          diagnostics.add({
            code: 'AVZ605',
            message: `The box '${cell.label || kind.title}' stands for ${existing} in the template, which aws-viz shows and leaves as it is.`,
            hint: `To let aws-viz write it instead, delete the property ${EXISTING_PROPERTY} from the box (Edit Data).`,
            shapes: [ref],
          });
          containerCells.set(key, { id: `g_${shortHash(key)}`, kind: 'group', label: cell.label, logicalId: explicitId ?? (toLogicalId(cell.label) || kind.suffix), settings: {}, shapes: [ref], existing });
          continue;
        }
        if (kind.container) {
          const written = Object.fromEntries(Object.entries(boxProperties()).filter(([, v]) => v !== ''));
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
          addBox(container);
          containerRaw.set(container, written);
          continue;
        }
        const label = cell.label.replace(/[\r\n]+/g, ' ').trim() || (kind.nameOptional ? kind.title : '');
        const existing = cell.properties[EXISTING_PROPERTY];
        if (existing) {
          diagnostics.add({
            code: 'AVZ605',
            message: `'${label || explicitId || kind.title}' stands for ${existing} in the template, which aws-viz shows and leaves as it is.`,
            hint: `To let aws-viz write it instead, delete the property ${EXISTING_PROPERTY} from the shape (Edit Data).`,
            shapes: [ref],
          });
          notManaged.set(key, `'${label || explicitId || kind.title}' is only shown, not managed`);
          const shownKey = `existing|${kind.kind}|${existing}`;
          const shown = shownOnly.get(shownKey) ?? { key: shownKey, kind, label: label || explicitId || kind.title, ...(explicitId ? { explicitId } : {}), existing, cells: [] };
          shownOnly.set(shownKey, shown);
          shown.cells.push({ cell, ref });
          cellOwner.set(key, shownKey);
          continue;
        }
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
        const candidateKey = explicitId ? `id|${explicitId}` : `${kind.kind}|${identityOf(kind.kind, label)}`;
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
        if (candidate && explicitId && label !== '' && identityOf(kind.kind, candidate.label) !== identityOf(kind.kind, label)) {
          // draw.io copies properties with a shape, so this is usually a copy that was given a new name.
          diagnostics.add({
            code: 'AVZ211',
            message: `'${candidate.label}' and '${label}' both have logicalId=${explicitId}, so only one of them can be created.`,
            hint: `If one is a copy of the other, remove the property logicalId from the copy. If both are the same ${kind.title}, give them the same label.`,
            shapes: [candidate.cells[0].ref, ref],
          });
          notManaged.set(key, `its logicalId is already used by '${candidate.label}'`);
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

  for (const [id, box] of explicitBoxes) {
    const c = candidates.get(`id|${id}`);
    if (c) diagnostics.add({ code: 'AVZ211', ...(isWritten(box) ? {} : { severity: 'warning' as const }), message: `logicalId '${id}' is set on '${c.label}' and on the box '${box.label}'.`, shapes: [c.cells[0].ref, box.shapes[0]] });
  }
  // A shape without a logicalId is the resource of the same name that has one.
  for (const c of [...candidates.values()].filter((x) => !x.explicitId).sort((a, b) => compareStrings(a.key, b.key))) {
    const same = [...candidates.values()].filter((x) => x.explicitId && x.kind.kind === c.kind.kind && identityOf(x.kind.kind, x.label) === identityOf(c.kind.kind, c.label)).sort((a, b) => compareStrings(a.key, b.key));
    if (same.length === 0) continue;
    const recorded = Object.values(lock?.resources ?? {}).filter((r) => r.kind === c.kind.kind);
    // Deployed as two resources: joining them now would remove one.
    const apart = recorded.some((r) => r.logicalId === same[0].explicitId) && recorded.some((r) => r.logicalId !== same[0].explicitId && identityOf(r.kind, r.label) === identityOf(c.kind.kind, c.label));
    if (same.length === 1 && !apart) {
      for (const x of c.cells) cellOwner.set(shapeKey(x.ref.file, x.ref.pageId, x.ref.cellId), same[0].key);
      same[0].cells.push(...c.cells);
      candidates.delete(c.key);
      continue;
    }
    diagnostics.add({
      code: 'AVZ221',
      message: `'${c.label}' is drawn without a logicalId, and also with ${same.map((x) => `logicalId=${x.explicitId}`).join(' and with ')}. The one without is treated as another ${c.kind.title}.`,
      hint: 'If it is the same resource, set the same logicalId on it. If it is another one, give it another name.',
      shapes: [c.cells[0].ref, ...same.map((x) => x.cells[0].ref)],
    });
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
  /** The boxes around a shape, innermost first. */
  const boxById = new Map(model.containers.map((c) => [c.id, c]));
  const boxesAround = (inner: Container | undefined): Container[] => {
    const out: Container[] = [];
    for (let c = inner; c && !out.includes(c); c = c.parentId === undefined ? undefined : boxById.get(c.parentId)) out.push(c);
    return out;
  };

  // Boxes that create something keep the ID in the lock file when their label changes, as shapes do.
  const lockBoxes = Object.keys(lock?.containers ?? {}).sort().map((id) => lock!.containers![id]);
  const boxNames = new Map<string, Container>(); // kind and logical ID → the first box that has it
  const boxKey = (kind: string, logicalId: string) => `${kind}|${logicalId}`;
  const boxes = model.containers.filter((c) => createsResources(c));
  for (const c of boxes) if (boxesWithId.has(c) && !boxNames.has(boxKey(c.kind, c.logicalId))) boxNames.set(boxKey(c.kind, c.logicalId), c);
  const named = new Set(boxesWithId);
  const nameBox = (c: Container, wanted: (old: typeof lockBoxes[number]) => boolean) => {
    if (named.has(c)) return;
    for (const old of lockBoxes) {
      if (old.kind !== c.kind || !wanted(old)) continue;
      const holder = boxNames.get(boxKey(c.kind, old.logicalId));
      if (holder && (c.kind === 'stack' || labelKey(holder.label) !== labelKey(c.label))) continue;
      c.logicalId = old.logicalId;
      if (old.stackId !== undefined) c.stackId = old.stackId;
      if (!holder) boxNames.set(boxKey(c.kind, c.logicalId), c);
      named.add(c);
      return;
    }
  };
  const sameShape = (c: Container) => (old: typeof lockBoxes[number]) => old.shapes.some((s) => s.file === c.shapes[0].file && s.page === c.shapes[0].pageId && s.cell === c.shapes[0].cellId);
  const sameLabel = (c: Container) => (old: typeof lockBoxes[number]) => labelKey(old.label) === labelKey(c.label);
  for (const c of boxes) nameBox(c, (old) => sameShape(c)(old) && sameLabel(c)(old));
  for (const c of boxes) nameBox(c, sameShape(c));
  for (const c of boxes) nameBox(c, sameLabel(c));
  const keptBoxNames = [...named].map((c) => c.stackId ?? c.logicalId);
  for (const c of boxes) {
    // Nested stacks with the same name are numbered when the template is split.
    if (named.has(c) || c.kind === 'stack') continue;
    const same = [...boxNames.values()].find((x) => x.kind === c.kind && labelKey(x.label) === labelKey(c.label));
    if (same) {
      c.logicalId = same.logicalId;
      continue;
    }
    const holder = boxNames.get(boxKey(c.kind, c.logicalId));
    if (holder && normaliseLabel(holder.label) !== normaliseLabel(c.label)) {
      const wanted = c.logicalId;
      c.logicalId = uniqueName(wanted, catalog.kind(c.kind)?.suffix ?? '', { has: (n) => boxNames.has(boxKey(c.kind, n)) }).name;
      diagnostics.add({ code: 'AVZ205', message: `The name '${wanted}' is already used by the box '${holder.label}', so the box '${c.label}' is called '${c.logicalId}' in the template.`, hint: 'Rename one of the boxes, or set a logicalId property, to choose the name yourself.', shapes: c.shapes });
    }
    if (!boxNames.has(boxKey(c.kind, c.logicalId))) boxNames.set(boxKey(c.kind, c.logicalId), c);
    // One of several boxes that were drawn for one VPC, and the only one with a new label.
    const joined = isWritten(c) ? lockBoxes.find((old) => old.kind === c.kind && old.logicalId !== c.logicalId && sameShape(c)(old)) : undefined;
    const other = joined && boxNames.get(boxKey(c.kind, joined.logicalId));
    if (joined && other) {
      diagnostics.add({
        code: 'AVZ220',
        message: `'${c.label}' and '${other.label}' were generated as one ${catalog.kind(c.kind)?.title ?? c.kind}, '${joined.logicalId}'. Their names differ, so '${c.label}' is now a new one, '${c.logicalId}', and what is in it moves there.`,
        hint: 'If they are the same, give all its boxes the same label.',
        shapes: [...c.shapes, ...other.shapes],
      });
    }
  }
  mergeSameBoxes(containerRaw, boxesWithId, catalog, isWritten, diagnostics);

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
  const sameName = (c: Candidate, id: string) => identityOf(lockResources[id].kind, lockResources[id].label) === identityOf(c.kind.kind, c.label);
  // Strongest evidence first, so a weaker match can never take a lock entry from a stronger one.
  for (const c of sortedCandidates) {
    if (c.explicitId) tryAssign(c, Object.keys(lockResources).sort().find((id) => lockResources[id].logicalId === c.explicitId), 'logicalId');
  }
  // A shape with an explicit logicalId is only ever the resource of that name; this is how `aws-viz rename` works.
  for (const c of sortedCandidates) if (!c.explicitId) for (const id of shapeMatches(c)) if (sameName(c, id)) tryAssign(c, id, 'shape');
  for (const c of sortedCandidates) if (!c.explicitId) for (const id of shapeMatches(c)) if (nameMatches(c, id)) tryAssign(c, id, 'shape');
  for (const c of sortedCandidates) if (!c.explicitId) for (const id of shapeMatches(c)) tryAssign(c, id, 'shape');
  for (const matches of [sameName, nameMatches]) {
    for (const c of sortedCandidates) {
      if (c.explicitId) continue;
      tryAssign(c, Object.keys(lockResources).sort().find((id) => !takenLock.has(id) && lockResources[id].kind === c.kind.kind && matches(c, id)), 'name');
    }
  }

  // ---- 4. Names -----------------------------------------------------------------------------
  const takenNames = new Set<string>();
  const takenIds = new Set<string>();
  /** Names in use for one kind, in lower case: folders of functions that differ only in case are one folder on some systems. */
  const foldedNames = new Set<string>();
  const folded = (c: Candidate, name: string) => `${c.kind.kind}|${name.toLowerCase()}`;
  const takeName = (c: Candidate, name: string) => {
    takenNames.add(name);
    foldedNames.add(folded(c, name));
  };
  for (const c of sortedCandidates) if (assigned.has(c.key)) takeName(c, lockResources[assigned.get(c.key)!.id].logicalId);
  for (const name of keptBoxNames) takenNames.add(name);
  // A new resource never reuses the ID of a lock entry, even one that is about to be removed.
  for (const id of Object.keys(lockResources)) takenIds.add(id);
  const resourceByCandidate = new Map<string, Resource>();
  const fresh = sortedCandidates.filter((c) => !assigned.has(c.key));
  // Explicit IDs are reserved before generated names are handed out.
  for (const c of fresh) if (c.explicitId) takeName(c, c.explicitId);
  // Without a lock file, a resource that is in the template already keeps its name, however that was made.
  const existingNames = new Map<Candidate, string>();
  const nameFor = (c: Candidate) => c.kind.nameOf?.(c.label) ?? toLogicalId(c.label);
  const ways: Array<(c: Candidate, id: string) => boolean> = [
    (c, id) => id === c.label.trim(),
    (c, id) => id === nameFor(c),
    (c, id) => id === cleanString(c.label),
    (c, id) => normaliseLabel(id) === normaliseLabel(c.label),
  ];
  if (!lock) {
    const ids = Object.keys(input.existing ?? {}).sort();
    for (const matches of ways) {
      for (const c of fresh) {
        if (c.explicitId || existingNames.has(c)) continue;
        const id = ids.find((x) => !takenNames.has(x) && c.kind.cfnTypes?.includes(input.existing![x]) && matches(c, x));
        if (id === undefined) continue;
        existingNames.set(c, id);
        takeName(c, id);
      }
    }
  }
  const wantedName = (c: Candidate) => c.explicitId ?? existingNames.get(c) ?? nameFor(c);
  /**
   * The type that is deployed under a logical ID, if `c` would create another type there. CloudFormation refuses
   * such a change ("Update of resource type is not permitted"), so the new resource needs an ID of its own.
   */
  const recorded = recordedTypes(lock);
  const otherType = (c: Candidate, id: string): string | undefined => {
    const type = recorded.get(id);
    if (type === undefined || c.kind.virtual || c.kind.cfnTypes?.includes(type) || c.cells.some((x) => x.cell.properties['external'])) return undefined;
    return Object.values(lockResources).some((r) => r.logicalId === id && r.kind === c.kind.kind) ? undefined : type;
  };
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
    const before = otherType(c, wanted);
    if (c.explicitId && before) {
      diagnostics.add({
        code: 'AVZ223',
        message: `logicalId '${wanted}' is on the ${c.kind.title} '${c.label}', but it was generated as ${before} before. CloudFormation can't change the type of a resource.`,
        hint: 'Choose another logicalId. To use this one again, first remove the old resource from the diagram, generate and deploy.',
        shapes: c.cells.map((x) => x.ref),
      });
    }
    if (!c.explicitId && !existingNames.has(c)) {
      const has = (n: string) => takenNames.has(n) || otherType(c, n) !== undefined || (!c.kind.nameOf && foldedNames.has(folded(c, n)));
      const unique = uniqueName(wanted, c.kind.suffix, { has });
      logicalId = unique.name;
      // Before labels were compared in full, these shapes were one resource.
      const joined = shapeMatches(c).map((id) => lockResources[id]).find((r) => r.kind === c.kind.kind && latinOnly(c.label) !== '' && latinOnly(r.label) === latinOnly(c.label));
      if (joined) {
        diagnostics.add({
          code: 'AVZ220',
          severity: c.kind.stateful ? 'error' : 'warning',
          message: `'${c.label}' and '${joined.label}' were generated as one ${c.kind.title}, '${joined.logicalId}'. Their names differ, so '${c.label}' is now a new one, '${logicalId}'.`,
          hint: `If they are the same, give both shapes the same label. If not, set logicalId=${logicalId} on '${c.label}' to confirm.`,
          shapes: c.cells.map((x) => x.ref),
        });
      } else if (unique.clashed && !takenNames.has(wanted) && before) {
        diagnostics.add({
          code: 'AVZ205',
          message: `'${wanted}' is the name of a deployed resource of another type (${before}), and CloudFormation can't change the type of a resource. So the ${c.kind.title} '${c.label}' is called '${logicalId}' in the template.`,
          hint: 'To choose the name yourself, set a logicalId property.',
          shapes: c.cells.map((x) => x.ref),
        });
      } else if (unique.clashed) {
        diagnostics.add({
          code: 'AVZ205',
          message: `The name '${wanted}' is already used, so the ${c.kind.title} '${c.label}' is called '${logicalId}' in the template.`,
          hint: 'Rename one of the shapes, or set a logicalId property, to choose the name yourself.',
          shapes: c.cells.map((x) => x.ref),
        });
      }
    }
    takeName(c, logicalId);
    const first = c.cells[0].ref;
    const seed = shapeKey(first.file, first.pageId, first.cellId);
    let id = `r_${shortHash(seed)}`;
    for (let n = 8; takenIds.has(id); n += 2) id = `r_${shortHash(seed, n)}`;
    takenIds.add(id);
    makeResource(c, id, logicalId, 'new');
  }
  for (const c of [...shownOnly.values()].sort((a, b) => compareStrings(a.key, b.key))) {
    const id = `x_${shortHash(c.key)}`;
    const [section, name] = pathOf(c.existing!);
    const r = makeResource(c, id, c.explicitId ?? (section === 'Resources' && name ? name : nameFor(c) || id), 'new');
    r.existing = c.existing!;
  }
  model.resources.sort((a, b) => compareStrings(a.logicalId, b.logicalId) || compareStrings(a.id, b.id));

  // ---- 5. Settings --------------------------------------------------------------------------
  if (!input.environment) checkConfigSecrets(config, diagnostics);
  /** The settings one environment has for a resource. An exact logical ID wins over a label, and a label over one that is only like it. */
  const overrides = new Map<string, Map<Resource, Array<[string, Record<string, unknown>]>>>();
  for (const [environment, { resources }] of Object.entries(config.environments)) {
    const byResource = new Map<Resource, Array<[string, Record<string, unknown>]>>();
    for (const [name, values] of Object.entries(resources ?? {})) {
      if (!isPlainObject(values)) continue;
      const found = [
        (r: Resource) => r.logicalId === name,
        (r: Resource) => identityOf(r.kind, r.label) === identityOf(r.kind, name),
        (r: Resource) => normaliseLabel(r.label) === normaliseLabel(name),
      ].map((matches) => model.resources.filter(matches)).find((list) => list.length > 0);
      if (!found && !input.environment) {
        const guess = nearest(name, model.resources.flatMap((r) => [r.logicalId, r.label]));
        diagnostics.add({
          code: 'AVZ234',
          file: 'aws-viz.config.json',
          message: `aws-viz.config.json, environment ${environment}: no resource is called '${name}', so its settings are not used.`,
          hint: guess !== undefined ? `Did you mean '${guess}'?` : 'Use the label or the logical ID of a resource in the diagram, or remove the entry.',
        });
      }
      for (const r of found ?? []) byResource.set(r, [...(byResource.get(r) ?? []), [name, values]]);
    }
    overrides.set(environment, byResource);
  }
  const kindsInside = new Map<Container, Set<KindDefinition>>();
  for (const c of [...sortedCandidates, ...shownOnly.values()]) {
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
      for (const box of boxesAround(container)) (kindsInside.get(box) ?? kindsInside.set(box, new Set()).get(box)!).add(c.kind);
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
      if (report && r.existing === undefined) {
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
    for (const container of boxesAround(boxById.get(r.containerId ?? ''))) {
      const inherited: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(container.settings)) {
        if (passedOn(k) && baseOf(k) in c.kind.settings) inherited[k] = v;
      }
      layer(inherited, 'container', false, '');
    }
    // Values for one environment override everything else for the resources they name.
    const environment = input.environment ? config.environments[input.environment] : undefined;
    if (environment) {
      for (const [name, values] of overrides.get(input.environment!)?.get(r) ?? []) {
        const checked = validateSettings(c.kind.settings, flattenSettings(values));
        for (const p of checked.problems) diagnostics.add({ code: 'AVZ203', message: `aws-viz.config.json, environment ${input.environment}, ${name}: ${p.message}`, ...(p.hint ? { hint: p.hint } : {}), shapes: r.shapes });
        for (const [k, v] of Object.entries(checked.values)) {
          // One key of a map, such as one variable, leaves the others as they are.
          r.settings[k] = isPlainObject(v) && isPlainObject(r.settings[k]) ? { ...r.settings[k], ...v } : v;
          r.settingSources[k] = 'environment';
        }
      }
      const envDefaults = environment.defaults?.[r.kind];
      if (envDefaults) layer(flattenSettings(envDefaults), 'config', true, `aws-viz.config.json, environment ${input.environment}, defaults for ${r.kind}`);
    }
    const varies = [...overrides.values()].flatMap((byResource) => (byResource.get(r) ?? []).flatMap(([, values]) => Object.keys(flattenSettings(values)).map(baseOf))).filter((k) => k in c.kind.settings);
    if (varies.length > 0) r.variesBy = uniq(varies).sort();
    const configured = config.defaults[r.kind];
    if (configured) layer(flattenSettings(configured), 'config', true, `aws-viz.config.json, defaults for ${r.kind}`);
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

  // What a box passes on is checked here, against what is inside it.
  for (const box of model.containers) {
    if (!CONTAINER_KEYWORDS.has(box.kind)) continue;
    const inside = [...(kindsInside.get(box) ?? [])].sort((a, b) => compareStrings(a.kind, b.kind));
    const known = inside.length > 0 ? inside : catalog.kinds.filter((k) => !k.container);
    for (const [k, v] of Object.entries(box.settings)) {
      if (v === '') continue;
      const accepting = passedOn(k) ? known.filter((kind) => baseOf(k) in kind.settings) : [];
      if (accepting.length === 0) {
        const names = uniq(known.flatMap((kind) => Object.keys(kind.settings))).filter(passedOn).sort();
        const guess = nearest(k, names);
        diagnostics.add({
          code: 'AVZ203',
          message: `Box '${box.label}': '${k}' is not a setting of anything inside it.`,
          hint: guess ? `Did you mean '${guess}'?` : 'A box passes its settings on to the shapes inside it. Set this one on the shape it is for.',
          shapes: box.shapes,
        });
        continue;
      }
      const wrong = accepting.flatMap((kind) => validateSettings(kind.settings, { [k]: v }).problems.map((p) => ({ kind, p })));
      if (wrong.length === 0) continue;
      const some = wrong.length < accepting.length;
      diagnostics.add({
        code: 'AVZ203',
        ...(some ? { severity: 'warning' as const } : {}),
        message: `Box '${box.label}': ${wrong[0].p.message}${some ? ` It is not used for: ${wrong.map((w) => w.kind.title).join(', ')}.` : ''}`,
        ...(wrong[0].p.hint ? { hint: wrong[0].p.hint } : {}),
        shapes: box.shapes,
      });
    }
  }

  // ---- 6. Shapes drawn over a container without being inside it --------------------------------
  for (const r of model.resources) {
    if (r.containerId !== undefined || r.existing !== undefined) continue;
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
    const stands = cell.properties[EXISTING_PROPERTY] || undefined;
    // Between a shape that is only shown and another one, only an arrow that is itself only shown means anything.
    const usable = (r: Resource | undefined): r is Resource => r !== undefined && (r.existing === undefined || stands !== undefined);
    if (!usable(from) || !usable(to)) {
      const missing = !usable(from) ? sourceKey : targetKey;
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
    if (stands !== undefined) {
      diagnostics.add(
        {
          code: 'AVZ605',
          message: `The arrow '${from.label}' → '${to.label}' stands for ${stands} in the template, which aws-viz shows and leaves as it is.`,
          hint: `To let aws-viz write it instead, remove that from the template and delete the property ${EXISTING_PROPERTY} from the arrow (Edit Data).`,
          shapes: [ref],
        },
        { ...from.ignored, ...to.ignored },
      );
      // Nothing is written for it, so an arrow aws-viz has no rule for is no problem either.
      if (!rule) {
        model.unused.push({ shape: ref, what: 'unsupported-connection', detail: `already in the template: ${stands}` });
        continue;
      }
    }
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
    const id = `c_${shortHash(`${from.id}|${to.id}|${fullLabel.replace(/\s+/g, ' ')}${stands !== undefined ? `|${stands}` : ''}`, 8)}`;
    const existing = connections.get(id);
    if (existing) {
      existing.shapes.push(ref);
      continue;
    }
    const connection: Connection = { id, from: from.id, to: to.id, intent: rule.intent, label: fullLabel, options: {}, filters: {}, grants: [], shapes: [ref] };
    if (cell.properties[EVENT_PROPERTY]) connection.eventName = cell.properties[EVENT_PROPERTY];
    if (stands !== undefined) connection.existing = stands;
    // What the label of an arrow that is only shown says is never written, so a mistake in it is none.
    interpretLabel(connection, rule, from, to, stands !== undefined ? new Diagnostics() : diagnostics);
    connections.set(id, connection);
    rules.set(id, rule);
  }
  model.connections.push(...[...connections.values()].sort((a, b) => compareStrings(byId.get(a.from)!.logicalId + '>' + byId.get(a.to)!.logicalId + a.label, byId.get(b.from)!.logicalId + '>' + byId.get(b.to)!.logicalId + b.label)));

  // An arrow that is copied in draw.io keeps its properties. Both would write the same event, over each other.
  const events = new Map<string, Connection>();
  for (const c of model.connections) {
    if (c.eventName === undefined || c.existing !== undefined) continue;
    const key = `${c.to}|${c.eventName}`;
    const first = events.get(key);
    if (!first) events.set(key, c);
    else {
      diagnostics.add({
        code: 'AVZ610',
        message: `Two arrows to '${byId.get(c.to)!.label}' stand for its event '${c.eventName}': from '${byId.get(first.from)!.label}' and from '${byId.get(c.from)!.label}'.`,
        hint: `Delete the property ${EVENT_PROPERTY} from the one that was added later (Edit Data).`,
        shapes: [...first.shapes, ...c.shapes],
      });
    }
  }

  // ---- 8. Service-specific inference, grants and checks ------------------------------------------
  // What is only shown decides nothing about what is written, so the rest is worked out as if it were not there.
  const managed = managedModel(model);
  const own = createContext(managed, config, catalog, diagnostics);
  for (const r of managed.resources) own.kindOf(r).infer?.(r, own);
  for (const c of managed.connections) rules.get(c.id)?.resolve?.(c, own);
  const found = new Diagnostics(config.rules);
  const checked = managed === model ? own : createContext(managed, config, catalog, found);
  for (const r of managed.resources) checked.kindOf(r).validate?.(r, checked);
  if (managed !== model) diagnostics.addAll(checkWithShown(model, managed, found.items, rules, config, catalog));
  for (const c of model.containers) catalog.kind(c.kind)?.validateContainer?.(c, own);

  model.diagnostics = diagnostics.items;
  return model;
}

/** Findings about a queue that hold whoever wrote its trigger: no dead-letter queue, a visibility timeout that is too short. */
const ABOUT_USE = new Set(['AVZ312', 'AVZ313']);

/**
 * Works out what is only shown, and checks the other shapes again with it. Errors are about what would be written, so
 * those in `found`, from the check without it, stay. Of the rest, those that it answers go, and only `ABOUT_USE` is added:
 * the other checks speak of what aws-viz would write for an arrow, and it writes nothing for these.
 */
function checkWithShown(model: AppModel, managed: AppModel, found: Diagnostic[], rules: Map<string, ConnectionRule>, config: Config, catalog: Catalog): Diagnostic[] {
  const quiet = createContext(model, config, catalog, new Diagnostics());
  for (const r of model.resources) if (r.existing !== undefined) quiet.kindOf(r).infer?.(r, quiet);
  for (const c of model.connections) {
    if (c.existing === undefined) continue;
    rules.get(c.id)?.resolve?.(c, quiet);
    // The template says what is allowed, and import marks an arrow just when it would allow more.
    if (c.grants.length > 0) c.shows = c.grants;
    c.grants = [];
  }
  const all = new Diagnostics(config.rules);
  const ctx = createContext(model, config, catalog, all);
  for (const r of managed.resources) ctx.kindOf(r).validate?.(r, ctx);
  const text = (d: Diagnostic) => `${d.code}|${d.message}`;
  const [before, now] = [new Set(found.map(text)), new Set(all.items.map(text))];
  return [...found.filter((d) => d.severity === 'error' || now.has(text(d))), ...all.items.filter((d) => ABOUT_USE.has(d.code) && !before.has(text(d)))];
}

/**
 * Boxes of one kind with one name are one resource in the template, such as a VPC drawn on two pages: their settings
 * must agree. Two that were generated under other names and now have one stay two, because joining them would delete one.
 */
function mergeSameBoxes(written: Map<Container, Record<string, string>>, withId: Set<Container>, catalog: Catalog, isWritten: (c: Container) => boolean, diagnostics: Diagnostics): void {
  interface Group {
    kind: KindDefinition;
    boxes: Container[];
    values: Map<string, { value: string; box: Container }>;
  }
  const groups = new Map<string, Group>();
  const where = (c: Container) => shapeKey(c.shapes[0].file, c.shapes[0].pageId, c.shapes[0].cellId);
  /** Takes over a setting of another box with the same name. False if the two differ. */
  const agree = (group: Group, key: string, value: string, box: Container): boolean => {
    const first = group.values.get(key);
    if (!first) group.values.set(key, { value, box });
    if (!first || first.value === value) return true;
    const title = group.kind.title;
    diagnostics.add({
      code: 'AVZ204',
      ...(isWritten(box) ? {} : { severity: 'warning' as const }),
      message: `The ${title} '${box.label || box.logicalId}' has ${key}=${first.value} on one box and ${key}=${value} on another.`,
      hint: `Boxes with the same name are the same ${title}, so their settings must agree. If they are different ones, give them different names.`,
      shapes: [...first.box.shapes, ...box.shapes],
    });
    return false;
  };
  for (const c of [...written.keys()].sort((a, b) => compareStrings(where(a), where(b)))) {
    const kind = catalog.kind(c.kind)!;
    // A box that creates nothing, such as a subnet group, is only a place.
    if (!kind.emitContainer) continue;
    const key = `${c.kind}|${c.logicalId}`;
    const group = groups.get(key) ?? groups.set(key, { kind, boxes: [], values: new Map() }).get(key)!;
    group.boxes.push(c);
    for (const [k, value] of Object.entries(written.get(c)!)) agree(group, k, value, c);
  }
  for (const { kind, boxes, values } of groups.values()) {
    if (boxes.length < 2) continue;
    // A setting written on one of the boxes holds for all, as it does for shapes.
    const settings = validateSettings(kind.settings, Object.fromEntries([...values].map(([k, v]) => [k, v.value]))).values;
    for (const box of boxes) Object.assign(box.settings, settings);
  }
  const list = [...groups.values()];
  for (const [i, b] of list.entries()) {
    const a = list.slice(0, i).find((x) => x.kind === b.kind && labelKey(x.boxes[0].label) === labelKey(b.boxes[0].label));
    // Someone who gives each a logicalId of its own means two.
    if (!a || !isWritten(b.boxes[0]) || [...a.boxes, ...b.boxes].every((c) => withId.has(c))) continue;
    const both = { ...a, values: new Map(a.values) };
    if (![...b.values].map(([k, v]) => agree(both, k, v.value, v.box)).every(Boolean)) continue;
    const [first, second] = [a.boxes[0], b.boxes[0]];
    diagnostics.add({
      code: 'AVZ224',
      message: `Two boxes are called '${second.label || second.logicalId}', but they are two ${b.kind.title}s in the template, '${first.logicalId}' and '${second.logicalId}', and stay two.`,
      hint: `If they are different ones, give them different names. If they are the same, set logicalId=${first.logicalId} on both: what is in '${second.logicalId}' then moves there, and '${second.logicalId}' is deleted.`,
      shapes: [...first.shapes, ...second.shapes],
    });
  }
}

/** 'env' for 'env.LOG_LEVEL'. */
const baseOf = (setting: string) => (setting.includes('.') ? setting.slice(0, setting.indexOf('.')) : setting);
/** Whether a box can pass a setting on: what fixes the identity of one shape is not for others. */
const passedOn = (setting: string) => !['logicalId', 'external'].includes(baseOf(setting));
/** How labels were compared before letters of other scripts counted. */
const latinOnly = (label: string) => normaliseLabel(label).replace(/[^a-z0-9]+/g, '');

function firstLine(s: string): string {
  const line = s.split('\n')[0];
  return line.length > 40 ? `${line.slice(0, 40)}…` : line;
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
