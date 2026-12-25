/**
 * What the playground works out from a diagram. No DOM here: this file also runs in Node.js when the
 * example gallery is built and in tests.
 */
import * as engine from 'aws-viz-engine';
import type { Catalog, Config, Diagnostic, PageRef, Plan, Plugin, Severity } from 'aws-viz-engine';

export interface Finding {
  source: 'diagram' | 'review' | 'config';
  severity: Severity;
  code: string;
  message: string;
  hint?: string;
  where?: string;
}

export interface Analysis {
  file: string;
  config: Config;
  /** What the engine knows, plugins included. */
  catalog: Catalog;
  plan: Plan;
  /** Pages in the order the file has them. */
  pages: PageRef[];
  findings: Finding[];
  /** Diagnostics and review as the command line prints them. */
  findingsText: string;
  planText: string;
  modelJson: string;
  mermaid: string;
  /** Path and content of every file the plan would write, sorted by path. */
  files: Array<[string, string]>;
  /** Undefined when this build of the engine has no cost module. */
  cost?: { text: string; overlays: Record<string, string> };
}

export interface ConfigResult {
  config: Config;
  /** Problems that stop the config from being used as written. Empty when it is fine. */
  problems: Finding[];
}

function toFinding(d: Diagnostic, source: Finding['source']): Finding {
  const shape = d.shapes[0];
  const where = shape ? engine.describeShape(shape) : d.line !== undefined ? `line ${d.line}` : undefined;
  return { source, severity: d.severity, code: d.code, message: d.message, ...(d.hint ? { hint: d.hint } : {}), ...(where ? { where } : {}) };
}

/** Reads the text of the config editor. Empty text means the default config. */
export function readConfig(text: string): ConfigResult {
  if (text.trim() === '') return { config: engine.normaliseConfig(undefined), problems: [] };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return {
      config: engine.normaliseConfig(undefined),
      problems: [{ source: 'config', severity: 'error', code: 'JSON', message: `The config is not valid JSON: ${(e as Error).message}` }],
    };
  }
  const diagnostics = new engine.Diagnostics();
  const config = engine.normaliseConfig(raw, diagnostics, 'config');
  return { config, problems: diagnostics.items.map((d) => toFinding(d, 'config')) };
}

/** A file name that is safe to show and to record in the lock file. */
export function diagramName(name: string | undefined): string {
  const base = (name ?? '').replace(/\\/g, '/').split('/').pop() ?? '';
  // eslint-disable-next-line no-control-regex
  const clean = base.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return clean === '' ? 'diagram.drawio' : clean;
}

/** Plans an empty project from one diagram and collects everything the page shows. */
export function analyse(input: { name?: string; text: string; config?: Config; plugins?: Plugin[] }): Analysis {
  const file = diagramName(input.name);
  const config = input.config ?? engine.normaliseConfig(undefined);
  const plugins = input.plugins ?? [];
  const catalog = engine.defaultCatalog(plugins);
  const diagrams = [{ file, text: input.text }];
  const plan = engine.plan({ diagrams, config, catalog, read: () => undefined });
  const reviewFindings = engine.review({ model: plan.model, config, catalog, template: plan.template });

  // The page can't read an npm package, so a name in the config loads nothing by itself.
  const missing = config.plugins
    .filter((name) => !plugins.some((p) => p.name === name))
    .map((name): Finding => ({ source: 'config', severity: 'warning', code: 'AVZ412', message: `Plugin '${name}' is named in the config but is not loaded in this page.`, hint: 'Choose its file under Plugins.' }));
  const findings = [...missing, ...plan.changeSet.diagnostics.map((d) => toFinding(d, 'diagram')), ...reviewFindings.map((d) => toFinding(d, 'review'))];
  const diagnosticsText = engine.formatDiagnostics(plan.changeSet.diagnostics);
  const findingsText = [diagnosticsText === '' ? 'No problems were found while reading the diagram.' : `Reading the diagram\n${diagnosticsText}`, engine.formatReview(reviewFindings, catalog).trimEnd()]
    .filter((t) => t !== '')
    .join('\n\n');

  const analysis: Analysis = {
    file,
    config,
    catalog,
    plan,
    pages: engine.pageOrder(diagrams),
    findings,
    findingsText,
    planText: engine.formatChangeSet(plan.changeSet, plan.model, { verbose: true }),
    modelJson: JSON.stringify(plan.model, null, 2),
    mermaid: engine.renderMermaid(plan.model, { catalog }),
    files: Object.keys(plan.writes)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      .map((path) => [path, plan.writes[path]]),
  };
  // The cost module is newer than the rest of the engine; a build without it still works.
  if (typeof engine.estimateCost === 'function' && typeof engine.formatCost === 'function') {
    const estimate = engine.estimateCost(plan.model, { catalog });
    analysis.cost = { text: engine.formatCost(estimate), overlays: typeof engine.costOverlays === 'function' ? engine.costOverlays(estimate) : {} };
  }
  return analysis;
}

/** Draws one page with aws-viz's own renderer. The result is a standalone SVG document. */
export function drawPage(analysis: Analysis, page: PageRef | undefined, options: { cost?: boolean } = {}): string {
  return engine.renderSvg(analysis.plan.model, {
    catalog: analysis.catalog,
    showDiagnostics: true,
    pageOrder: analysis.pages,
    ...(page ? { file: page.file, pageId: page.pageId } : {}),
    ...(options.cost && analysis.cost ? { overlays: analysis.cost.overlays } : {}),
  });
}

/** One line for the gallery: what the diagram holds, counted by kind. */
export function describeModel(analysis: Analysis): string {
  const catalog = analysis.catalog;
  const counts = new Map<string, number>();
  for (const r of analysis.plan.model.resources) {
    const title = catalog.kind(r.kind)?.title ?? r.kind;
    counts.set(title, (counts.get(title) ?? 0) + 1);
  }
  const resources = analysis.plan.model.resources.length;
  const connections = analysis.plan.model.connections.length;
  if (resources === 0) return 'No resources were recognised.';
  const kinds = [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([title, n]) => `${n} × ${title}`);
  return `${resources} ${resources === 1 ? 'resource' : 'resources'} (${kinds.join(', ')}), ${connections} ${connections === 1 ? 'connection' : 'connections'}.`;
}
