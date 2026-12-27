import { Diagnostics } from './diagnostics.js';
import { clone, isPlainObject } from './util.js';

export interface LegacyOptions {
  runtimeColorMapping?: Record<string, string>;
  apiTypeColorMapping?: Record<string, string>;
  ignoreBusNamePattern?: string;
  /** Extra variables for every function. Values may be CloudFormation expressions. */
  additionalGlobalEnvironmentVariables?: Record<string, unknown>;
  /** Raw CloudFormation properties used for new tables, as aws-viz 0.0.x allowed. */
  defaultTableProperties?: Record<string, unknown>;
  /** Raw CloudFormation value for a layer added to every function. */
  lambdaXRayTracingLayer?: unknown;
  /** Raw `Globals` merged into the template. */
  globals?: Record<string, unknown>;
}

export interface EnvironmentConfig {
  defaults?: Record<string, Record<string, unknown>>;
  resources?: Record<string, Record<string, unknown>>;
}

export interface Config {
  version: 1;
  diagrams: string[];
  /** Name of a target: sam, cdk, terraform, or one added by a plugin. Checked against the catalog when planning. */
  target: string;
  template: string;
  handlers: { language: string; directory: string };
  /** How TypeScript handlers are bundled. Projects created by 0.0.x keep 'webpack'. */
  build?: 'esbuild' | 'webpack';
  cors: boolean;
  /** Lambda Insights layer version to add to every function, or false for none. */
  lambdaInsightsLayerVersion: number | false;
  /** Add CloudWatch alarms and a dashboard for functions and queues. */
  alarms: boolean;
  /** ARN of an SNS topic that alarms notify. */
  alarmTopic?: string;
  defaults: Record<string, Record<string, unknown>>;
  environments: Record<string, EnvironmentConfig>;
  legacy: LegacyOptions;
  plugins: string[];
  rules: Record<string, string>;
}

export { NODE_RUNTIME as DEFAULT_RUNTIME } from './emit/versions.js';

/** What happens to a Lambda runtime, and when (YYYY-MM-DD). */
export interface RuntimeDates {
  /** Lambda stops updating and supporting the runtime. Functions keep running, and new ones can still be created. */
  supportEnds: string;
  /** From this date no new functions can be created on it. Left out when it is not known. */
  creationBlocked?: string;
}

/**
 * The managed Lambda runtimes and their dates.
 * Source: the tables of supported and of deprecated runtimes in the Lambda documentation, copied on
 * RUNTIME_REFERENCE_DATE. Copy them again when updating; see docs/decisions.md.
 */
export const RUNTIME_END_OF_LIFE: Record<string, RuntimeDates> = {
  'dotnet6': { supportEnds: '2024-12-20', creationBlocked: '2027-07-29' },
  'dotnet8': { supportEnds: '2026-11-10', creationBlocked: '2027-07-29' },
  'dotnet10': { supportEnds: '2028-11-14', creationBlocked: '2028-12-14' },
  'dotnetcore1.0': { supportEnds: '2019-06-27', creationBlocked: '2019-06-30' },
  'dotnetcore2.0': { supportEnds: '2019-05-30', creationBlocked: '2019-04-30' },
  'dotnetcore2.1': { supportEnds: '2022-01-05', creationBlocked: '2022-01-05' },
  'dotnetcore3.1': { supportEnds: '2023-04-03', creationBlocked: '2023-04-03' },
  'go1.x': { supportEnds: '2024-01-08', creationBlocked: '2024-02-08' },
  'java8': { supportEnds: '2024-01-08', creationBlocked: '2024-02-08' },
  'java8.al2': { supportEnds: '2027-06-30', creationBlocked: '2027-07-29' },
  'java8.al2023': { supportEnds: '2029-06-30', creationBlocked: '2029-07-31' },
  'java11': { supportEnds: '2027-06-30', creationBlocked: '2027-07-29' },
  'java11.al2023': { supportEnds: '2029-06-30', creationBlocked: '2029-07-31' },
  'java17': { supportEnds: '2027-06-30', creationBlocked: '2027-07-29' },
  'java17.al2023': { supportEnds: '2029-06-30', creationBlocked: '2029-07-31' },
  'java21': { supportEnds: '2029-06-30', creationBlocked: '2029-07-31' },
  'java25': { supportEnds: '2029-06-30', creationBlocked: '2029-07-31' },
  'nodejs': { supportEnds: '2016-08-30', creationBlocked: '2016-09-30' },
  'nodejs4.3': { supportEnds: '2020-03-05', creationBlocked: '2020-02-03' },
  'nodejs4.3-edge': { supportEnds: '2020-03-05', creationBlocked: '2019-03-31' },
  'nodejs6.10': { supportEnds: '2019-08-12', creationBlocked: '2019-07-12' },
  'nodejs8.10': { supportEnds: '2020-03-06', creationBlocked: '2020-02-04' },
  'nodejs10.x': { supportEnds: '2021-07-30', creationBlocked: '2021-07-30' },
  'nodejs12.x': { supportEnds: '2023-03-31', creationBlocked: '2023-03-31' },
  'nodejs14.x': { supportEnds: '2023-12-04', creationBlocked: '2024-01-09' },
  'nodejs16.x': { supportEnds: '2024-06-12', creationBlocked: '2027-07-29' },
  'nodejs18.x': { supportEnds: '2025-09-01', creationBlocked: '2027-07-29' },
  'nodejs20.x': { supportEnds: '2026-04-30', creationBlocked: '2027-07-29' },
  'nodejs22.x': { supportEnds: '2027-05-30', creationBlocked: '2027-07-29' },
  'nodejs24.x': { supportEnds: '2028-04-30', creationBlocked: '2028-06-01' },
  'nodejs26.x': { supportEnds: '2029-04-30', creationBlocked: '2029-06-01' },
  'provided': { supportEnds: '2024-01-08', creationBlocked: '2024-02-08' },
  'provided.al2': { supportEnds: '2026-07-31', creationBlocked: '2027-07-29' },
  'provided.al2023': { supportEnds: '2029-06-30', creationBlocked: '2029-07-31' },
  'python2.7': { supportEnds: '2021-07-15', creationBlocked: '2021-07-15' },
  'python3.6': { supportEnds: '2022-07-18', creationBlocked: '2022-07-18' },
  'python3.7': { supportEnds: '2023-12-04', creationBlocked: '2024-01-09' },
  'python3.8': { supportEnds: '2024-10-14', creationBlocked: '2027-07-29' },
  'python3.9': { supportEnds: '2025-12-15', creationBlocked: '2027-07-29' },
  'python3.10': { supportEnds: '2026-10-31', creationBlocked: '2027-07-29' },
  'python3.11': { supportEnds: '2027-06-30', creationBlocked: '2027-07-29' },
  'python3.12': { supportEnds: '2028-10-31', creationBlocked: '2028-11-30' },
  'python3.13': { supportEnds: '2029-06-30', creationBlocked: '2029-07-31' },
  'python3.14': { supportEnds: '2029-06-30', creationBlocked: '2029-07-31' },
  'python3.15': { supportEnds: '2029-06-30', creationBlocked: '2029-07-31' },
  'ruby2.5': { supportEnds: '2021-07-30', creationBlocked: '2021-07-30' },
  'ruby2.7': { supportEnds: '2023-12-07', creationBlocked: '2024-01-09' },
  'ruby3.2': { supportEnds: '2026-03-31', creationBlocked: '2027-07-29' },
  'ruby3.3': { supportEnds: '2027-03-31', creationBlocked: '2027-07-29' },
  'ruby3.4': { supportEnds: '2028-03-31', creationBlocked: '2028-04-30' },
  'ruby4.0': { supportEnds: '2029-03-31', creationBlocked: '2029-04-30' },
};

export function defaultConfig(): Config {
  return {
    version: 1,
    diagrams: [],
    target: 'sam',
    template: 'template.yaml',
    handlers: { language: 'typescript', directory: 'src/handlers' },
    cors: true,
    lambdaInsightsLayerVersion: false,
    alarms: false,
    defaults: {},
    environments: {},
    legacy: {},
    plugins: [],
    rules: {},
  };
}

function isLegacyShape(raw: Record<string, unknown>): boolean {
  return 'readerOptions' in raw || 'codeGeneratorOptions' in raw;
}

/** Rewrites a config file written for aws-viz 0.0.x in the current format. Other input is returned unchanged. */
export function upgradeConfig(raw: Record<string, unknown>): Record<string, unknown> {
  if (!isLegacyShape(raw)) return raw;
  const reader = (isPlainObject(raw['readerOptions']) ? raw['readerOptions'] : {}) as Record<string, unknown>;
  const gen = (isPlainObject(raw['codeGeneratorOptions']) ? raw['codeGeneratorOptions'] : {}) as Record<string, unknown>;
  const out: Record<string, unknown> = {
    $schema: 'https://unpkg.com/@muazothman/aws-viz/schema/config.v1.json',
    version: 1,
  };
  for (const key of Object.keys(raw)) {
    if (!['readerOptions', 'codeGeneratorOptions', 'afterAppCompiled'].includes(key)) out[key] = raw[key];
  }
  if (gen['isCorsDisabled'] === true) out['cors'] = false;
  if (typeof gen['defaultRuntime'] === 'string') {
    out['defaults'] = { 'aws.lambda.function': { runtime: gen['defaultRuntime'] } };
  }
  const legacy: Record<string, unknown> = {};
  for (const key of ['runtimeColorMapping', 'apiTypeColorMapping']) if (reader[key] !== undefined) legacy[key] = reader[key];
  for (const key of [
    'ignoreBusNamePattern',
    'additionalGlobalEnvironmentVariables',
    'defaultTableProperties',
    'lambdaXRayTracingLayer',
    'globals',
  ]) {
    if (gen[key] !== undefined) legacy[key] = gen[key];
  }
  if (Object.keys(legacy).length > 0) out['legacy'] = legacy;
  return out;
}

const KNOWN_KEYS = [
  '$schema',
  'version',
  'diagrams',
  'target',
  'template',
  'handlers',
  'build',
  'cors',
  'lambdaInsightsLayerVersion',
  'alarms',
  'alarmTopic',
  'defaults',
  'environments',
  'legacy',
  'plugins',
  'rules',
];

/** Reads a config in either format. Problems are reported, and a usable config is always returned. */
export function normaliseConfig(input: unknown, diagnostics?: Diagnostics, file = 'aws-viz.config.json'): Config {
  const config = defaultConfig();
  if (input === undefined || input === null) return config;
  const problem = (message: string, hint?: string) => diagnostics?.add({ code: 'AVZ411', file, message, hint });
  if (!isPlainObject(input)) {
    problem(`${file} must contain a JSON object.`);
    return config;
  }
  const raw = upgradeConfig(clone(input));
  for (const key of Object.keys(raw)) {
    if (!KNOWN_KEYS.includes(key)) {
      diagnostics?.add({ code: 'AVZ411', severity: 'warning', file, message: `${file}: '${key}' is not a known setting and is ignored.` });
    }
  }
  if (raw['version'] !== undefined && raw['version'] !== 1) problem(`${file}: version ${String(raw['version'])} is not supported by this release.`);
  if (Array.isArray(raw['diagrams'])) config.diagrams = raw['diagrams'].filter((d): d is string => typeof d === 'string');
  else if (raw['diagrams'] !== undefined) problem(`${file}: 'diagrams' must be a list of file names.`);
  if (raw['target'] !== undefined) {
    if (typeof raw['target'] === 'string') config.target = raw['target'];
    else problem(`${file}: 'target' must be the name of a target, such as sam, cdk or terraform.`);
  }
  if (typeof raw['template'] === 'string') config.template = raw['template'];
  if (isPlainObject(raw['handlers'])) {
    const h = raw['handlers'];
    if (typeof h['language'] === 'string') config.handlers.language = h['language'];
    else if (h['language'] !== undefined) problem(`${file}: 'handlers.language' must be the name of a language, such as typescript or python.`);
    if (typeof h['directory'] === 'string') config.handlers.directory = h['directory'].replace(/\\/g, '/').replace(/\/+$/, '');
  }
  if (raw['build'] === 'esbuild' || raw['build'] === 'webpack') config.build = raw['build'];
  if (typeof raw['cors'] === 'boolean') config.cors = raw['cors'];
  if (typeof raw['lambdaInsightsLayerVersion'] === 'number' || raw['lambdaInsightsLayerVersion'] === false) {
    config.lambdaInsightsLayerVersion = raw['lambdaInsightsLayerVersion'];
  }
  if (typeof raw['alarms'] === 'boolean') config.alarms = raw['alarms'];
  if (typeof raw['alarmTopic'] === 'string') config.alarmTopic = raw['alarmTopic'];
  if (isPlainObject(raw['defaults'])) {
    for (const [kind, values] of Object.entries(raw['defaults'])) {
      if (isPlainObject(values)) config.defaults[kind] = values;
      else problem(`${file}: 'defaults.${kind}' must be an object.`);
    }
  }
  if (isPlainObject(raw['environments'])) {
    for (const [name, env] of Object.entries(raw['environments'])) {
      if (!isPlainObject(env)) {
        problem(`${file}: 'environments.${name}' must be an object.`);
        continue;
      }
      if (!/^[A-Za-z][A-Za-z0-9-]*$/.test(name)) {
        problem(`${file}: environment name '${name}' must start with a letter and use only letters, digits and hyphens.`);
        continue;
      }
      config.environments[name] = {
        defaults: isPlainObject(env['defaults']) ? (env['defaults'] as Record<string, Record<string, unknown>>) : {},
        resources: isPlainObject(env['resources']) ? (env['resources'] as Record<string, Record<string, unknown>>) : {},
      };
    }
  }
  if (isPlainObject(raw['legacy'])) config.legacy = raw['legacy'] as LegacyOptions;
  if (Array.isArray(raw['plugins'])) config.plugins = raw['plugins'].filter((p): p is string => typeof p === 'string');
  if (isPlainObject(raw['rules'])) {
    for (const [code, level] of Object.entries(raw['rules'])) {
      if (typeof level === 'string' && ['off', 'error', 'warning', 'info'].includes(level)) config.rules[code] = level;
      else problem(`${file}: rule '${code}' must be off, error, warning or info.`);
    }
  }
  return config;
}
