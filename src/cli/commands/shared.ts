import type { Plan } from '../../core/plan.js';
import { CommandContext, EXIT } from '../command.js';

export function exitCodeFor(p: Plan): number {
  if (p.changeSet.diagnostics.some((d) => d.severity === 'error' && d.code !== 'AVZ402')) return EXIT.problems;
  if (p.changeSet.conflicts.length > 0) return EXIT.conflicts;
  return EXIT.ok;
}

/** What to say when a project that names plugins looks out of date because they are off. */
export function pluginsHint(ctx: CommandContext, p: Plan): string {
  if (ctx.flags['plugins'] || !p.changeSet.diagnostics.some((d) => d.code === 'AVZ412')) return '';
  return 'The config names plugins, and they were not loaded. If the files are generated with --plugins, pass --plugins here too.\n';
}
