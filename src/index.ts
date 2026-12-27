import * as legacy from './legacy.js';
import { parseSimpleFilters } from './core/labels.js';

// ---- The engine (pure: usable in Node.js and in a browser) -----------------------------------
export * from './core/model.js';
export { buildModel } from './core/build.js';
export { parseDrawio, extractDrawioFromPng, LIMITS } from './core/parser/drawio.js';
export type { Cell, Page, ParsedDiagram } from './core/parser/drawio.js';
export { Diagnostics, CODES, formatDiagnostics, formatDiagnostic, diagnosticsToJson, sortDiagnostics } from './core/diagnostics.js';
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
export { applyEdits } from './core/yaml/edit.js';
export { applyDiagramEdits } from './core/diagram-edit.js';
export { diffModels, formatModelDiff } from './core/diff.js';

export { renderSvg, measureSvg, renderMermaid, renderHtmlReport, changeSetFromModels, listPages } from './core/render/index.js';
export type { RenderOptions, MermaidOptions, HtmlReportInput, PageRef } from './core/render/index.js';
export { review, templatesForReview, accessByHand, REVIEW_RULES, formatReview, permissionDiff, formatPermissionDiff, permissionDiffMarkdown } from './core/review/index.js';
export type { PermissionDiff } from './core/review/index.js';

export { estimateCost, formatCost, costMarkdown, costOverlays, COST_USAGE } from './core/cost/index.js';
export type { CostEstimate } from './core/cost/index.js';
export { splitStacks } from './core/emit/stacks.js';

export { walkEvent, walkFailure, checkCapacity, walkToTest, explainArchitecture, formatWalk, formatFailure, formatCapacity } from './core/simulate/index.js';

export { importTemplate, importToDrawio, updateDiagram, writeDrawio } from './core/import/index.js';
export type { ImportResult } from './core/import/index.js';
export { detectDrift, formatDriftReport, DRIFT_WORKFLOW } from './core/drift/index.js';
export type { DriftReport } from './core/drift/index.js';

export { buildPrComment, decideCheck, annotations, formatAnnotations, commentMarker, COMMENT_MARKER } from './core/report/index.js';
export { pipelineTemplate, OIDC_TRUST_POLICY, PIPELINE_EXPLANATION, emitAlarms, alarmResources } from './core/ops/index.js';

export { emitCdk, checkSwitch } from './core/emit/cdk/index.js';
export { emitTerraform } from './core/emit/terraform/index.js';

export { emitOpenApi, emitContracts } from './core/contracts/index.js';
export { buildShapeLibrary } from './core/library/index.js';
export { PATTERNS, listPatterns, getPattern } from './core/patterns/index.js';
export { buildHistory, formatHistory, renderHistoryHtml } from './core/history/index.js';

export { metricQueries, summarise as summariseLive, liveOverlays, renderLiveHtml } from './core/live/index.js';
export { importTerraformState } from './core/import/terraform-state.js';

// ---- File access ----------------------------------------------------------------------------
export { planProject, loadConfig, findDiagrams, ProjectError } from './node/project.js';
export { applyPlan, ApplyError } from './node/apply.js';
export { getStackTemplate, readDeployedState, IMPORT_POLICY } from './node/aws.js';

export { createServer as createMcpServer, handle as handleMcpMessage, runStdio as runMcpStdio } from './mcp/index.js';

/** Version of the engine's programmatic interface. Present from 0.1; absent in 0.0.x. */
export const ENGINE_API = 1;

// ---- aws-viz 0.0.x API ----------------------------------------------------------------------
export { AWSViz } from './legacy.js';
export type { AWSVizOptions } from './legacy.js';

/** The 0.0.x `Diagram` namespace: the reader and its model. */
export const Diagram = {
  Reader: legacy.Reader,
  Model: { Application: legacy.Application, Component: legacy.Component, Connection: legacy.Connection },
};
// oxlint-disable-next-line typescript/no-namespace
export namespace Diagram {
  export type Reader = legacy.Reader;
  export type ReaderOptions = legacy.ReaderOptions;
  // oxlint-disable-next-line typescript/no-namespace
  export namespace Model {
    export type Application = legacy.Application;
    export type Component = legacy.Component;
    export type Connection = legacy.Connection;
    export type ComponentType = legacy.ComponentType;
  }
}

/**
 * The 0.0.x `SAMGenerator` namespace. Its generator classes are gone: subclassing `CodeGenerator` is
 * replaced by plugins (see docs/migration.md). The option type and the helpers remain.
 */
export const SAMGenerator = { parseSimpleFilters };
// oxlint-disable-next-line typescript/no-namespace
export namespace SAMGenerator {
  export type CodeGeneratorOptions = legacy.CodeGeneratorOptions;
}
