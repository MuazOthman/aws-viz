import * as fs from 'fs';
import { createRequire } from 'module';
import * as path from 'path';
import { Config, normaliseConfig } from '../core/config.js';
import { Diagnostics, warningsAsErrors } from '../core/diagnostics.js';
import { Catalog, defaultCatalog, Plugin } from '../core/kinds/index.js';
import { LOCK_FILE_NAME, parseLock, recordedDiagrams } from '../core/lock.js';
import { embedDrawioInPng, extractDrawioFromPng } from '../core/parser/drawio.js';
import { plan, Plan, PlanInput } from '../core/plan.js';
import type { Diagnostic } from '../core/model.js';
import { normalisePath, sha256, uniq } from '../core/util.js';

export const CONFIG_FILE_NAME = 'aws-viz.config.json';
const DIAGRAM_EXTENSIONS = ['.drawio', '.dio', '.drawio.svg', '.drawio.png', '.drawio.xml'];

export class ProjectError extends Error {
  constructor(message: string, readonly hint?: string) {
    super(message);
  }
}

/** Resolves a project-relative path and refuses anything outside the project folder, including through links. */
export function resolveInside(root: string, relative: string): string {
  const realRoot = fs.realpathSync(root);
  if (path.isAbsolute(relative) || relative.split(/[\\/]/).includes('..')) {
    throw new ProjectError(`AVZ409: '${relative}' is outside the project folder.`);
  }
  const target = path.resolve(realRoot, relative);
  // Check the nearest existing ancestor, so a symbolic link can't lead outside.
  let probe = target;
  while (!fs.existsSync(probe)) probe = path.dirname(probe);
  const real = fs.realpathSync(probe);
  if (real !== realRoot && !real.startsWith(realRoot + path.sep)) {
    throw new ProjectError(`AVZ409: '${relative}' leads outside the project folder.`);
  }
  return target;
}

export function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

/**
 * The one way a diagram is named: relative to the project folder, however it was typed. Shapes are recognised by
 * this name, so './app.drawio' and 'app.drawio' must be the same diagram.
 */
export function diagramPath(root: string, file: string): string {
  if (!path.isAbsolute(file)) return normalisePath(toPosix(file));
  const real = fs.existsSync(file) ? fs.realpathSync(file) : file;
  return normalisePath(toPosix(path.relative(fs.realpathSync(root), real)));
}

/** Reads a file of the project. Undefined only if it does not exist: a file that can't be read must not be taken for a new one. */
export function readProjectFile(root: string, relative: string): string | undefined {
  let full: string;
  try {
    full = resolveInside(root, relative);
  } catch {
    return undefined;
  }
  try {
    if (!fs.statSync(full).isFile()) return undefined;
    return fs.readFileSync(full, 'utf-8');
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw new ProjectError(`AVZ423: '${relative}' exists but could not be read (${code ?? (e as Error).message}), so nothing was done.`, 'Check who owns the file and its permissions, then run the command again.');
  }
}

/** True if a file has bytes that are not UTF-8. They are lost when it is read as text and written again. */
export function isNotUtf8(root: string, relative: string): boolean {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(resolveInside(root, relative)));
    return false;
  } catch (e) {
    return e instanceof TypeError;
  }
}

/** Reads a file of the project that is going to be edited. */
export function readForEdit(root: string, relative: string): string | undefined {
  const text = readProjectFile(root, relative);
  if (text?.includes('\uFFFD') && isNotUtf8(root, relative)) throw new ProjectError(`AVZ422: '${relative}' is not UTF-8 text, so editing it would damage it. Nothing was written.`, 'Save it as UTF-8 first.');
  return text;
}

/** Reads a diagram that is going to be edited, unwrapping `.drawio.png`. Undefined if it does not exist. */
export function readDiagramForEdit(root: string, relative: string): string | undefined {
  if (!relative.toLowerCase().endsWith('.png')) return readForEdit(root, relative);
  const full = resolveInside(root, relative);
  return fs.existsSync(full) ? readDiagram(full) : undefined;
}

/** Reads a diagram file as text, unwrapping `.drawio.png`. */
export function readDiagram(full: string): string {
  try {
    return diagramFrom(full);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (e instanceof ProjectError || typeof code !== 'string') throw e;
    throw new ProjectError(`AVZ423: '${path.basename(full)}' could not be read (${code}), so nothing was done.`, code === 'EISDIR' ? 'It is a folder, not a diagram. Rename it, or name the diagram to use.' : 'Check who owns the file and its permissions, then run the command again.');
  }
}

function diagramFrom(full: string): string {
  if (full.toLowerCase().endsWith('.png')) {
    const xml = extractDrawioFromPng(new Uint8Array(fs.readFileSync(full)));
    if (xml === undefined) throw new ProjectError(`'${path.basename(full)}' is a PNG without an embedded draw.io diagram.`, 'Export it from draw.io with "Include a copy of my diagram" turned on.');
    return xml;
  }
  return fs.readFileSync(full, 'utf-8');
}

/** Writes a diagram file from the text `readDiagram` gives. In a `.drawio.png` only the embedded diagram is replaced, not the picture. */
export function writeDiagram(full: string, text: string): void {
  fs.writeFileSync(full, full.toLowerCase().endsWith('.png') ? embedDrawioInPng(new Uint8Array(fs.readFileSync(full)), text) : text);
}

/** True for a file name draw.io diagrams have. */
export function isDiagram(name: string): boolean {
  return DIAGRAM_EXTENSIONS.some((e) => name.toLowerCase().endsWith(e));
}

export function findDiagrams(root: string): string[] {
  return fs
    .readdirSync(root)
    .filter(isDiagram)
    .sort();
}

export interface LoadedConfig {
  config: Config;
  raw: unknown;
  diagnostics: Diagnostic[];
  exists: boolean;
}

/** `read` replaces the files on disk, for example with those of an earlier commit. */
export function loadConfig(root: string, read: (path: string) => string | undefined = (p) => readProjectFile(root, p)): LoadedConfig {
  const text = read(CONFIG_FILE_NAME);
  const diagnostics = new Diagnostics();
  if (text === undefined) return { config: normaliseConfig(undefined), raw: undefined, diagnostics: [], exists: false };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    diagnostics.add({ code: 'AVZ411', file: CONFIG_FILE_NAME, message: `${CONFIG_FILE_NAME} is not valid JSON: ${(e as Error).message}` });
    return { config: normaliseConfig(undefined), raw: undefined, diagnostics: diagnostics.items, exists: true };
  }
  return { config: normaliseConfig(raw, diagnostics), raw, diagnostics: diagnostics.items, exists: true };
}

/**
 * Loads plugins named in the config. Plugins are code, so they are loaded only when the caller says
 * the project is trusted.
 */
export function loadPlugins(root: string, names: string[], trusted: boolean): { plugins: Plugin[]; diagnostics: Diagnostic[] } {
  const diagnostics = new Diagnostics();
  const plugins: Plugin[] = [];
  for (const name of names) {
    if (!trusted) {
      diagnostics.add({ code: 'AVZ412', severity: 'warning', file: CONFIG_FILE_NAME, message: `Plugin '${name}' was not loaded, because plugins are off.`, hint: 'Plugins run code. Turn them on with --plugins, or by trusting the workspace in VS Code.' });
      continue;
    }
    try {
      const mod = createRequire(path.join(path.resolve(root), 'package.json'))(name) as { default?: Plugin } & Plugin;
      const plugin = mod.default ?? mod;
      if (!plugin || typeof plugin.name !== 'string') throw new Error('it does not export a plugin');
      plugins.push(plugin);
    } catch (e) {
      diagnostics.add({ code: 'AVZ412', file: CONFIG_FILE_NAME, message: `Plugin '${name}' could not be loaded: ${(e as Error).message}` });
    }
  }
  return { plugins, diagnostics: diagnostics.items };
}

/** A catalog with the plugins of a project, for a program that plans it more than once. */
export interface ProjectCatalog {
  catalog: Catalog;
  /** Names in the config when it was read, whether or not they could be loaded. */
  names: string[];
  trusted: boolean;
  diagnostics: Diagnostic[];
}

/** Reads the config once and loads its plugins once, if the project is trusted. */
export function loadCatalog(root: string, trusted: boolean): ProjectCatalog {
  const names = loadConfig(root).config.plugins;
  const loaded = loadPlugins(root, names, trusted);
  return { catalog: defaultCatalog(loaded.plugins), names, trusted, diagnostics: loaded.diagnostics };
}

export interface ProjectOptions extends Omit<PlanInput, 'diagrams' | 'config' | 'catalog' | 'read'> {
  root: string;
  /** Diagram files, relative to the project folder. Defaults to the config, then to every diagram in the folder. */
  diagrams?: string[];
  config?: Config;
  catalog?: Catalog;
  /** Load plugins named in the config. Off unless the project is trusted. */
  plugins?: boolean;
  /** With `catalog`: what was found when its plugins were loaded. An error blocks the plan. */
  pluginDiagnostics?: Diagnostic[];
  /** Replaces the content of a diagram, for example with an earlier version from Git. */
  diagramText?: Record<string, string>;
  /** Replaces every other file of the project, the config and the lock file included. */
  read?: (path: string) => string | undefined;
}

/**
 * Reports diagrams that the lock file knows and this run did not read. What only they hold counts as no longer
 * drawn, so it would leave the template, although nobody took it out of a diagram.
 */
function leftOut(root: string, result: Plan, lockText: string | undefined, { allowRemove = [], noRemove }: ProjectOptions): Diagnostic[] {
  const lock = parseLock(lockText);
  if (!lock) return [];
  const real = (file: string) => {
    const full = path.join(root, file);
    return fs.existsSync(full) ? fs.realpathSync.native(full) : undefined;
  };
  const read = result.changeSet.summary.diagrams;
  const readFiles = new Set(read.map(real));
  // A diagram that was deleted or renamed is really gone.
  const missing = recordedDiagrams(lock).filter((file) => !read.includes(file) && real(file) !== undefined && !readFiles.has(real(file)));
  const from = Object.entries(lock.resources).filter(([, r]) => r.shapes.some((s) => missing.includes(s.file)));
  const drawn = new Set(result.model.resources.map((r) => r.id));
  const shared = from.filter(([id]) => drawn.has(id)).map(([, r]) => r);
  // With `noRemove` these stay in the template.
  const gone = noRemove ? [] : from.filter(([id]) => !drawn.has(id)).map(([, r]) => r);
  const allow = new Set(allowRemove.map((n) => n.toLowerCase()));
  const refused = gone.filter((r) => !allow.has(r.label.toLowerCase()) && !allow.has(r.logicalId.toLowerCase()));
  if (from.length === 0 || allow.has('*') || (refused.length === 0 && (gone.length > 0 || shared.length === 0))) return [];
  const names = (list: string[]) => (list.length > 5 ? `${list.slice(0, 5).join(', ')} and ${list.length - 5} more` : list.join(', '));
  const files = missing.filter((file) => from.some(([, r]) => r.shapes.some((s) => s.file === file)));
  const [are, add] = files.length === 1 ? ['is', 'it adds'] : ['are', 'they add'];
  const outside = files.filter((file) => file.startsWith('../') || path.isAbsolute(file));
  const diagnostics = new Diagnostics();
  diagnostics.add({
    code: 'AVZ230',
    message: `${files.join(', ')} ${are} part of this project but not of this run, so what ${add} would be removed: ${refused.length > 0 ? names(refused.map((r) => `'${r.label}'`).sort()) : `arrows and settings of ${names(shared.map((r) => `'${r.label}'`).sort())}`}.`,
    hint:
      (outside.length > 0
        ? `Move ${outside.join(', ')} into the project folder and name every diagram: the command line reads only diagrams inside it.`
        : `Name every diagram (${[...read, ...files].sort().join(' ')}), or list them under 'diagrams' in ${CONFIG_FILE_NAME} and name none.`) +
      ` To remove it, confirm with --allow-remove ${refused.length > 0 && refused.length <= 5 ? refused.map((r) => r.logicalId).sort().join(' --allow-remove ') : "'*'"}.`,
  });
  return diagnostics.items;
}

/** Reads a project from disk and plans it. This is the only place planning touches the file system. */
export function planProject(options: ProjectOptions): Plan {
  const { root, diagrams: wanted, config: givenConfig, catalog: givenCatalog, plugins: usePlugins, pluginDiagnostics, diagramText, read = (p: string) => readProjectFile(root, p), ...rest } = options;
  const loaded = givenConfig ? { config: givenConfig, diagnostics: [] as Diagnostic[] } : loadConfig(root, read);
  const config = loaded.config;
  const files = uniq((wanted && wanted.length > 0 ? wanted : config.diagrams.length > 0 ? config.diagrams : findDiagrams(root)).map((file) => diagramPath(root, file)));
  const texts = new Map(Object.entries(diagramText ?? {}).map(([file, text]) => [diagramPath(root, file), text]));
  if (files.length === 0) {
    throw new ProjectError(`No diagram found in ${root}.`, "Run 'aws-viz init' to create one, or name a .drawio file.");
  }
  const diagrams = files.map((relative) => {
    const given = texts.get(relative);
    if (given !== undefined) return { file: relative, text: given };
    const full = resolveInside(root, relative);
    if (!fs.existsSync(full)) throw new ProjectError(`Diagram '${relative}' does not exist.`);
    return { file: relative, text: readDiagram(full) };
  });
  const loadedPlugins = givenCatalog ? { plugins: [], diagnostics: pluginDiagnostics ?? [] } : loadPlugins(root, config.plugins, usePlugins === true);
  const catalog = givenCatalog ?? defaultCatalog(loadedPlugins.plugins);
  const result = plan({ ...rest, diagrams, config, catalog, read });
  if (!givenConfig) {
    const text = read(CONFIG_FILE_NAME);
    result.inputs[CONFIG_FILE_NAME] = text === undefined ? null : sha256(text);
  }
  // `--strict` holds for these too. `plan` has done it for its own.
  const strictly = (items: Diagnostic[]) => (rest.strict ? warningsAsErrors(items) : items);
  const add = (items: Diagnostic[]) => {
    result.changeSet.diagnostics = [...strictly(items), ...result.changeSet.diagnostics];
    result.model.diagnostics = result.changeSet.diagnostics;
    if (result.changeSet.diagnostics.some((d) => d.severity === 'error')) result.blocked = true;
  };
  add([...loaded.diagnostics, ...loadedPlugins.diagnostics]);
  // Files that are edited keep every byte that is not ours, which takes reading them without loss.
  if (options.read === undefined) {
    for (const f of result.changeSet.files) {
      if (f.op !== 'edit' || f.owner !== 'shared' || !f.before?.includes('\uFFFD') || !isNotUtf8(root, f.path)) continue;
      result.changeSet.diagnostics.push({ code: 'AVZ422', severity: 'error', file: f.path, message: `${f.path} is not UTF-8 text, so editing it would damage it. Nothing is written.`, hint: 'Save it as UTF-8 first.', shapes: [] });
      result.blocked = true;
    }
  }
  // Handlers written for AWS SDK v2 don't run on current runtimes. Projects from 0.0.x keep their webpack build,
  // which leaves the SDK out of the bundle until someone changes that.
  const bundled = (read('package.json') ?? '').includes('"aws-sdk"') && !/['"]aws-sdk['"]/.test(read('webpack.config.ts') ?? "'aws-sdk'");
  if (result.adopted || (result.lock.project.build === 'webpack' && !bundled)) {
    const v2 = Object.values(result.lock.resources)
      .filter((r) => r.handlerDir)
      .filter((r) => /from ['"]aws-sdk/.test(read(`${r.handlerDir}/${r.logicalId}.ts`) ?? ''));
    if (v2.length > 0) {
      const diagnostics = new Diagnostics(config.rules);
      diagnostics.add({
        code: 'AVZ410',
        message: `${v2.length} existing handler${v2.length === 1 ? ' imports' : 's import'} 'aws-sdk' (version 2), which Node.js 18 and later runtimes don't include: ${v2.map((r) => r.logicalId).join(', ')}.`,
        hint: "Add 'aws-sdk' to dependencies and remove it from 'externals' in webpack.config.ts, or move the handlers to AWS SDK v3. See docs/migration.md.",
      });
      add(diagnostics.items);
    }
  }
  result.model.diagnostics = result.changeSet.diagnostics;
  // An earlier version of a project (`read`) is only looked at.
  if (!options.read && !rest.adoptOnly) add(leftOut(root, result, read(LOCK_FILE_NAME), options));
  return result;
}
