/**
 * Simulation: follows events, failures and load through the model.
 * It models AWS's documented behaviour. It never runs user code and never reads an AWS account.
 */
export { LIMITS, DISCLAIMER, LIMITS_NOTE } from './limits.js';
export type { DocumentedLimit, LimitKey, Origin, SourcedNumber } from './limits.js';
export { SimulationError, createGraph } from './graph.js';
export type { Graph } from './graph.js';
export { matchEventPattern, matchSnsFilter, matchS3Key, matchS3Event, matchHttpRoute, messageAttributes } from './match.js';
export type { Match } from './match.js';
export { walkEvent, formatWalk, deliveryOf, triggerKey, DEFAULT_MAX_HOPS, MAX_STEPS } from './walk.js';
export type { Walk, WalkStep, WalkInput, Delivery, Outcome } from './walk.js';
export { walkFailure, formatFailure, FAILURE_RULES } from './failure.js';
export type { FailureReport, FailureLine, FailureInput, FailureRuleId } from './failure.js';
export { checkCapacity, formatCapacity, parseRate, parseDurationMs, scheduleRate, ASSUMED_DURATION_MS, NEAR } from './capacity.js';
export type { CapacityReport, CapacityFinding, CapacityInput, CapacityStatus, ResourceLoad } from './capacity.js';
export { walkToTest, eventForStep } from './totest.js';
export type { WalkToTestOptions } from './totest.js';
export { explainArchitecture, describeConnection } from './describe.js';
