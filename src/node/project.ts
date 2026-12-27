import * as fs from 'fs';
import { createRequire } from 'module';
import * as path from 'path';
import { Config, normaliseConfig } from '../core/config.js';
import { Diagnostics } from '../core/diagnostics.js';
import { Catalog, defaultCatalog, Plugin } from '../core/kinds/index.js';
import { extractDrawioFromPng } from '../core/parser/drawio.js';
import { plan, Plan, PlanInput } from '../core/plan.js';
import type { Diagnostic } from '../core/model.js';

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

/** Reads a diagram file as text, unwrapping `.drawio.png`. */
export function readDiagram(full: string): string {
  if (full.toLowerCase().endsWith('.png')) {
    const xml = extractDrawioFromPng(new Uint8Array(fs.readFileSync(full)));
    if (xml === undefined) throw new ProjectError(`'${path.basename(full)}' is a PNG without an embedded draw.io diagram.`, 'Export it from draw.io with "Include a copy of my diagram" turned on.');
    return xml;
  }
  return fs.readFileSync(full, 'utf-8');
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

/** Reads a project from disk and plans it. This is the only place planning touches the file system. */
export function planProject(options: ProjectOptions): Plan {
  const { root, diagrams: wanted, config: givenConfig, catalog: givenCatalog, plugins: usePlugins, pluginDiagnostics, diagramText, read = (p: string) => readProjectFile(root, p), ...rest } = options;
  const loaded = givenConfig ? { config: givenConfig, diagnostics: [] as Diagnostic[] } : loadConfig(root, read);
  const config = loaded.config;
  const files = wanted && wanted.length > 0 ? wanted : config.diagrams.length > 0 ? config.diagrams : findDiagrams(root);
  if (files.length === 0) {
    throw new ProjectError(`No diagram found in ${root}.`, "Run 'aws-viz init' to create one, or name a .drawio file.");
  }
  const diagrams = files.map((file) => {
    const relative = toPosix(path.isAbsolute(file) ? path.relative(fs.realpathSync(root), fs.realpathSync(file)) : file);
    if (diagramText && relative in diagramText) return { file: relative, text: diagramText[relative] };
    const full = resolveInside(root, relative);
    if (!fs.existsSync(full)) throw new ProjectError(`Diagram '${relative}' does not exist.`);
    return { file: relative, text: readDiagram(full) };
  });
  const loadedPlugins = givenCatalog ? { plugins: [], diagnostics: pluginDiagnostics ?? [] } : loadPlugins(root, config.plugins, usePlugins === true);
  const catalog = givenCatalog ?? defaultCatalog(loadedPlugins.plugins);
  const result = plan({ ...rest, diagrams, config, catalog, read });
  const extra = [...loaded.diagnostics, ...loadedPlugins.diagnostics];
  if (extra.length > 0) {
    result.changeSet.diagnostics = [...extra, ...result.changeSet.diagnostics];
    result.model.diagnostics = result.changeSet.diagnostics;
    if (extra.some((d) => d.severity === 'error')) result.blocked = true;
  }
  // Files that are edited keep every byte that is not ours, which takes reading them without loss.
  if (options.read === undefined) {
    for (const f of result.changeSet.files) {
      if (f.op !== 'edit' || f.owner !== 'shared' || !f.before?.includes('\uFFFD') || !isNotUtf8(root, f.path)) continue;
      result.changeSet.diagnostics.push({ code: 'AVZ422', severity: 'error', file: f.path, message: `${f.path} is not UTF-8 text, so editing it would damage it. Nothing is written.`, hint: 'Save it as UTF-8 first.', shapes: [] });
      result.blocked = true;
    }
  }
  // Handlers written for AWS SDK v2 don't run on current runtimes.
  if (result.adopted) {
    const v2 = Object.values(result.lock.resources)
      .filter((r) => r.handlerDir)
      .filter((r) => /from ['"]aws-sdk/.test(read(`${r.handlerDir}/${r.logicalId}.ts`) ?? ''));
    if (v2.length > 0) {
      result.changeSet.diagnostics.push({
        code: 'AVZ410',
        severity: 'warning',
        message: `${v2.length} existing handler${v2.length === 1 ? ' imports' : 's import'} 'aws-sdk' (version 2), which Node.js 18 and later runtimes don't include: ${v2.map((r) => r.logicalId).join(', ')}.`,
        hint: "Add 'aws-sdk' to dependencies and remove it from 'externals' in webpack.config.ts, or move the handlers to AWS SDK v3. See docs/migration.md.",
        shapes: [],
      });
    }
  }
  return result;
}
