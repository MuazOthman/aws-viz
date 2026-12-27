/**
 * The engine for browsers: everything here is pure (text and data in, data out).
 *
 * This file must only export from `./core`. Nothing from `./node`, `./cli` or `./legacy` belongs here:
 * `playground/build.mjs` bundles this file for the browser and fails if the bundle needs a Node.js
 * built-in module or global.
 */
export * from './core/model';
export { buildModel } from './core/build';
export { parseDrawio, extractDrawioFromPng, LIMITS } from './core/parser/drawio';
export type { Cell, Page, ParsedDiagram } from './core/parser/drawio';
export { Diagnostics, CODES, formatDiagnostics, formatDiagnostic, diagnosticsToJson, sortDiagnostics, describeShape, countBySeverity } from './core/diagnostics';
export { normaliseConfig, upgradeConfig, defaultConfig, DEFAULT_RUNTIME } from './core/config';
export type { Config, RuntimeDates } from './core/config';
export { Catalog, defaultCatalog, defineKind, defineConnection, definePlugin, builtInPlugins } from './core/kinds';
export type { KindDefinition, ConnectionRule, Plugin, ReviewRule, ModelContext, EmitContext } from './core/kinds';
export { defineLanguage } from './core/languages/types';
export type { LanguageDefinition, FunctionDescription, FunctionTrigger, FunctionTarget, FunctionContract, CodeArtifact, HandlerOutput } from './core/languages/types';
export { defineTarget } from './core/targets';
export type { TargetDefinition, TargetContext, TargetOutput } from './core/targets';
export type {
  KindCost, KindCostResult, CostHookContext, CostFeed, RuleCost, KindSimulation, RuleSimulation, CapacityCheck, ArrowOutcome, KindLive, LiveMetricSpec,
  KindImport, RuleImport, ImportSource, ImportedArrow, TerraformImport, TerraformImportContext, TerraformStateResource,
} from './core/kinds';
export type { SdkSpec, SdkLanguageSpec, TriggerSpec, KindEmit, RuleEmit, TerraformEmitContext, TerraformPart } from './core/kinds';
export { parseSub, cfnToSub } from './core/emit/cdk/blueprint';
export type { Blueprint } from './core/emit/cdk/blueprint';
export { plan } from './core/plan';
export type { Plan, PlanInput } from './core/plan';
export { formatChangeSet } from './core/format';
export { parseLock, serialiseLock, LOCK_FILE_NAME } from './core/lock';
export type { LockFile } from './core/lock';
export { emitSam } from './core/emit/sam';
export { emitHandlers } from './core/emit/handlers';
export { parseLabel } from './core/labels';
export { toLogicalId } from './core/names';
export { readYaml, emitYaml } from './core/yaml/cfn';
export { applyDiagramEdits } from './core/diagram-edit';
export { diffModels, formatModelDiff } from './core/diff';

export { renderSvg, measureSvg, renderMermaid, changeSetFromModels, listPages, pageOrder } from './core/render';
export type { RenderOptions, MermaidOptions, PageRef } from './core/render';
export { review, REVIEW_RULES, formatReview, permissionDiff, formatPermissionDiff } from './core/review';
export type { PermissionDiff } from './core/review';
export { estimateCost, formatCost, costOverlays } from './core/cost';
export type { CostEstimate, CostRow, CostOptions } from './core/cost';

/** Version of the engine's programmatic interface, as in the Node.js entry point. */
export const ENGINE_API = 1;
