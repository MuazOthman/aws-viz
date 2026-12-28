/**
 * The engine for browsers: everything here is pure (text and data in, data out).
 *
 * This file must only export from `./core`. Nothing from `./node`, `./cli` or `./legacy` belongs here:
 * `playground/build.mjs` bundles this file for the browser and fails if the bundle needs a Node.js
 * built-in module or global.
 */
export * from './core/model.js';
export { buildModel } from './core/build.js';
export { parseDrawio, extractDrawioFromPng, LIMITS } from './core/parser/drawio.js';
export type { Cell, Page, ParsedDiagram } from './core/parser/drawio.js';
export { Diagnostics, CODES, formatDiagnostics, formatDiagnostic, diagnosticsToJson, sortDiagnostics, describeShape, countBySeverity } from './core/diagnostics.js';
export { normaliseConfig, upgradeConfig, defaultConfig, DEFAULT_RUNTIME } from './core/config.js';
export type { Config, RuntimeDates } from './core/config.js';
export { Catalog, defaultCatalog, defineKind, defineConnection, definePlugin, builtInPlugins } from './core/kinds/index.js';
export type { KindDefinition, ConnectionRule, Plugin, ReviewRule, ModelContext, EmitContext } from './core/kinds/index.js';
export { defineLanguage } from './core/languages/types.js';
export type { LanguageDefinition, FunctionDescription, FunctionTrigger, FunctionTarget, FunctionContract, CodeArtifact, HandlerOutput } from './core/languages/types.js';
export { defineTarget } from './core/targets/index.js';
export type { TargetDefinition, TargetContext, TargetOutput } from './core/targets/index.js';
export type {
  KindCost, KindCostResult, CostHookContext, CostFeed, RuleCost, KindSimulation, RuleSimulation, CapacityCheck, ArrowOutcome, KindLive, LiveMetricSpec,
  KindImport, RuleImport, ImportSource, ImportedArrow, TerraformImport, TerraformImportContext, TerraformStateResource,
} from './core/kinds/index.js';
export type { SdkSpec, SdkLanguageSpec, TriggerSpec, KindEmit, RuleEmit, TerraformEmitContext, TerraformPart } from './core/kinds/index.js';
export { parseSub, cfnToSub } from './core/emit/cdk/blueprint.js';
export type { Blueprint } from './core/emit/cdk/blueprint.js';
export { plan } from './core/plan.js';
export type { Plan, PlanInput } from './core/plan.js';
export { formatChangeSet } from './core/format.js';
export { parseLock, serialiseLock, LOCK_FILE_NAME } from './core/lock.js';
export type { LockFile } from './core/lock.js';
export { emitSam } from './core/emit/sam.js';
export { emitHandlers } from './core/emit/handlers.js';
export { parseLabel } from './core/labels.js';
export { toLogicalId } from './core/names.js';
export { readYaml, emitYaml } from './core/yaml/cfn.js';
export { applyDiagramEdits } from './core/diagram-edit.js';
export { diffModels, formatModelDiff } from './core/diff.js';

export { renderSvg, measureSvg, renderMermaid, changeSetFromModels, listPages, pageOrder } from './core/render/index.js';
export type { RenderOptions, MermaidOptions, PageRef } from './core/render/index.js';
export { review, templatesForReview, accessByHand, REVIEW_RULES, formatReview, permissionDiff, formatPermissionDiff } from './core/review/index.js';
export type { PermissionDiff } from './core/review/index.js';
export { estimateCost, formatCost, costOverlays } from './core/cost/index.js';
export type { CostEstimate, CostRow, CostOptions } from './core/cost/index.js';

/** Version of the engine's programmatic interface, as in the Node.js entry point. */
export const ENGINE_API = 1;
