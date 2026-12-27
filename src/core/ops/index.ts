/** Operations output: a deployment pipeline for the generated project, and alarms with a dashboard. */
export { pipelineTemplate, OIDC_TRUST_POLICY, PIPELINE_EXPLANATION, PIPELINE_ACTIONS, PIPELINE_PATH, DEPLOY_ROLE_VARIABLE } from './pipelines.js';
export type { PipelineOptions } from './pipelines.js';
export { emitAlarms, alarmResources, dashboardBody, ALARM_SETTINGS, ALARM_DEFAULTS } from './alarms.js';
export type { AlarmOptions, AlarmResource } from './alarms.js';
