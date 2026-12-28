import { BUCKET, FUNCTION, TABLE, runtimeOf } from '../../kinds/aws/helpers.js';
import type { Resource } from '../../model.js';
import { isPlainObject } from '../../util.js';
import { accept, BuiltInRule, isExternal, quoteSome, ReviewContext, setPropertyFix } from '../context.js';

/** True when a log group with a retention period belongs to the function. */
function hasLogRetention(ctx: ReviewContext, fn: Resource): boolean {
  const groups = ctx.templateIds.filter((id) => {
    const res = ctx.templateResource(id)!;
    return res['Type'] === 'AWS::Logs::LogGroup' && ctx.templateValue(id, ['Properties', 'RetentionInDays']) !== undefined;
  });
  if (groups.length === 0) return false;
  const refers = (value: unknown, id: string) => {
    const text = JSON.stringify(value ?? null);
    return text.includes(`"${id}"`) || text.includes(`\${${id}}`) || text.includes(`\${${id}.`);
  };
  const logging = ctx.templateValue(fn.logicalId, ['Properties', 'LoggingConfig']) ?? ctx.templateRoot(['Globals', 'Function', 'LoggingConfig']);
  return groups.some((id) => {
    const name = ctx.templateValue(id, ['Properties', 'LogGroupName']);
    // `/aws/lambda/${Fn}` names the group of one function; LoggingConfig points a function at a group.
    return refers(name, fn.logicalId) || (typeof name === 'string' && name.endsWith(`/${fn.logicalId}`)) || refers(logging, id);
  });
}

export const costRules: BuiltInRule[] = [
  {
    code: 'AVZ531',
    severity: 'info',
    area: 'cost',
    status: 'implemented',
    title: 'Logs are kept forever',
    explain: 'Lambda creates a log group that never expires unless the template has an AWS::Logs::LogGroup with RetentionInDays for the function. Stored logs are billed every month. One finding lists every function; a function with aws-viz.ignore for this rule is left out.',
    check(ctx) {
      if (!ctx.hasTemplate) return;
      const functions = ctx.model.resources.filter((r) => r.kind === FUNCTION && !isExternal(r) && !('AVZ531' in r.ignored) && !hasLogRetention(ctx, r));
      if (functions.length === 0) return;
      const names = functions.map((r) => r.label);
      const example = functions[0].logicalId;
      ctx.diag(
        'AVZ531',
        functions.length === 1 ? `The logs of '${names[0]}' are kept forever.` : `The logs of ${functions.length} functions are kept forever: ${quoteSome(names, 5)}.`,
        functions,
        `Add an AWS::Logs::LogGroup with LogGroupName: !Sub /aws/lambda/\${${example}} and RetentionInDays to the template for each function (aws-viz keeps your edit), or ${accept('AVZ531', 'each function')}.`,
      );
    },
  },
  {
    code: 'AVZ532',
    severity: 'info',
    area: 'cost',
    status: 'implemented',
    title: 'Function could use arm64',
    explain: 'Node.js and Python functions run unchanged on arm64 (Graviton), which costs about a fifth less per millisecond. Functions with native dependencies built for x86 need a rebuild first.',
    check(ctx) {
      if (ctx.templateRoot(['Globals', 'Function', 'Architectures']) !== undefined) return;
      for (const r of ctx.model.resources) {
        if (r.kind !== FUNCTION || isExternal(r) || r.settings['architecture'] !== undefined) continue;
        if (ctx.templateValue(r.logicalId, ['Properties', 'Architectures']) !== undefined) continue;
        const runtime = runtimeOf(r, ctx);
        if (!runtime.startsWith('nodejs') && !runtime.startsWith('python')) continue;
        ctx.diag('AVZ532', `'${r.label}' (${runtime}) runs on x86_64 by default and could use arm64.`, [r], `Set the property architecture=arm64 on the function, or for every function in defaults of aws-viz.config.json; or ${accept('AVZ532')}.`, setPropertyFix(`Run '${r.label}' on arm64`, r, 'architecture', 'arm64'));
      }
    },
  },
  {
    code: 'AVZ533',
    severity: 'info',
    area: 'cost',
    status: 'not-applicable-yet',
    title: 'NAT gateway is used where endpoints would do',
    explain: 'A NAT gateway is billed by the hour and by the gigabyte. aws-viz creates endpoints by default, and a NAT gateway only for a VPC box with nat=true. Whether endpoints would do for such a box is not checked yet: this rule does not report anything.',
    check() {
      // Needs to know what the functions in a VPC box with nat=true reach.
    },
  },
  {
    code: 'AVZ534',
    severity: 'warning',
    area: 'cost',
    status: 'implemented',
    title: 'Bucket has versioning but no lifecycle rule',
    explain: 'With versioning, every overwrite and delete keeps the old version, and nothing removes old versions unless a lifecycle rule does. The bucket only grows.',
    check(ctx) {
      for (const r of ctx.model.resources) {
        if (r.kind !== BUCKET || isExternal(r)) continue;
        const versioned = r.settings['versioning'] === true || ctx.templateValue(r.logicalId, ['Properties', 'VersioningConfiguration', 'Status']) === 'Enabled';
        if (!versioned || typeof r.settings['expireAfter'] === 'number') continue;
        const lifecycle = ctx.templateValue(r.logicalId, ['Properties', 'LifecycleConfiguration']);
        if (isPlainObject(lifecycle)) continue;
        ctx.diag('AVZ534', `Bucket '${r.label}' keeps every version of every object forever.`, [r], `Set expireAfter on the bucket (for example expireAfter=90d), or add a LifecycleConfiguration with NoncurrentVersionExpiration to ${r.logicalId} in the template; or ${accept('AVZ534')}.`);
      }
    },
  },
  {
    code: 'AVZ535',
    severity: 'warning',
    area: 'cost',
    status: 'implemented',
    title: 'Provisioned capacity without scaling',
    explain: 'A table with billing=provisioned pays for its capacity all day and rejects requests above it. Without an auto-scaling target in the template, the capacity never follows the load.',
    check(ctx) {
      for (const r of ctx.model.resources) {
        if (r.kind !== TABLE || isExternal(r) || r.settings['billing'] !== 'provisioned') continue;
        const scaled = ctx.templateIds.some((id) => {
          const res = ctx.templateResource(id)!;
          if (res['Type'] !== 'AWS::ApplicationAutoScaling::ScalableTarget') return false;
          const text = JSON.stringify(res['Properties'] ?? null);
          return text.includes(`"${r.logicalId}"`) || text.includes(`\${${r.logicalId}}`) || text.includes(`table/${r.logicalId}`);
        });
        if (scaled) continue;
        ctx.diag(
          'AVZ535',
          `Table '${r.label}' has fixed provisioned capacity (${String(r.settings['readCapacity'] ?? 5)} read, ${String(r.settings['writeCapacity'] ?? 5)} write) and nothing scales it.`,
          [r],
          `Set billing=on-demand on the table, or add an AWS::ApplicationAutoScaling::ScalableTarget for it to the template; or ${accept('AVZ535')}.`,
          setPropertyFix(`Bill '${r.label}' on demand`, r, 'billing', 'on-demand'),
        );
      }
    },
  },
];
