/**
 * Checks what CloudFormation would do to a deployed stack when its template changes from the SAM
 * output (after the SAM transform) to the template CDK synthesises.
 *
 * CloudFormation knows a resource by its logical ID. A logical ID that disappears is a deleted
 * resource; one whose type changes, or whose create-only properties change, is deleted and created
 * again. For a table, a bucket or a queue that means losing what it holds, so the switch must stop.
 *
 * Pure: two templates in, a report out.
 */

import { createOnlyChanges, STATEFUL_TYPES } from '../../data-loss.js';
import { isPlainObject } from '../../util.js';

/** Deleting one of these deletes everything in it, and the template that names it does not say what that is. */
const NESTED_STACK = 'AWS::CloudFormation::Stack';

type Json = Record<string, unknown>;

export interface SwitchResource {
  logicalId: string;
  /** The CloudFormation type in the SAM template (for `added`: in the CDK template). */
  type: string;
  stateful: boolean;
  /** Why it is listed: 'removed', 'type-changed', or the create-only property that differs. */
  reason: string;
  /** For 'type-changed': the type in the CDK template. */
  newType?: string;
}

export interface SwitchReport {
  /** Resources CloudFormation would delete, or delete and create again. */
  replaced: SwitchResource[];
  /** Resources that only the CDK template has. Created on the switch; nothing is lost. */
  added: SwitchResource[];
  /** Logical IDs present in both with the same type and the same create-only properties. */
  kept: string[];
  /** Things that are not replacements but deserve a look before deploying. */
  risks: string[];
  /** True when a resource that holds data would be deleted or replaced. The switch must not go on. */
  blocked: boolean;
  /** What to tell the user. */
  message: string;
}

/** Resources CDK adds for its own bookkeeping. */
const IGNORED_TYPES = new Set(['AWS::CDK::Metadata']);

function resourcesOf(template: unknown): Record<string, Json> {
  const out: Record<string, Json> = {};
  if (!isPlainObject(template) || !isPlainObject(template['Resources'])) return out;
  for (const [id, r] of Object.entries(template['Resources'])) {
    if (isPlainObject(r) && typeof r['Type'] === 'string' && !IGNORED_TYPES.has(r['Type'])) out[id] = r;
  }
  return out;
}

export interface SwitchOptions {
  /** More CloudFormation types whose replacement must stop the switch. */
  statefulTypes?: string[];
}

/**
 * Compares the SAM template after the SAM transform with the template CDK synthesises for the same
 * diagram, and says what CloudFormation would delete or replace if the second were deployed over the first.
 */
export function checkSwitch(samTemplateTransformed: unknown, cdkTemplate: unknown, options: SwitchOptions = {}): SwitchReport {
  const blocking = new Set([...STATEFUL_TYPES, NESTED_STACK, ...(options.statefulTypes ?? [])]);
  const before = resourcesOf(samTemplateTransformed);
  const after = resourcesOf(cdkTemplate);
  const report: SwitchReport = { replaced: [], added: [], kept: [], risks: [], blocked: false, message: '' };

  for (const id of Object.keys(before).sort()) {
    const old = before[id];
    const type = String(old['Type']);
    const stateful = blocking.has(type);
    const now = after[id];
    if (!now) {
      report.replaced.push({ logicalId: id, type, stateful, reason: 'removed' });
      continue;
    }
    if (now['Type'] !== type) {
      report.replaced.push({ logicalId: id, type, stateful, reason: 'type-changed', newType: String(now['Type']) });
      continue;
    }
    const oldProps = isPlainObject(old['Properties']) ? old['Properties'] : {};
    const newProps = isPlainObject(now['Properties']) ? now['Properties'] : {};
    const differing = createOnlyChanges(type, oldProps, newProps);
    if (differing.length > 0) {
      report.replaced.push({ logicalId: id, type, stateful, reason: `${differing.join(', ')} can't be changed in place` });
      if (type === 'AWS::ApiGatewayV2::Api') {
        report.risks.push(`${id} is created again, so the address of the API changes. Clients that call it must be given the new address, unless it is behind a custom domain.`);
      }
      continue;
    }
    report.kept.push(id);
    if (type === NESTED_STACK) report.risks.push(`${id} is a nested stack in both templates. What is in it is not compared.`);
    if (stateful && old['DeletionPolicy'] === 'Retain' && now['DeletionPolicy'] !== 'Retain') {
      report.risks.push(`${id} (${type}) is kept on deletion in the SAM template but not in the CDK template.`);
    }
    if (type === 'AWS::ApiGatewayV2::Api' && oldProps['Body'] !== undefined && newProps['Body'] === undefined) {
      report.risks.push(
        `${id} gets its routes from an OpenAPI document in the SAM template and from separate route resources in the CDK template. ` +
          'API Gateway may refuse to create a route that already exists; if the deployment fails, CloudFormation rolls back and nothing is lost. Deploy to a test stage first.',
      );
    }
  }
  for (const id of Object.keys(after).sort()) {
    if (before[id]) continue;
    const type = String(after[id]['Type']);
    report.added.push({ logicalId: id, type, stateful: blocking.has(type), reason: 'added' });
  }

  const stateful = report.replaced.filter((r) => r.stateful);
  report.blocked = stateful.length > 0;
  if (report.blocked) {
    report.message =
      `Switching to CDK would replace ${stateful.length === 1 ? 'a resource that holds data' : `${stateful.length} resources that hold data`}: ` +
      stateful.map((r) => `${r.logicalId} (${r.type}; ${r.reason === 'type-changed' ? `becomes ${r.newType}` : r.reason})`).join(', ') +
      '. CloudFormation would delete them, and their contents with them unless they are retained, in which case the stack would lose track of them. Nothing was changed.';
    const nested = stateful.filter((r) => r.type === NESTED_STACK).map((r) => r.logicalId);
    if (nested.length > 0) {
      report.message +=
        ` ${nested.join(', ')} ${nested.length === 1 ? 'is a nested stack' : 'are nested stacks'}. The CDK app has one stack, so everything in ${nested.length === 1 ? 'it' : 'them'} is created again, empty, ` +
        `and the old resources are deleted. What a nested stack holds can't be seen in this template, so it counts as holding data.`;
    }
  } else if (report.replaced.length > 0) {
    report.message =
      `Switching to CDK keeps every resource that holds data. ${report.replaced.length === 1 ? 'One resource that holds none is' : `${report.replaced.length} resources that hold none are`} deleted or created again: ` +
      report.replaced.map((r) => `${r.logicalId} (${r.reason})`).join(', ') +
      '.';
  } else {
    report.message = 'Switching to CDK replaces nothing: every resource keeps its logical ID and type.';
  }
  return report;
}
