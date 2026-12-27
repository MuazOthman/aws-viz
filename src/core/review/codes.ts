import type { Severity } from '../model.js';
import type { BuiltInRule, ReviewArea, RuleStatus } from './context.js';
import { clarityRules } from './rules/clarity.js';
import { costRules } from './rules/cost.js';
import { reliabilityRules } from './rules/reliability.js';
import { securityRules } from './rules/security.js';

/** Every built-in review rule, in code order. */
export const BUILT_IN_RULES: BuiltInRule[] = [...securityRules, ...reliabilityRules, ...costRules, ...clarityRules].sort((a, b) => (a.code < b.code ? -1 : 1));

export interface ReviewRuleInfo {
  code: string;
  severity: Severity;
  area: ReviewArea;
  title: string;
  explain: string;
  /** `not-applicable-yet`: the rule is defined but has no check yet, so it reports nothing. */
  status: RuleStatus;
}

/** The table of all review rules, for documentation. */
export const REVIEW_RULES: ReviewRuleInfo[] = BUILT_IN_RULES.map(({ code, severity, area, title, explain, status }) => ({ code, severity, area, title, explain, status }));

/**
 * The review codes in the shape of `CODES` in src/core/diagnostics.ts.
 * Kept here until they are added there; the engine applies these severities itself.
 */
export const REVIEW_CODES: Record<string, { severity: Severity; meaning: string }> = Object.fromEntries(REVIEW_RULES.map((r) => [r.code, { severity: r.severity, meaning: r.title }]));

export const AREAS: ReviewArea[] = ['security', 'reliability', 'cost', 'clarity'];

export const AREA_TITLES: Record<ReviewArea, string> = {
  security: 'Security',
  reliability: 'Reliability',
  cost: 'Cost and performance',
  clarity: 'Clarity',
};
