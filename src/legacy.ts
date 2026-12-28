/**
 * The API of aws-viz 0.0.x, kept so that existing code (and the VS Code extension) keeps working.
 * Everything here runs on the new engine.
 */
import * as fs from 'fs';
import * as path from 'path';
import { buildModel } from './core/build.js';
import { Config, normaliseConfig } from './core/config.js';
import { Diagnostics } from './core/diagnostics.js';
import { defaultCatalog } from './core/kinds/index.js';
import { LOCK_FILE_NAME, parseLock, recordedDiagrams } from './core/lock.js';
import type { AppModel } from './core/model.js';
import { parseDrawio } from './core/parser/drawio.js';
import type { Plan } from './core/plan.js';
import { applyPlan } from './node/apply.js';
import { diagramPath, isDiagram, planProject, readDiagram, readProjectFile } from './node/project.js';

export type ComponentType = 'Browser' | 'Bucket' | 'EventBus' | 'Function' | 'Queue' | 'ApiEndpoint' | 'Schedule' | 'Table' | 'Topic';

export class Connection {
  constructor(readonly source: Component, readonly target: Component, readonly label = '') {
    source.addOutboundConnection(this);
    target.addInboundConnection(this);
  }
}

export class Component {
  private readonly _inbound: Connection[] = [];
  private readonly _outbound: Connection[] = [];
  constructor(readonly name: string, readonly type: ComponentType, readonly properties: Record<string, string> = {}) {}
  get inboundConnections(): Connection[] {
    return [...this._inbound];
  }
  get outboundConnections(): Connection[] {
    return [...this._outbound];
  }
  toString(): string {
    return `${this.name}: ${this.type}`;
  }
  addOutboundConnection(c: Connection): void {
    if (!this._outbound.some((x) => x.target.name === c.target.name && x.label === c.label)) this._outbound.push(c);
  }
  addInboundConnection(c: Connection): void {
    if (!this._inbound.some((x) => x.source.name === c.source.name && x.label === c.label)) this._inbound.push(c);
  }
}

/** The 0.0.x model: components with inbound and outbound connections. Built from the new model. */
export class Application {
  private readonly _components = new Map<string, Component>();
  /** 0.0.x named components by their label. */
  private readonly _byLabel = new Map<string, Component>();
  readonly isCompiled = true;
  get components(): Component[] {
    return [...this._components.values()];
  }
  /** Finds a component by its name in the template, or by its label in the diagram. */
  getComponentByName(name: string): Component | undefined {
    return this._components.get(name) ?? this._byLabel.get(name);
  }
  /** Kept for compatibility: applications are complete when they are created. */
  compile(): void {
    return;
  }
  static fromModel(model: AppModel): Application {
    const catalog = defaultCatalog();
    const app = new Application();
    const byId = new Map<string, Component>();
    for (const r of model.resources) {
      const type = catalog.kind(r.kind)?.legacyType as ComponentType | undefined;
      if (!type) continue;
      const properties: Record<string, string> = {};
      if (type === 'Function' && typeof r.settings['runtime'] === 'string') properties['runtime'] = r.settings['runtime'];
      if (type === 'ApiEndpoint') properties['apiType'] = r.settings['apiType'] === 'websocket' ? 'Websocket' : 'Http';
      const name = type === 'ApiEndpoint' || type === 'Browser' || type === 'Schedule' ? r.label : r.logicalId;
      const c = new Component(name, type, properties);
      byId.set(r.id, c);
      app._components.set(c.name, c);
      if (!app._byLabel.has(r.label)) app._byLabel.set(r.label, c);
    }
    for (const c of model.connections) {
      const source = byId.get(c.from);
      const target = byId.get(c.to);
      if (source && target) new Connection(source, target, c.label);
    }
    return app;
  }
}

export interface ReaderOptions {
  runtimeColorMapping?: Record<string, string>;
  apiTypeColorMapping?: Record<string, string>;
}

export class Reader {
  constructor(private readonly _options: ReaderOptions = {}) {}
  read(filePath: string): Application {
    const diagnostics = new Diagnostics();
    const config = normaliseConfig({ readerOptions: this._options });
    const parsed = parseDrawio(readDiagram(filePath), path.basename(filePath), diagnostics);
    // An empty application would look like an empty diagram.
    const unreadable = diagnostics.items.filter((d) => d.severity === 'error');
    if (unreadable.length > 0) throw new Error(unreadable.map((d) => `${d.code} ${d.message}`).join('\n'));
    return Application.fromModel(buildModel({ diagrams: [parsed], config, catalog: defaultCatalog(), diagnostics }));
  }
}

export interface CodeGeneratorOptions {
  isCorsDisabled?: boolean;
  defaultRuntime?: string;
  additionalGlobalEnvironmentVariables?: Record<string, unknown>;
  defaultTableProperties?: Record<string, unknown>;
  lambdaXRayTracingLayer?: unknown;
  ignoreBusNamePattern?: string;
  globals?: Record<string, unknown>;
}

export type AWSVizOptions = {
  readerOptions?: ReaderOptions;
  codeGeneratorOptions?: CodeGeneratorOptions;
  afterAppCompiled?: (scenario: string, app: Application) => void;
} & Record<string, unknown>;

export class AWSViz {
  private readonly _options: AWSVizOptions;
  private readonly _config: Config;
  private readonly _problems = new Diagnostics();

  constructor(options?: AWSVizOptions) {
    this._options = options ?? {};
    const { afterAppCompiled: _callback, ...rest } = this._options;
    void _callback;
    this._config = normaliseConfig(rest, this._problems, 'options');
  }

  /**
   * Plans without writing. The first run on a project without a lock file adopts it and never removes anything.
   *
   * Calls for several diagrams add up, as they did in 0.0.x: the other diagrams the project was made from are
   * planned with this one. The diagram may be outside the workspace; it is only read.
   */
  public plan(file: string, workspaceRoot: string): Plan {
    const root = fs.realpathSync(workspaceRoot);
    const relative = diagramPath(root, path.resolve(file));
    const lock = parseLock(readProjectFile(root, LOCK_FILE_NAME));
    const others = (lock ? recordedDiagrams(lock) : []).filter((f) => f !== relative && isDiagram(f) && fs.existsSync(path.join(root, f)));
    const outside = [relative, ...others].filter((f) => f.startsWith('../') || path.isAbsolute(f));
    const diagramText = Object.fromEntries(outside.map((f) => [f, readDiagram(f === relative ? file : path.join(root, f))]));
    const hasLock = fs.existsSync(path.join(root, LOCK_FILE_NAME));
    const result = planProject({ root, diagrams: [relative, ...others], diagramText, config: this._config, noRemove: !hasLock, lenientFirstRun: true });
    // Applying a plan checks that its files have not changed, and refuses to look outside the workspace.
    for (const f of outside) delete result.inputs[f];
    return result;
  }

  private _run(scenario: string, file: string, workspaceRoot: string): Plan {
    const result = this.plan(file, workspaceRoot);
    // The callback gets the application in the given file, not what the other diagrams add.
    const relative = diagramPath(fs.realpathSync(workspaceRoot), path.resolve(file));
    const here = <T extends { shapes: Array<{ file: string }> }>(items: T[]) => items.filter((x) => x.shapes.some((s) => s.file === relative));
    this._options.afterAppCompiled?.(scenario, Application.fromModel({ ...result.model, resources: here(result.model.resources), connections: here(result.model.connections) }));
    return result;
  }

  public listFilesToBeUpdated(file: string, workspaceRoot: string): string[] {
    const result = this._run('listFilesToBeUpdated', file, workspaceRoot);
    return [...result.changeSet.files.map((f) => f.path)].sort((a, b) => (a === 'template.yaml' ? -1 : b === 'template.yaml' ? 1 : a < b ? -1 : 1));
  }

  public updateWorkspace(file: string, workspaceRoot: string): void {
    const result = this._run('updateWorkspace', file, workspaceRoot);
    // An option that can't be used was left out of the plan, so writing it could be wrong.
    if (result.blocked || this._problems.hasErrors) {
      const errors = [...this._problems.items, ...result.changeSet.diagnostics].filter((d) => d.severity === 'error');
      const lines = [...errors.map((d) => `${d.code} ${d.message}${d.shapes[0] ? ` (in ${d.shapes[0].file})` : ''}`), ...result.changeSet.conflicts.filter(() => errors.length === 0).map((c) => c.message)];
      throw new Error(`aws-viz found problems, so nothing was written:\n${lines.join('\n')}`);
    }
    applyPlan(fs.realpathSync(workspaceRoot), result);
  }
}
