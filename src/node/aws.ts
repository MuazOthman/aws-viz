import { execFile } from 'child_process';
import type { DeployedResource, DeployedState, DeployedStatus, PropertyDifference } from '../core/drift/index.js';
import { deepEqual, isPlainObject } from '../core/util.js';
import { readYaml } from '../core/yaml/cfn.js';

/**
 * Everything aws-viz asks of AWS. It runs the AWS CLI the user already has, with the user's own profile:
 * aws-viz never reads, stores or passes on credentials, and every call here only reads.
 * (Starting drift detection is the one call that is not a plain read; it changes nothing in the stack.)
 */

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs a program with arguments. Replaced by a fake in tests. */
export type CommandRunner = (command: string, args: string[]) => Promise<CommandResult>;

/** The exact permissions `aws-viz import --stack` and `aws-viz drift --stack` need. All are read-only. */
export const IMPORT_POLICY = {
  Version: '2012-10-17',
  Statement: [
    {
      Sid: 'AwsVizImport',
      Effect: 'Allow',
      Action: ['cloudformation:GetTemplate', 'cloudformation:DescribeStacks'],
      Resource: '*',
    },
    {
      Sid: 'AwsVizDrift',
      Effect: 'Allow',
      Action: ['cloudformation:DetectStackDrift', 'cloudformation:DescribeStackDriftDetectionStatus', 'cloudformation:DescribeStackResourceDrifts', 'cloudformation:ListStackResources'],
      Resource: '*',
    },
  ],
} as const;

export class AwsCliError extends Error {
  constructor(message: string, readonly hint?: string, readonly stderr?: string) {
    super(message);
  }
}

/** Runs the real AWS CLI. No shell is involved, so arguments are never interpreted. */
export const awsCli: CommandRunner = (command, args) =>
  new Promise((resolve) => {
    execFile(command, args, { maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      if (error && (error as NodeJS.ErrnoException).code === 'ENOENT') {
        resolve({ code: 127, stdout: '', stderr: `'${command}' was not found.` });
        return;
      }
      const code = error ? (typeof (error as { code?: unknown }).code === 'number' ? ((error as { code?: number }).code as number) : 1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });

export interface AwsOptions {
  run?: CommandRunner;
  region?: string;
  profile?: string;
}

const STACK_NAME = /^(?:[A-Za-z][A-Za-z0-9-]{0,127}|arn:[a-z-]+:cloudformation:[a-z0-9-]+:\d{12}:stack\/[A-Za-z][A-Za-z0-9-]{0,127}\/[A-Za-z0-9-]+)$/;
const PLAIN = /^[A-Za-z0-9_.-]+$/;

function checkStack(stack: string): void {
  if (!STACK_NAME.test(stack)) throw new AwsCliError(`'${stack}' is not a stack name.`, 'A stack name starts with a letter and has letters, digits and hyphens. A stack ARN also works.');
}

async function cloudformation(options: AwsOptions, args: string[]): Promise<unknown> {
  const run = options.run ?? awsCli;
  const extra: string[] = [];
  for (const [flag, value] of [['--region', options.region], ['--profile', options.profile]] as const) {
    if (value === undefined) continue;
    if (!PLAIN.test(value)) throw new AwsCliError(`'${value}' can't be used for ${flag}.`);
    extra.push(flag, value);
  }
  const result = await run('aws', ['cloudformation', ...args, ...extra, '--output', 'json']);
  if (result.code === 127) throw new AwsCliError('The AWS CLI is not installed, or not on the PATH.', "aws-viz uses your own AWS CLI and profile. Install it, then run 'aws sts get-caller-identity' to check that it is signed in.", result.stderr);
  if (result.code !== 0) {
    const message = result.stderr.trim().split('\n').filter(Boolean).pop() ?? `exit code ${result.code}`;
    const denied = /AccessDenied|not authorized/i.test(result.stderr);
    throw new AwsCliError(`aws cloudformation ${args[0]} failed: ${message}`, denied ? "Your AWS identity lacks a permission. 'aws-viz import --print-policy' prints the read-only policy aws-viz needs." : undefined, result.stderr);
  }
  if (result.stdout.trim() === '') return {};
  try {
    return JSON.parse(result.stdout) as unknown;
  } catch {
    throw new AwsCliError(`aws cloudformation ${args[0]} did not return JSON.`);
  }
}

export interface StackTemplate {
  /** The template as data. */
  template: unknown;
  /** 'Original' is what was submitted (SAM); 'Processed' is after transforms. */
  stage: 'Original' | 'Processed';
}

/** Fetches the template a stack was deployed from, as submitted; if that is not available, as processed. */
export async function getStackTemplate(stack: string, options: AwsOptions = {}): Promise<StackTemplate> {
  checkStack(stack);
  let lastError: unknown;
  for (const stage of ['Original', 'Processed'] as const) {
    let raw: unknown;
    try {
      raw = await cloudformation(options, ['get-template', '--stack-name', stack, '--template-stage', stage]);
    } catch (e) {
      lastError = e;
      continue;
    }
    const body = isPlainObject(raw) ? raw['TemplateBody'] : undefined;
    // The CLI returns a JSON template as an object and a YAML template as text.
    if (isPlainObject(body)) return { template: body, stage };
    if (typeof body === 'string') {
      const read = readYaml(body);
      if (read.errors.length === 0 && isPlainObject(read.value)) return { template: read.value, stage };
      lastError = new AwsCliError(`The ${stage.toLowerCase()} template of '${stack}' could not be read: ${read.errors[0] ?? 'it is not a template'}.`);
      continue;
    }
    lastError = new AwsCliError(`aws cloudformation get-template returned no template for '${stack}'.`);
  }
  throw lastError instanceof Error ? lastError : new AwsCliError(`The template of '${stack}' could not be fetched.`);
}

/** Properties that packaging rewrites on the way to AWS. They always differ, and say nothing about drift. */
const PACKAGED = new Set(['CodeUri', 'Code', 'ContentUri', 'DefinitionUri', 'TemplateURL', 'Location']);

function comparable(resource: unknown): unknown {
  if (!isPlainObject(resource)) return resource;
  const { Metadata: _metadata, ...rest } = resource;
  if (isPlainObject(rest['Properties'])) rest['Properties'] = Object.fromEntries(Object.entries(rest['Properties']).filter(([k]) => !PACKAGED.has(k)));
  return rest;
}

/** Which resources differ between the local template and the deployed one. */
export function compareTemplates(local: unknown, deployed: unknown): NonNullable<DeployedState['template']> {
  const a = isPlainObject(local) && isPlainObject(local['Resources']) ? local['Resources'] : {};
  const b = isPlainObject(deployed) && isPlainObject(deployed['Resources']) ? deployed['Resources'] : {};
  return {
    onlyLocal: Object.keys(a).filter((k) => !(k in b)).sort(),
    onlyDeployed: Object.keys(b).filter((k) => !(k in a)).sort(),
    changed: Object.keys(a).filter((k) => k in b && !deepEqual(comparable(a[k]), comparable(b[k]))).sort(),
  };
}

const STATUS: Record<string, DeployedStatus> = { IN_SYNC: 'in-sync', MODIFIED: 'modified', DELETED: 'deleted', NOT_CHECKED: 'not-checked' };

function parseMaybeJson(v: unknown): unknown {
  if (typeof v !== 'string') return v;
  try {
    return JSON.parse(v) as unknown;
  } catch {
    return v;
  }
}

export interface DeployedOptions extends AwsOptions {
  /** The local template as data. With it, the deployed template is fetched and compared. */
  localTemplate?: unknown;
  /** Waits between polls. Replaced in tests. */
  sleep?: (ms: number) => Promise<void>;
  pollMs?: number;
  maxPolls?: number;
}

/**
 * Asks CloudFormation to detect drift for a stack, waits for the result, and returns it with the list of
 * resources that could not be checked. Changes nothing in AWS.
 */
export async function readDeployedState(stack: string, options: DeployedOptions = {}): Promise<DeployedState> {
  checkStack(stack);
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const started = await cloudformation(options, ['detect-stack-drift', '--stack-name', stack]);
  const detectionId = isPlainObject(started) && typeof started['StackDriftDetectionId'] === 'string' ? started['StackDriftDetectionId'] : undefined;
  if (detectionId === undefined) throw new AwsCliError(`CloudFormation did not start drift detection for '${stack}'.`);

  const detection: DeployedState['detection'] = { status: 'timed-out' };
  const maxPolls = options.maxPolls ?? 120;
  for (let i = 0; i < maxPolls; i++) {
    const status = await cloudformation(options, ['describe-stack-drift-detection-status', '--stack-drift-detection-id', detectionId]);
    const state = isPlainObject(status) ? status['DetectionStatus'] : undefined;
    if (state === 'DETECTION_COMPLETE') {
      detection.status = 'complete';
      break;
    }
    if (state === 'DETECTION_FAILED') {
      // CloudFormation still reports the resources it managed to check.
      detection.status = 'failed';
      if (isPlainObject(status) && typeof status['DetectionStatusReason'] === 'string') detection.reason = status['DetectionStatusReason'];
      break;
    }
    await sleep(options.pollMs ?? 2000);
  }

  const byId = new Map<string, DeployedResource>();
  const listed = await cloudformation(options, ['list-stack-resources', '--stack-name', stack]);
  for (const r of isPlainObject(listed) && Array.isArray(listed['StackResourceSummaries']) ? listed['StackResourceSummaries'] : []) {
    if (!isPlainObject(r) || typeof r['LogicalResourceId'] !== 'string') continue;
    const resource: DeployedResource = { logicalId: r['LogicalResourceId'], type: String(r['ResourceType'] ?? ''), status: 'not-checked', differences: [] };
    if (typeof r['PhysicalResourceId'] === 'string') resource.physicalId = r['PhysicalResourceId'];
    byId.set(resource.logicalId, resource);
  }
  const drifts = await cloudformation(options, ['describe-stack-resource-drifts', '--stack-name', stack]);
  for (const d of isPlainObject(drifts) && Array.isArray(drifts['StackResourceDrifts']) ? drifts['StackResourceDrifts'] : []) {
    if (!isPlainObject(d) || typeof d['LogicalResourceId'] !== 'string') continue;
    const resource = byId.get(d['LogicalResourceId']) ?? { logicalId: d['LogicalResourceId'], type: String(d['ResourceType'] ?? ''), status: 'not-checked' as DeployedStatus, differences: [] };
    resource.status = STATUS[String(d['StackResourceDriftStatus'])] ?? 'not-checked';
    if (typeof d['PhysicalResourceId'] === 'string') resource.physicalId = d['PhysicalResourceId'];
    resource.differences = (Array.isArray(d['PropertyDifferences']) ? d['PropertyDifferences'] : []).filter(isPlainObject).map((p): PropertyDifference => {
      const type = p['DifferenceType'] === 'ADD' || p['DifferenceType'] === 'REMOVE' ? p['DifferenceType'] : 'NOT_EQUAL';
      return { path: String(p['PropertyPath'] ?? ''), expected: parseMaybeJson(p['ExpectedValue']), actual: parseMaybeJson(p['ActualValue']), type };
    });
    byId.set(resource.logicalId, resource);
  }
  const state: DeployedState = { stack, detection, resources: [...byId.values()].sort((a, b) => (a.logicalId < b.logicalId ? -1 : a.logicalId > b.logicalId ? 1 : 0)) };

  if (options.localTemplate !== undefined) {
    try {
      const deployed = await getStackTemplate(stack, options);
      // Only like is compared with like: a processed template has SAM resources expanded.
      if (deployed.stage === 'Original') state.template = compareTemplates(options.localTemplate, deployed.template);
    } catch (e) {
      if (!(e instanceof AwsCliError)) throw e;
    }
  }
  return state;
}
