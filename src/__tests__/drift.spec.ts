import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { CommandContext } from '../cli/command.js';
import { driftCommands } from '../cli/commands/drift.js';
import { applyDiagramEdits } from '../core/diagram-edit.js';
import { DeployedState, detectDrift, DRIFT_ACCEPTED_FILE_NAME, DRIFT_WORKFLOW, DriftReport, formatDriftReport, mergeAccepted, parseAccepted, pruneAccepted, serialiseAccepted } from '../core/drift/index.js';
import { defaultCatalog } from '../core/kinds/index.js';
import { WORKFLOW_ACTIONS } from '../core/emit/versions.js';
import { readYaml } from '../core/yaml/cfn.js';
import { CommandRunner, compareTemplates, readDeployedState } from '../node/aws.js';
import { drawio, memoryProject, MemoryProject, TestPage } from '../testing.js';

const catalog = defaultCatalog();

const page = (extra: Partial<TestPage> = {}, memory = '256'): TestPage => ({
  shapes: [
    { id: 'f', type: 'function', label: 'Get Items', props: { memory } },
    { id: 't', type: 'table', label: 'Items' },
    ...(extra.shapes ?? []),
  ],
  edges: [{ from: 'f', to: 't', label: 'read' }, ...(extra.edges ?? [])],
});

function generated(): MemoryProject {
  const project = memoryProject({ 'app.drawio': drawio(page()) });
  expect(project.generate().blocked).toBe(false);
  return project;
}
const drift = (project: MemoryProject, more: { deployed?: DeployedState; accepted?: ReturnType<typeof parseAccepted>['accepted'] } = {}): DriftReport =>
  detectDrift({ plan: project.plan(), catalog, templateText: project.files['template.yaml'], ...more });
const edit = (project: MemoryProject, from: string | RegExp, to: string) => {
  const before = project.files['template.yaml'];
  project.files['template.yaml'] = before.replace(from, to);
  expect(project.files['template.yaml']).not.toBe(before);
};

describe('diagram ↔ code', () => {
  test('a project that was just generated has no drift, and says the stack was not looked at', () => {
    const report = drift(generated());
    expect(report.differences).toEqual([]);
    expect(report.inSync).toBe(true);
    expect(report.compared).toEqual({ diagram: true, code: true, aws: false });
    expect(report.notes).toEqual([expect.stringContaining('only the diagram and the code were compared')]);
    expect(formatDriftReport(report)).toContain('Compared: diagram and code only (no stack given).');
  });

  test('diagram-ahead: a new shape and a changed setting are pending changes, resolved by generate', () => {
    const project = generated();
    project.files['app.drawio'] = drawio(page({ shapes: [{ id: 'q', type: 'queue', label: 'Audit', props: { dlq: 'true' } }], edges: [{ from: 'f', to: 'q' }] }, '512'));
    const report = drift(project);
    expect(report.differences.map((d) => [d.kind, d.id])).toEqual([
      ['diagram-ahead', 'Audit'],
      ['diagram-ahead', 'GetItems'],
    ]);
    expect(report.inSync).toBe(false);
    expect(report.notes).toContainEqual(expect.stringMatching(/^'aws-viz generate' would also write .*src\/generated\/GetItems\.ts/));
    const fn = report.differences[1];
    expect(fn.details).toEqual(expect.arrayContaining([{ path: '/Resources/GetItems/Properties/MemorySize', expected: 512, actual: 256 }]));
    expect(fn.choices.map((c) => [c.action, c.command])).toEqual([['generate', 'aws-viz generate'], ['accept', 'aws-viz drift --accept GetItems --reason "<why>"']]);
    // Without a stack, nobody can say which of three is alone.
    expect(fn.oddOneOut).toBeUndefined();
    project.generate();
    expect(drift(project).differences).toEqual([]);
  });

  test('diagram-ahead: a shape removed from the diagram is still in the code', () => {
    const project = memoryProject({ 'app.drawio': drawio(page({ shapes: [{ id: 'x', type: 'function', label: 'Extra' }] })) });
    project.generate();
    project.files['app.drawio'] = drawio(page());
    const report = drift(project);
    expect(report.differences.filter((d) => d.logicalId === 'Extra').map((d) => [d.kind, d.summary])).toEqual([['diagram-ahead', "'Extra' was removed from the diagram but is still in the code."]]);
    // Its generated handler file would be deleted too; that is listed as a file out of date, not as a hand edit.
    expect(report.differences.every((d) => d.kind === 'diagram-ahead')).toBe(true);
  });

  test('code-edited: a generated value changed by hand is found, with the setting that would express it', () => {
    const project = generated();
    edit(project, 'MemorySize: 256', 'MemorySize: 1024');
    const report = drift(project);
    expect(report.differences).toHaveLength(1);
    const d = report.differences[0];
    expect(d).toMatchObject({ kind: 'code-edited', id: '/Resources/GetItems/Properties/MemorySize', logicalId: 'GetItems', details: [{ path: '/Resources/GetItems/Properties/MemorySize', expected: 256, actual: 1024 }] });
    expect(d.choices.map((c) => c.action)).toEqual(['update-diagram', 'restore-code', 'accept']);
    expect(d.choices[0].edits).toEqual([{ op: 'setProperty', shape: expect.objectContaining({ file: 'app.drawio', cellId: 'f' }), key: 'memory', value: '1024' }]);
    // aws-viz leaves a hand edit alone unless the diagram changes the same value, so restoring is done by hand.
    expect(d.choices[1]).toEqual({ action: 'restore-code', text: 'Change it back to 256 in template.yaml by hand.' });
    // Choice 1: update the diagram. The edit is a normal diagram edit, and afterwards everything agrees.
    const updated = memoryProject({ ...project.files, 'app.drawio': applyDiagramEdits(project.files['app.drawio'], d.choices[0].edits!) });
    expect(drift(updated).differences).toEqual([]);
    // Choice 2: put the generated value back.
    edit(project, 'MemorySize: 1024', 'MemorySize: 256');
    expect(drift(project).differences).toEqual([]);
  });

  test('code-edited: a removed permission and a removed value are found; your own additions are not drift', () => {
    const project = generated();
    edit(project, /\n {16}- dynamodb:Scan/, '');
    edit(project, /\n {6}BillingMode: PAY_PER_REQUEST/, '');
    project.files['template.yaml'] = project.files['template.yaml'].replace('      Policies:\n', '      Policies:\n        - AWSXRayDaemonWriteAccess\n').replace(/\n {6}MemorySize: 256/, '\n      MemorySize: 256\n      EphemeralStorage:\n        Size: 1024');
    expect(readYaml(project.files['template.yaml']).errors).toEqual([]);
    const report = drift(project);
    expect(report.differences.map((d) => [d.kind, d.id, d.details[0].note])).toEqual([
      ['code-edited', '/Resources/GetItems/Properties/Policies', 'generated item is missing'],
      ['code-edited', '/Resources/Items/Properties/BillingMode', undefined],
    ]);
    expect(report.differences[1].summary).toBe('/Resources/Items/Properties/BillingMode was removed by hand; aws-viz generated PAY_PER_REQUEST.');
  });

  test('code-edited: a conflict between a hand edit and the diagram is one difference, not two', () => {
    const project = generated();
    edit(project, 'MemorySize: 256', 'MemorySize: 1024');
    project.files['app.drawio'] = drawio(page({}, '512'));
    const report = drift(project);
    expect(report.differences.map((d) => [d.kind, d.id])).toEqual([['code-edited', '/Resources/GetItems/Properties/MemorySize']]);
    expect(report.differences[0].summary).toBe('/Resources/GetItems/Properties/MemorySize was changed by hand to 1024, and the diagram now wants 512.');
    expect(report.differences[0].choices.map((c) => [c.action, c.command])).toEqual([
      ['update-diagram', undefined],
      ['restore-code', 'aws-viz generate --accept-diagram /Resources/GetItems/Properties/MemorySize'],
      ['keep-code', 'aws-viz generate --keep-mine /Resources/GetItems/Properties/MemorySize'],
      ['accept', 'aws-viz drift --accept /Resources/GetItems/Properties/MemorySize --reason "<why>"'],
    ]);
    project.generate({ acceptDiagram: ['/Resources/GetItems/Properties/MemorySize'] });
    expect(project.files['template.yaml']).toContain('MemorySize: 512');
    expect(drift(project).differences).toEqual([]);
  });

  test('only-in-code: a resource added to the template by hand is found, with how importing would draw it', () => {
    const project = generated();
    project.files['template.yaml'] += `  Audit:\n    Type: AWS::SQS::Queue\n  AuditPolicy:\n    Type: AWS::SQS::QueuePolicy\n    Properties:\n      Queues: [!Ref Audit]\n      PolicyDocument: { Statement: [] }\n  Board:\n    Type: Custom::NotAThing\n`;
    const report = drift(project);
    expect(report.differences.map((d) => [d.kind, d.id, d.summary])).toEqual([
      ['only-in-code', 'Audit', "'Audit' (AWS::SQS::Queue) is in template.yaml but not in the diagram. Importing it would draw a SQS queue."],
      ['only-in-code', 'AuditPolicy', "'AuditPolicy' (AWS::SQS::QueuePolicy) is in template.yaml but not in the diagram. Importing it would draw part of 'Audit'."],
      ['only-in-code', 'Board', "'Board' (Custom::NotAThing) is in template.yaml but not in the diagram. Importing it would draw a plain box that aws-viz does not manage."],
    ]);
    expect(report.differences[0].choices.map((c) => [c.action, c.command])).toEqual([
      ['update-diagram', 'aws-viz import --update app.drawio'],
      ['restore-code', 'aws-viz generate --prune Audit'],
      ['accept', 'aws-viz drift --accept Audit --reason "<why>"'],
    ]);
    // Helper resources that aws-viz itself generates are never reported as only in the code.
    const helpers = memoryProject({ 'app.drawio': drawio({ shapes: [{ id: 'a', type: 'topic', label: 'T' }, { id: 'q', type: 'queue', label: 'Q', props: { dlq: 'true' } }, { id: 'e', type: 'endpoint', label: 'GET /x' }, { id: 'f', type: 'function', label: 'F' }], edges: [{ from: 'a', to: 'q' }, { from: 'e', to: 'f' }] }) });
    helpers.generate();
    expect(Object.keys((readYaml(helpers.files['template.yaml']).value as any).Resources).sort()).toEqual(['F', 'HttpApiResource', 'Q', 'QDLQ', 'QPolicy', 'T', 'TToQSubscription']);
    expect(drift(helpers).differences).toEqual([]);
  });

  test('without the template text or a catalog, the report says what it could not look for', () => {
    const project = generated();
    expect(detectDrift({ plan: project.plan() }).notes[0]).toContain('template.yaml was not given');
    expect(detectDrift({ plan: project.plan(), templateText: project.files['template.yaml'] }).notes[0]).toContain('No catalog was given');
  });
});

describe('accepting a difference', () => {
  test('an accepted difference is reported as accepted until its value changes again', () => {
    const project = generated();
    edit(project, 'MemorySize: 256', 'MemorySize: 1024');
    const first = drift(project).differences[0];
    const accepted = mergeAccepted({}, [{ id: first.id, valueHash: first.valueHash, reason: 'Load test showed it needs more memory' }]);
    expect(JSON.parse(serialiseAccepted(accepted))).toEqual({ '/Resources/GetItems/Properties/MemorySize': { reason: 'Load test showed it needs more memory', accepted: first.valueHash } });

    const report = drift(project, { accepted });
    expect(report.differences[0].accepted).toEqual({ reason: 'Load test showed it needs more memory' });
    expect(report.summary).toMatchObject({ total: 1, open: 0, accepted: 1 });
    expect(report.inSync).toBe(true);
    expect(formatDriftReport(report)).toContain('(accepted: Load test showed it needs more memory)');

    edit(project, 'MemorySize: 1024', 'MemorySize: 2048');
    const later = drift(project, { accepted });
    expect(later.differences[0].accepted).toBeUndefined();
    expect(later.differences[0].acceptanceLapsed).toBe(true);
    expect(later.inSync).toBe(false);
    expect(formatDriftReport(later)).toContain('accepted before, but it has changed since');
  });

  test('the file is read forgivingly, written stably, and pruned of differences that are gone', () => {
    expect(parseAccepted(undefined)).toEqual({ accepted: {}, problems: [] });
    expect(parseAccepted('{ not json').problems[0]).toContain('is not valid JSON');
    expect(parseAccepted('[]').problems[0]).toContain('must be an object');
    const mixed = parseAccepted(JSON.stringify({ A: { reason: 'ok', accepted: 'sha256-1' }, B: { accepted: 'sha256-2' }, C: 'yes' }));
    expect(mixed.accepted).toEqual({ A: { reason: 'ok', accepted: 'sha256-1' } });
    expect(mixed.problems).toHaveLength(2);
    expect(() => mergeAccepted({}, [{ id: 'A', valueHash: 'x', reason: '  ' }])).toThrow(/needs a reason/);
    const merged = mergeAccepted({ Z: { reason: 'z', accepted: '1' } }, [{ id: 'A', valueHash: '2', reason: ' a ' }]);
    expect(serialiseAccepted(merged)).toBe('{\n  "A": {\n    "accepted": "2",\n    "reason": "a"\n  },\n  "Z": {\n    "accepted": "1",\n    "reason": "z"\n  }\n}\n');
    expect(pruneAccepted(merged, [{ id: 'A' }])).toEqual({ accepted: { A: { reason: 'a', accepted: '2' } }, removed: ['Z'] });
  });
});

// ---------------------------------------------------------------------------------------------
// AWS, through a fake command runner. Nothing here calls AWS; the JSON is shaped like the CLI's output.

const DRIFTS = {
  StackResourceDrifts: [
    {
      StackId: 'arn:aws:cloudformation:eu-west-1:111122223333:stack/shop/1a2b',
      LogicalResourceId: 'GetItems',
      PhysicalResourceId: 'shop-GetItems-AbC123',
      ResourceType: 'AWS::Lambda::Function',
      ExpectedProperties: '{"MemorySize":256,"Timeout":29}',
      ActualProperties: '{"MemorySize":3008,"Timeout":29}',
      PropertyDifferences: [{ PropertyPath: '/MemorySize', ExpectedValue: '256', ActualValue: '3008', DifferenceType: 'NOT_EQUAL' }],
      StackResourceDriftStatus: 'MODIFIED',
      Timestamp: '2026-12-24T08:00:00.000Z',
    },
    { LogicalResourceId: 'Items', PhysicalResourceId: 'shop-Items-XyZ', ResourceType: 'AWS::DynamoDB::Table', PropertyDifferences: [], StackResourceDriftStatus: 'IN_SYNC' },
    { LogicalResourceId: 'Audit', PhysicalResourceId: 'https://sqs.eu-west-1.amazonaws.com/111122223333/shop-Audit', ResourceType: 'AWS::SQS::Queue', PropertyDifferences: [], StackResourceDriftStatus: 'DELETED' },
  ],
};
const LISTED = {
  StackResourceSummaries: [
    { LogicalResourceId: 'GetItems', PhysicalResourceId: 'shop-GetItems-AbC123', ResourceType: 'AWS::Lambda::Function', ResourceStatus: 'UPDATE_COMPLETE', DriftInformation: { StackResourceDriftStatus: 'MODIFIED' } },
    { LogicalResourceId: 'GetItemsRole', PhysicalResourceId: 'shop-GetItemsRole-1', ResourceType: 'AWS::IAM::Role', ResourceStatus: 'CREATE_COMPLETE', DriftInformation: { StackResourceDriftStatus: 'NOT_CHECKED' } },
    { LogicalResourceId: 'Items', PhysicalResourceId: 'shop-Items-XyZ', ResourceType: 'AWS::DynamoDB::Table', ResourceStatus: 'CREATE_COMPLETE', DriftInformation: { StackResourceDriftStatus: 'IN_SYNC' } },
    { LogicalResourceId: 'Audit', PhysicalResourceId: 'https://sqs.eu-west-1.amazonaws.com/111122223333/shop-Audit', ResourceType: 'AWS::SQS::Queue', ResourceStatus: 'CREATE_COMPLETE', DriftInformation: { StackResourceDriftStatus: 'DELETED' } },
    { LogicalResourceId: 'Hook', PhysicalResourceId: 'hook-1', ResourceType: 'Custom::Hook', ResourceStatus: 'CREATE_COMPLETE', DriftInformation: { StackResourceDriftStatus: 'NOT_CHECKED' } },
  ],
};

function fakeAws(options: { deployedTemplate?: string; inProgress?: number; status?: Record<string, unknown>; drifts?: unknown } = {}): { run: CommandRunner; calls: string[][] } {
  const calls: string[][] = [];
  let polls = 0;
  const run: CommandRunner = async (command, args) => {
    calls.push([command, ...args]);
    const ok = (value: unknown) => ({ code: 0, stdout: JSON.stringify(value), stderr: '' });
    switch (args[1]) {
      case 'detect-stack-drift':
        return ok({ StackDriftDetectionId: 'b78ac9b0-dec1-11e7-a451-503a3example' });
      case 'describe-stack-drift-detection-status':
        if (polls++ < (options.inProgress ?? 2)) return ok({ StackDriftDetectionId: 'b78ac9b0-dec1-11e7-a451-503a3example', DetectionStatus: 'DETECTION_IN_PROGRESS', DriftedStackResourceCount: 0 });
        return ok(options.status ?? { StackDriftDetectionId: 'b78ac9b0-dec1-11e7-a451-503a3example', StackDriftStatus: 'DRIFTED', DetectionStatus: 'DETECTION_COMPLETE', DriftedStackResourceCount: 2 });
      case 'describe-stack-resource-drifts':
        return ok(options.drifts ?? DRIFTS);
      case 'list-stack-resources':
        return ok(LISTED);
      case 'get-template':
        if (options.deployedTemplate === undefined) return { code: 254, stdout: '', stderr: 'An error occurred (ValidationError) when calling the GetTemplate operation: Stack with id shop does not exist' };
        return ok({ TemplateBody: options.deployedTemplate, StagesAvailable: ['Original', 'Processed'] });
      default:
        return { code: 2, stdout: '', stderr: `unexpected: ${args.join(' ')}` };
    }
  };
  return { run, calls };
}

describe('code ↔ AWS (fake AWS CLI)', () => {
  test('starts detection, waits for it, and maps every resource to in-sync, modified, deleted or not-checked', async () => {
    const { run, calls } = fakeAws();
    const waits: number[] = [];
    const state = await readDeployedState('shop', { run, sleep: async (ms) => void waits.push(ms), pollMs: 500 });
    expect(state.detection).toEqual({ status: 'complete' });
    expect(state.resources.map((r) => [r.logicalId, r.status])).toEqual([
      ['Audit', 'deleted'],
      ['GetItems', 'modified'],
      ['GetItemsRole', 'not-checked'],
      ['Hook', 'not-checked'],
      ['Items', 'in-sync'],
    ]);
    expect(state.resources[1]).toEqual({ logicalId: 'GetItems', type: 'AWS::Lambda::Function', physicalId: 'shop-GetItems-AbC123', status: 'modified', differences: [{ path: '/MemorySize', expected: 256, actual: 3008, type: 'NOT_EQUAL' }] });
    expect(waits).toEqual([500, 500]);
    expect(calls.map((c) => c.slice(1, 3).join(' '))).toEqual([
      'cloudformation detect-stack-drift',
      'cloudformation describe-stack-drift-detection-status',
      'cloudformation describe-stack-drift-detection-status',
      'cloudformation describe-stack-drift-detection-status',
      'cloudformation list-stack-resources',
      'cloudformation describe-stack-resource-drifts',
    ]);
    expect(calls[1]).toEqual(['aws', 'cloudformation', 'describe-stack-drift-detection-status', '--stack-drift-detection-id', 'b78ac9b0-dec1-11e7-a451-503a3example', '--output', 'json']);
    // Nothing that changes a stack is ever called.
    expect(calls.every((c) => /^(detect-stack-drift|describe-|list-|get-)/.test(c[2]))).toBe(true);
  });

  test('a failed or endless detection is reported as such, with what could still be read', async () => {
    const failed = await readDeployedState('shop', { ...fakeAws({ inProgress: 0, status: { DetectionStatus: 'DETECTION_FAILED', DetectionStatusReason: 'Failed to detect drift on resource [Hook]' } }), sleep: async () => undefined });
    expect(failed.detection).toEqual({ status: 'failed', reason: 'Failed to detect drift on resource [Hook]' });
    expect(failed.resources).toHaveLength(5);
    const endless = await readDeployedState('shop', { ...fakeAws({ inProgress: 99 }), sleep: async () => undefined, maxPolls: 3 });
    expect(endless.detection).toEqual({ status: 'timed-out' });
    expect(detectDrift({ plan: generated().plan(), deployed: endless }).notes.join('\n')).toContain('did not finish in time');
  });

  test('the local template is compared with the deployed one, ignoring what packaging rewrites', () => {
    const local = { Resources: { A: { Type: 'AWS::Serverless::Function', Metadata: { BuildMethod: 'esbuild' }, Properties: { CodeUri: './', MemorySize: 256 } }, B: { Type: 'AWS::SQS::Queue' }, C: { Type: 'AWS::SNS::Topic' } } };
    const deployed = { Resources: { A: { Type: 'AWS::Serverless::Function', Properties: { CodeUri: 's3://bucket/abc', MemorySize: 256 } }, B: { Type: 'AWS::SQS::Queue', Properties: { VisibilityTimeout: 60 } }, D: { Type: 'AWS::S3::Bucket' } } };
    expect(compareTemplates(local, deployed)).toEqual({ onlyLocal: ['C'], onlyDeployed: ['D'], changed: ['B'] });
    expect(compareTemplates(undefined, 'x')).toEqual({ onlyLocal: [], onlyDeployed: [], changed: [] });
  });

  test('the report says which of the three is the odd one out, and which resources were not checked', async () => {
    const project = memoryProject({ 'app.drawio': drawio(page({ shapes: [{ id: 'q', type: 'queue', label: 'Audit' }], edges: [{ from: 'f', to: 'q' }] })) });
    project.generate();
    const deployedTemplate = project.files['template.yaml'];
    // After the deployment: a hand edit that was never deployed, and a new resource added by hand.
    edit(project, 'MemorySize: 256', 'MemorySize: 512');
    project.files['template.yaml'] += '  Extra:\n    Type: AWS::SNS::Topic\n';
    const deployed = await readDeployedState('shop', { ...fakeAws({ deployedTemplate }), sleep: async () => undefined, localTemplate: readYaml(project.files['template.yaml']).value });
    expect(deployed.template).toEqual({ onlyLocal: ['Extra'], onlyDeployed: [], changed: ['GetItems'] });

    const report = drift(project, { deployed });
    expect(report.compared.aws).toBe(true);
    expect(report.stack).toBe('shop');
    expect(report.differences.map((d) => [d.kind, d.id, d.oddOneOut])).toEqual([
      ['code-edited', '/Resources/GetItems/Properties/MemorySize', 'code'],
      ['only-in-code', 'Extra', 'code'],
      ['not-deployed', 'deploy:Extra', undefined],
      ['not-deployed', 'deploy:GetItems', undefined],
      ['aws-modified', 'aws:GetItems', 'aws'],
      ['aws-deleted', 'aws:Audit', 'aws'],
    ]);
    expect(report.differences[4]).toMatchObject({ summary: "The deployed 'GetItems' (AWS::Lambda::Function) was changed outside CloudFormation: /MemorySize.", details: [{ path: '/MemorySize', expected: 256, actual: 3008, note: 'NOT_EQUAL' }] });
    expect(report.differences[4].choices.map((c) => [c.action, c.command])).toEqual([['deploy', 'aws-viz deploy'], ['update-diagram', 'aws-viz generate && aws-viz deploy'], ['accept', 'aws-viz drift --accept aws:GetItems --reason "<why>"']]);
    expect(report.notChecked).toEqual([{ logicalId: 'GetItemsRole', type: 'AWS::IAM::Role' }, { logicalId: 'Hook', type: 'Custom::Hook' }]);
    expect(report.notes).toEqual(["CloudFormation can't detect drift for 2 resources, so they were not checked: GetItemsRole (AWS::IAM::Role), Hook (Custom::Hook)."]);
    const text = formatDriftReport(report);
    expect(text).toContain("Compared: diagram, code and the stack 'shop'.");
    expect(text).toContain('Of the three, AWS is the odd one out (diagram and code agree).');
    expect(text).toContain('Of the three, the code is the odd one out.');
    expect(text).toContain('6 open differences.');
  });

  test('when a hand edit has been deployed, the diagram is the odd one out; code that is only undeployed points at AWS', async () => {
    const project = generated();
    edit(project, 'MemorySize: 256', 'MemorySize: 512');
    const clean = { StackResourceDrifts: [{ LogicalResourceId: 'GetItems', ResourceType: 'AWS::Lambda::Function', PropertyDifferences: [], StackResourceDriftStatus: 'IN_SYNC' }] };
    const same = await readDeployedState('shop', { ...fakeAws({ deployedTemplate: project.files['template.yaml'], drifts: clean }), sleep: async () => undefined, localTemplate: readYaml(project.files['template.yaml']).value });
    expect(drift(project, { deployed: same }).differences.map((d) => [d.kind, d.oddOneOut])).toEqual([['code-edited', 'diagram']]);

    const fresh = generated();
    const older = fresh.files['template.yaml'].replace('MemorySize: 256', 'MemorySize: 128');
    const behind = await readDeployedState('shop', { ...fakeAws({ deployedTemplate: older, drifts: clean }), sleep: async () => undefined, localTemplate: readYaml(fresh.files['template.yaml']).value });
    expect(drift(fresh, { deployed: behind }).differences.map((d) => [d.kind, d.id, d.oddOneOut])).toEqual([['not-deployed', 'deploy:GetItems', 'aws']]);
  });

  test('if the deployed template cannot be fetched, drift detection still reports, and says what is missing', async () => {
    const deployed = await readDeployedState('shop', { ...fakeAws(), sleep: async () => undefined, localTemplate: {} });
    expect(deployed.template).toBeUndefined();
    expect(drift(generated(), { deployed }).notes).toEqual(expect.arrayContaining(["The template of 'shop' could not be compared with the local one."]));
  });
});

describe('the scheduled check', () => {
  test('the workflow runs on a schedule, signs in with OIDC, stores no keys, and fails or opens an issue on drift', () => {
    const parsed = readYaml(DRIFT_WORKFLOW);
    expect(parsed.errors).toEqual([]);
    const w = parsed.value as any;
    expect(w.on.schedule[0].cron).toMatch(/^\d+ \d+ \* \* [\d-]+$/);
    expect(w.permissions).toEqual({ 'id-token': 'write', contents: 'read', issues: 'write' });
    const steps = w.jobs.drift.steps as Array<Record<string, any>>;
    // The same versions as the deployment pipeline, so that one cannot fall behind the other.
    expect(steps.flatMap((s) => (s.uses ? [s.uses] : []))).toEqual([WORKFLOW_ACTIONS.checkout, WORKFLOW_ACTIONS.setupNode, WORKFLOW_ACTIONS.awsCredentials]);
    expect(steps[1].with).toEqual({ 'node-version': 26 });
    const signIn = steps.find((s) => String(s.uses).startsWith('aws-actions/configure-aws-credentials@'))!;
    expect(Object.keys(signIn.with)).toEqual(['role-to-assume', 'aws-region']);
    expect(signIn.with['role-to-assume']).toBe('${{ vars.AWS_VIZ_DRIFT_ROLE }}');
    expect(DRIFT_WORKFLOW).not.toMatch(/aws-access-key-id|aws-secret-access-key|AWS_SECRET_ACCESS_KEY/i);
    const check = steps.find((s) => s.id === 'drift')!;
    expect(check.run).toContain('npx --yes @muazothman/aws-viz drift --stack "$STACK" --json');
    expect(steps.find((s) => s.name === 'Open or update an issue')!.if).toBe("steps.drift.outputs.code == '2'");
    expect(steps[steps.length - 1].run).toContain('exit 1');
    // Values from the repository are passed through the environment, never pasted into the script.
    for (const s of steps) expect(String(s.run ?? '')).not.toContain('${{');
  });
});

describe('the command', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-drift-'));
    const project = generated();
    for (const [file, content] of Object.entries(project.files)) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), content);
    }
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  const invoke = async (flags: CommandContext['flags'], run?: CommandRunner) => {
    let out = '';
    let err = '';
    const ctx: CommandContext = { cwd: dir, args: [], flags, out: (t) => (out += t), err: (t) => (err += t), color: false, confirm: async () => false, interactive: false, env: {} };
    const code = await driftCommands({ ...(run ? { run } : {}), sleep: async () => undefined })[0].run(ctx);
    return { code, out, err };
  };
  const editFile = (from: string, to: string) => {
    const file = path.join(dir, 'template.yaml');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf-8').replace(from, to));
  };

  test('exit code 0 when everything agrees, and it says that the stack was not compared', async () => {
    const r = await invoke({});
    expect(r).toMatchObject({ code: 0, err: '' });
    expect(r.out).toContain('Compared: diagram and code only (no stack given).');
    expect(r.out).toContain('Everything agrees.');
    expect(r.out).toContain('Pass --stack <name>');
  });

  test('exit code 2 on drift; --accept needs a reason, writes the file, and then the exit code is 0', async () => {
    editFile('MemorySize: 256', 'MemorySize: 1024');
    const id = '/Resources/GetItems/Properties/MemorySize';
    const r = await invoke({ json: true });
    expect(r.code).toBe(2);
    expect((JSON.parse(r.out) as DriftReport).differences.map((d) => d.id)).toEqual([id]);

    const noReason = await invoke({ accept: [id] });
    expect(noReason.code).toBe(1);
    expect(noReason.err).toContain('--accept needs --reason');
    expect(fs.existsSync(path.join(dir, DRIFT_ACCEPTED_FILE_NAME))).toBe(false);
    expect((await invoke({ accept: ['Nope'], reason: 'x' })).err).toContain("'Nope' is not one of the differences found");

    const accepted = await invoke({ accept: [id], reason: 'Sized after a load test' });
    expect(accepted.code).toBe(0);
    expect(accepted.out).toContain(`Recorded in ${DRIFT_ACCEPTED_FILE_NAME}`);
    const file = JSON.parse(fs.readFileSync(path.join(dir, DRIFT_ACCEPTED_FILE_NAME), 'utf-8'));
    expect(file).toEqual({ [id]: { reason: 'Sized after a load test', accepted: expect.stringMatching(/^sha256-[0-9a-f]{32}$/) } });
    expect((await invoke({})).code).toBe(0);

    editFile('MemorySize: 1024', 'MemorySize: 2048');
    const again = await invoke({});
    expect(again.code).toBe(2);
    expect(again.out).toContain('accepted before, but it has changed since');
  });

  test('--apply writes the setting onto the shape, after which diagram and code agree', async () => {
    editFile('MemorySize: 256', 'MemorySize: 1024');
    const r = await invoke({ apply: ['/Resources/GetItems/Properties/MemorySize'] });
    expect(r.out).toContain('Set memory=1024 in app.drawio.');
    expect(r.code).toBe(0);
    expect(fs.readFileSync(path.join(dir, 'app.drawio'), 'utf-8')).toContain('memory="1024"');
    expect((await invoke({ apply: ['Nope'] })).code).toBe(1);
  });

  test('--stack adds what AWS reports, through the injected runner', async () => {
    const { run, calls } = fakeAws({ deployedTemplate: fs.readFileSync(path.join(dir, 'template.yaml'), 'utf-8') });
    const r = await invoke({ stack: 'shop', json: true, region: 'eu-west-1' }, run);
    expect(r.code).toBe(2);
    const report = JSON.parse(r.out) as DriftReport;
    expect(report.compared.aws).toBe(true);
    expect(report.differences.map((d) => d.id)).toEqual(['aws:GetItems', 'aws:Audit']);
    expect(report.notChecked.map((x) => x.logicalId)).toEqual(['GetItemsRole', 'Hook']);
    expect(calls[0]).toEqual(['aws', 'cloudformation', 'detect-stack-drift', '--stack-name', 'shop', '--region', 'eu-west-1', '--output', 'json']);

    const denied: CommandRunner = async () => ({ code: 254, stdout: '', stderr: 'An error occurred (AccessDenied) when calling the DetectStackDrift operation: User is not authorized' });
    const failed = await invoke({ stack: 'shop' }, denied);
    expect(failed.code).toBe(1);
    expect(failed.err).toContain('aws cloudformation detect-stack-drift failed');
    expect(failed.err).toContain('--print-policy');
  });

  test('--print-workflow prints the workflow and nothing else', async () => {
    expect(await invoke({ 'print-workflow': true })).toEqual({ code: 0, out: DRIFT_WORKFLOW, err: '' });
  });
});
