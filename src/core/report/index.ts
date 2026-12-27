/** The pull request report: the comment, the check and the annotations. */
export { buildPrComment, summarise, splitFindings, commentMarker, COMMENT_MARKER, DEFAULT_COMMENT_SIZE } from './comment.js';
export type { PrCommentInput, ReportSummary } from './comment.js';
export { decideCheck, statefulRemovals, parseFailOn, annotations, formatAnnotations, escapeCommandData, escapeCommandProperty, logLine, FAIL_ON, DEFAULT_FAIL_ON, DEFAULT_APPROVAL_LABEL, MAX_ANNOTATIONS } from './checks.js';
export type { CheckInput, CheckPolicy, CheckResult, FailOn, Annotation } from './checks.js';
export { escapeInline, hardenMarkdown, codeFence, safeUrl, stripInvisible, utf8Length, GITHUB_COMMENT_LIMIT } from './escape.js';
