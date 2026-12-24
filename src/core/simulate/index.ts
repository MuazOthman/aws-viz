/**
 * Simulation: follows events, failures and load through the model.
 * It models AWS's documented behaviour. It never runs user code and never reads an AWS account.
 */
export { LIMITS, DISCLAIMER, LIMITS_NOTE } from './limits';
export type { DocumentedLimit, LimitKey, Origin, SourcedNumber } from './limits';
export { SimulationError, createGraph } from './graph';
export type { Graph } from './graph';
export { matchEventPattern, matchSnsFilter, matchS3Key, matchS3Event, matchHttpRoute, messageAttributes } from './match';
export type { Match } from './match';
export { walkEvent, formatWalk, deliveryOf, triggerKey, DEFAULT_MAX_HOPS, MAX_STEPS } from './walk';
export type { Walk, WalkStep, WalkInput, Delivery, Outcome } from './walk';
export { walkFailure, formatFailure, FAILURE_RULES } from './failure';
export type { FailureReport, FailureLine, FailureInput, FailureRuleId } from './failure';
export { checkCapacity, formatCapacity, parseRate, parseDurationMs, scheduleRate, ASSUMED_DURATION_MS, NEAR } from './capacity';
export type { CapacityReport, CapacityFinding, CapacityInput, CapacityStatus, ResourceLoad } from './capacity';
export { walkToTest, eventForStep } from './totest';
export type { WalkToTestOptions } from './totest';
export { explainArchitecture, describeConnection } from './describe';
