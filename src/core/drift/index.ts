import { importTemplate } from '../import/template.js';
import type { ImportResult } from '../import/types.js';
import type { Catalog } from '../kinds/registry.js';
import { allGenerated, LOCK_FILE_NAME } from '../lock.js';
import { isSetList } from '../merge.js';
import type { DiagramEdit, ShapeRef } from '../model.js';
import type { Plan } from '../plan.js';
import { compareStrings, deepEqual, getAt, isPlainObject, pathOf, sha256, stableStringify } from '../util.js';
import { readYaml } from '../yaml/cfn.js';
import type { AcceptedDrift } from './accept.js';

export * from './accept.js';
export { DRIFT_WORKFLOW } from './workflow.js';

// ---------------------------------------------------------------------------------------------
// What is deployed. Filled in by src/node/aws.ts; plain data, so tests can build it by hand.

export interface PropertyDifference {
  /** Path of the property, as CloudFormation reports it: `/Properties/MemorySize`. */
  path: string;
  expected?: unknown;
  actual?: unknown;
  type: 'ADD' | 'REMOVE' | 'NOT_EQUAL';
}

export type DeployedStatus = 'in-sync' | 'modified' | 'deleted' | 'not-checked';

export interface DeployedResource {
  logicalId: string;
  type: string;
  physicalId?: string;
  status: DeployedStatus;
  differences: PropertyDifference[];
}

export interface DeployedState {
  stack: string;
  /** How CloudFormation's own drift detection ended. */
  detection: { status: 'complete' | 'failed' | 'timed-out'; reason?: string };
  resources: DeployedResource[];
  /** The local template compared with the one the stack was deployed from. Absent if it could not be fetched. */
  template?: {
    /** In the local template, not deployed yet. */
    onlyLocal: string[];
    /** Deployed, and no longer in the local template. */
    onlyDeployed: string[];
    /** In both, with different content. */
    changed: string[];
  };
}

// ---------------------------------------------------------------------------------------------
// The report

export type DriftKind =
  /** The diagram has changes that are not in the code yet. */
  | 'diagram-ahead'
  /** A value aws-viz generated was changed by hand. */
  | 'code-edited'
  /** The template has a resource the diagram does not show. */
  | 'only-in-code'
  /** The deployed resource no longer matches what was deployed. */
  | 'aws-modified'
  /** The deployed resource was deleted outside CloudFormation. */
  | 'aws-deleted'
  /** The local template has changes that are not deployed. */
  | 'not-deployed';

export type Party = 'diagram' | 'code' | 'aws';

export interface DriftChoice {
  action: 'generate' | 'update-diagram' | 'restore-code' | 'keep-code' | 'deploy' | 'accept';
  /** What choosing this does, in a sentence. */
  text: string;
  /** The command that does it. */
  command?: string;
  /** For 'update-diagram', when a setting on a shape can express the difference. Apply with `applyDiagramEdits`. */
  edits?: DiagramEdit[];
}

export interface DriftDetail {
  path: string;
  /** What the other side has (the diagram, the last generated value, or the deployed template). */
  expected?: unknown;
  /** What was found. */
  actual?: unknown;
  note?: string;
}

export interface DriftDifference {
  /** Logical ID or JSON pointer. This is the key in the acceptance file. */
  id: string;
  kind: DriftKind;
  logicalId?: string;
  /** Which of the three disagrees with the other two, when that can be told. */
  oddOneOut?: Party;
  summary: string;
  details: DriftDetail[];
  /** Changes whenever the difference does, so an acceptance does not cover a later change. */
  valueHash: string;
  accepted?: { reason: string };
  /** True when this ID was accepted before, with a different value. */
  acceptanceLapsed?: boolean;
  choices: DriftChoice[];
}

export interface DriftReport {
  /** What was compared. Without a stack, only the diagram and the code are. */
  compared: { diagram: true; code: true; aws: boolean };
  stack?: string;
  differences: DriftDifference[];
  /** Deployed resources CloudFormation could not check for drift. They may or may not have drifted. */
  notChecked: Array<{ logicalId: string; type: string }>;
  notes: string[];
  summary: { total: number; open: number; accepted: number; byKind: Partial<Record<DriftKind, number>> };
  /** True when every difference is accepted, or there is none. */
  inSync: boolean;
}

export interface DriftInput {
  /** The result of `plan()` for the project. */
  plan: Plan;
  /** Needed to find resources that are only in the code. */
  catalog?: Catalog;
  /** The template on disk now. Without it, hand edits and resources only in the code can't be found. */
  templateText?: string;
  /** Path of the template, as in the config. */
  templatePath?: string;
  /** The diagram to name in commands. */
  diagram?: string;
  deployed?: DeployedState;
  accepted?: AcceptedDrift;
}

/** Template properties that a shape setting can express, by CloudFormation property name. */
const SETTING_OF_PROPERTY: Record<string, string> = {
  MemorySize: 'memory',
  Timeout: 'timeout',
  Runtime: 'runtime',
  ReservedConcurrentExecutions: 'concurrency',
  Description: 'description',
  VisibilityTimeout: 'visibility',
  MessageRetentionPeriod: 'retention',
};

const hashOf = (kind: string, details: DriftDetail[]): string => `sha256-${sha256(stableStringify([kind, details.map((d) => [d.path, d.expected ?? null, d.actual ?? null])])).slice(0, 32)}`;
const show = (v: unknown): string => (v === undefined ? '(nothing)' : typeof v === 'string' ? v : JSON.stringify(v));

/**
 * Compares the diagram, the code and, when given, the deployed stack. Pure: everything it needs is passed in.
 * Diagram against code is what the planner already worked out; this sorts it into kinds of difference,
 * finds hand edits and resources only in the code, and adds what CloudFormation reported.
 */
export function detectDrift(input: DriftInput): DriftReport {
  const { plan, deployed } = input;
  const templatePath = input.templatePath ?? 'template.yaml';
  const diagram = input.diagram ?? plan.changeSet.summary.diagrams[0] ?? 'the diagram';
  const notes: string[] = [];
  const found: Array<Omit<DriftDifference, 'valueHash' | 'choices'>> = [];

  // ---- 1. Diagram ahead of code: what `generate` would change --------------------------------------
  const pendingResources = new Set<string>();
  for (const r of plan.changeSet.resources) {
    if (r.op === 'relabel') continue; // A new label changes nothing in the code.
    pendingResources.add(r.logicalId);
    const what = { add: 'is in the diagram but not in the code yet', update: 'has changes in the diagram that are not in the code yet', remove: 'was removed from the diagram but is still in the code', replace: 'changed kind in the diagram', relabel: '' }[r.op];
    found.push({
      id: r.logicalId,
      kind: 'diagram-ahead',
      logicalId: r.logicalId,
      summary: `'${r.label}' ${what}.`,
      details: [{ path: `/Resources/${r.logicalId}`, note: r.op }, ...r.details.map((d) => ({ path: d.path, expected: d.after, actual: d.before, ...(d.note ? { note: d.note } : {}) }))],
    });
  }
  const pendingFiles = plan.changeSet.files.filter((f) => f.path !== LOCK_FILE_NAME);
  if (pendingResources.size > 0) {
    // The files follow from the resource changes above; one `generate` writes them all.
    const others = pendingFiles.filter((f) => f.path !== templatePath).map((f) => f.path);
    if (others.length > 0) notes.push(`'aws-viz generate' would also write ${others.join(', ')}.`);
  } else {
    for (const f of pendingFiles) {
      found.push({
        id: f.path,
        kind: 'diagram-ahead',
        summary: `${f.path} is out of date: 'aws-viz generate' would ${f.op} it.`,
        details: [{ path: f.path, expected: f.after === undefined ? undefined : `sha256-${sha256(f.after)}`, actual: f.before === undefined ? undefined : `sha256-${sha256(f.before)}`, note: f.op }],
      });
    }
  }

  // ---- 2. Code edited by hand -------------------------------------------------------------------
  const conflictPaths = new Set<string>();
  for (const c of plan.changeSet.conflicts) {
    conflictPaths.add(c.path);
    const path = pathOf(c.path);
    found.push({
      id: c.path,
      kind: 'code-edited',
      ...(path[0] === 'Resources' && path[1] ? { logicalId: path[1] } : {}),
      summary: `${c.path} was changed by hand to ${show(c.current)}, and the diagram now wants ${show(c.desired)}.`,
      details: [{ path: c.path, expected: c.desired, actual: c.current, note: `last generated: ${show(c.base)}` }],
    });
  }
  // The template as it will be once pending changes are written: what is still different then is a hand edit.
  const finalText = plan.writes[templatePath] ?? input.templateText;
  const read = finalText !== undefined ? readYaml(finalText) : undefined;
  const template = read && read.errors.length === 0 && isPlainObject(read.value) ? read.value : undefined;
  if (finalText === undefined) notes.push(`${templatePath} was not given, so hand edits and resources that are only in the code were not looked for.`);
  else if (!template) notes.push(`${templatePath} could not be read, so hand edits and resources that are only in the code were not looked for.`);
  if (template) {
    const generated = allGenerated(plan.lock);
    for (const pointer of Object.keys(generated).sort()) {
      if ([...conflictPaths].some((c) => pointer === c || pointer.startsWith(`${c}/`))) continue;
      const path = pathOf(pointer);
      const wanted = generated[pointer];
      const current = getAt(template, path);
      let details: DriftDetail[] = [];
      if (isSetList(path) && Array.isArray(wanted)) {
        // Lists such as Policies are shared: your own items are fine, a missing generated item is an edit.
        const list = Array.isArray(current) ? current : [];
        details = wanted.filter((x) => !list.some((y) => deepEqual(x, y))).map((x) => ({ path: pointer, expected: x, note: 'generated item is missing' }));
      } else if (path[path.length - 1] === 'Tags' && Array.isArray(wanted) && Array.isArray(current)) {
        details = wanted.filter((x) => !current.some((y) => deepEqual(x, y))).map((x) => ({ path: pointer, expected: x, note: 'generated tag is missing or different' }));
      } else if (!deepEqual(current, wanted)) {
        details = [{ path: pointer, expected: wanted, actual: current }];
      }
      if (details.length === 0) continue;
      found.push({
        id: pointer,
        kind: 'code-edited',
        ...(path[0] === 'Resources' && path[1] ? { logicalId: path[1] } : {}),
        summary: current === undefined ? `${pointer} was removed by hand; aws-viz generated ${show(wanted)}.` : `${pointer} was changed by hand: it is ${show(current)}, and aws-viz generated ${show(wanted)}.`,
        details,
      });
    }
  }

  // ---- 3. Resources that are only in the code ----------------------------------------------------
  let imported: ImportResult | undefined;
  if (template && input.catalog) {
    const wantedResources = isPlainObject(plan.template['Resources']) ? plan.template['Resources'] : {};
    const inCode = isPlainObject(template['Resources']) ? Object.keys(template['Resources']) : [];
    const unknown = inCode.filter((id) => !(id in wantedResources)).sort();
    if (unknown.length > 0) {
      imported = importTemplate(template, { catalog: input.catalog, file: templatePath });
      for (const id of unknown) {
        const type = String(getAt(template, ['Resources', id, 'Type']));
        const shape = imported.resources.find((r) => r.logicalId === id);
        const owner = imported.resources.find((r) => r.folded.includes(id));
        const arrow = imported.connections.find((c) => c.folded.includes(id));
        const drawnAs = shape
          ? shape.managed
            ? `a ${input.catalog.kind(shape.kind)?.title ?? shape.kind}`
            : 'a plain box that aws-viz does not manage'
          : owner
          ? `part of '${owner.label}'`
          : arrow
          ? `the arrow '${arrow.from}' → '${arrow.to}'`
          : 'a plain box';
        found.push({
          id,
          kind: 'only-in-code',
          logicalId: id,
          summary: `'${id}' (${type}) is in ${templatePath} but not in the diagram. Importing it would draw ${drawnAs}.`,
          details: [{ path: `/Resources/${id}`, actual: getAt(template, ['Resources', id]) }],
        });
      }
    }
  } else if (template && !input.catalog) {
    notes.push('No catalog was given, so resources that are only in the code were not looked for.');
  }

  // ---- 4. Code against AWS ----------------------------------------------------------------------
  const notChecked: DriftReport['notChecked'] = [];
  const undeployed = new Set<string>();
  if (deployed) {
    if (deployed.detection.status !== 'complete') {
      notes.push(`CloudFormation drift detection for '${deployed.stack}' ${deployed.detection.status === 'failed' ? 'failed' : 'did not finish in time'}${deployed.detection.reason ? ` (${deployed.detection.reason})` : ''}. Results may be incomplete.`);
    }
    for (const r of [...deployed.resources].sort((a, b) => compareStrings(a.logicalId, b.logicalId))) {
      if (r.status === 'not-checked') notChecked.push({ logicalId: r.logicalId, type: r.type });
      if (r.status === 'modified') {
        found.push({
          id: `aws:${r.logicalId}`,
          kind: 'aws-modified',
          logicalId: r.logicalId,
          summary: `The deployed '${r.logicalId}' (${r.type}) was changed outside CloudFormation: ${r.differences.map((d) => d.path).join(', ') || 'properties differ'}.`,
          details: r.differences.map((d) => ({ path: d.path, expected: d.expected, actual: d.actual, note: d.type })),
        });
      }
      if (r.status === 'deleted') {
        found.push({ id: `aws:${r.logicalId}`, kind: 'aws-deleted', logicalId: r.logicalId, summary: `The deployed '${r.logicalId}' (${r.type}) was deleted outside CloudFormation.`, details: [{ path: `/Resources/${r.logicalId}`, note: 'DELETED' }] });
      }
    }
    if (deployed.template) {
      const t = deployed.template;
      const entries: Array<[string[], string, string]> = [
        [t.onlyLocal, 'is in the local template but has not been deployed', 'not deployed'],
        [t.onlyDeployed, 'is deployed but no longer in the local template', 'removed locally'],
        [t.changed, 'differs between the local template and the deployed one', 'changed locally'],
      ];
      for (const [ids, what, note] of entries) {
        for (const id of [...ids].sort()) {
          undeployed.add(id);
          found.push({ id: `deploy:${id}`, kind: 'not-deployed', logicalId: id, summary: `'${id}' ${what}.`, details: [{ path: `/Resources/${id}`, note }] });
        }
      }
    } else {
      notes.push(`The template of '${deployed.stack}' could not be compared with the local one.`);
    }
    if (notChecked.length > 0) {
      notes.push(`CloudFormation can't detect drift for ${notChecked.length} resource${notChecked.length === 1 ? '' : 's'}, so ${notChecked.length === 1 ? 'it was' : 'they were'} not checked: ${notChecked.map((r) => `${r.logicalId} (${r.type})`).join(', ')}.`);
    }
  } else {
    notes.push('No stack was given, so only the diagram and the code were compared. Pass --stack <name> to include what is deployed.');
  }

  // ---- 5. Odd one out, choices, acceptance -------------------------------------------------------
  const edited = new Set(found.filter((d) => d.kind === 'code-edited' || d.kind === 'only-in-code' || d.kind === 'diagram-ahead').map((d) => d.logicalId));
  const accepted = input.accepted ?? {};
  const shapeOf = (logicalId: string | undefined): ShapeRef | undefined => plan.model.resources.find((r) => r.logicalId === logicalId)?.shapes[0];
  const differences: DriftDifference[] = found.map((d) => {
    const valueHash = hashOf(d.kind, d.details);
    const out: DriftDifference = { ...d, valueHash, choices: [] };
    // Which of the three is alone can only be said when all three were looked at.
    if (deployed?.template && d.logicalId !== undefined) {
      const deployedSame = !undeployed.has(d.logicalId);
      if (d.kind === 'diagram-ahead') {
        if (deployedSame) out.oddOneOut = 'diagram';
      } else if (d.kind === 'code-edited' || d.kind === 'only-in-code') out.oddOneOut = deployedSame ? 'diagram' : 'code';
      else if (d.kind === 'not-deployed') {
        if (!edited.has(d.logicalId)) out.oddOneOut = 'aws';
      }
    }
    if (d.kind === 'aws-modified' || d.kind === 'aws-deleted') out.oddOneOut = 'aws';

    const accept: DriftChoice = { action: 'accept', text: `Accept it, with a reason. It is reported as accepted until it changes again.`, command: `aws-viz drift --accept ${d.id} --reason "<why>"` };
    switch (d.kind) {
      case 'diagram-ahead':
        out.choices.push({ action: 'generate', text: 'Update the code from the diagram.', command: 'aws-viz generate' }, accept);
        break;
      case 'code-edited': {
        const path = pathOf(d.id);
        const setting = path.length === 4 && path[2] === 'Properties' ? SETTING_OF_PROPERTY[path[3]] : undefined;
        const shape = shapeOf(d.logicalId);
        const actual = d.details[0]?.actual;
        const conflict = conflictPaths.has(d.id);
        if (setting && shape && (typeof actual === 'string' || typeof actual === 'number')) {
          out.choices.push({ action: 'update-diagram', text: `Set ${setting}=${String(actual)} on the shape, so the diagram says the same as the code.`, edits: [{ op: 'setProperty', shape, key: setting, value: String(actual) }] });
        }
        if (conflict) {
          out.choices.push(
            { action: 'restore-code', text: "Take the diagram's value.", command: `aws-viz generate --accept-diagram ${d.id}` },
            { action: 'keep-code', text: 'Keep your edit; aws-viz stops trying to change this value. It stays listed as a hand edit until you accept it.', command: `aws-viz generate --keep-mine ${d.id}` },
          );
        } else {
          // aws-viz never overwrites a hand edit it has no reason to touch, so there is no command for this.
          out.choices.push({ action: 'restore-code', text: `Change it back to ${show(d.details[0]?.expected)} in ${templatePath} by hand.` });
        }
        out.choices.push(accept);
        break;
      }
      case 'only-in-code':
        out.choices.push(
          { action: 'update-diagram', text: `Add it to the diagram. Existing shapes stay where they are.`, command: `aws-viz import --update ${diagram}` },
          { action: 'restore-code', text: 'Remove it from the template, if it is a leftover.', command: `aws-viz generate --prune ${d.id}` },
          accept,
        );
        break;
      case 'aws-modified':
      case 'aws-deleted':
        out.choices.push({ action: 'deploy', text: 'Put AWS back in line with the code through a normal deployment.', command: 'aws-viz deploy' }, { action: 'update-diagram', text: 'If the change in AWS is the one you want, make it in the diagram and deploy that.', command: 'aws-viz generate && aws-viz deploy' }, accept);
        break;
      case 'not-deployed':
        out.choices.push({ action: 'deploy', text: 'Deploy the local template.', command: 'aws-viz deploy' }, accept);
        break;
    }

    const entry = accepted[d.id];
    if (entry) {
      if (entry.accepted === valueHash) out.accepted = { reason: entry.reason };
      else out.acceptanceLapsed = true;
    }
    return out;
  });
  const order: Record<DriftKind, number> = { 'diagram-ahead': 0, 'code-edited': 1, 'only-in-code': 2, 'not-deployed': 3, 'aws-modified': 4, 'aws-deleted': 5 };
  differences.sort((a, b) => order[a.kind] - order[b.kind] || compareStrings(a.id, b.id));

  const byKind: Partial<Record<DriftKind, number>> = {};
  for (const d of differences) byKind[d.kind] = (byKind[d.kind] ?? 0) + 1;
  const acceptedCount = differences.filter((d) => d.accepted).length;
  const report: DriftReport = {
    compared: { diagram: true, code: true, aws: deployed !== undefined },
    differences,
    notChecked,
    notes,
    summary: { total: differences.length, open: differences.length - acceptedCount, accepted: acceptedCount, byKind },
    inSync: differences.length === acceptedCount,
  };
  if (deployed) report.stack = deployed.stack;
  return report;
}

const TITLES: Record<DriftKind, string> = {
  'diagram-ahead': 'Diagram ahead of code',
  'code-edited': 'Code edited by hand',
  'only-in-code': 'Only in code',
  'not-deployed': 'Code not deployed',
  'aws-modified': 'Changed in AWS',
  'aws-deleted': 'Deleted in AWS',
};
const ODD: Record<Party, string> = { diagram: 'the diagram is the odd one out (code and AWS agree)', code: 'the code is the odd one out', aws: 'AWS is the odd one out (diagram and code agree)' };

/** The report as text, with the choices for each difference. */
export function formatDriftReport(report: DriftReport): string {
  const lines: string[] = [];
  lines.push(report.compared.aws ? `Compared: diagram, code and the stack '${report.stack}'.` : 'Compared: diagram and code only (no stack given).');
  if (report.differences.length === 0) lines.push('', '  Everything agrees.');
  let lastKind: DriftKind | undefined;
  for (const d of report.differences) {
    if (d.kind !== lastKind) lines.push('', `${TITLES[d.kind]}`);
    lastKind = d.kind;
    lines.push(`  ${d.accepted ? '=' : '~'} ${d.id}${d.accepted ? `  (accepted: ${d.accepted.reason})` : ''}`);
    lines.push(`      ${d.summary}`);
    if (d.oddOneOut) lines.push(`      Of the three, ${ODD[d.oddOneOut]}.`);
    if (d.acceptanceLapsed) lines.push('      This was accepted before, but it has changed since, so it is open again.');
    if (d.accepted) continue;
    for (const detail of d.details.slice(0, 6)) {
      if (detail.expected === undefined && detail.actual === undefined) continue;
      lines.push(`        ${detail.path}: ${show(detail.actual)} (expected ${show(detail.expected)})`);
    }
    if (d.details.length > 6) lines.push(`        … and ${d.details.length - 6} more`);
    d.choices.forEach((c, i) => lines.push(`      ${i + 1}. ${c.text}${c.command ? `\n           ${c.command}` : c.edits ? `\n           aws-viz drift --apply ${d.id}` : ''}`));
  }
  if (report.notes.length > 0) {
    lines.push('', 'Notes');
    for (const n of report.notes) lines.push(`  ${n}`);
  }
  const s = report.summary;
  lines.push('', s.total === 0 ? 'No drift.' : `${s.open} open difference${s.open === 1 ? '' : 's'}${s.accepted > 0 ? `, ${s.accepted} accepted` : ''}.`);
  return lines.join('\n') + '\n';
}
