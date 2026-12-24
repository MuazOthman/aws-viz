import { spawnSync } from 'child_process';
import { costMarkdown, CostEstimate, DEFAULT_COST_REGION, estimateCost, formatCost, formatMoney, loadPrices } from '../../core/cost';
import { defaultCatalog } from '../../core/kinds';
import { planProject } from '../../node/project';
import { Command, EXIT } from '../command';

const EMPTY_DIAGRAM = '<mxfile><diagram id="empty" name="Page-1"><mxGraphModel><root/></mxGraphModel></diagram></mxfile>';

function git(cwd: string, args: string[]): { ok: boolean; out: string } {
  const r = spawnSync('git', args, { cwd, encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024 });
  return { ok: r.status === 0, out: r.status === 0 ? r.stdout : r.stderr };
}

const cost: Command = {
  name: 'cost',
  summary: 'Estimate what the application costs a month',
  usage: 'aws-viz cost [diagram...] [--region <name>] [--compare <git-ref>] [--markdown] [--json]',
  flags: {
    region: { type: 'string', value: 'name', doc: `AWS region whose prices to use. Defaults to AWS_REGION, then ${DEFAULT_COST_REGION}.` },
    compare: { type: 'string', value: 'git-ref', doc: 'Also show how the cost changed since this commit, branch or tag.' },
    markdown: { type: 'boolean', doc: 'Print a Markdown table, for a pull request comment.' },
    json: { type: 'boolean', doc: 'Print machine-readable JSON.' },
    plugins: { type: 'boolean', doc: 'Load the plugins named in the config. Plugins run code.' },
  },
  help:
    'Usage is read from properties on shapes, such as cost.requests=2M/month and cost.duration=120ms, and follows the arrows.\n' +
    'A resource with no usage is shown as a range from low to high usage. Prices ship with aws-viz, so this works offline.\n' +
    'Data transfer, the free tier, discounts, taxes and logs are never included.',
  run(ctx) {
    const prices = loadPrices();
    const fromEnv = ctx.env['AWS_REGION'] || ctx.env['AWS_DEFAULT_REGION'];
    const region = typeof ctx.flags['region'] === 'string' ? ctx.flags['region'] : fromEnv && prices.regions[fromEnv] ? fromEnv : DEFAULT_COST_REGION;
    if (typeof ctx.flags['region'] !== 'string' && fromEnv && fromEnv !== region) {
      ctx.err(`aws-viz has no prices for AWS_REGION=${fromEnv}, so ${region} prices are used. Pass --region to choose.\n`);
    }
    if (!Object.prototype.hasOwnProperty.call(prices.regions, region)) {
      ctx.err(`aws-viz has no prices for the region '${region}'. Regions with prices: ${Object.keys(prices.regions).sort().join(', ')}.\n`);
      return EXIT.problems;
    }
    const usePlugins = ctx.flags['plugins'] === true;
    const pluginOption = usePlugins ? { plugins: true } : {};
    const after = planProject({ root: ctx.cwd, ...(ctx.args.length > 0 ? { diagrams: ctx.args } : {}), ...pluginOption });
    // The catalog is only used to name kinds that have no price model.
    const catalog = defaultCatalog();
    const estimate = estimateCost(after.model, { region, catalog, prices });

    let before: CostEstimate | undefined;
    const ref = ctx.flags['compare'];
    if (typeof ref === 'string') {
      const prefix = git(ctx.cwd, ['rev-parse', '--show-prefix']);
      if (!prefix.ok) {
        ctx.err('This folder is not in a Git repository, so there is nothing to compare with.\n');
        return EXIT.problems;
      }
      // A ref that starts with a dash would be read by git as an option.
      if (ref.startsWith('-') || !git(ctx.cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).ok) {
        ctx.err(`'${ref}' is not a commit, branch or tag in this repository.\n`);
        return EXIT.problems;
      }
      const diagramText: Record<string, string> = {};
      for (const file of after.changeSet.summary.diagrams) {
        const shown = git(ctx.cwd, ['show', `${ref}:${prefix.out.trim()}${file}`]);
        // A diagram that did not exist at that commit is compared with an empty one.
        diagramText[file] = shown.ok ? shown.out : EMPTY_DIAGRAM;
      }
      const earlier = planProject({ root: ctx.cwd, diagrams: after.changeSet.summary.diagrams, diagramText, ...pluginOption });
      before = estimateCost(earlier.model, { region, catalog, prices });
    }

    if (ctx.flags['json']) {
      ctx.out(JSON.stringify(before ? { ...estimate, compare: { ref, totals: before.totals, rows: before.rows } } : estimate, null, 2) + '\n');
    } else if (ctx.flags['markdown']) {
      ctx.out(costMarkdown(estimate, before));
    } else {
      ctx.out(`${after.changeSet.summary.diagrams.join(', ')}\n\n` + formatCost(estimate));
      if (before) {
        const delta = estimate.totals.medium - before.totals.medium;
        const range = estimate.totals.low !== estimate.totals.high || before.totals.low !== before.totals.high;
        const change = Math.abs(delta) < 0.005 ? 'no change' : `${delta > 0 ? 'up' : 'down'} ${formatMoney(Math.abs(delta))} a month`;
        ctx.out(
          `\nCompared with ${ref}: ${change}${range ? ' at medium usage' : ''} ` +
            `(was ${formatMoney(before.totals.medium)}, now ${formatMoney(estimate.totals.medium)}). Use --markdown for the change per resource.\n`,
        );
      }
    }
    return EXIT.ok;
  },
};

export const commands: Command[] = [cost];
