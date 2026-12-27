import { buildModel } from './build.js';
import type { Config } from './config.js';
import { emitContracts, emitOpenApi, mayWriteOpenApi, OPENAPI_FILE } from './contracts/index.js';
import { findDataLoss, resourcesWithData } from './data-loss.js';
import { Deployed } from './diff.js';
import { Diagnostics } from './diagnostics.js';
import { emitHandlers, PROJECT_FILES } from './emit/handlers.js';
import { emitSam } from './emit/sam.js';
import { createTargetContext } from './targets/context.js';
import { splitStacks } from './emit/stacks.js';
import { applyEnvironments, configFor } from './environments.js';
import { withBuiltInOutputs } from './kinds/index.js';
import type { Catalog } from './kinds/registry.js';
import { FUNCTION, languageOf } from './kinds/aws/helpers.js';
import { allGenerated, emptyLock, LOCK_FILE_NAME, LockContainer, LockFile, parseLock, serialiseLock } from './lock.js';
import { flattenTemplate, isSetList, mergeTemplate } from './merge.js';
import { AppModel, ChangeSet, Container, FileChange, Grant, ResourceChange, ValueChange } from './model.js';
import { parseDrawio, ParsedDiagram } from './parser/drawio.js';
import { clone, deepEqual, getAt, isPlainObject, pathOf, pointerOf, setAt, sha256, stableStringify, uniq } from './util.js';
import { emitYaml, readYaml } from './yaml/cfn.js';
import { applyEdits, EditError } from './yaml/edit.js';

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
  /** What a comparison with another version needs beyond the model. */
  deployed: Deployed;
}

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

function mergePackageJson(text: string | undefined, wanted: { dependencies: Record<string, string>; devDependencies: Record<string, string>; scripts: Record<string, string> }, webpack: boolean): string | undefined {
  let pkg: Record<string, unknown>;
  if (text === undefined) {
    pkg = { name: 'my-serverless-app', version: '1.0.0', private: true, description: 'Generated by aws-viz', scripts: {}, dependencies: {}, devDependencies: {} };
  } else {
    try {
      pkg = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return undefined;
    }
    if (!isPlainObject(pkg)) return undefined;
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
  const indent = text ? (/^(\s+)"/m.exec(text)?.[1] ?? '  ') : '  ';
  return JSON.stringify(pkg, null, indent) + '\n';
}

/** The template that `flattenTemplate` made these values from. */
function unflatten(values: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [pointer, value] of Object.entries(values)) setAt(out, pathOf(pointer), value);
  return out;
}

/** Logical ID → type, for every resource in a template that is there already, and in the nested stacks beside it. */
function existingTypes(template: unknown, file: string, read: (path: string) => string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  const collect = (value: unknown, nested: boolean) => {
    const resources = getAt(value, ['Resources']);
    if (!isPlainObject(resources)) return;
    for (const [id, body] of Object.entries(resources)) {
      if (!isPlainObject(body) || typeof body['Type'] !== 'string') continue;
      out[id] ??= body['Type'];
      const location = getAt(body, ['Properties', 'Location']);
      if (nested || body['Type'] !== 'AWS::Serverless::Application' || typeof location !== 'string' || !/^\.\/[^/\\]+$/.test(location)) continue;
      const text = read(`${file.slice(0, file.lastIndexOf('/') + 1)}${location.slice(2)}`);
      const child = text === undefined ? undefined : readYaml(text);
      if (child && child.errors.length === 0) collect(child.value, true);
    }
  };
  collect(template, false);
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
    const note = `its logical ID changes from ${id} to ${boxId(now)}, so CloudFormation creates a new ${title} and everything in it, and deletes the old one`;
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
  const config: Config = { ...input.config };
  const templateText = read(config.template);
  if (config.build === undefined) {
    config.build = lock ? lock.project.build : templateText !== undefined && read('webpack.config.ts') !== undefined ? 'webpack' : 'esbuild';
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

  const parsed: ParsedDiagram[] = input.diagrams.map((d) => parseDrawio(d.text, d.file, diagnostics));
  const current = templateText !== undefined ? readYaml(templateText) : undefined;
  // Without a lock file, the names in the template are the ones to keep.
  const known = lock ? { lock } : { existing: existingTypes(current?.errors.length === 0 ? current.value : undefined, config.template, read) };
  const model = buildModel({ diagrams: parsed, config, catalog, diagnostics, ...known });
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
      const seen = new Set(diagnostics.items.map((d) => `${d.code}|${d.message}`));
      diagnostics.addAll(envDiagnostics.items.filter((d) => !seen.has(`${d.code}|${d.message}`)).map((d) => ({ ...d, message: `${d.message} (in environment ${environment})` })));
    }
    applyEnvironments(sam.template, perEnvironment, diagnostics);
  }
  const withData = resourcesWithData(clone(sam.template), catalog);
  const split = splitStacks(sam.template, sam.owners, model, config, diagnostics);
  const desired = flattenTemplate(sam.template);

  // ---- template.yaml ------------------------------------------------------------------------
  let templateBroken = false;
  if (current && current.errors.length > 0) {
    templateBroken = true;
    diagnostics.add({ code: 'AVZ408', file: config.template, message: `${config.template} is not valid YAML (${current.errors[0]}), so nothing can be planned.` });
  }
  const currentValue = current && !templateBroken ? current.value : undefined;
  const adopted = lock === undefined && isPlainObject(currentValue) && Object.keys(currentValue).length > 0;
  let base = allGenerated(lock);
  const resourceNames = new Set(model.resources.map((r) => r.logicalId));
  if (adopted) {
    // No lock file: treat what is in the template now as the starting point, so the plan shows each correction.
    base = {};
    for (const pointer of Object.keys(desired)) {
      const path = pathOf(pointer);
      const c = getAt(currentValue, path);
      if (c === undefined) continue;
      if (isSetList(path)) base[pointer] = Array.isArray(c) ? legacyPolicies(c, resourceNames) : [];
      else base[pointer] = c;
    }
    const known = new Set(Object.keys(isPlainObject(sam.template['Resources']) ? sam.template['Resources'] : {}));
    const existing = isPlainObject(currentValue['Resources']) ? Object.keys(currentValue['Resources']) : [];
    for (const name of existing.filter((n) => !known.has(n)).sort()) {
      if (input.prune?.includes(name)) continue;
      diagnostics.add({
        code: 'AVZ406',
        file: config.template,
        message: `'${name}' is in ${config.template} but not in the diagram. It is left as it is.`,
        hint: `If it is a leftover, remove it with --prune ${name}.`,
      });
    }
  }
  if (lockBroken) {
    diagnostics.add({ code: 'AVZ405', severity: 'error', file: LOCK_FILE_NAME, message: `${LOCK_FILE_NAME} can't be used, so nothing can be planned safely.` });
  }

  // ---- resource changes ---------------------------------------------------------------------
  const allow = new Set((input.allowRemove ?? []).map((n) => n.toLowerCase()));
  const allowed = (label: string, logicalId: string) => allow.has('*') || allow.has(label.toLowerCase()) || allow.has(logicalId.toLowerCase());
  const resources: ResourceChange[] = [];
  const lockResources = lock?.resources ?? {};
  const modelIds = new Set(model.resources.map((r) => r.id));
  const removedLock = Object.entries(lockResources).filter(([id]) => !modelIds.has(id));
  const keepResources = new Set<string>();
  /** Templates of nested stacks that hold a resource kept by `noRemove`. */
  const keepStacks = new Set<string>();
  // Only a template that is merged can keep a resource that is no longer drawn. Other targets write their files anew.
  const canKeep = input.noRemove === true && target.mergesTemplate === true;
  const ownedBy = (id: string, generated: Record<string, unknown>) => [...new Set(Object.keys(generated).map((p) => pathOf(p)).filter((p) => p[0] === 'Resources').map((p) => p[1]))].filter((n) => n !== undefined && id !== '');
  const currentResource = (logicalId: string) => getAt(currentValue, ['Resources', logicalId]);

  for (const [id, old] of removedLock.sort(([a], [b]) => (a < b ? -1 : 1))) {
    const kind = catalog.kind(old.kind);
    const stateful = kind?.stateful ?? true;
    const replacement = model.resources.find((r) => r.logicalId === old.logicalId && r.match === 'new');
    const node = currentResource(old.logicalId);
    // The resource counts as existing if aws-viz wrote it anywhere: the main template, a nested
    // stack's template, or (for CDK and Terraform, which have no template on disk) the lock file.
    const typePointer = `/Resources/${old.logicalId}/Type`;
    const policyPointer = `/Resources/${old.logicalId}/DeletionPolicy`;
    const nested = Object.values(lock?.stacks ?? {}).find((values) => typePointer in values);
    const exists = node !== undefined || typePointer in old.generated || nested !== undefined;
    const recordedPolicy = old.generated[policyPointer] ?? nested?.[policyPointer];
    const retained = isPlainObject(node) ? node['DeletionPolicy'] === 'Retain' : recordedPolicy === 'Retain' || recordedPolicy === 'Snapshot';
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
          : `'${old.label}' (${kind?.title ?? old.kind}) is no longer in the diagram and would be removed from the template. ${
              !stateful ? 'This run never removes resources.' : dataLoss === 'orphaned' ? 'The deployed resource and its data are kept, but nothing manages it any more.' : 'Its data would be deleted on the next deployment.'
            }`,
        hint: `If that is what you want, confirm with --allow-remove ${old.logicalId}.`,
      });
    }
    resources.push(change);
  }
  const drawnBoxes = model.containers.filter((c) => boxId(c) !== undefined && boxId(c)! in split.location);
  if (lock) resources.push(...boxChanges(recordedBoxes(lock, catalog), drawnBoxes, catalog, diagnostics, allowed));
  for (const name of input.prune ?? []) {
    if (currentResource(name) !== undefined && !resourceNames.has(name) && !(name in (isPlainObject(sam.template['Resources']) ? sam.template['Resources'] : {}))) {
      base[`/Resources/${name}/Type`] = getAt(currentValue, ['Resources', name, 'Type']);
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
  // Only SAM has a template that people edit. For other targets, what is there now is what was generated last time.
  const merges = target.mergesTemplate === true;
  const currentOf = (value: unknown, recorded: Record<string, unknown>) => (merges || !lock ? value : unflatten(recorded));
  const merge = mergeTemplate({
    base,
    current: currentOf(currentValue, base),
    desired: withKept(base, desired),
    file: config.template,
    keepResources,
    ...(input.acceptDiagram ? { acceptDiagram: input.acceptDiagram } : {}),
    ...(input.keepMine ? { keepMine: input.keepMine } : {}),
  });
  let newTemplate = templateText;
  if (merges && !templateBroken) {
    try {
      if (templateText === undefined || templateText.trim() === '') newTemplate = emitYaml(sam.template);
      else if (merge.edits.length > 0) newTemplate = applyEdits(templateText, merge.edits);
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
  for (const file of Object.keys(split.children).sort()) {
    const text = read(file);
    const parsedChild = text !== undefined ? readYaml(text) : undefined;
    if (parsedChild && parsedChild.errors.length > 0) {
      templateBroken = true;
      diagnostics.add({ code: 'AVZ408', file, message: `${file} is not valid YAML (${parsedChild.errors[0]}), so nothing can be planned.` });
      continue;
    }
    const childMerge = mergeTemplate({
      base: lock?.stacks?.[file] ?? {},
      current: currentOf(parsedChild?.value, lock?.stacks?.[file] ?? {}),
      desired: withKept(lock?.stacks?.[file] ?? {}, flattenTemplate(split.children[file])),
      file,
      keepResources,
      ...(input.acceptDiagram ? { acceptDiagram: input.acceptDiagram } : {}),
      ...(input.keepMine ? { keepMine: input.keepMine } : {}),
    });
    let next = text;
    if (merges) try {
      if (text === undefined || text.trim() === '') next = emitYaml(split.children[file]);
      else if (childMerge.edits.length > 0) next = applyEdits(text, childMerge.edits);
    } catch (e) {
      if (!(e instanceof EditError)) throw e;
      templateBroken = true;
      diagnostics.add({ code: 'AVZ408', file, message: `${file} could not be edited safely (${e.message}), so nothing was written.` });
    }
    stackFiles[file] = { text, next };
    stackBases[file] = childMerge.newBase;
    merge.changes.push(...childMerge.changes);
    merge.conflicts.push(...childMerge.conflicts);
  }
  // Moving a stateful resource between stacks makes CloudFormation delete it and create an empty one.
  const previousLocation: Record<string, string> = {};
  for (const pointer of Object.keys(base)) if (pathOf(pointer)[0] === 'Resources') previousLocation[pathOf(pointer)[1]] = config.template;
  for (const [file, values] of Object.entries(lock?.stacks ?? {})) for (const pointer of Object.keys(values)) if (pathOf(pointer)[0] === 'Resources') previousLocation[pathOf(pointer)[1]] = file;
  for (const r of model.resources) {
    const was = previousLocation[r.logicalId];
    const now = split.location[r.logicalId];
    if (!was || !now || was === now || !catalog.kind(r.kind)?.stateful || allowed(r.label, r.logicalId)) continue;
    diagnostics.add({
      code: 'AVZ404',
      message: `'${r.label}' would move from ${was} to ${now}. CloudFormation would delete it and create an empty one in the other stack.`,
      hint: `Leave it where it is, or confirm with --allow-remove ${r.logicalId} and move the data yourself.`,
      shapes: r.shapes,
    });
  }

  // ---- data lost by a change inside a resource that stays in the diagram -----------------------------
  const inTemplates = (texts: Array<[string, string | undefined]>) => Object.assign({}, ...texts.map(([, text]) => resourcesWithData(text === undefined ? {} : readYaml(text).value, catalog))) as ReturnType<typeof resourcesWithData>;
  const recordedStacks = Object.entries(lock?.stacks ?? {});
  const removedNames = new Set(removedLock.map(([, old]) => old.logicalId));
  if (!input.adoptOnly && !templateBroken) {
    const recorded = Object.assign({}, ...[base, ...recordedStacks.map(([, values]) => values)].map((values) => resourcesWithData(unflatten(values), catalog))) as ReturnType<typeof resourcesWithData>;
    // Where templates are edited, what counts is what is in the files now and what this run would write.
    const files = [...new Set([...recordedStacks.map(([f]) => f), ...Object.keys(split.children)])];
    const onDisk = merges ? inTemplates([[config.template, templateText], ...files.map((f): [string, string | undefined] => [f, stackFiles[f]?.text ?? read(f)])]) : {};
    const next = merges
      ? inTemplates([[config.template, newTemplate], ...files.map((f): [string, string | undefined] => [f, stackFiles[f] ? stackFiles[f].next : input.noRemove ? read(f) : undefined])])
      : withData;
    const now = Object.fromEntries(Object.entries(recorded).map(([id, r]) => [id, onDisk[id] ?? r]));
    /** The shape a resource came from. For one that is gone from a nested stack, the lock file has only the names. */
    const ownerName = (name: string) =>
      Object.values(lockResources).find((r) => `/Resources/${name}/Type` in r.generated)?.logicalId ??
      Object.values(lockResources).map((r) => r.logicalId).filter((n) => name.startsWith(n)).sort((a, b) => b.length - a.length)[0];
    for (const loss of findDataLoss(now, next, catalog)) {
      const ownerId = sam.owners[loss.logicalId];
      const owner = model.resources.find((r) => (ownerId !== undefined ? r.id === ownerId : r.logicalId === ownerName(loss.logicalId)));
      // The removal of a whole shape, and a move to another stack, are asked about above.
      if (removedNames.has(loss.logicalId) || removedNames.has(ownerName(loss.logicalId) ?? '') || input.prune?.includes(loss.logicalId)) continue;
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
      });
      if (allowed(label, loss.logicalId)) continue;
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

  const changesByResource = new Map<string, ValueChange[]>();
  for (const change of merge.changes) {
    const path = pathOf(change.path);
    const owner = path[0] === 'Resources' ? sam.owners[path[1]] : undefined;
    if (owner) (changesByResource.get(owner) ?? changesByResource.set(owner, []).get(owner)!).push(change);
  }
  const replacedIds = new Set(resources.filter((r) => r.op === 'replace' || (r.op === 'remove' && modelIds.has(r.resourceId))).map((r) => r.resourceId));
  for (const r of model.resources) {
    const kind = catalog.kind(r.kind)!;
    const old = lockResources[r.id];
    const details = (changesByResource.get(r.id) ?? []).filter((d) => !(d.note && d.before !== undefined && deepEqual(d.before, d.after)));
    const baseChange = { resourceId: r.id, logicalId: r.logicalId, label: r.label, kind: r.kind, stateful: kind.stateful, dataLoss: 'none' as const };
    if (replacedIds.has(r.id)) {
      resources.find((x) => (x.op === 'replace' || x.op === 'remove') && x.resourceId === r.id)!.details.push(...details);
      continue;
    }
    if (!old) {
      const existsInTemplate = !kind.virtual && currentResource(r.logicalId) !== undefined;
      // On adoption, a shape that creates no resource of its own (a route, a schedule, a client) is not news.
      if (adopted && kind.virtual && details.length === 0) continue;
      if (!existsInTemplate || !adopted) resources.push({ ...baseChange, op: 'add', details });
      else if (details.length > 0) resources.push({ ...baseChange, op: 'update', details, note: 'adopted from the existing template' });
      continue;
    }
    if (old.label !== r.label) resources.push({ ...baseChange, op: 'relabel', details: [], note: `label is now "${r.label}" (was "${old.label}"); deployed name unchanged` });
    if (details.length > 0) resources.push({ ...baseChange, op: 'update', details });
  }

  // ---- permissions --------------------------------------------------------------------------
  const ownerOf = (logicalId: string) => sam.owners[logicalId] ?? Object.entries(lockResources).find(([, v]) => v.logicalId === logicalId)?.[0];
  const stackGrants = (stacks: Record<string, Record<string, unknown>> | undefined) => Object.values(stacks ?? {}).flatMap((values) => grantsFromBase(values, ownerOf));
  // A stack that is no longer drawn stays as it was when this run removes nothing.
  const stacks = { ...(input.noRemove ? lock?.stacks : {}), ...stackBases };
  const before = [...grantsFromBase(base, ownerOf), ...stackGrants(lock?.stacks)];
  const after = [...grantsFromBase(merge.newBase, ownerOf), ...stackGrants(stacks)];
  const beforeKeys = new Set(before.map(grantKey));
  const afterKeys = new Set(after.map(grantKey));
  const targetOf = new Map<string, Grant>();
  for (const c of model.connections) for (const g of c.grants) targetOf.set(grantKey({ ...g, resources: g.resources }), g);
  const decorate = (g: Grant): Grant => {
    const known = targetOf.get(grantKey(g));
    return known ? { ...g, ...(known.target ? { target: known.target } : {}), ...(known.scope ? { scope: known.scope } : {}) } : g;
  };
  const permissions = {
    added: after.filter((g) => !beforeKeys.has(grantKey(g))).map(decorate),
    removed: before.filter((g) => !afterKeys.has(grantKey(g))),
  };

  // ---- files --------------------------------------------------------------------------------
  const writes: Record<string, string> = {};
  const deletes: string[] = [];
  const files: FileChange[] = [];
  const newLock: LockFile = emptyLock();
  newLock.diagrams = input.diagrams.map((d) => d.file).sort();
  newLock.project.build = config.build ?? 'esbuild';

  const put = (path: string, content: string, owner: FileChange['owner'], existing: string | undefined) => {
    if (existing === content) return;
    writes[path] = content;
    const change: FileChange = { path, op: existing === undefined ? 'create' : 'edit', after: content, owner };
    if (existing !== undefined) change.before = existing;
    files.push(change);
  };

  if (merges && !templateBroken && newTemplate !== undefined) put(config.template, newTemplate, 'shared', templateText);
  for (const [file, f] of Object.entries(stackFiles)) if (merges && !templateBroken && f.next !== undefined) put(file, f.next, 'shared', f.text);
  // A nested stack that is no longer drawn loses its template file.
  for (const [file, recorded] of Object.entries(lock?.stacks ?? {})) {
    if (file in split.children || input.noRemove) continue;
    const existing = read(file);
    if (existing === undefined) continue;
    // Resources someone added by hand would go with it, and no shape says so.
    const parsed = readYaml(existing);
    if (parsed.errors.length > 0) {
      diagnostics.add({ code: 'AVZ408', file, message: `${file} would be deleted, but it is not valid YAML (${parsed.errors[0]}), so what is in it can't be checked.`, hint: 'Correct the file, or delete it yourself.' });
      continue;
    }
    const inFile = getAt(parsed.value, ['Resources']);
    const written = new Set(Object.keys(recorded).map((p) => pathOf(p)).filter((p) => p[0] === 'Resources').map((p) => p[1]));
    for (const name of isPlainObject(inFile) ? Object.keys(inFile) : []) {
      if (written.has(name) || allowed(name, name)) continue;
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

  const handlers = emitHandlers(model, config, catalog);
  // Other targets replace the SAM template with their own files. The template is still built above,
  // because the plan (resources, permissions, conflicts) is worked out from it.
  const output = target.emit(createTargetContext(target, model, config, catalog, diagnostics, sam, read));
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
  const contracts = emitContracts(model, catalog, read, { config });
  diagnostics.addAll(contracts.diagnostics);
  Object.assign(handlers.generated, contracts.generated);
  const openApi = emitOpenApi(model, catalog);
  if (openApi !== '') {
    if (lock?.files[OPENAPI_FILE]?.owner === 'aws-viz' || mayWriteOpenApi(read(OPENAPI_FILE))) handlers.generated[OPENAPI_FILE] = openApi;
    else diagnostics.add({ code: 'AVZ626', severity: 'warning', file: OPENAPI_FILE, message: `${OPENAPI_FILE} exists and was not written by aws-viz, so it is left as it is.`, hint: 'Move or rename your file if you want aws-viz to write the routes of the diagram there.' });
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
    if (merged !== undefined) put('package.json', merged, 'shared', pkgText);
  }
  if (input.scaffoldProject !== false) {
    if (npm && config.build !== 'webpack' && read('tsconfig.json') === undefined) put('tsconfig.json', PROJECT_FILES['tsconfig.json'], 'user', undefined);
    if ((npm ? config.build !== 'webpack' : functions.length > 0) && read('.gitignore') === undefined) {
      const lines = uniq(languages.flatMap((l) => l.gitignore ?? []));
      put('.gitignore', PROJECT_FILES['.gitignore'] + lines.map((l) => `${l}\n`).join(''), 'user', undefined);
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
  for (const c of drawnBoxes) {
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
    else if (path[0] === 'Resources' && keepResources.has(path[1])) continue;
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

  const items = diagnostics.items.map((d) => (input.strict && d.severity === 'warning' ? { ...d, severity: 'error' as const } : d));
  const blocked = items.some((d) => d.severity === 'error') || merge.conflicts.length > 0;
  if (!blocked || lockText === undefined) put(LOCK_FILE_NAME, lockOut, 'aws-viz', lockText);
  model.diagnostics = items;

  const changeSet: ChangeSet = {
    resources: resources.sort((a, b) => (a.logicalId < b.logicalId ? -1 : a.logicalId > b.logicalId ? 1 : a.op < b.op ? -1 : 1)),
    permissions,
    files: files.sort((a, b) => (a.path < b.path ? -1 : 1)),
    conflicts: merge.conflicts,
    diagnostics: items,
    inputHash: sha256(stableStringify(inputs)),
    summary: { resources: model.resources.length, connections: model.connections.length, diagrams: newLock.diagrams },
  };
  const deployed: Deployed = {
    ...(target.stacks ? { stacks: split.stack } : {}),
    data: Object.fromEntries(Object.entries(withData).map(([id, r]) => [id, { ...r, owner: sam.owners[id] ?? '' }])),
  };
  return { catalog, model, changeSet, writes, deletes, lock: newLock, blocked, inputs, adopted, template: sam.template, deployed };
}

/** True when a plan would change nothing but the bookkeeping of a first run. */
export function isEmptyPlan(p: Plan): boolean {
  return p.changeSet.files.length === 0;
}
