import type { Diagnostics } from './diagnostics.js';
import { BUCKET } from './kinds/aws/helpers.js';
import type { AppModel } from './model.js';
import { getAt } from './util.js';

const PSEUDO_PARAMETERS = ['AWS::AccountId', 'AWS::NotificationARNs', 'AWS::Partition', 'AWS::Region', 'AWS::StackId', 'AWS::StackName', 'AWS::URLSuffix'];

/**
 * A prefix on an arrow of a bucket is plain text. aws-viz used to put it into a `Fn::Sub`, so `${EnvironmentName}/` was
 * the value of the parameter in a permission. What still looks as if that was meant is reported, because the function
 * would otherwise lose its access without a word. `templates` are the wanted ones and those on disk, with your parameters.
 */
export function reportLiteralPrefixes(model: AppModel, templates: unknown[], diagnostics: Diagnostics): void {
  const byId = new Map(model.resources.map((r) => [r.id, r]));
  const kindOfName = (name: string): string | undefined => {
    if (PSEUDO_PARAMETERS.includes(name)) return 'the pseudo parameter';
    if (templates.some((t) => getAt(t, ['Parameters', name]) !== undefined)) return 'the parameter';
    return templates.some((t) => getAt(t, ['Resources', name]) !== undefined) ? 'the resource' : undefined;
  };
  for (const c of model.connections) {
    const prefix = c.options['prefix'];
    const [from, to] = [byId.get(c.from), byId.get(c.to)];
    if (typeof prefix !== 'string' || !from || !to || (from.kind !== BUCKET && to.kind !== BUCKET)) continue;
    // `${!Name}` says that the characters are meant.
    const names = [...new Set([...prefix.matchAll(/\$\{([A-Za-z0-9:]+)(?:\.[A-Za-z0-9.]+)?\}/g)].map((m) => m[1]))].filter((n) => kindOfName(n) !== undefined);
    if (names.length === 0) continue;
    const meant = names.map((n) => `${kindOfName(n)} ${n}`).join(' and ');
    diagnostics.add(
      {
        code: 'AVZ365',
        message:
          `prefix=${prefix} on the arrow '${from.label}' → '${to.label}' is plain text: it stands for keys that start with exactly these characters, not with the value of ${meant}.` +
          // A notification never had the value; a permission did.
          (from.kind === BUCKET ? ' With the value in mind, nothing would arrive.' : ' Earlier versions of aws-viz put the value into the permission, so what is deployed may have access that this takes away.'),
        hint: `Write the text the keys start with, or leave the prefix out${from.kind === BUCKET ? ' and check the key in the code' : ' to allow the whole bucket'}. If the characters themselves are meant, set aws-viz.ignore to 'AVZ365: <reason>' on one of the shapes.`,
        shapes: c.shapes,
      },
      { ...from.ignored, ...to.ignored },
    );
  }
}
