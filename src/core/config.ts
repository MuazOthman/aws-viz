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
  /** The layer for arm64 has version numbers of its own. */
  lambdaInsightsArm64LayerVersion?: number;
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
  'lambdaInsightsArm64LayerVersion',
  'alarms',
  'alarmTopic',
  'defaults',
  'environments',
  'legacy',
  'plugins',
  'rules',
];

type Must = (setting: string, what: string) => void;

/** Reports what `upgradeConfig` can't carry over from a 0.0.x config, because it has the wrong type. */
function checkLegacyShape(raw: Record<string, unknown>, must: Must): void {
  for (const key of ['readerOptions', 'codeGeneratorOptions']) if (raw[key] !== undefined && !isPlainObject(raw[key])) must(key, 'an object');
  const gen = isPlainObject(raw['codeGeneratorOptions']) ? raw['codeGeneratorOptions'] : {};
  if (gen['isCorsDisabled'] !== undefined && typeof gen['isCorsDisabled'] !== 'boolean') must('codeGeneratorOptions.isCorsDisabled', 'true or false, without quotes');
  if (gen['defaultRuntime'] !== undefined && typeof gen['defaultRuntime'] !== 'string') must('codeGeneratorOptions.defaultRuntime', 'the name of a runtime');
}

/** Keeps the options that can be used. The others are reported under `legacy`, where `config upgrade` puts them. */
function readLegacy(value: unknown, must: Must): LegacyOptions {
  if (!isPlainObject(value)) {
    must('legacy', 'an object');
    return {};
  }
  const out: Record<string, unknown> = { ...value };
  const drop = (key: string, what: string) => {
    must(`legacy.${key}`, what);
    delete out[key];
  };
  for (const key of ['runtimeColorMapping', 'apiTypeColorMapping']) {
    const mapping = value[key];
    if (mapping !== undefined && !(isPlainObject(mapping) && Object.values(mapping).every((v) => typeof v === 'string'))) drop(key, 'an object of colours and names');
  }
  for (const key of ['additionalGlobalEnvironmentVariables', 'defaultTableProperties', 'globals']) {
    if (value[key] !== undefined && !isPlainObject(value[key])) drop(key, 'an object');
  }
  const pattern = value['ignoreBusNamePattern'];
  if (pattern !== undefined && typeof pattern !== 'string') drop('ignoreBusNamePattern', 'a regular expression, as text');
  else if (pattern !== undefined) {
    try {
      new RegExp(pattern);
    } catch (e) {
      drop('ignoreBusNamePattern', `a regular expression, and '${pattern}' is not one (${(e as Error).message})`);
    }
  }
  return out as LegacyOptions;
}

/** Reads a config in either format. Problems are reported, and a usable config is always returned. */
export function normaliseConfig(input: unknown, diagnostics?: Diagnostics, file = 'aws-viz.config.json'): Config {
  const config = defaultConfig();
  if (input === undefined || input === null) return config;
  const problem = (message: string, hint?: string) => diagnostics?.add({ code: 'AVZ411', file, message, hint });
  if (!isPlainObject(input)) {
    problem(`${file} must contain a JSON object.`);
    return config;
  }
  const must = (setting: string, what: string) => problem(`${file}: '${setting}' must be ${what}.`);
  /** The entries of `value` that are objects; anything else is reported. */
  const objects = (value: unknown, setting: string): Record<string, Record<string, unknown>> => {
    const out: Record<string, Record<string, unknown>> = {};
    if (value === undefined) return out;
    if (!isPlainObject(value)) {
      must(setting, 'an object');
      return out;
    }
    for (const [name, entry] of Object.entries(value)) {
      if (isPlainObject(entry)) out[name] = entry;
      else must(`${setting}.${name}`, 'an object');
    }
    return out;
  };
  const texts = (value: unknown, setting: string, what: string): string[] => {
    if (value === undefined) return [];
    if (!Array.isArray(value) || !value.every((x) => typeof x === 'string')) must(setting, `a list of ${what}`);
    return Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string') : [];
  };
  if (isLegacyShape(input)) checkLegacyShape(input, must);
  const raw = upgradeConfig(clone(input));
  for (const key of Object.keys(raw)) {
    if (!KNOWN_KEYS.includes(key)) {
      diagnostics?.add({ code: 'AVZ411', severity: 'warning', file, message: `${file}: '${key}' is not a known setting and is ignored.` });
    }
  }
  if (raw['version'] !== undefined && raw['version'] !== 1) problem(`${file}: version ${String(raw['version'])} is not supported by this release.`);
  config.diagrams = texts(raw['diagrams'], 'diagrams', 'file names');
  if (raw['target'] !== undefined) {
    if (typeof raw['target'] === 'string') config.target = raw['target'];
    else must('target', 'the name of a target, such as sam, cdk or terraform');
  }
  if (typeof raw['template'] === 'string' && raw['template'].trim() !== '') config.template = raw['template'];
  else if (raw['template'] !== undefined) must('template', 'the name of the template file');
  if (isPlainObject(raw['handlers'])) {
    const h = raw['handlers'];
    for (const key of Object.keys(h)) {
      if (key !== 'language' && key !== 'directory') diagnostics?.add({ code: 'AVZ411', severity: 'warning', file, message: `${file}: 'handlers.${key}' is not a known setting and is ignored.` });
    }
    if (typeof h['language'] === 'string') config.handlers.language = h['language'];
    else if (h['language'] !== undefined) must('handlers.language', 'the name of a language, such as typescript or python');
    if (typeof h['directory'] === 'string') config.handlers.directory = h['directory'].replace(/\\/g, '/').replace(/\/+$/, '');
    else if (h['directory'] !== undefined) must('handlers.directory', 'the name of a folder');
  } else if (raw['handlers'] !== undefined) must('handlers', 'an object, such as { "language": "python" }');
  if (raw['build'] === 'esbuild' || raw['build'] === 'webpack') config.build = raw['build'];
  else if (raw['build'] !== undefined) must('build', 'esbuild or webpack');
  if (typeof raw['cors'] === 'boolean') config.cors = raw['cors'];
  else if (raw['cors'] !== undefined) must('cors', 'true or false, without quotes');
  const insights = raw['lambdaInsightsLayerVersion'];
  if (insights === false || (typeof insights === 'number' && Number.isInteger(insights) && insights > 0)) config.lambdaInsightsLayerVersion = insights;
  else if (insights !== undefined) must('lambdaInsightsLayerVersion', 'the version of the layer, as a whole number, or false');
  const insightsArm64 = raw['lambdaInsightsArm64LayerVersion'];
  if (typeof insightsArm64 === 'number' && Number.isInteger(insightsArm64) && insightsArm64 > 0) config.lambdaInsightsArm64LayerVersion = insightsArm64;
  else if (insightsArm64 !== undefined) must('lambdaInsightsArm64LayerVersion', 'the version of the layer for arm64, as a whole number');
  if (typeof raw['alarms'] === 'boolean') config.alarms = raw['alarms'];
  else if (raw['alarms'] !== undefined) must('alarms', 'true or false, without quotes');
  if (typeof raw['alarmTopic'] === 'string') config.alarmTopic = raw['alarmTopic'];
  else if (raw['alarmTopic'] !== undefined) must('alarmTopic', 'the ARN of an SNS topic');
  config.defaults = objects(raw['defaults'], 'defaults');
  for (const [name, env] of Object.entries(objects(raw['environments'], 'environments'))) {
    if (!/^[A-Za-z][A-Za-z0-9-]*$/.test(name)) {
      problem(`${file}: environment name '${name}' must start with a letter and use only letters, digits and hyphens.`);
      continue;
    }
    for (const key of Object.keys(env)) {
      if (key !== 'defaults' && key !== 'resources') diagnostics?.add({ code: 'AVZ411', severity: 'warning', file, message: `${file}: 'environments.${name}.${key}' is not a known setting and is ignored.`, hint: "An environment has 'defaults' and 'resources'." });
    }
    config.environments[name] = {
      defaults: objects(env['defaults'], `environments.${name}.defaults`),
      resources: objects(env['resources'], `environments.${name}.resources`),
    };
  }
  if (raw['legacy'] !== undefined) config.legacy = readLegacy(raw['legacy'], must);
  config.plugins = texts(raw['plugins'], 'plugins', 'names of packages or files');
  if (isPlainObject(raw['rules'])) {
    for (const [code, level] of Object.entries(raw['rules'])) {
      if (typeof level === 'string' && ['off', 'error', 'warning', 'info'].includes(level)) config.rules[code] = level;
      else problem(`${file}: rule '${code}' must be off, error, warning or info.`);
    }
  } else if (raw['rules'] !== undefined) must('rules', 'an object, such as { "AVZ312": "off" }');
  return config;
}
