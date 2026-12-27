import * as legacy from './legacy';
import { parseSimpleFilters } from './core/labels';

// ---- The engine (pure: usable in Node.js and in a browser) -----------------------------------
export * from './core/model';
export { buildModel } from './core/build';
export { parseDrawio, extractDrawioFromPng, LIMITS } from './core/parser/drawio';
export type { Cell, Page, ParsedDiagram } from './core/parser/drawio';
export { Diagnostics, CODES, formatDiagnostics, formatDiagnostic, diagnosticsToJson, sortDiagnostics } from './core/diagnostics';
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
export { applyEdits } from './core/yaml/edit';
export { applyDiagramEdits } from './core/diagram-edit';
export { diffModels, formatModelDiff } from './core/diff';

export { renderSvg, measureSvg, renderMermaid, renderHtmlReport, changeSetFromModels, listPages } from './core/render';
export type { RenderOptions, MermaidOptions, HtmlReportInput, PageRef } from './core/render';
export { review, REVIEW_RULES, formatReview, permissionDiff, formatPermissionDiff, permissionDiffMarkdown } from './core/review';
export type { PermissionDiff } from './core/review';

export { estimateCost, formatCost, costMarkdown, costOverlays, COST_USAGE } from './core/cost';
export type { CostEstimate } from './core/cost';
export { splitStacks } from './core/emit/stacks';

export { walkEvent, walkFailure, checkCapacity, walkToTest, explainArchitecture, formatWalk, formatFailure, formatCapacity } from './core/simulate';

export { importTemplate, importToDrawio, updateDiagram, writeDrawio } from './core/import';
export type { ImportResult } from './core/import';
export { detectDrift, formatDriftReport, DRIFT_WORKFLOW } from './core/drift';
export type { DriftReport } from './core/drift';

export { buildPrComment, decideCheck, annotations, formatAnnotations, COMMENT_MARKER } from './core/report';
export { pipelineTemplate, OIDC_TRUST_POLICY, PIPELINE_EXPLANATION, emitAlarms, alarmResources } from './core/ops';

export { emitCdk, checkSwitch } from './core/emit/cdk';
export { emitTerraform } from './core/emit/terraform';

export { emitOpenApi, emitContracts } from './core/contracts';
export { buildShapeLibrary } from './core/library';
export { PATTERNS, listPatterns, getPattern } from './core/patterns';
export { buildHistory, formatHistory, renderHistoryHtml } from './core/history';

export { metricQueries, summarise as summariseLive, liveOverlays, renderLiveHtml } from './core/live';
export { importTerraformState } from './core/import/terraform-state';

// ---- File access ----------------------------------------------------------------------------
export { planProject, loadConfig, findDiagrams, ProjectError } from './node/project';
export { applyPlan, ApplyError } from './node/apply';
export { getStackTemplate, readDeployedState, IMPORT_POLICY } from './node/aws';

export { createServer as createMcpServer, handle as handleMcpMessage, runStdio as runMcpStdio } from './mcp';

/** Version of the engine's programmatic interface. Present from 0.1; absent in 0.0.x. */
export const ENGINE_API = 1;

// ---- aws-viz 0.0.x API ----------------------------------------------------------------------
export { AWSViz } from './legacy';
export type { AWSVizOptions } from './legacy';

/** The 0.0.x `Diagram` namespace: the reader and its model. */
export const Diagram = {
  Reader: legacy.Reader,
  Model: { Application: legacy.Application, Component: legacy.Component, Connection: legacy.Connection },
};
// eslint-disable-next-line @typescript-eslint/no-namespace, @typescript-eslint/no-redeclare
export namespace Diagram {
  export type Reader = legacy.Reader;
  export type ReaderOptions = legacy.ReaderOptions;
  // eslint-disable-next-line @typescript-eslint/no-namespace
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
// eslint-disable-next-line @typescript-eslint/no-namespace, @typescript-eslint/no-redeclare
export namespace SAMGenerator {
  export type CodeGeneratorOptions = legacy.CodeGeneratorOptions;
}
