import { CORRECTED, existingPointers, Kept, keptHash, keptOnAdoption, plainFunctions } from './adopt.js';
import { buildModel, EXISTING_PROPERTY } from './build.js';
import type { Config } from './config.js';
import { emitContracts, emitOpenApi, mayWriteOpenApi, OPENAPI_FILE } from './contracts/index.js';
import { findDataLoss, resourcesWithData } from './data-loss.js';
import { Deployed } from './diff.js';
import { Diagnostics, warningsAsErrors } from './diagnostics.js';
import { emitHandlers, projectFiles } from './emit/handlers.js';
import { emitSam } from './emit/sam.js';
import { createTargetContext } from './targets/context.js';
import { writesKind } from './targets/writes.js';
import { reportLoops, TemplateSet } from './emit/loops.js';
import { nestedOnDisk, splitStacks, stackOf } from './emit/stacks.js';
import { applyEnvironments, configFor } from './environments.js';
import { findHandEdits, HandEdit, onlyInFile, readOldTemplate, touchesAccess, writtenItems } from './hand-edits.js';
import { withBuiltInOutputs } from './kinds/index.js';
import type { Catalog } from './kinds/registry.js';
import { FUNCTION, fromTemplate, languageOf } from './kinds/aws/helpers.js';
import { reportLiteralPrefixes } from './literal-prefix.js';
import { allGenerated, emptyLock, identities, LOCK_FILE_NAME, LockContainer, LockFile, parseLock, salvageLock, serialiseLock, shareRecorded } from './lock.js';
import { flattenTemplate, isSetList, keyedBy, mergeTemplate, policiesIn, sameValue } from './merge.js';
import { managedModel } from './managed.js';
import { AppModel, ChangeSet, Container, FileChange, Grant, ResourceChange, ShapeRef, SharedChange, ValueChange } from './model.js';
import { covers, hasComments, MovedResource, moveResource, namesIn, referencesOf } from './moves.js';
import { parseDrawio, ParsedDiagram } from './parser/drawio.js';
import { clone, deepEqual, getAt, isPlainObject, normalisePath, pathOf, pointerOf, setAt, sha256, shortenPair, stableStringify, uniq } from './util.js';
import type { SettingSpec } from './settings.js';
import { readYaml } from './yaml/cfn.js';
import { applyEdits, Edit, EditError, emitNew } from './yaml/edit.js';

export interface PlanInput {
  diagrams: Array<{ file: string; text: string }>;
  config: Config;
  catalog: Catalog;
  /** Reads a file of the project by its path relative to the project folder. Undefined if it does not exist. */
  read: (path: string) => string | undefined;
  /** Names (label or logical ID) of stateful resources that may be removed or replaced. */
  allowRemove?: string[];
  acceptDiagram?: string[];
  keepMine?: string[];
  /** Logical IDs in the template that are not in the diagram and should be deleted. */
  prune?: string[];
  /** Never remove resources in this run (used by `watch --write` and the first run of the 0.0.x API). */
  noRemove?: boolean;
  /** Also create project files such as tsconfig.json when they are missing. */
  scaffoldProject?: boolean;
  strict?: boolean;
  /**
   * Only record the project as it is: write a lock file whose values are the ones in the template now,
   * and change nothing else. Used by `aws-viz adopt` and `aws-viz lock --repair`.
   */
  adoptOnly?: boolean;
  /** Without a lock file, only warn about a shape that may be a resource with data under another name. For the 0.0.x API, which can't ask. */
  lenientFirstRun?: boolean;
  /** With `adoptOnly`: the project had a lock file, also if it is gone. A shape that may be a renamed resource with data is then an error. */
  repair?: boolean;
}

export interface Plan {
  /** The kinds, rules, languages and targets the plan was made with, plugins included. */
  catalog: Catalog;
  model: AppModel;
  changeSet: ChangeSet;
  /** Path → new content, for every file to create or edit. */
  writes: Record<string, string>;
  deletes: string[];
  lock: LockFile;
  /** True when apply must refuse: errors, conflicts, or a stateful removal that was not allowed. */
  blocked: boolean;
  /** Path → content hash (or null if absent) of every file the plan read. */
  inputs: Record<string, string | null>;
  adopted: boolean;
  template: Record<string, unknown>;
  /** File → wanted template of a nested stack. `template` is the main one. */
  stackTemplates: Record<string, Record<string, unknown>>;
  /** What a comparison with another version needs beyond the model. */
  deployed: Deployed;
  /** When the target changes to one that writes no template: hand edits in the old template that the new files will not have. */
  leftBehind: HandEdit[];
}

/** Parameters and resources that people added to the template: all but the resources aws-viz wrote itself. */
function declaredNames(template: unknown, lock: LockFile | undefined): Set<string> {
  const written = allGenerated(lock);
  const names = (section: string) => Object.keys((getAt(template, [section]) as Record<string, unknown> | undefined) ?? {});
  return new Set([...names('Parameters'), ...names('Resources').filter((n) => !(pointerOf(['Resources', n, 'Type']) in written))]);
}

/**
 * Functions of a project from 0.0.x that run on another language than TypeScript. Its webpack build wrote
 * `build/<name>` for every function, so whatever is there is the owner's work: the template keeps pointing at it.
 */
function keepOldCode(model: AppModel, config: Config, catalog: Catalog, current: unknown, template: Record<string, unknown>): string[] {
  if (config.build !== 'webpack') return [];
  const kept: string[] = [];
  for (const r of model.resources.filter((x) => x.kind === FUNCTION)) {
    const now = getAt(current, ['Resources', r.logicalId, 'Properties']);
    const language = languageOf(r, { config, catalog });
    if (!language || language.npm || !isPlainObject(now) || getAt(template, ['Resources', r.logicalId]) === undefined) continue;
    const { CodeUri: codeUri, Handler: handler, Runtime: runtime } = now;
    // A function that only now changes to this language does need the new place.
    if (typeof codeUri !== 'string' || normalisePath(codeUri) !== normalisePath(fromTemplate(config.template, `build/${r.logicalId}`)) || typeof runtime !== 'string' || !language.matches(runtime)) continue;
    setAt(template, ['Resources', r.logicalId, 'Properties', 'CodeUri'], codeUri);
    if (handler !== undefined) setAt(template, ['Resources', r.logicalId, 'Properties', 'Handler'], handler);
    kept.push(r.logicalId);
  }
  return kept;
}

/**
 * What aws-viz 0.0.x wrote for a table. It wrote this once and never again, so on adoption anything else in the
 * template is an edit someone made. It rewrote every other value on each run.
 */
const LEGACY_TABLE = {
  AttributeDefinitions: [{ AttributeName: 'PK', AttributeType: 'S' }, { AttributeName: 'SK', AttributeType: 'S' }],
  KeySchema: [{ AttributeName: 'PK', KeyType: 'HASH' }, { AttributeName: 'SK', KeyType: 'RANGE' }],
  BillingMode: 'PAY_PER_REQUEST',
  SSESpecification: { SSEEnabled: true },
};

const LEGACY_POLICIES = ['DynamoDBCrudPolicy', 'S3CrudPolicy', 'SQSSendMessagePolicy', 'SNSPublishMessagePolicy', 'EventBridgePutEventsPolicy'];

/** Policies written by aws-viz 0.0.x, recognised so that adoption can replace them with exact permissions. */
function legacyPolicies(list: unknown[], resourceNames: Set<string>): unknown[] {
  return list.filter((p) => {
    if (!isPlainObject(p)) return false;
    const keys = Object.keys(p);
    if (keys.length !== 1 || !LEGACY_POLICIES.includes(keys[0])) return false;
    const text = JSON.stringify(p[keys[0]]);
    return [...resourceNames].some((n) => text.includes(`"${n}"`));
  });
}

function grantsFromBase(base: Record<string, unknown>, owners: (logicalId: string) => string | undefined): Grant[] {
  const grants: Grant[] = [];
  for (const [pointer, value] of Object.entries(base)) {
    const path = pathOf(pointer);
    if (path[0] !== 'Resources' || path[path.length - 1] !== 'Policies' || !Array.isArray(value)) continue;
    for (const policy of value) {
      if (!isPlainObject(policy)) {
        grants.push({ principal: owners(path[1]) ?? path[1], actions: [String(policy)], resources: [] });
        continue;
      }
      // A function's policy is a statement list; a role's inline policy wraps one in PolicyDocument.
      const document = isPlainObject(policy['PolicyDocument']) ? policy['PolicyDocument'] : policy;
      if (!Array.isArray(document['Statement'])) {
        grants.push({ principal: owners(path[1]) ?? path[1], actions: [Object.keys(policy)[0]], resources: [JSON.stringify(Object.values(policy)[0])] });
        continue;
      }
      for (const st of document['Statement'] as Array<Record<string, unknown>>) {
        grants.push({
          principal: owners(path[1]) ?? path[1],
          actions: ([] as unknown[]).concat(st['Action'] ?? []).map(String),
          resources: ([] as unknown[]).concat(st['Resource'] ?? []).map(resourceText),
          ...(st['Condition'] ? { conditions: st['Condition'] as Record<string, unknown> } : {}),
        });
      }
    }
  }
  return grants;
}

function resourceText(v: unknown): string {
  if (typeof v === 'string') return v;
  if (isPlainObject(v)) {
    if (typeof v['Ref'] === 'string') return `\${${v['Ref']}}`;
    if (Array.isArray(v['Fn::GetAtt'])) return `\${${(v['Fn::GetAtt'] as string[]).join('.')}}`;
    if (typeof v['Fn::Sub'] === 'string') return v['Fn::Sub'];
  }
  return JSON.stringify(v);
}

const grantKey = (g: Grant) => stableStringify([g.principal, g.actions, g.resources, g.conditions ?? null]);

function mergePackageJson(text: string | undefined, wanted: { dependencies: Record<string, string>; devDependencies: Record<string, string>; scripts: Record<string, string> }, webpack: boolean): string | 'unreadable' | undefined {
  let pkg: Record<string, unknown>;
  if (text === undefined) {
    pkg = { name: 'my-serverless-app', version: '1.0.0', private: true, description: 'Generated by aws-viz', scripts: {}, dependencies: {}, devDependencies: {} };
  } else {
    try {
      pkg = JSON.parse(text.replace(/^\uFEFF/, '')) as Record<string, unknown>;
    } catch {
      return 'unreadable';
    }
    if (!isPlainObject(pkg)) return 'unreadable';
  }
  let changed = text === undefined;
  const add = (section: string, entries: Record<string, string>) => {
    if (Object.keys(entries).length === 0) return;
    if (!isPlainObject(pkg[section])) {
      pkg[section] = {};
      changed = true;
    }
    const target = pkg[section] as Record<string, unknown>;
    const other = (section === 'dependencies' ? pkg['devDependencies'] : section === 'devDependencies' ? pkg['dependencies'] : undefined) as Record<string, unknown> | undefined;
    for (const name of Object.keys(entries).sort()) {
      // Adds missing entries only; never changes a version or a script you already have.
      if (name in target || (other && name in other)) continue;
      target[name] = entries[name];
      changed = true;
    }
  };
  add('dependencies', wanted.dependencies);
  const dev = { ...wanted.devDependencies };
  const scripts = { ...wanted.scripts };
  if (webpack) {
    // Projects from aws-viz 0.0.x keep their webpack build, lint and test set-up.
    for (const k of ['esbuild', 'vitest']) delete dev[k];
    for (const k of Object.keys(scripts)) delete scripts[k];
  }
  add('devDependencies', dev);
  add('scripts', scripts);
  if (!changed) return undefined;
  const indent = text ? (/^([ \t]+)"/m.exec(text)?.[1] ?? '  ') : '  ';
  const out = JSON.stringify(pkg, null, indent) + '\n';
  // The line endings and the byte order mark are yours.
  return (text?.startsWith('\uFEFF') ? '\uFEFF' : '') + (text?.includes('\r\n') ? out.replace(/\n/g, '\r\n') : out);
}

/** The template that `flattenTemplate` made these values from. */
function unflatten(values: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [pointer, value] of Object.entries(values)) setAt(out, pathOf(pointer), value);
  return out;
}

/** Settings of a function that also have a place in Globals, by the name they have there. */
const GLOBAL_SETTINGS: Record<string, string> = { Runtime: 'runtime', MemorySize: 'memory', Timeout: 'timeout', Architectures: 'architecture' };

/** Another value than the default, so that setting the default itself shows as well. */
function otherThan(spec: SettingSpec): unknown {
  if (spec.type === 'number' || spec.type === 'duration') return (spec.default ?? 0) + (spec.max !== undefined && (spec.default ?? 0) >= spec.max ? -1 : 1);
  if (spec.type === 'boolean') return !spec.default;
  if (spec.type === 'string') return spec.enum?.find((v) => v !== spec.default) ?? spec.default;
  return spec.type === 'booleanOrName' ? spec.default : undefined;
}

/** The model as if nobody had set anything on a shape, an arrow or a box: what it gives another value then was asked for. */
function withDefaults(model: AppModel, catalog: Catalog): AppModel {
  const resources = model.resources.map((r) => {
    const settings = Object.fromEntries(Object.entries(r.settings).filter(([k]) => k === 'external' || ['default', 'inferred'].includes(r.settingSources[k])));
    for (const [k, spec] of Object.entries(catalog.kind(r.kind)?.settings ?? {})) if (!(k in settings) && spec.type !== 'map' && spec.default !== undefined) settings[k] = k in r.settings && deepEqual(r.settings[k], spec.default) ? otherThan(spec) : spec.default;
    return { ...r, settings };
  });
  const byId = new Map(model.resources.map((r) => [r.id, r]));
  const connections = model.connections.map((c) => {
    const rule = catalog.rule(byId.get(c.from)?.kind ?? '', byId.get(c.to)?.kind ?? '');
    if (!rule) return c;
    // Which options were given is not recorded, so one with the default value counts as not given.
    const options = Object.fromEntries(Object.entries(c.options).filter(([k]) => !Object.hasOwn(rule.options, k)));
    for (const [k, spec] of Object.entries(rule.options)) if (spec.type !== 'map' && spec.default !== undefined) options[k] = spec.default;
    return { ...c, options };
  });
  const out = { ...model, resources, connections };
  shareRecorded(model, out);
  return out;
}

function lazy<T>(make: () => T): () => T {
  let value: { made: T } | undefined;
  return () => (value ??= { made: make() }).made;
}

function memo<T>(make: (key: string) => T): (key: string) => T {
  const known = new Map<string, T>();
  return (key) => {
    if (!known.has(key)) known.set(key, make(key));
    return known.get(key)!;
  };
}

/** File → content, for a template that is there already and the nested stacks beside it that it uses. */
function templatesOnDisk(template: unknown, file: string, read: (path: string) => string | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = { [file]: template };
  for (const body of Object.values((getAt(template, ['Resources']) ?? {}) as Record<string, unknown>)) {
    const location = getAt(body, ['Properties', 'Location']);
    if (getAt(body, ['Type']) !== 'AWS::Serverless::Application' || typeof location !== 'string' || !/^\.\/[^/\\]+$/.test(location)) continue;
    const path = `${file.slice(0, file.lastIndexOf('/') + 1)}${location.slice(2)}`;
    const text = path in out ? undefined : read(path);
    const child = text === undefined ? undefined : readYaml(text);
    if (child && child.errors.length === 0) out[path] = child.value;
  }
  return out;
}

/** Logical ID → type, for every resource in these templates. */
function typesIn(templates: unknown[]): Record<string, string> {
  const out = Object.create(null) as Record<string, string>;
  for (const template of templates) {
    for (const [id, body] of Object.entries((getAt(template, ['Resources']) ?? {}) as Record<string, unknown>)) {
      const type = getAt(body, ['Type']);
      if (typeof type === 'string') out[id] ??= type;
    }
  }
  return out;
}

/** The logical ID of what a box creates: its nested stack, or the resource itself. */
const boxId = (c: Pick<Container, 'kind' | 'logicalId' | 'stackId'>) => (c.kind === 'stack' ? c.stackId : c.logicalId);

/** The boxes the last run created. In lock files from before boxes were recorded, only their IDs are known. */
function recordedBoxes(lock: LockFile, catalog: Catalog): LockContainer[] {
  if (lock.containers) return Object.keys(lock.containers).sort().map((id) => lock.containers![id]);
  const out: LockContainer[] = [];
  const kinds = catalog.kinds.filter((k) => k.emitContainer);
  for (const [pointer, type] of Object.entries(lock.shared.generated)) {
    const path = pathOf(pointer);
    if (path.length !== 3 || path[0] !== 'Resources' || path[2] !== 'Type') continue;
    const id = path[1];
    const kind = type === 'AWS::Serverless::Application' ? 'stack' : kinds.find((k) => k.cfnTypes?.includes(String(type)))?.kind;
    if (kind) out.push({ kind, label: id, logicalId: id, ...(kind === 'stack' ? { stackId: id } : {}), shapes: [] });
  }
  return out;
}

/**
 * What happens to the boxes that were created before. New ones show through what is in them. A replacement is a
 * warning, but an error if the lock file is from before boxes were recorded: then it may only come from the upgrade.
 */
function boxChanges(before: LockContainer[], drawn: Container[], catalog: Catalog, diagnostics: Diagnostics, allowed: (label: string, logicalId: string) => boolean): ResourceChange[] {
  const out: ResourceChange[] = [];
  const key = (c: Pick<Container, 'kind' | 'logicalId' | 'stackId'>) => `${c.kind}|${boxId(c)}`;
  const oldKeys = new Set(before.map(key));
  const done = new Set<string>();
  const change = (op: ResourceChange['op'], id: string, logicalId: string, label: string, kind: string, note: string) =>
    out.push({ op, resourceId: id, logicalId, label, kind, stateful: false, dataLoss: 'none', details: [], note });
  for (const old of before) {
    if (done.has(key(old))) continue;
    done.add(key(old));
    const id = boxId(old) ?? old.logicalId;
    const same = drawn.filter((c) => key(c) === key(old));
    if (same.length > 0) {
      if (old.shapes.length > 0 && same.every((c) => c.label !== old.label)) {
        change('relabel', same[0].id, id, same[0].label, old.kind, `label is now "${same[0].label}" (was "${old.label}"); deployed name unchanged`);
      }
      continue;
    }
    const shapes = before.filter((x) => key(x) === key(old)).flatMap((x) => x.shapes);
    const candidates = drawn.filter((c) => c.kind === old.kind && !oldKeys.has(key(c)));
    const now = drawn.find((c) => c.kind === old.kind && shapes.some((s) => c.shapes.some((x) => x.file === s.file && x.pageId === s.page && x.cellId === s.cell))) ?? (old.shapes.length === 0 && candidates.length === 1 ? candidates[0] : undefined);
    const title = old.kind === 'stack' ? 'nested stack' : catalog.kind(old.kind)?.title ?? old.kind;
    if (!now) {
      change('remove', key(old), id, old.label, old.kind, `the ${title} is no longer in the diagram; it is deleted, with everything only it creates`);
      if (old.shapes.length === 0 && candidates.length > 0 && !allowed(old.label, id)) {
        diagnostics.add({
          code: 'AVZ222',
          severity: 'error',
          message: `The ${title} '${id}' would be deleted, and new ones created for ${candidates.map((c) => `'${c.label}'`).join(', ')}.`,
          hint: `If one of these boxes is '${id}', set logicalId=${id} on it. If not, confirm with --allow-remove ${id}.`,
          shapes: candidates.flatMap((c) => c.shapes),
        });
      }
      continue;
    }
    const note = oldKeys.has(key(now))
      ? `the box is now ${boxId(now)}, which exists already, so what is in it moves there, and ${id} is deleted`
      : `its logical ID changes from ${id} to ${boxId(now)}, so CloudFormation creates a new ${title} and everything in it, and deletes the old one`;
    change('replace', now.id, id, now.label, old.kind, note);
    diagnostics.add({
      code: 'AVZ222',
      ...(old.shapes.length === 0 && !allowed(now.label, id) ? { severity: 'error' as const } : {}),
      message: `The box '${now.label}' would be replaced: ${note}.`,
      hint: `To keep what is deployed, set logicalId=${id} on the box.${old.shapes.length === 0 ? ` To replace it, confirm with --allow-remove ${id}.` : ''}`,
      shapes: now.shapes,
    });
  }
  return out;
}

/** Plans every change for a project. Pure: reads through `input.read`, and returns what to write. */
export function plan(input: PlanInput): Plan {
  const catalog = withBuiltInOutputs(input.catalog);
  const inputs: Record<string, string | null> = {};
  const read = (path: string): string | undefined => {
    const text = input.read(path);
    inputs[path] = text === undefined ? null : sha256(text);
    return text;
  };
  const diagnostics = new Diagnostics(input.config.rules);
  for (const d of input.diagrams) inputs[d.file] = sha256(d.text);

  const lockText = read(LOCK_FILE_NAME);
  const lock = input.adoptOnly ? undefined : parseLock(lockText, diagnostics);
  const lockBroken = !input.adoptOnly && lockText !== undefined && lock === undefined;
  // A rebuild starts from the template, but only the old lock file knows which shape became which resource.
  const salvaged = input.adoptOnly ? salvageLock(lockText) : [];
  const config: Config = { ...input.config };
  const templateText = read(config.template);
  if (config.build === undefined) {
    config.build = lock ? lock.project.build : salvaged.length > 0 ? salvaged[0].project.build : templateText !== undefined && read('webpack.config.ts') !== undefined ? 'webpack' : 'esbuild';
  }

  const unknown = (setting: string, value: string, what: string, names: string[]) =>
    diagnostics.add({
      code: 'AVZ411',
      message: `'${setting}' is '${value}', which is not a ${what} aws-viz knows. It knows ${names.join(', ')}.`,
      hint: `If a plugin adds it, name the plugin in 'plugins' and pass --plugins.`,
    });
  // Nothing is written after an error; the defaults only let the rest of the plan be worked out.
  if (!catalog.target(config.target)) {
    unknown('target', config.target, 'target', catalog.targets.map((t) => t.name));
    config.target = 'sam';
  }
  if (!catalog.language(config.handlers.language)) {
    unknown('handlers.language', config.handlers.language, 'language', catalog.languages.map((l) => l.name));
    config.handlers = { ...config.handlers, language: 'typescript' };
  }
  const target = catalog.target(config.target)!;
  const isWritten = (kind: string) => (kind === 'stack' ? writesKind(target, kind) : !catalog.kind(kind) || writesKind(target, catalog.kind(kind)!));

  const parsed: ParsedDiagram[] = input.diagrams.map((d) => parseDrawio(d.text, d.file, diagnostics));
  // Only SAM has a template that people edit. For other targets, what is there now is what was generated last time.
  const merges = target.mergesTemplate === true;
  const current = templateText !== undefined ? readYaml(templateText) : undefined;
  let templateBroken = false;
  if (current && current.errors.length > 0) {
    templateBroken = true;
    diagnostics.add({ code: 'AVZ408', file: config.template, message: `${config.template} is not valid YAML (${current.errors[0]}), so nothing can be planned.` });
  }
  const currentValue = current && !templateBroken ? current.value : undefined;
  /** The template of a nested stack, as it is on disk. `value` is undefined if it is missing or can't be read. */
  const stackTemplate = memo((file: string) => {
    const text = read(file);
    const yaml = text !== undefined ? readYaml(text) : undefined;
    return { text, yaml, value: yaml && yaml.errors.length === 0 ? yaml.value : undefined };
  });
  const oldStackFiles = uniq([lock, ...salvaged].flatMap((l) => Object.keys(l?.stacks ?? {})));
  const inTemplateFiles = (name: string) => [currentValue, ...oldStackFiles.map((f) => stackTemplate(f).value)].some((v) => getAt(v, ['Resources', name]) !== undefined);
  const beforeRepair = salvaged.length > 0 ? identities(salvaged, (name) => inTemplateFiles(name)) : undefined;
  const identified = lock ?? beforeRepair;
  const onDisk = lock ? {} : templatesOnDisk(currentValue, config.template, read);
  /** What both the lock file and the template tell about the names in use. */
  const known = {
    ...(lock ? {} : { existingValues: Object.assign(Object.create(null), ...Object.values(onDisk).map(flattenTemplate)) as Record<string, unknown> }),
    // Without a lock file, the names in the template are the ones to keep.
    ...(identified ? { lock: identified } : { existing: typesIn(Object.values(onDisk)) }),
    ...(config.legacy.ignoreBusNamePattern && merges ? { declared: declaredNames(currentValue, identified) } : {}),
  };
  /** Everything that is drawn. What only shows something the template has takes no part in what is written: that is `model`. */
  const drawing = buildModel({ diagrams: parsed, config, catalog, diagnostics, ...known });
  const model = managedModel(drawing);
  const sam = emitSam(model, config, catalog, diagnostics);
  const environments = Object.keys(config.environments);
  if (environments.length > 0) {
    // Each environment is built separately; the values that differ become lookups in one template.
    const quiet = new Diagnostics({ ...config.rules });
    const perEnvironment: Record<string, Record<string, unknown>> = {};
    for (const environment of environments) {
      const envDiagnostics = new Diagnostics(config.rules);
      const envConfig = configFor(config, environment);
      const envModel = buildModel({ diagrams: parsed, config: envConfig, catalog, diagnostics: envDiagnostics, environment, ...known });
      perEnvironment[environment] = emitSam(envModel, envConfig, catalog, quiet).template;
      // Problems that only show in one environment (a bad value, a timeout that no longer fits) still count.
      const reported = new Set(diagnostics.items.map((d) => `${d.code}|${d.message}`));
      diagnostics.addAll(envDiagnostics.items.filter((d) => !reported.has(`${d.code}|${d.message}`)).map((d) => ({ ...d, message: `${d.message} (in environment ${environment})` })));
    }
    applyEnvironments(sam.template, perEnvironment, diagnostics);
  }
  const oldCode = templateText !== undefined && target.mergesTemplate ? keepOldCode(model, config, catalog, readYaml(templateText).value, sam.template) : [];
  for (const id of oldCode) {
    const r = model.resources.find((x) => x.logicalId === id)!;
    const own = languageOf(r, { config, catalog })!.artifact(r, config).sam;
    diagnostics.add(
      {
        code: 'AVZ232',
        message: `'${r.label}' doesn't run on Node.js, but its code is in build/${id}, where the webpack build of this project puts TypeScript. CodeUri and Handler are left as they are, and no handler is created.`,
        hint: `Check that build/${id} holds code for its runtime. To let aws-viz create a handler instead, set CodeUri to ${fromTemplate(config.template, own.codeUri)} and Handler to ${own.handler} on '${id}' in ${config.template}.`,
        shapes: r.shapes,
      },
      r.ignored,
    );
  }
  const whole = clone(sam.template);
  const withData = resourcesWithData(whole, catalog);
  // A target without nested stacks puts everything in one, whatever boxes are drawn.
  const split = splitStacks(sam.template, sam.owners, target.stacks ? model : { ...model, containers: model.containers.filter((c) => c.kind !== 'stack') }, config, diagnostics);
  const desired = flattenTemplate(sam.template);

  // ---- template.yaml ------------------------------------------------------------------------
  const adopted = lock === undefined && isPlainObject(currentValue) && Object.keys(currentValue).length > 0;
  let base = allGenerated(lock);
  /** Without a lock file, a target with one stack: the nested stacks that SAM deployed, as they are on disk. */
  const leftover = adopted && !merges && !input.adoptOnly ? nestedOnDisk(currentValue, config.template, read) : {};
  const nestedResources = Object.assign({}, ...Object.values(leftover).map((t) => getAt(t, ['Resources']) ?? {})) as Record<string, unknown>;
  /** What is deployed now, in one template. */
  const currentWhole = Object.keys(nestedResources).length === 0 ? currentValue : { ...(currentValue as Record<string, unknown>), Resources: { ...nestedResources, ...(getAt(currentValue, ['Resources']) as Record<string, unknown>) } };
  /** What aws-viz would write for SAM: only what differs from that was edited by hand. */
  const asSam = adopted && !merges && !input.adoptOnly ? plan({ diagrams: input.diagrams, config: { ...input.config, target: 'sam' }, catalog: input.catalog, read: input.read }) : undefined;
  /** For a target with one stack: nested stacks the lock file still has, whose resources move into it. */
  const dissolved = target.stacks ? [] : Object.entries(lock?.stacks ?? {});
  for (const [, values] of dissolved) {
    base = { ...base, ...Object.fromEntries(Object.entries(values).filter(([pointer]) => pathOf(pointer)[0] === 'Resources')) };
  }
  // After CDK or Terraform, the lock file describes files of that target. The template is as it was before.
  const otherTarget = merges && lock?.project.target !== undefined && catalog.target(lock.project.target)?.mergesTemplate !== true ? lock.project.target : undefined;
  /** Where `--accept-diagram '*'` leaves something of the file, so that the merge does not take it to be accepted. */
  const stays: Record<string, string[]> = {};
  const oldTemplate = (file: string, value: unknown, recorded: Record<string, unknown>, wanted: Record<string, unknown>, settled: { settled?: Set<string>; leftAlone?: string[]; shown?: string[] } = {}): Record<string, unknown> => {
    if (otherTarget === undefined || !isPlainObject(value) || Object.keys(value).length === 0) return recorded;
    const old = readOldTemplate(file, recorded, value, wanted, { acceptDiagram: input.acceptDiagram, keepMine: input.keepMine, written: lock?.written, ...settled });
    stays[file] = old.kept.map((e) => e.path);
    /** What of a list is only in the file, where that is not all of it. */
    const own = (e: HandEdit) => {
      const list = getAt(value, pathOf(e.path));
      const extra = isSetList(pathOf(e.path)) || keyedBy(pathOf(e.path)) ? onlyInFile(e.path, list, wanted[e.path], lock?.written) : [];
      return extra.length > 0 ? `only the file has ${extra.map((x) => shortenPair(JSON.stringify(x), '', 100)[0]).join(', ')}` : undefined;
    };
    const pair = (e: HandEdit) => shortenPair(JSON.stringify(getAt(value, pathOf(e.path))), JSON.stringify(wanted[e.path]), 60);
    const list = (edits: HandEdit[]) =>
      edits.map((e) => `${e.path} (${e.change === 'added' ? 'not in the diagram' : e.change === 'removed' ? 'not added, because the table keeps its AttributeDefinitions' : own(e) !== undefined ? own(e) : e.path in wanted ? `now ${pair(e).join(', the diagram has ')}` : 'different'})`).join(', ');
    const differ = old.open.length > 0 ? old.open : old.kept;
    if (differ.length + old.missing.length === 0) return old.base;
    const places = `${differ.length} place${differ.length === 1 ? '' : 's'}`;
    diagnostics.add({
      code: 'AVZ445',
      ...(old.open.length > 0 ? {} : { severity: 'warning' as const }),
      file,
      message:
        `${file} is from before target '${otherTarget}' was used, so it can be out of date.` +
        (old.open.length > 0 ? ` It differs from the diagram in ${places}, and nothing tells an old value from an edit of yours: ${list(differ)}.` : differ.length > 0 ? ` What only this file has is kept: ${list(differ)}.` : '') +
        (old.missing.length > 0 ? ` It does not have these, which are added: ${old.missing.join(', ')}.` : ''),
      hint:
        differ.length > 0
          ? "For each path, --accept-diagram <path> takes what the diagram asks for, and removes what the diagram does not have; --keep-mine <path> keeps what is in the file. '*' stands for all, but --accept-diagram '*' leaves in the file what only the file has. This is asked once."
          : 'If you had removed one of them by hand, remove it again after this run.',
    });
    return old.base;
  };
  /** What the last run worked out, for the template or for the files of another target. */
  const lastRun = base;
  // What the diagram shows but aws-viz leaves alone. Values recorded for it before are the user's now.
  const shownOnly = existingPointers(parsed);
  /** On taking over a template: values the diagram has no words for, which are left out of the starting point. */
  const salvagedValues = salvaged.map(allGenerated);
  const typeIn = (values: Record<string, unknown>, id: string) => pointerOf(['Resources', id, 'Type']) in values;
  const drawnAndThere = Object.keys((getAt(sam.template, ['Resources']) ?? {}) as Record<string, unknown>).filter((id) => getAt(currentValue, ['Resources', id]) !== undefined);
  /** Never written by aws-viz. After the first run, that is what was added to the diagram since. */
  const takenOver = drawnAndThere.filter((id) => ![lastRun, ...Object.values(lock?.stacks ?? {})].some((values) => typeIn(values, id)));
  const askedFor = lazy(() => {
    try {
      return flattenTemplate(emitSam(withDefaults(model, catalog), config, catalog, new Diagnostics()).template);
    } catch {
      // A kind that can't be written without its settings. Then all of it counts as asked for.
      return {};
    }
  });
  // Without the template, there is nothing left of what was kept in it.
  const recordedKept = isPlainObject(currentValue) && Object.keys(currentValue).length > 0 ? (lock?.kept ?? {}) : {};
  const keptBefore = new Map<string, Set<string>>();
  for (const [section, id, part, property] of Object.keys(recordedKept).map(pathOf)) {
    if (section !== 'Resources' || part === undefined) continue;
    (keptBefore.get(id) ?? keptBefore.set(id, new Set()).get(id)!).add(part === 'Properties' && property !== undefined ? property : part);
  }
  // Nested stacks rewrite references, which nobody asked for.
  const wholeDesired = lazy(() => flattenTemplate(whole));
  const asked = (pointer: string) => {
    const [section, , name] = pathOf(pointer);
    if (section === 'Globals') return config.defaults[FUNCTION]?.[GLOBAL_SETTINGS[name] ?? ''] !== undefined || getAt(config.legacy.globals, pathOf(pointer).slice(1)) !== undefined;
    return !deepEqual(askedFor()[pointer], wholeDesired()[pointer]);
  };
  // A target with files of its own leaves the template alone, but what was kept in it must be known when SAM comes back.
  // Accepting everything then is about what differs since, not about what was kept: that has to be named.
  const acceptKept = merges ? (otherTarget === undefined ? input.acceptDiagram : input.acceptDiagram?.filter((p) => p !== '*')) : [];
  const kept: Kept =
    isPlainObject(currentValue) && (merges || lock !== undefined)
      ? keptOnAdoption(currentValue, sam.template, {
          ids: new Set(takenOver),
          ours: new Set(takenOver.filter((id) => salvagedValues.some((values) => typeIn(values, id)))),
          whole: adopted,
          before: keptBefore,
          recorded: (pointer) => lastRun[pointer],
          asked,
          accepted: (pointer) => covers(acceptKept, pointer),
        })
      : { pointers: new Set(), absent: new Set(), diagnostics: [] };
  // A rebuilt lock file still knows what was kept, as long as that is what the template says.
  for (const [p, hash] of adopted ? salvaged.flatMap((l) => Object.entries(l.kept ?? {})) : []) {
    const there = getAt(currentValue, pathOf(p));
    if (p in desired && hash === keptHash(there) && !covers(input.acceptDiagram, p)) (there === undefined ? kept.absent : kept.pointers).add(p);
  }
  if (otherTarget !== undefined || !merges) {
    // Kept before, and still, unless the diagram has asked for something else there since.
    for (const p of Object.keys(recordedKept)) {
      const [path, there] = [pathOf(p), getAt(currentValue, pathOf(p))];
      if (!(p in desired) || covers(acceptKept, p) || (there !== undefined && sameValue(path, there, desired[p])) || (!deepEqual(desired[p], lastRun[p]) && asked(p))) continue;
      (there === undefined ? kept.absent : kept.pointers).add(p);
    }
  }
  if (otherTarget !== undefined) {
    const keptNow = [...kept.pointers, ...kept.absent];
    base = oldTemplate(config.template, currentValue, base, desired, {
      settled: new Set(keptNow),
      // Of what someone else wrote, a property was left alone as a whole.
      leftAlone: uniq(keptNow.map(pathOf).filter((p) => p[0] === 'Resources' && p.length > 4 && !CORRECTED.has(String(getAt(currentValue, [p[0], p[1], 'Type'])))).map((p) => pointerOf(p.slice(0, 4)))),
      shown: shownOnly.map((e) => e.pointer),
    });
  }
  for (const e of shownOnly) for (const p of Object.keys(base)) if (e.path[e.path.length - 1] !== 'Policies' && (p === e.pointer || p.startsWith(`${e.pointer}/`))) delete base[p];
  if (merges) for (const d of plainFunctions(currentValue, sam.template, base, config.template)) diagnostics.add(d);
  const keptValues = {
    ...(adopted || otherTarget !== undefined || !merges ? {} : recordedKept),
    ...Object.fromEntries([...kept.pointers, ...kept.absent].map((p) => [p, keptHash(getAt(currentValue, pathOf(p)))])),
  };
  if (merges) for (const d of kept.diagnostics) diagnostics.add({ ...d, file: config.template });
  // The template has a definition of its own for these, so none is generated.
  const defined = model.resources.filter((r) => merges && Object.keys(keptValues).some((p) => p.startsWith(`/Resources/${r.logicalId}/Properties/Definition`)));
  diagnostics.drop((d) => d.code === 'AVZ354' && defined.some((r) => r.shapes.some((s) => d.shapes.some((x) => x.file === s.file && x.pageId === s.pageId && x.cellId === s.cellId))));
  const resourceNames = new Set(model.resources.map((r) => r.logicalId));
  /** Without a lock file, what is in a template now is the starting point, so the plan shows each correction. */
  const startFrom = (value: unknown, wanted: Record<string, unknown>, old: Array<Record<string, unknown>>): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [pointer, d] of Object.entries(wanted)) {
      const path = pathOf(pointer);
      const c = getAt(value, path);
      if (c === undefined || (value === currentValue && kept.pointers.has(pointer))) continue;
      const key = keyedBy(path);
      if (isSetList(path)) {
        // Only items known to come from aws-viz, so that yours are never removed.
        const ours = [d, ...old.map((values) => values[pointer])].flatMap((list) => (Array.isArray(list) ? (list as unknown[]) : []));
        const legacy = Array.isArray(c) ? legacyPolicies(c, resourceNames) : [];
        out[pointer] = Array.isArray(c) ? c.filter((x) => legacy.includes(x) || ours.some((y) => deepEqual(x, y))) : [];
      } else if (!key && salvaged.length === 0 && path[2] === 'Properties' && wanted[pointerOf(['Resources', path[1], 'Type'])] === 'AWS::DynamoDB::Table') {
        const legacy = getAt({ StreamSpecification: { StreamViewType: 'NEW_AND_OLD_IMAGES' }, ...(config.legacy.defaultTableProperties ?? LEGACY_TABLE) }, path.slice(3));
        const reordered = Array.isArray(c) && Array.isArray(d) && c.length === d.length && c.every((x) => d.some((y) => deepEqual(x, y)));
        // An edit made by hand: kept, unless the diagram asks for something else, which is a conflict.
        out[pointer] = reordered ? d : deepEqual(c, d) || deepEqual(c, legacy) ? c : (legacy ?? null);
      } else if (key && Array.isArray(c) && Array.isArray(d)) {
        // Tags you added yourself are not ours to remove.
        const ours = [d, ...old.map((values) => values[pointer])].flatMap((list) => (Array.isArray(list) ? (list as unknown[]) : []));
        out[pointer] = c.filter((x) => isPlainObject(x) && ours.some((y) => isPlainObject(y) && y[key] === x[key]));
      } else out[pointer] = c;
    }
    // What the diagram no longer asks for, and is still there as aws-viz wrote it, can go: a permission, for example.
    for (const values of old) {
      for (const [pointer, was] of Object.entries(values)) {
        const path = pathOf(pointer);
        if (pointer in out || pointer in wanted || (path[0] === 'Resources' && !(pointerOf(['Resources', path[1], 'Type']) in wanted))) continue;
        const c = getAt(value, path);
        if (isSetList(path) && Array.isArray(c) && Array.isArray(was)) out[pointer] = was.filter((x) => c.some((y) => deepEqual(x, y)));
        else if (c !== undefined && deepEqual(c, was)) out[pointer] = c;
      }
    }
    return out;
  };
  /** Resources in a template on disk that no shape creates. */
  const notDrawn = (value: unknown, wanted: unknown) => {
    const existing = getAt(value, ['Resources']);
    return isPlainObject(existing) ? Object.keys(existing).filter((n) => getAt(wanted, ['Resources', n]) === undefined).sort() : [];
  };
  // Targets without a template on disk have only the old lock file to start from.
  if (adopted || (input.adoptOnly && !merges && salvaged.length > 0)) base = startFrom(!merges && salvaged.length > 0 ? unflatten(allGenerated(salvaged[0])) : currentWhole, desired, salvagedValues);
  // As if they had been written and then removed by hand: a removed value stays away.
  if (merges) for (const p of kept.absent) base[p] = desired[p];
  // Kept in an earlier run, and still: what the diagram wants there now is no reason to ask.
  if (!adopted && merges) for (const p of kept.pointers) if (p in base) base[p] = desired[p];
  if (lockBroken) {
    diagnostics.add({ code: 'AVZ405', severity: 'error', file: LOCK_FILE_NAME, message: `${LOCK_FILE_NAME} can't be used, so nothing can be planned safely.` });
  }

  // ---- resource changes ---------------------------------------------------------------------
  const allow = new Set((input.allowRemove ?? []).map((n) => n.toLowerCase()));
  const allowed = (label: string, logicalId: string) => allow.has('*') || allow.has(label.toLowerCase()) || allow.has(logicalId.toLowerCase());
  const resources: ResourceChange[] = [];
  const lockResources = lock?.resources ?? {};
  // After a run with SAM, a stack made from the template may still have it.
  const wroteTemplate = lock?.project.target !== undefined ? catalog.target(lock.project.target)?.mergesTemplate === true : templateText !== undefined;
  /** What neither the last run nor this one writes: what happens to it in the template that is worked out here deletes nothing. */
  const leftOut = (kind: string) => !wroteTemplate && !isWritten(kind);
  const modelIds = new Set(model.resources.map((r) => r.id));
  const removedLock = Object.entries(lockResources).filter(
    // After a merge of two branches that drew the same resource there are two entries for it. One is enough.
    ([id, old]) => !modelIds.has(id) && !model.resources.some((r) => r.match !== 'new' && r.kind === old.kind && r.logicalId === old.logicalId),
  );
  const keepResources = new Set<string>();
  /** Templates of nested stacks that hold a resource kept by `noRemove`. */
  const keepStacks = new Set<string>();
  // Only a template that is merged can keep a resource that is no longer drawn. Other targets write their files anew.
  const canKeep = input.noRemove === true && merges;
  const ownedBy = (id: string, generated: Record<string, unknown>) => [...new Set(Object.keys(generated).map((p) => pathOf(p)).filter((p) => p[0] === 'Resources').map((p) => p[1]))].filter((n) => n !== undefined && id !== '');
  const currentResource = (logicalId: string) => getAt(currentWhole, ['Resources', logicalId]);

  for (const [id, old] of removedLock.sort(([a], [b]) => (a < b ? -1 : 1))) {
    const kind = catalog.kind(old.kind);
    const stateful = (kind?.stateful ?? true) && !leftOut(old.kind);
    const replacement = model.resources.find((r) => r.logicalId === old.logicalId && r.match === 'new');
    const typePointer = `/Resources/${old.logicalId}/Type`;
    const policyPointer = `/Resources/${old.logicalId}/DeletionPolicy`;
    const [nestedFile, nested] = Object.entries(lock?.stacks ?? {}).find(([, values]) => typePointer in values) ?? [];
    // What counts is the template it was written to: one that you already deleted there is not lost by this run.
    // CDK and Terraform have no template on disk, and a missing file says nothing, so there the lock file counts.
    const node = merges ? (currentResource(old.logicalId) ?? (nestedFile ? getAt(stackTemplate(nestedFile).value, ['Resources', old.logicalId]) : undefined)) : undefined;
    const onDisk = merges && (nestedFile ? stackTemplate(nestedFile).text : templateText) !== undefined;
    const exists = node !== undefined || (!onDisk && (typePointer in old.generated || nested !== undefined));
    const policy = isPlainObject(node) ? node['DeletionPolicy'] : (old.generated[policyPointer] ?? nested?.[policyPointer]);
    const retained = policy === 'Retain' || policy === 'Snapshot';
    const dataLoss: ResourceChange['dataLoss'] = !stateful || !exists ? 'none' : retained ? 'orphaned' : 'destroyed';
    const change: ResourceChange = {
      op: replacement ? 'replace' : 'remove',
      resourceId: replacement ? replacement.id : id,
      logicalId: old.logicalId,
      label: old.label,
      kind: replacement ? replacement.kind : old.kind,
      stateful,
      dataLoss,
      details: [],
    };
    if (replacement) change.note = `was a ${kind?.title ?? old.kind}, is now a ${catalog.kind(replacement.kind)?.title ?? replacement.kind}; CloudFormation will delete the old resource and create a new one`;
    if (canKeep && !replacement) {
      for (const name of ownedBy(id, old.generated)) keepResources.add(name);
      for (const [file, values] of Object.entries(lock?.stacks ?? {})) {
        if (!(typePointer in values)) continue;
        // The lock file doesn't say which resource of a nested stack belongs to which shape, so all that are no longer wanted stay.
        keepStacks.add(file);
        for (const name of ownedBy(id, values)) if (!(name in split.location)) keepResources.add(name);
      }
      change.note = 'no longer in the diagram; kept for now, because this run never removes resources';
      change.dataLoss = 'none';
      resources.push(change);
      continue;
    }
    if ((stateful || (input.noRemove && !replacement)) && exists && !allowed(old.label, old.logicalId)) {
      diagnostics.add({
        code: replacement ? 'AVZ404' : 'AVZ403',
        message: replacement
          ? `'${old.label}' would be replaced: ${change.note}.`
          : `'${old.label}' (${kind?.title ?? old.kind}) is no longer in the diagram and would be removed from ${merges ? 'the template' : 'the generated files'}. ${
              !stateful ? 'This run never removes resources.' : dataLoss === 'orphaned' ? 'The deployed resource and its data are kept, but nothing manages it any more.' : 'Its data would be deleted on the next deployment.'
            }`,
        hint: `If that is what you want, confirm with --allow-remove ${old.logicalId}.`,
      });
    }
    resources.push(change);
  }
  const drawnBoxes = model.containers.filter((c) => boxId(c) !== undefined && boxId(c)! in split.location);
  // Where a target with one stack wrote the lock file, a nested stack was only ever drawn, and there is no template of it.
  const wasDeployed = (c: LockContainer) => {
    const location = c.kind !== 'stack' || target.stacks ? undefined : base[pointerOf(['Resources', boxId(c) ?? '', 'Properties', 'Location'])];
    return c.kind !== 'stack' || target.stacks === true || (typeof location === 'string' && stackTemplate(`${config.template.slice(0, config.template.lastIndexOf('/') + 1)}${location.replace(/^\.\//, '')}`).text !== undefined);
  };
  if (lock) {
    // A nested stack that SAM deployed goes, although this target would not write one.
    const recorded = recordedBoxes(lock, catalog).filter((c) => c.kind === 'stack' || isWritten(c.kind));
    const onlyDrawn = recorded.filter((c) => !wasDeployed(c)).map((c) => pointerOf(['Resources', boxId(c) ?? '']));
    resources.push(...boxChanges(recorded.filter(wasDeployed), drawnBoxes.filter((c) => c.kind === 'stack' || isWritten(c.kind)), catalog, diagnostics, allowed));
    base = Object.fromEntries(Object.entries(base).filter(([p]) => !onlyDrawn.some((at) => p.startsWith(`${at}/`))));
  }
  const pruned: string[] = [];
  for (const name of merges ? uniq(input.prune ?? []) : []) {
    const node = currentResource(name);
    if (node === undefined || resourceNames.has(name) || getAt(sam.template, ['Resources', name]) !== undefined) continue;
    const type = String(getAt(node, ['Type']));
    base[`/Resources/${name}/Type`] = getAt(node, ['Type']) ?? null;
    pruned.push(name);
    if (removedLock.some(([, old]) => old.logicalId === name)) continue;
    const data = resourcesWithData({ Resources: { [name]: node } }, catalog)[name];
    resources.push({
      op: 'remove',
      resourceId: name,
      logicalId: name,
      label: name,
      kind: catalog.kinds.find((k) => k.cfnTypes?.includes(type))?.kind ?? type,
      stateful: data !== undefined,
      dataLoss: data === undefined ? 'none' : data.retained.remove ? 'orphaned' : 'destroyed',
      details: [],
    });
    if (data === undefined || allowed(name, name)) continue;
    diagnostics.add({
      code: 'AVZ403',
      file: config.template,
      message: `'${name}' (${type}) would be removed by --prune. ${data.retained.remove ? 'The deployed resource and its data are kept, but nothing manages it any more.' : 'Its data would be deleted on the next deployment.'}`,
      hint: `If that is what you want, confirm with --allow-remove ${name}.`,
    });
  }

  // A shape that is still drawn can stop needing a resource too: it became `external`, or lost an arrow.
  for (const [file, values] of [[config.template, base], ...Object.entries(lock?.stacks ?? {})] as Array<[string, Record<string, unknown>]>) {
    if (!lock) break;
    const recorded = unflatten(values);
    const holdsData = resourcesWithData(recorded, catalog);
    for (const [name, body] of Object.entries(isPlainObject(recorded['Resources']) ? recorded['Resources'] : {})) {
      // What belongs to a removed shape is handled above, and what holds data is asked about below.
      if (name in split.location || keepResources.has(name) || name in holdsData || removedLock.some(([, old]) => `/Resources/${name}/Type` in old.generated)) continue;
      const type = isPlainObject(body) ? body['Type'] : undefined;
      if (typeof type !== 'string' || type === 'AWS::Serverless::Application') continue;
      // A deployment of a WebSocket API is made anew whenever its routes change, under another name.
      if (type === 'AWS::ApiGatewayV2::Deployment' && Object.keys(split.location).some((n) => n.startsWith(name.replace(/Deployment.*$/, 'Deployment')))) continue;
      const shape = model.resources.find((r) => r.logicalId === name);
      if (!merges) {
        // The files are written anew, so nothing can stay in them: a run that never removes is refused, as for a shape that is gone.
        if (input.noRemove && !allowed(shape?.label ?? name, name)) {
          diagnostics.add({
            code: 'AVZ403',
            message: `'${shape?.label ?? name}' (${type}) would be removed from the generated files, because the diagram no longer creates it. This run never removes resources.`,
            hint: "If that is what you want, run 'aws-viz generate'. If not, undo the change in the diagram.",
            ...(shape ? { shapes: shape.shapes } : {}),
          });
        }
        continue;
      }
      if (canKeep) {
        keepResources.add(name);
        if (file !== config.template) keepStacks.add(file);
      } else if (!shape) continue;
      const kind = shape?.kind ?? type;
      const note = canKeep ? 'the diagram no longer needs it; kept for now, because this run never removes resources' : 'the diagram no longer creates it, so it is removed from the template';
      resources.push({ op: 'remove', resourceId: `${shape?.id ?? ''}/${name}`, logicalId: name, label: shape?.label ?? name, kind, stateful: false, dataLoss: 'none', details: [], note });
    }
  }

  /**
   * With a resource kept in a nested stack, the values that connect the stacks stay too: the kept resource may use
   * a parameter of its template, which the parent passes and another stack's output provides.
   */
  const withKept = (recorded: Record<string, unknown>, wanted: Record<string, unknown>): Record<string, unknown> => {
    if (keepStacks.size === 0) return wanted;
    const entries = new Set(Object.keys(wanted).map((p) => pointerOf(pathOf(p).slice(0, 2))));
    const out = { ...wanted };
    for (const [pointer, value] of Object.entries(recorded)) {
      if (pointer in out) continue;
      const path = pathOf(pointer);
      const drawn = entries.has(pointerOf(path.slice(0, 2)));
      const nestedStack = path[0] === 'Resources' && recorded[pointerOf(['Resources', path[1], 'Type'])] === 'AWS::Serverless::Application';
      if (nestedStack) {
        const location = String(recorded[pointerOf(['Resources', path[1], 'Properties', 'Location'])]).split('/').pop();
        if (drawn ? path[3] === 'Parameters' : [...keepStacks].some((f) => f.split('/').pop() === location)) out[pointer] = value;
      } else if (path[0] !== 'Resources' && !drawn) out[pointer] = value;
    }
    return out;
  };
  const currentOf = (value: unknown, recorded: Record<string, unknown>) => (merges || !lock ? value : unflatten(recorded));
  /** `--keep-mine` with a path keeps what is there now, also where the diagram would only have updated it. */
  const named = (input.keepMine ?? []).filter((p) => p !== '*');
  const withMine = (recorded: Record<string, unknown>, value: unknown, wanted: Record<string, unknown>): Record<string, unknown> => {
    if (named.length === 0) return recorded;
    const out = { ...recorded };
    for (const pointer of Object.keys(recorded)) {
      if (!covers(named, pointer) || getAt(value, pathOf(pointer)) === undefined) continue;
      if (pointer in wanted) out[pointer] = wanted[pointer];
      else if (pathOf(pointer)[0] !== 'Resources' || pointerOf(['Resources', pathOf(pointer)[1], 'Type']) in wanted) delete out[pointer];
    }
    return out;
  };
  const previousLocation = Object.create(null) as Record<string, string>;
  /** Data that the files of another target have in their one stack, and a nested stack has here. */
  const inOneStack = new Set<string>();
  if (otherTarget === undefined) for (const pointer of Object.keys(base)) if (pathOf(pointer)[0] === 'Resources') previousLocation[pathOf(pointer)[1]] = config.template;
  // Another target knows one stack. Where SAM deployed what aws-viz wrote is in the templates.
  if (otherTarget !== undefined) {
    const files = isPlainObject(currentValue) ? { [config.template]: currentValue, ...nestedOnDisk(currentValue, config.template, read) } : {};
    for (const [file, value] of Object.entries(files)) for (const name of Object.keys((getAt(value, ['Resources']) ?? {}) as Record<string, unknown>)) if (typeIn(lastRun, name)) previousLocation[name] ??= file;
    for (const [name, file] of Object.entries(split.location)) if (file !== config.template && typeIn(lastRun, name) && (previousLocation[name] ?? file) === file) inOneStack.add(name);
  }
  for (const [file, value] of Object.entries(leftover)) for (const name of Object.keys((getAt(value, ['Resources']) ?? {}) as Record<string, unknown>)) if (getAt(currentValue, ['Resources', name]) === undefined) previousLocation[name] = file;
  for (const [file, values] of Object.entries(lock?.stacks ?? {})) {
    // Without its template on disk, the stack was only ever drawn: a target without nested stacks wrote the lock file.
    if (!target.stacks && stackTemplate(file).text === undefined) continue;
    for (const pointer of Object.keys(values)) if (pathOf(pointer)[0] === 'Resources') previousLocation[pathOf(pointer)[1]] = file;
  }
  /** New file of a nested stack → its old one, if the box was renamed: everything in it goes along, with your edits. */
  const renamedStacks: Record<string, string> = {};
  for (const [file, values] of merges ? Object.entries(lock?.stacks ?? {}) : []) {
    if (file in split.children || stackTemplate(file).value === undefined) continue;
    const names = uniq(Object.keys(values).map((p) => pathOf(p)).filter((p) => p[0] === 'Resources').map((p) => p[1]));
    const targets = uniq(names.map((n) => split.location[n]).filter((f) => f !== undefined));
    if (targets.length !== 1 || !(targets[0] in split.children) || targets[0] in (lock?.stacks ?? {}) || targets[0] in renamedStacks) continue;
    if (stackTemplate(targets[0]).text === undefined) renamedStacks[targets[0]] = file;
  }
  /** What to write after the merge, by file: resources that come from another file with your edits in them. */
  const carried: Record<string, Edit[]> = {};
  const movedChanges: ValueChange[] = [];
  const movedNames = new Set<string>();
  // After adopting, a value that was kept is not recorded yet, and was decided on all the same.
  const options = { asked: (pointer: string) => !(pointer in keptValues) && asked(pointer), ...(input.acceptDiagram ? { acceptDiagram: input.acceptDiagram } : {}), ...(input.keepMine ? { keepMine: input.keepMine } : {}) };
  const withStays = (file: string) => (stays[file]?.length ? { ...options, keepMine: [...(input.keepMine ?? []), ...stays[file]] } : options);
  const movedConflicts: ChangeSet['conflicts'] = [];
  const movedNotes: MovedResource['notes'] = [];
  const carry = (from: string, to: string, fromFile: string, toFile: string, wanted: Record<string, unknown>) => {
    const recorded = otherTarget !== undefined ? lastRun : fromFile === config.template ? base : (lock?.stacks?.[fromFile] ?? {});
    const value = currentOf(fromFile === config.template ? currentValue : stackTemplate(fromFile).value, recorded);
    const moved = moveResource({ from, to, recorded: withMine(recorded, value, wanted), current: value, desired: wanted, file: fromFile, ...options });
    if (!moved) return false;
    const pointer = pointerOf(['Resources', to]);
    const drop = covers(input.acceptDiagram, pointer);
    if (!drop) movedConflicts.push(...moved.conflicts);
    if (!drop) movedNotes.push(...moved.notes);
    if (merges && moved.edited && !drop) {
      (carried[toFile] ??= []).push({ op: 'set', path: ['Resources', to], value: moved.value });
      const extra = referencesOf(moved.value);
      for (const name of referencesOf(unflatten(wanted))) extra.delete(name);
      const there = new Set([...namesIn(toFile === config.template ? currentValue : stackTemplate(toFile).value), ...namesIn(toFile === config.template ? sam.template : split.children[toFile])]);
      const missing = [...extra].filter((n) => !there.has(n)).sort();
      if (missing.length > 0) {
        diagnostics.add({
          code: 'AVZ426',
          file: fromFile,
          message: `'${from}' moves from ${fromFile} to ${toFile}, and your edits to it use ${missing.map((n) => `'${n}'`).join(', ')}, which ${toFile} does not have.`,
          hint: `Take those edits out of ${fromFile} first, or drop all your edits to '${from}' with --accept-diagram ${pointer}.`,
        });
      }
    }
    if (from === to) {
      const yaml = merges ? (fromFile === config.template ? current : stackTemplate(fromFile).yaml) : undefined;
      const lost = [drop && moved.edited ? 'your edits' : '', yaml && hasComments(yaml.doc, from) ? 'comments' : ''].filter(Boolean).join(' and ');
      movedChanges.push({ path: pointer, note: `moves from ${fromFile} to ${toFile}${lost ? `; ${lost} in it are not carried over` : ''}` }, ...moved.changes);
      movedNames.add(to);
    }
    return true;
  };
  for (const name of Object.keys(split.location).sort()) {
    const [was, now] = [previousLocation[name], split.location[name]];
    if (!lock || !was || was === now) continue;
    if (renamedStacks[now] === was) {
      movedChanges.push({ path: pointerOf(['Resources', name]), note: `moves from ${was} to ${now}` });
      continue;
    }
    // One that is already in the new file was put there by hand.
    if (merges && getAt(now === config.template ? currentValue : stackTemplate(renamedStacks[now] ?? now).value, ['Resources', name]) !== undefined) continue;
    carry(name, name, was, now, now === config.template ? desired : flattenTemplate(split.children[now]));
  }
  const stackResource = (values: Record<string, unknown>, file: string) =>
    Object.entries(values).map(([p, v]): [string[], unknown] => [pathOf(p), v]).find(([p, v]) => p[0] === 'Resources' && p[3] === 'Location' && String(v).split('/').pop() === file.split('/').pop())?.[0][1];
  for (const [now, was] of Object.entries(renamedStacks)) {
    const [from, to] = [stackResource(base, was), stackResource(desired, now)];
    if (from && to && from !== to) carry(from, to, config.template, config.template, desired);
  }

  const merge = mergeTemplate({
    base: withMine(base, currentOf(currentWhole, base), desired),
    current: currentOf(currentWhole, base),
    desired: withKept(base, desired),
    file: config.template,
    keepResources,
    ...withStays(config.template),
  });
  let newTemplate = templateText;
  if (merges && !templateBroken) {
    try {
      if (templateText === undefined || templateText.trim() === '') newTemplate = emitNew(sam.template);
      else if (merge.edits.length > 0) newTemplate = applyEdits(templateText, [...merge.edits, ...(carried[config.template] ?? [])]);
    } catch (e) {
      if (!(e instanceof EditError)) throw e;
      templateBroken = true;
      diagnostics.add({
        code: 'AVZ408',
        file: config.template,
        message: `${config.template} could not be edited safely (${e.message}), so nothing was written.`,
        hint: 'This is a bug in aws-viz. Please report it with the template, at https://github.com/MuazOthman/aws-viz/issues.',
      });
    }
  }
  // ---- nested stacks: each has its own template file, merged the same way --------------------------
  const stackFiles: Record<string, { text: string | undefined; next: string | undefined }> = {};
  const stackBases: Record<string, Record<string, unknown>> = {};
  const startingPoints: Record<string, Record<string, unknown>> = {};
  /** Shared settings are listed when they change, not when a template is new. */
  const newTemplates = new Set<string>((merges ? templateText === undefined || templateText.trim() === '' : !lock) ? [config.template] : []);
  /** The policies of each template now and after this run, from what is really in the files. */
  const policiesAfter = (next: string | undefined, merged: unknown) => policiesIn(merges && !templateBroken && next !== undefined ? readYaml(next).value : merged);
  const policies = { before: [policiesIn(currentOf(currentWhole, base))], after: [policiesAfter(newTemplate, merge.merged)] };
  for (const file of Object.keys(split.children).sort()) {
    const { text, yaml: parsedChild } = stackTemplate(renamedStacks[file] ?? file);
    const wanted = flattenTemplate(split.children[file]);
    const recorded = lock ? oldTemplate(file, parsedChild?.value, lock.stacks?.[renamedStacks[file] ?? file] ?? {}, wanted) : startFrom(input.adoptOnly && !merges && salvaged.length > 0 ? unflatten(salvaged[0].stacks?.[file] ?? {}) : parsedChild?.value, wanted, salvaged.map((l) => l.stacks?.[file] ?? {}));
    if (merges ? text === undefined || text.trim() === '' : !lock?.stacks?.[file]) newTemplates.add(file);
    if (parsedChild && parsedChild.errors.length > 0) {
      templateBroken = true;
      diagnostics.add({ code: 'AVZ408', file, message: `${file} is not valid YAML (${parsedChild.errors[0]}), so nothing can be planned.` });
      continue;
    }
    const childMerge = mergeTemplate({
      base: withMine(recorded, currentOf(parsedChild?.value, recorded), wanted),
      current: currentOf(parsedChild?.value, recorded),
      desired: withKept(recorded, wanted),
      file,
      keepResources,
      ...withStays(renamedStacks[file] ?? file),
    });
    startingPoints[file] = recorded;
    let next = text;
    if (merges) try {
      if (text === undefined || text.trim() === '') {
        next = emitNew(split.children[file]);
        if (carried[file]) next = applyEdits(next, carried[file]);
      } else if (childMerge.edits.length > 0) next = applyEdits(text, [...childMerge.edits, ...(carried[file] ?? [])]);
    } catch (e) {
      if (!(e instanceof EditError)) throw e;
      templateBroken = true;
      diagnostics.add({ code: 'AVZ408', file, message: `${file} could not be edited safely (${e.message}), so nothing was written.` });
    }
    stackFiles[file] = { text: renamedStacks[file] ? undefined : text, next };
    stackBases[file] = childMerge.newBase;
    merge.changes.push(...childMerge.changes.map((c) => ({ ...c, file })));
    merge.conflicts.push(...childMerge.conflicts);
    merge.notes.push(...childMerge.notes);
    policies.before.push(policiesIn(currentOf(parsedChild?.value, recorded)));
    policies.after.push(policiesAfter(next, childMerge.merged));
  }
  // A resource that changes file is one move, not a removal and a resource full of new values.
  merge.changes = [
    ...merge.changes.filter((c) => pathOf(c.path)[0] !== 'Resources' || !movedNames.has(pathOf(c.path)[1])).map((c) => (c.note === 'resource removed' && merges ? { file: config.template, ...c } : c)),
    ...movedChanges,
  ];
  merge.conflicts.push(...movedConflicts);
  merge.notes.push(...movedNotes);

  // ---- resources in the template that no shape creates ----------------------------------------
  const written = newTemplate !== undefined && !templateBroken ? readYaml(newTemplate).value : undefined;
  const drawn: TemplateSet = { root: sam.template, children: split.children };
  reportLiteralPrefixes(model, [whole, currentWhole, ...Object.values(stackFiles).map((f) => (f.text === undefined ? undefined : readYaml(f.text).value))], diagnostics);
  if (merges) {
    const nested = Object.keys(split.children).map((f): [string, unknown] => [f, templateBroken || stackFiles[f]?.next === undefined ? split.children[f] : readYaml(stackFiles[f].next).value]);
    reportLoops({ root: written ?? sam.template, children: Object.fromEntries(nested) }, drawn, sam, model, config.template, diagnostics);
  }
  /** What still refers to a resource in the main template once this plan is written. */
  const usersOf = (name: string): string[] => {
    const entries = ['Resources', 'Outputs', 'Conditions'].flatMap((section) => Object.entries((getAt(written, [section]) ?? {}) as Record<string, unknown>));
    return uniq(entries.filter(([user, body]) => user !== name && referencesOf(body).has(name)).map(([user]) => user)).sort();
  };
  for (const name of pruned) {
    const users = usersOf(name);
    if (users.length === 0) continue;
    diagnostics.add({
      code: 'AVZ429',
      file: config.template,
      message: `'${name}' can't be removed with --prune, because ${users.map((u) => `'${u}'`).join(', ')} still use${users.length === 1 ? 's' : ''} it.`,
      hint: 'Remove what uses it first, or leave it where it is.',
    });
  }
  /** What AVZ427 asks about. Calling it a leftover would be the opposite advice. */
  const mayBeDrawn = new Set<string>();
  if (adopted && merges) {
    // Without an old lock file, nothing says that a renamed shape is the resource with the old name.
    const files: Record<string, { now: unknown; wanted: unknown }> = {};
    for (const f of uniq([...Object.keys(onDisk), ...Object.keys(split.children)])) files[f] = { now: onDisk[f] ?? (f === config.template ? undefined : stackTemplate(f).value), wanted: f === config.template ? sam.template : split.children[f] };
    const inFiles = typesIn(Object.values(files).map((f) => f.now));
    const wantedTypes = typesIn(Object.values(files).map((f) => f.wanted));
    const left = Object.entries(files).flatMap(([file, { now }]) =>
      Object.entries(typesIn([now])).filter(([name]) => !(name in wantedTypes) && !shownOnly.some((e) => e.pointer === pointerOf(['Resources', name]))).map(([name, type]) => ({ name, type, file })),
    );
    const decided = (shapes: ShapeRef[]) => shapes.some((s) => parsed.some((d) => d.file === s.file && d.pages.some((p) => p.id === s.pageId && p.cells.some((c) => c.id === s.cellId && c.properties['logicalId'] !== undefined))));
    /** Generating would write an empty twin of something that may hold data, so that takes a decision. */
    const twinSeverity = input.lenientFirstRun ? 'warning' : 'error';
    const ask = (label: string, id: string, candidates: string[], shapes: ShapeRef[], risky: boolean, would: string) => {
      for (const c of candidates) mayBeDrawn.add(c);
      diagnostics.add({
        code: 'AVZ427',
        // Repairing would lose the match for good. A project from 0.0.x never had one.
        severity: input.adoptOnly ? (lockText !== undefined || (input.repair && risky) ? 'error' : 'warning') : risky ? twinSeverity : 'warning',
        message: `'${label}' is not in the template as '${id}', and ${candidates.map((c) => `'${c}'`).join(', ')} of the same type ${candidates.length === 1 ? 'has' : 'have'} no shape. If the shape was renamed, generating would create ${would}.`,
        hint: `Set the property logicalId on the shape: to ${candidates.join(' or ')} if that is the same resource, or to ${id} if it is a new one.`,
        shapes,
      });
    };
    // Lock files from before boxes were recorded know the shapes, but not the boxes.
    const asked = new Set<string>();
    if (salvaged.every((l) => l.containers === undefined)) {
      for (const c of drawnBoxes) {
        const id = boxId(c)!;
        const candidates = id in inFiles || decided(c.shapes) ? [] : left.filter((x) => x.type === wantedTypes[id]).map((x) => x.name);
        if (candidates.length === 0 || asked.has(`${c.kind}|${id}`)) continue;
        asked.add(`${c.kind}|${id}`);
        asked.add(c.id);
        ask(c.label, id, candidates, c.shapes, true, c.kind === 'stack' ? 'a second stack, with new and empty copies of what is in it' : `a second ${catalog.kind(c.kind)?.title ?? c.kind}`);
      }
    }
    for (const r of salvaged.length === 0 ? model.resources : []) {
      const stateful = catalog.kind(r.kind)?.stateful === true;
      const type = wantedTypes[r.logicalId];
      // On a normal run only what could hold data: a new function is a new function.
      if (type === undefined || (!input.adoptOnly && !stateful)) continue;
      if (!(r.logicalId in inFiles)) {
        const candidates = decided(r.shapes) ? [] : left.filter((x) => x.type === type).map((x) => x.name);
        if (candidates.length > 0) ask(r.label, r.logicalId, candidates, r.shapes, stateful, stateful ? 'a second, empty resource' : 'a second resource');
        continue;
      }
      const box = stackOf(r, model);
      const has = (file: string) => getAt(files[file]?.now, ['Resources', r.logicalId]) !== undefined;
      if (!stateful || has(split.location[r.logicalId]) || (box && asked.has(box.id))) continue;
      const was = Object.keys(files).find(has)!;
      mayBeDrawn.add(r.logicalId);
      diagnostics.add({
        code: 'AVZ427',
        severity: input.adoptOnly || allowed(r.label, r.logicalId) ? 'warning' : twinSeverity,
        message: `'${r.label}' is '${r.logicalId}' in ${was}, but the diagram puts it in ${split.location[r.logicalId]}. Generating would create a second, empty resource there.`,
        hint: `Draw it in the same stack box as before, with the same name on the box. If you did move it, confirm with --allow-remove ${r.logicalId} and move its data yourself.`,
        shapes: r.shapes,
      });
    }
  }
  if (adopted) {
    for (const name of notDrawn(currentValue, asSam?.template ?? sam.template).filter((n) => !pruned.includes(n) && !shownOnly.some((e) => e.pointer === pointerOf(['Resources', n])))) {
      const users = usersOf(name);
      diagnostics.add({
        code: 'AVZ406',
        file: config.template,
        message: `'${name}' is in ${config.template} but not in the diagram. It is left as it is.`,
        hint: mayBeDrawn.has(name) ? 'It may be a resource of the diagram under another name or in another template: AVZ427 asks about that first.' : users.length > 0 ? `It is used by ${users.map((u) => `'${u}'`).join(', ')}, so it is not a leftover.` : `If it is a leftover, remove it with --prune ${name}.`,
      });
    }
  }
  if (input.adoptOnly) merge.conflicts.length = merge.notes.length = 0; // Nothing is merged: the template is recorded as it is.
  // An arrow or shape that stands for something in a template creates nothing itself, so that must be there.
  const templates = [currentValue, ...Object.values(stackFiles).map((f) => (f.text === undefined ? undefined : readYaml(f.text).value))];
  for (const e of shownOnly) {
    if (merges && templates.some((t) => getAt(t, e.path) !== undefined)) continue;
    // What is in the files of another target is not known here.
    if (merges && currentValue !== undefined) for (const c of drawing.connections) if (c.existing === e.pointer) c.missing = true;
    // Then it is not left as it is there either, as the model says that can't look at the files.
    diagnostics.drop((d) => d.code === 'AVZ605' && d.shapes.some((s) => s.file === e.shape.file && s.pageId === e.shape.pageId && s.cellId === e.shape.cellId));
    diagnostics.add({
      code: 'AVZ606',
      message: merges
        ? `${e.what} stands for ${e.pointer}, which is not in ${config.template}, so nothing creates it.`
        : `${e.what} stands for ${e.pointer}, which aws-viz does not write. Target '${target.name}' has files of its own, so they do not have it.`,
      hint: `If aws-viz should write it, delete the property ${EXISTING_PROPERTY} (Edit Data) and check the plan: it can be wider than the original was. If not, write it yourself.`,
      shapes: [e.shape],
    });
  }
  // Moving a stateful resource between stacks makes CloudFormation delete it and create an empty one.
  for (const r of model.resources) {
    const was = previousLocation[r.logicalId];
    const now = split.location[r.logicalId];
    if (!now || !catalog.kind(r.kind)?.stateful || allowed(r.label, r.logicalId) || leftOut(r.kind)) continue;
    if (inOneStack.has(r.logicalId)) {
      diagnostics.add({
        code: 'AVZ404',
        message: `'${r.label}' is in the one stack of target '${otherTarget}', and target '${target.name}' puts it in the nested stack of ${now}. If you deployed the ${otherTarget} project, its data stays behind: CloudFormation would ${was === undefined ? 'create an empty one' : 'use or create another one'} in the nested stack.`,
        hint: `If you never deployed it, nothing moves. Confirm with --allow-remove ${r.logicalId}, and move the data yourself if there is any.`,
        shapes: r.shapes,
      });
      continue;
    }
    if (!was || was === now) continue;
    diagnostics.add({
      code: 'AVZ404',
      message: target.stacks
        ? `'${r.label}' would move from ${was} to ${now}. CloudFormation would delete it and create an empty one in the other stack.`
        : `'${r.label}' is in the nested stack of ${was}, and target '${target.name}' puts everything in one stack. A new, empty one would be created there, and the nested stack would be deleted.`,
      hint: `${target.stacks ? 'Leave it where it is' : 'Keep the target you have'}, or confirm with --allow-remove ${r.logicalId} and move the data yourself.`,
      shapes: r.shapes,
    });
  }

  // ---- data lost by a change inside a resource that stays in the diagram -----------------------------
  const inTemplates = (texts: Array<[string, string | undefined]>) => Object.assign(Object.create(null), ...texts.map(([, text]) => resourcesWithData(text === undefined ? {} : readYaml(text).value, catalog))) as ReturnType<typeof resourcesWithData>;
  const recordedStacks = Object.entries(lock?.stacks ?? {});
  const removedNames = new Set(removedLock.map(([, old]) => old.logicalId));
  if (!input.adoptOnly && !templateBroken) {
    const recorded = Object.assign(Object.create(null), ...[base, ...recordedStacks.map(([, values]) => values)].map((values) => resourcesWithData(unflatten(values), catalog))) as ReturnType<typeof resourcesWithData>;
    // Where templates are edited, what counts is what is in the files now and what this run would write.
    const files = [...new Set([...recordedStacks.map(([f]) => f), ...Object.keys(split.children)])];
    const dataOnDisk = merges ? inTemplates([[config.template, templateText], ...files.map((f): [string, string | undefined] => [f, stackFiles[f]?.text ?? read(f)])]) : inTemplates([]);
    const next = merges
      ? inTemplates([[config.template, newTemplate], ...files.map((f): [string, string | undefined] => [f, stackFiles[f] ? stackFiles[f].next : input.noRemove ? read(f) : undefined])])
      : withData;
    // One that you already deleted from its template is not lost by this run.
    const deletedByHand = (id: string) => {
      const file = previousLocation[id];
      return merges && dataOnDisk[id] === undefined && file !== undefined && (file === config.template ? templateText : stackTemplate(file).text) !== undefined;
    };
    const now = Object.fromEntries(Object.entries(recorded).filter(([id]) => !deletedByHand(id)).map(([id, r]) => [id, dataOnDisk[id] ?? r]));
    // One that was in the template before it was drawn is not recorded yet, and holds data all the same.
    for (const id of takenOver) if (dataOnDisk[id] !== undefined) now[id] ??= dataOnDisk[id];
    /** The shape a resource came from. For one that is gone from a nested stack, the lock file has only the names. */
    const ownerName = (name: string) =>
      Object.values(lockResources).find((r) => `/Resources/${name}/Type` in r.generated)?.logicalId ??
      Object.values(lockResources).map((r) => r.logicalId).filter((n) => name.startsWith(n)).sort((a, b) => b.length - a.length)[0];
    for (const loss of findDataLoss(now, next, catalog)) {
      const ownerId = sam.owners[loss.logicalId];
      const owner = model.resources.find((r) => (ownerId !== undefined ? r.id === ownerId : r.logicalId === ownerName(loss.logicalId)));
      // The removal of a whole shape, and a move to another stack, are asked about above.
      if (removedNames.has(loss.logicalId) || removedNames.has(ownerName(loss.logicalId) ?? '') || pruned.includes(loss.logicalId)) continue;
      const from = owner?.kind ?? Object.values(lockResources).find((r) => r.logicalId === ownerName(loss.logicalId))?.kind;
      if (from !== undefined && leftOut(from)) continue;
      const [was, is] = [previousLocation[loss.logicalId], split.location[loss.logicalId]];
      if (was && is && was !== is) continue;
      const own = owner?.logicalId === loss.logicalId ? owner : undefined;
      const label = own?.label ?? loss.logicalId;
      const note = `${own || !owner ? '' : `part of '${owner.label}'; `}${loss.reason}`;
      resources.push({
        op: loss.op,
        resourceId: own?.id ?? `${owner?.id ?? ''}/${loss.logicalId}`,
        logicalId: loss.logicalId,
        label,
        kind: catalog.kinds.find((k) => k.cfnTypes?.includes(loss.type))?.kind ?? owner?.kind ?? loss.type,
        stateful: true,
        dataLoss: loss.retained ? 'orphaned' : 'destroyed',
        details: [],
        note,
        ...(loss.inPlace ? { inPlace: true } : {}),
      });
      if (allowed(label, loss.logicalId)) continue;
      if (loss.inPlace) {
        diagnostics.add({
          code: 'AVZ404',
          message: `'${label}' (${loss.type}) would lose the value it holds now: ${note} on the next deployment, and what reads it gets the new one.`,
          hint: `If someone stored a real value in it, save that first. Undo the change, or confirm with --allow-remove ${loss.logicalId}.`,
          ...(owner ? { shapes: owner.shapes } : {}),
        });
        continue;
      }
      diagnostics.add({
        code: loss.op === 'replace' ? 'AVZ404' : 'AVZ403',
        message:
          `'${label}' (${loss.type}) would be ${loss.op === 'replace' ? 'replaced by a new, empty one' : 'removed'}: ${note}. ` +
          (loss.retained ? 'The deployed one and its data are kept, but nothing manages it any more.' : 'Its data would be deleted on the next deployment.'),
        hint: `Undo the change, or confirm with --allow-remove ${loss.logicalId}${loss.op === 'replace' ? ' and move the data yourself' : ''}.`,
        ...(owner ? { shapes: owner.shapes } : {}),
      });
    }
  }

  for (const c of merge.conflicts) {
    const owner = pathOf(c.path)[0] === 'Resources' ? sam.owners[pathOf(c.path)[1]] : undefined;
    if (owner) c.resourceId = owner;
    diagnostics.add({ code: 'AVZ402', file: c.file, message: c.message, hint: `Keep yours with --keep-mine ${c.path}, or take the diagram's with --accept-diagram ${c.path}.` });
  }

  for (const n of merge.notes) diagnostics.add({ code: n.code, file: n.file, message: n.message });

  const changesByResource = new Map<string, ValueChange[]>();
  const shared: SharedChange[] = [];
  const lockOwner = (name: string) => Object.entries(lockResources).find(([, r]) => `/Resources/${name}/Type` in r.generated)?.[0];
  const removedWith = removedLock.flatMap(([id, old]) => [old.logicalId, ...ownedBy(id, old.generated)]);
  const listed = new Set([...removedWith, ...resources.map((r) => r.logicalId)]);
  const isNews = (d: ValueChange) => !(d.note && d.before !== undefined && deepEqual(d.before, d.after));
  for (const change of merge.changes) {
    const path = pathOf(change.path);
    const owner = path[0] === 'Resources' ? (sam.owners[path[1]] ?? lockOwner(path[1])) : undefined;
    if (path[0] === 'Resources' && sam.owners[path[1]] === undefined) {
      // Part of a shape that is gone, or in the list on its own. In a nested stack only the name says so.
      if (listed.has(path[1]) || (change.file !== undefined && change.file !== config.template && removedLock.some(([, old]) => path[1].startsWith(old.logicalId)))) continue;
    }
    if (owner && modelIds.has(owner)) (changesByResource.get(owner) ?? changesByResource.set(owner, []).get(owner)!).push(change);
    else if (isNews(change) && !newTemplates.has(change.file ?? config.template)) shared.push(change);
  }
  const replacedIds = new Set(resources.filter((r) => r.op === 'replace' || (r.op === 'remove' && modelIds.has(r.resourceId))).map((r) => r.resourceId));
  for (const r of model.resources) {
    const kind = catalog.kind(r.kind)!;
    const old = lockResources[r.id];
    const details = (changesByResource.get(r.id) ?? []).filter(isNews);
    const baseChange = { resourceId: r.id, logicalId: r.logicalId, label: r.label, kind: r.kind, stateful: kind.stateful, dataLoss: 'none' as const };
    if (replacedIds.has(r.id)) {
      resources.find((x) => (x.op === 'replace' || x.op === 'remove') && x.resourceId === r.id)!.details.push(...details);
      continue;
    }
    if (!old) {
      const existsInTemplate = !kind.virtual && currentResource(r.logicalId) !== undefined;
      // On adoption, a shape that creates no resource of its own (a route, a schedule, a client) is not news.
      if (adopted && kind.virtual && details.length === 0) continue;
      if (takenOver.includes(r.logicalId) && merges && !adopted) resources.push({ ...baseChange, op: 'update', details, note: 'was in the template already; from now on the diagram says what is in it' });
      else if (!existsInTemplate || !adopted) resources.push({ ...baseChange, op: 'add', details });
      else if (details.length > 0) resources.push({ ...baseChange, op: 'update', details, note: 'adopted from the existing template' });
      continue;
    }
    if (old.label !== r.label) resources.push({ ...baseChange, op: 'relabel', details: [], note: `label is now "${r.label}" (was "${old.label}"); deployed name unchanged` });
    // After a repair, the lock file also has the shapes that were not generated yet.
    const isNew = details.some((d) => d.before === undefined && d.path === pointerOf(['Resources', r.logicalId, 'Type']));
    if (details.length > 0) resources.push({ ...baseChange, op: isNew ? 'add' : 'update', details });
  }

  // ---- permissions --------------------------------------------------------------------------
  // One that is gone is not in the model, so its name stands for it.
  const ownerOf = (logicalId: string) => sam.owners[logicalId] ?? Object.entries(lockResources).find(([id, v]) => v.logicalId === logicalId && modelIds.has(id))?.[0];
  const grantsOf = (values: Record<string, unknown>) => grantsFromBase(values, ownerOf);
  // A stack that is no longer drawn stays as it was when this run removes nothing.
  const stacks = { ...(input.noRemove && target.stacks ? lock?.stacks : {}), ...stackBases };
  // For a target with one stack they are in the starting point already.
  const undrawn = Object.entries(lock?.stacks ?? {}).filter(([file]) => target.stacks && !(file in split.children) && !Object.values(renamedStacks).includes(file)).flatMap(([, values]) => grantsOf(values));
  // From the templates, not from the lock file: a policy you edited or wrote as a single value counts as it is.
  const before = [...policies.before.flatMap(grantsOf), ...undrawn];
  const after = [...policies.after.flatMap(grantsOf), ...(input.noRemove && target.stacks ? undrawn : [])];
  const beforeKeys = new Set(before.map(grantKey));
  const afterKeys = new Set(after.map(grantKey));
  const targetOf = new Map<string, Grant>();
  for (const c of model.connections) for (const g of c.grants) targetOf.set(grantKey({ ...g, resources: g.resources }), g);
  const decorate = (g: Grant): Grant => {
    const known = targetOf.get(grantKey(g));
    return known ? { ...g, ...(known.target ? { target: known.target } : {}), ...(known.scope ? { scope: known.scope } : {}) } : g;
  };
  /** The same permission in two templates, or twice in one list, is one line. */
  const once = (grants: Grant[]) => [...new Map(grants.map((g) => [grantKey(g), g])).values()];
  const permissions = {
    added: once(after.filter((g) => !beforeKeys.has(grantKey(g)))).map(decorate),
    removed: once(before.filter((g) => !afterKeys.has(grantKey(g)))),
  };

  // ---- files --------------------------------------------------------------------------------
  const writes: Record<string, string> = {};
  const deletes: string[] = [];
  const files: FileChange[] = [];
  const newLock: LockFile = emptyLock();
  newLock.diagrams = input.diagrams.map((d) => d.file).sort();
  newLock.project.build = config.build ?? 'esbuild';
  // A repair writes no files, so the target stays the one of the last run.
  const recordedTarget = input.adoptOnly ? salvaged[0]?.project.target : merges ? undefined : target.name;
  if (recordedTarget !== undefined) newLock.project.target = recordedTarget;

  const put = (path: string, content: string, owner: FileChange['owner'], existing: string | undefined) => {
    if (existing === content) return;
    writes[path] = content;
    const change: FileChange = { path, op: existing === undefined ? 'create' : 'edit', after: content, owner };
    if (existing !== undefined) change.before = existing;
    files.push(change);
  };

  if (merges && !templateBroken && newTemplate !== undefined) put(config.template, newTemplate, 'shared', templateText);
  for (const [file, f] of Object.entries(stackFiles)) if (merges && !templateBroken && f.next !== undefined) put(file, f.next, 'shared', f.text);
  const stacksOnTheMove = new Set(Object.values(renamedStacks));
  // A nested stack that is no longer drawn loses its template file.
  for (const [file, recorded] of Object.entries(lock?.stacks ?? {})) {
    // Without nested stacks in this target the files are left over, like the SAM template itself.
    if (file in split.children || input.noRemove || !target.stacks) continue;
    const existing = read(file);
    if (existing === undefined) continue;
    // Resources someone added by hand would go with it, and no shape says so. If the box was only renamed, they go
    // along to the new file, but CloudFormation creates them again there, so those with data still count.
    const parsed = readYaml(existing);
    if (parsed.errors.length > 0) {
      diagnostics.add({ code: 'AVZ408', file, message: `${file} would be deleted, but it is not valid YAML (${parsed.errors[0]}), so what is in it can't be checked.`, hint: 'Correct the file, or delete it yourself.' });
      continue;
    }
    const inFile = getAt(parsed.value, ['Resources']);
    const ours = new Set(Object.keys(recorded).map((p) => pathOf(p)).filter((p) => p[0] === 'Resources').map((p) => p[1]));
    for (const name of isPlainObject(inFile) ? Object.keys(inFile) : []) {
      if (ours.has(name) || allowed(name, name)) continue;
      if (stacksOnTheMove.has(file)) {
        if (!(name in resourcesWithData(parsed.value, catalog))) continue;
        diagnostics.add({
          code: 'AVZ404',
          file,
          message: `${file} gets a new name with its stack, and '${name}' in it, which aws-viz did not write, holds data. CloudFormation would delete it and create an empty one in the new stack.`,
          hint: `Give the box its old name back, or confirm with --allow-remove ${name} and move the data yourself.`,
        });
        continue;
      }
      diagnostics.add({
        code: 'AVZ403',
        file,
        message: `${file} is no longer needed by the diagram and would be deleted, with '${name}' in it, which aws-viz did not write.`,
        hint: `Move it to another template first, or confirm with --allow-remove ${name}.`,
      });
    }
    deletes.push(file);
    files.push({ path: file, op: 'delete', before: existing, owner: 'shared' });
  }
  if (Object.keys(stacks).length > 0) newLock.stacks = stacks;
  // Only while the diagram still asks for something else there.
  const stillKept = Object.entries(!merges && asSam ? (asSam.lock.kept ?? {}) : keptValues).filter(([p]) => p in desired || asSam !== undefined);
  if (stillKept.length > 0) newLock.kept = Object.fromEntries(stillKept);
  if (!merges && templateText !== undefined) {
    const lastWritten = lock && wroteTemplate ? lock : asSam?.lock;
    const items = lastWritten ? writtenItems(Object.assign(allGenerated(lastWritten), ...Object.values(lastWritten.stacks ?? {}))) : ((lock ?? salvaged[0])?.written ?? {});
    if (Object.keys(items).length > 0) newLock.written = items;
  }

  const handlers = emitHandlers(model, config, catalog, oldCode);
  // Other targets replace the SAM template with their own files. The template is still built above,
  // because the plan (resources, permissions, conflicts) is worked out from it.
  const output = target.emit(createTargetContext(target, model, config, catalog, diagnostics, sam, read, (lock ?? salvaged[0])?.project.httpApi));
  // Terraform creates policies, notifications and names on their own, so loops do not exist there.
  if (!merges && target.name !== 'terraform') {
    const [shapes, arrows] = [new Set<string>(), new Set<string>()];
    for (const x of output.unsupported ?? []) (x.connectionId === undefined ? shapes : arrows).add(x.connectionId ?? x.resourceId);
    const isIn = (c: { id: string; from: string; to: string }) => !arrows.has(c.id) && !shapes.has(c.from) && !shapes.has(c.to);
    const left: AppModel = { ...model, resources: model.resources.filter((r) => !shapes.has(r.id)), connections: model.connections.filter(isIn) };
    const inOutput = shapes.size + arrows.size === 0 ? { ...sam, template: whole } : emitSam(left, config, catalog, new Diagnostics());
    const templates = { root: inOutput.template, children: {} };
    reportLoops(templates, templates, inOutput, left, config.template, diagnostics);
  }
  // A SAM template describes its API as a document itself, so with SAM there is nothing to remember.
  const httpApi = output.httpApi ?? (merges ? undefined : (lock ?? salvaged[0])?.project.httpApi);
  if (httpApi) newLock.project.httpApi = httpApi;
  // Hand edits live in the template, which only some targets have. A change to another target leaves them behind.
  // A lock file from before targets were recorded shows it by the files it lists.
  const lastTarget = lock?.project.target ?? (Object.keys(output.generated ?? {}).some((f) => lock?.files[f]?.owner === 'aws-viz') ? target.name : 'sam');
  const leftBehind: HandEdit[] = [];
  if (!merges && !input.adoptOnly && !lockBroken && !templateBroken && catalog.target(lastTarget)?.mergesTemplate === true) {
    if (currentValue !== undefined) leftBehind.push(...findHandEdits(config.template, lock ? allGenerated(lock) : undefined, currentValue, asSam ? flattenTemplate(asSam.template) : desired));
    const nested = asSam?.stackTemplates ?? split.children;
    for (const file of Object.keys(lock ? (lock.stacks ?? {}) : nested).sort()) {
      const { value } = stackTemplate(file);
      if (value !== undefined) leftBehind.push(...findHandEdits(file, lock?.stacks?.[file], value, file in nested ? flattenTemplate(nested[file]) : desired));
    }
    const open = leftBehind.filter((e) => !covers(input.acceptDiagram, e.path));
    for (const file of uniq(open.map((e) => e.file))) {
      const edits = open.filter((e) => e.file === file);
      const access = edits.filter(touchesAccess);
      diagnostics.add({
        code: 'AVZ425',
        file,
        message:
          (lock
            ? `${file} was edited by hand, and target '${target.name}' does not read it, so ${edits.length === 1 ? 'this edit' : `these ${edits.length} edits`} would not be in the new project: ${edits.map((e) => `${e.path} (${e.change})`).join(', ')}.`
            : // Never written by aws-viz, so nothing in it is an edit.
              `Target '${target.name}' does not read ${file}, and ${file} says ${edits.length === 1 ? 'something' : `${edits.length} things`} that the diagram does not, which would not be in the new project: ${edits.map((e) => `${e.path} (${e.change === 'added' ? 'only in the template' : 'different'})`).join(', ')}.`) +
          (access.length > 0 ? ` ${access.length === 1 ? 'One of them decides' : 'Some of them decide'} who has access (${access.map((e) => e.path).join(', ')}): without ${access.length === 1 ? 'it' : 'them'}, what you deploy may be open to everyone.` : ''),
        hint: `${lock ? 'Make the same changes' : 'Add what you need of it'} in the files of the ${target.title ?? target.name} project that are yours. Then confirm each ${lock ? 'edit' : 'one'} with --accept-diagram <path>, or all with --accept-diagram '*'. This is asked once.`,
      });
    }
  }
  for (const part of ['generated', 'scaffolds', 'dependencies', 'devDependencies', 'scripts'] as const) Object.assign(handlers[part], output[part]);
  if (!target.stacks && model.containers.some((c) => c.kind === 'stack')) {
    diagnostics.add({ code: 'AVZ413', severity: 'warning', message: `Stack boxes are not used by target '${target.name}'; everything goes into one stack.`, shapes: model.containers.filter((c) => c.kind === 'stack').flatMap((c) => c.shapes) });
  }
  const perEnvironment = getAt(sam.template, ['Mappings', 'Environments']);
  if (!target.environments && isPlainObject(perEnvironment)) {
    // Writing the common values instead would deploy the wrong ones without anyone noticing.
    const names = uniq(Object.values(perEnvironment).flatMap((values) => Object.keys(values as Record<string, unknown>)));
    diagnostics.add({
      code: 'AVZ214',
      file: 'aws-viz.config.json',
      message: `Target '${target.name}' can't write values that differ by environment, and these do: ${names.join(', ')}.`,
      hint: "Give them one value for every environment, or use target 'sam'.",
    });
  }
  if (!merges && isPlainObject(currentValue) && ([] as unknown[]).concat(currentValue['Transform'] ?? []).some((t) => String(t).startsWith('AWS::Serverless-'))) {
    // The generated-files check does not look at it, so an old workflow could go on deploying it.
    diagnostics.add({
      code: 'AVZ434',
      file: config.template,
      message: `${config.template} is a SAM template, and target '${target.name}' does not update it. 'sam build' and 'sam deploy' would deploy an outdated application.`,
      hint:
        output.httpApi && !lock?.project.httpApi
          ? "Keep it until 'aws-viz generate' has run, which notes how the HTTP API is described. Then stop every workflow that runs SAM, and delete it."
          : 'Stop every workflow that runs SAM. When you no longer need the file, delete it.',
    });
  }
  const contracts = emitContracts(model, catalog, read, { config });
  diagnostics.addAll(contracts.diagnostics);
  Object.assign(handlers.generated, contracts.generated);
  const openApi = emitOpenApi(model, catalog);
  if (openApi !== '') {
    if (lock?.files[OPENAPI_FILE]?.owner === 'aws-viz' || mayWriteOpenApi(read(OPENAPI_FILE))) handlers.generated[OPENAPI_FILE] = openApi;
    else diagnostics.add({ code: 'AVZ626', severity: 'warning', file: OPENAPI_FILE, message: `${OPENAPI_FILE} exists and was not written by aws-viz, so it is left as it is.`, hint: 'Move or rename your file if you want aws-viz to write the routes of the diagram there.' });
  }
  const paths = new Map<string, string>();
  const clashes: string[] = [];
  for (const path of [...Object.keys(handlers.generated), ...Object.keys(handlers.scaffolds)].sort()) {
    const same = paths.get(path.toLowerCase());
    paths.set(path.toLowerCase(), path);
    if (same !== undefined && same !== path) clashes.push(`${same} and ${path}`);
  }
  if (clashes.length > 0) {
    diagnostics.add({
      code: 'AVZ433',
      message: `Files would have names that differ only in upper and lower case: ${clashes.join(', ')}. On macOS and Windows they are one file, so one would overwrite the other.`,
      hint: 'Rename one of the shapes, or set a different logicalId on it.',
    });
  }
  for (const path of Object.keys(handlers.generated).sort()) {
    const content = handlers.generated[path];
    put(path, content, 'aws-viz', read(path));
    newLock.files[path] = { owner: 'aws-viz', hash: `sha256-${sha256(content)}` };
  }
  for (const [path, entry] of Object.entries(lock?.files ?? {})) {
    if (entry.owner !== 'aws-viz' || path in handlers.generated) continue;
    if (canKeep && resources.some((r) => r.op === 'remove')) {
      // A function that is kept still needs its generated code.
      newLock.files[path] = entry;
      continue;
    }
    const existing = read(path);
    if (existing === undefined) continue;
    if (`sha256-${sha256(existing)}` === entry.hash) {
      deletes.push(path);
      files.push({ path, op: 'delete', before: existing, owner: 'aws-viz' });
    }
  }
  const skipScaffold = (path: string) => config.build === 'webpack' && (path.endsWith('.test.ts') || path.startsWith('events/'));
  for (const path of Object.keys(handlers.scaffolds).sort()) {
    if (skipScaffold(path)) continue;
    const content = handlers.scaffolds[path];
    const existing = read(path);
    const previous = lock?.files[path];
    if (existing === undefined) {
      // Tests and sample events are offered once; a handler is recreated if it is missing, because the build needs it.
      const optional = handlers.optional.includes(path);
      if (optional && previous) {
        newLock.files[path] = previous;
        continue;
      }
      put(path, content, 'user', undefined);
      newLock.files[path] = { owner: 'user', scaffoldHash: `sha256-${sha256(content)}` };
    } else {
      newLock.files[path] = previous && previous.owner === 'user' ? previous : { owner: 'user', scaffoldHash: `sha256-${sha256(existing)}` };
    }
  }
  const functions = model.resources.filter((r) => r.kind === FUNCTION);
  const languages = uniq(functions.map((r) => languageOf(r, { config, catalog })).filter((l) => l !== undefined));
  // A CDK app is TypeScript and needs its packages, whatever language the functions are in.
  const npm = target.npm === true || languages.some((l) => l.npm);
  if (npm) {
    const pkgText = read('package.json');
    const merged = mergePackageJson(pkgText, handlers, config.build === 'webpack');
    if (merged === 'unreadable') {
      diagnostics.add({ code: 'AVZ428', file: 'package.json', message: 'package.json is not a valid JSON object, so the packages and scripts the generated code needs were not added to it.', hint: 'Correct the file and run the command again.' });
    } else if (merged !== undefined) put('package.json', merged, 'shared', pkgText);
  }
  if (input.scaffoldProject !== false) {
    if (npm && config.build !== 'webpack' && read('tsconfig.json') === undefined) put('tsconfig.json', projectFiles(config)['tsconfig.json'], 'user', undefined);
    if ((npm ? config.build !== 'webpack' : functions.length > 0) && read('.gitignore') === undefined) {
      const lines = uniq(languages.flatMap((l) => l.gitignore ?? []));
      put('.gitignore', projectFiles(config)['.gitignore'] + lines.map((l) => `${l}\n`).join(''), 'user', undefined);
    }
  }

  // ---- lock file ----------------------------------------------------------------------------
  for (const r of model.resources) {
    newLock.resources[r.id] = {
      kind: r.kind,
      label: r.label,
      logicalId: r.logicalId,
      ...(r.kind === FUNCTION ? { handlerDir: `${config.handlers.directory}/${r.logicalId}` } : {}),
      shapes: r.shapes.map((s) => ({ file: s.file, page: s.pageId, cell: s.cellId })),
      generated: {},
    };
  }
  // A nested stack that this target does not write keeps its name for when another one does.
  for (const c of model.containers.filter((x) => drawnBoxes.includes(x) || (x.kind === 'stack' && !target.stacks && x.stackId !== undefined))) {
    (newLock.containers ??= {})[c.id] = {
      kind: c.kind,
      label: c.label,
      logicalId: c.logicalId,
      ...(c.stackId !== undefined ? { stackId: c.stackId } : {}),
      shapes: c.shapes.map((s) => ({ file: s.file, page: s.pageId, cell: s.cellId })),
    };
  }
  for (const [id, old] of removedLock) {
    if (ownedBy(id, old.generated).some((n) => keepResources.has(n)) || (input.noRemove && !replacedIds.has(id) && !model.resources.some((r) => r.logicalId === old.logicalId))) {
      newLock.resources[id] = old;
    }
  }
  for (const [pointer, value] of Object.entries(merge.newBase)) {
    const path = pathOf(pointer);
    const owner = path[0] === 'Resources' ? sam.owners[path[1]] : undefined;
    if (owner && newLock.resources[owner]) newLock.resources[owner].generated[pointer] = value;
    else if (path[0] === 'Resources' && keepResources.has(path[1])) {
      // Kept for a shape that is still drawn: recorded where it was, so that a later run can remove it.
      const drawn = Object.entries(lockResources).find(([id, old]) => pointer in old.generated && modelIds.has(id))?.[0];
      if (drawn !== undefined) newLock.resources[drawn].generated[pointer] = value;
      else if (lock && pointer in lock.shared.generated) newLock.shared.generated[pointer] = value;
    }
    else newLock.shared.generated[pointer] = value;
  }
  if (input.adoptOnly) {
    // Record the template as it is now. The next plan then shows every correction as a change.
    for (const r of Object.values(newLock.resources)) r.generated = {};
    newLock.shared.generated = {};
    for (const [pointer, value] of Object.entries(base)) {
      const path = pathOf(pointer);
      const owner = path[0] === 'Resources' ? sam.owners[path[1]] : undefined;
      if (owner && newLock.resources[owner]) newLock.resources[owner].generated[pointer] = value;
      else newLock.shared.generated[pointer] = value;
    }
    // A nested stack that has no template yet gets no entry, so that the next plan writes it.
    delete newLock.stacks;
    const found = Object.entries(startingPoints).filter(([, values]) => Object.keys(values).length > 0);
    if (found.length > 0) newLock.stacks = Object.fromEntries(found);
    newLock.files = {};
    for (const path of Object.keys(handlers.scaffolds)) {
      const existing = read(path);
      if (existing !== undefined) newLock.files[path] = { owner: 'user', scaffoldHash: `sha256-${sha256(existing)}` };
    }
    for (const k of Object.keys(writes)) delete writes[k];
    deletes.length = 0;
    files.length = 0;
  }
  const lockOut = serialiseLock(newLock);

  const items = input.strict ? warningsAsErrors(diagnostics.items) : diagnostics.items;
  const blocked = items.some((d) => d.severity === 'error') || merge.conflicts.length > 0;
  if (!blocked || lockText === undefined) put(LOCK_FILE_NAME, lockOut, 'aws-viz', lockText);
  drawing.diagnostics = items;

  const changeSet: ChangeSet = {
    resources: resources.sort((a, b) => (a.logicalId < b.logicalId ? -1 : a.logicalId > b.logicalId ? 1 : a.op < b.op ? -1 : 1)),
    shared: shared.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : (a.file ?? '') < (b.file ?? '') ? -1 : 1)),
    permissions,
    files: files.sort((a, b) => (a.path < b.path ? -1 : 1)),
    conflicts: merge.conflicts,
    diagnostics: items,
    // An approval must not hold for another plan, so the hash covers the settings and what would be written too.
    inputHash: sha256(stableStringify({ inputs, config: input.config, writes, deletes })),
    summary: { resources: drawing.resources.length, connections: drawing.connections.length, diagrams: newLock.diagrams },
  };
  const deployed: Deployed = {
    ...(target.stacks ? { stacks: split.stack } : {}),
    data: Object.fromEntries(Object.entries(withData).filter(([id]) => isWritten(model.resources.find((r) => r.id === sam.owners[id])?.kind ?? '')).map(([id, r]) => [id, { ...r, owner: sam.owners[id] ?? '' }])),
    template: whole,
    owners: sam.owners,
  };
  return { catalog, model: drawing, changeSet, writes, deletes, lock: newLock, blocked, inputs, adopted, template: sam.template, stackTemplates: split.children, deployed, leftBehind };
}

/** True when a plan would change nothing but the bookkeeping of a first run. */
export function isEmptyPlan(p: Plan): boolean {
  return p.changeSet.files.length === 0;
}
