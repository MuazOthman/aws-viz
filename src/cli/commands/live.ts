import * as fs from 'fs';
import { formatDiagnostics } from '../../core/diagnostics.js';
import { defaultCatalog } from '../../core/kinds/index.js';
import {
  DEFAULT_LIVE_MINUTES,
  estimateMetricCount,
  formatTrace,
  LiveSnapshot,
  MAX_LIVE_MINUTES,
  metricQueries,
  renderLiveHtml,
  shortSeconds,
  shortSpend,
  SPEND_REQUIREMENTS,
  summarise,
  TRACE_ID,
  TracePath,
  tracePath,
} from '../../core/live/index.js';
import { pageOrder } from '../../core/render/index.js';
import { AwsCliError, CommandRunner } from '../../node/aws.js';
import { awsTarget, getMetricData, getSpend, getTrace, LIVE_CACHE_SECONDS, LIVE_POLICY, LiveCacheEntry, liveCacheFile, readLiveCache, resolvePhysicalIds, writeLiveCache } from '../../node/live.js';
import { loadConfig, loadPlugins, planProject, readDiagram, resolveInside } from '../../node/project.js';
import { Command, EXIT } from '../command.js';

export const DEFAULT_LIVE_OUTPUT = 'live.html';
/** The shortest interval `--watch` accepts, in seconds. CloudWatch has nothing newer than a minute anyway. */
export const MIN_WATCH_SECONDS = 10;

const text = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

export interface LiveDeps {
  /** Runs the AWS CLI. Replaced by a fake in tests. */
  run?: CommandRunner;
  /** The time. Replaced in tests. */
  now?: () => Date;
  /** Waits between refreshes of `--watch`. Replaced in tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Stop `--watch` after this many refreshes. Without it, it runs until interrupted. */
  maxCycles?: number;
  /** Folder for the short-lived cache. Defaults to a folder under the temp folder of the system. */
  cacheDir?: string;
}

function formatSnapshot(snapshot: LiveSnapshot): string {
  const lines = [`${snapshot.stack ?? 'Stack'}, last ${snapshot.minutes} min, read at ${snapshot.now}:`];
  const width = Math.max(0, ...snapshot.resources.map((r) => r.label.length));
  for (const r of snapshot.resources) {
    const spend = r.spend ? `  ${shortSpend(r.spend.amount, r.spend.currency)} this month` : '';
    lines.push(`  ${r.health.padEnd(7)}  ${r.label.padEnd(width)}  ${r.headline}${spend}${r.metrics.length > 0 ? `  (${shortSeconds(r.ageSeconds)} old)` : ''}`);
    if (r.health === 'warning' || r.health === 'error') for (const reason of r.reasons) lines.push(`           ${reason}`);
  }
  if (snapshot.spend) {
    lines.push('', snapshot.spend.message);
    if (snapshot.spend.status === 'ok') lines.push(`Total with these tags: ${shortSpend(snapshot.spend.total, snapshot.spend.currency)} (read ${shortSeconds(snapshot.spend.ageSeconds)} ago).`);
  }
  for (const note of snapshot.notes) lines.push('', note);
  return lines.join('\n') + '\n';
}

/** The live command. The command runner, the clock and the wait can be replaced, so tests never call AWS. */
export function liveCommands(deps: LiveDeps = {}): Command[] {
  const live: Command = {
    name: 'live',
    summary: 'Show health, errors, latency and queue depth on the diagram',
    usage: 'aws-viz live [diagram...] --stack <name> [--minutes 15] [--out live.html] [--json] [--watch <seconds>] [--trace <id>] [--spend] [--yes] [--no-cache]',
    help:
      'Reads CloudWatch for the resources of a deployed stack and writes one HTML page: the diagram with the numbers on\n' +
      'it, and a table with the age of every number. It runs on your machine with your own AWS CLI and profile, with\n' +
      'read-only access, and nothing is sent anywhere else. Before a call that AWS charges for, it says so and asks.\n' +
      `Results are kept for ${LIVE_CACHE_SECONDS} seconds, so running it again within that time asks nothing.\n` +
      "--spend adds spend per resource from Cost Explorer; --trace follows one X-Ray trace through the diagram.\n'aws-viz live --print-policy' prints the read-only IAM policy all of this needs.",
    flags: {
      stack: { type: 'string', value: 'name', doc: 'The deployed stack to read. Needed.' },
      minutes: { type: 'string', value: 'n', doc: `How far back the numbers go. Default ${DEFAULT_LIVE_MINUTES}, at most ${MAX_LIVE_MINUTES}.` },
      out: { type: 'string', value: 'file', doc: `The page to write. Defaults to ${DEFAULT_LIVE_OUTPUT}; with --json, no page unless named.` },
      json: { type: 'boolean', doc: 'Print the snapshot as JSON.' },
      watch: { type: 'string', value: 'seconds', doc: `Read again and rewrite the page this often, until interrupted. At least ${MIN_WATCH_SECONDS}.` },
      trace: { type: 'string', value: 'id', doc: 'Follow this X-Ray trace through the diagram.' },
      spend: { type: 'boolean', doc: 'Add spend per resource this month, from Cost Explorer. Needs cost allocation tags.' },
      yes: { type: 'boolean', short: 'y', doc: 'Do not ask before calls that AWS charges for.' },
      'no-cache': { type: 'boolean', doc: `Ask AWS even if there are results younger than ${LIVE_CACHE_SECONDS} seconds.` },
      region: { type: 'string', value: 'name', doc: 'AWS region.' },
      profile: { type: 'string', value: 'name', doc: 'AWS CLI profile.' },
      plugins: { type: 'boolean', doc: 'Load the plugins named in the config. Plugins run code.' },
      'print-policy': { type: 'boolean', doc: 'Print the read-only IAM policy this command needs, and stop.' },
    },
    async run(ctx) {
      if (ctx.flags['print-policy']) {
        ctx.out(JSON.stringify(LIVE_POLICY, null, 2) + '\n');
        return EXIT.ok;
      }
      const stack = text(ctx.flags['stack']);
      if (stack === undefined) {
        ctx.err('Name the deployed stack to read: aws-viz live --stack <name>\n');
        return EXIT.problems;
      }
      const json = ctx.flags['json'] === true;
      const minutes = ctx.flags['minutes'] === undefined ? DEFAULT_LIVE_MINUTES : Number(ctx.flags['minutes']);
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_LIVE_MINUTES) {
        ctx.err(`--minutes takes a whole number from 1 to ${MAX_LIVE_MINUTES}.\n`);
        return EXIT.problems;
      }
      const watch = ctx.flags['watch'] === undefined ? undefined : Number(ctx.flags['watch']);
      if (watch !== undefined && (!Number.isFinite(watch) || watch < MIN_WATCH_SECONDS)) {
        ctx.err(`--watch takes a number of seconds, at least ${MIN_WATCH_SECONDS}.\n`);
        return EXIT.problems;
      }
      const traceId = text(ctx.flags['trace']);
      if (traceId !== undefined && !TRACE_ID.test(traceId)) {
        ctx.err(`'${traceId}' is not an X-Ray trace ID. One looks like 1-5759e988-bd862e3fe1be46a994272793; it is in the X-Amzn-Trace-Id header of a response, after "Root=".\n`);
        return EXIT.problems;
      }
      const wantSpend = ctx.flags['spend'] === true;
      const now = deps.now ?? (() => new Date());
      const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
      const awsOptions = { ...(deps.run ? { run: deps.run } : {}), ...(text(ctx.flags['region']) ? { region: text(ctx.flags['region'])! } : {}), ...(text(ctx.flags['profile']) ? { profile: text(ctx.flags['profile'])! } : {}), now };

      const loaded = loadConfig(ctx.cwd);
      const plugins = loadPlugins(ctx.cwd, loaded.config.plugins, ctx.flags['plugins'] === true);
      if (plugins.diagnostics.length > 0) ctx.err(`${formatDiagnostics(plugins.diagnostics)}\n`);
      const catalog = defaultCatalog(plugins.plugins);
      const plan = planProject({ root: ctx.cwd, catalog, ...(ctx.args.length > 0 ? { diagrams: ctx.args } : {}) });
      const model = plan.model;
      const order = pageOrder(plan.changeSet.summary.diagrams.map((file) => ({ file, text: readDiagram(resolveInside(ctx.cwd, file)) })));
      const outFile = text(ctx.flags['out']) ?? (json ? undefined : DEFAULT_LIVE_OUTPUT);
      const outPath = outFile !== undefined ? resolveInside(ctx.cwd, outFile) : undefined;

      // What is asked decides where the answer is kept: the same question within a minute is not asked twice.
      const estimate = estimateMetricCount(model, catalog);
      const question = { region: awsOptions.region ?? '', profile: awsOptions.profile ?? '', target: awsTarget(ctx.env), minutes, spend: wantSpend, trace: traceId ?? '', metrics: estimate, shapes: model.resources.map((r) => `${r.kind} ${r.logicalId}`) };
      const cacheFile = liveCacheFile(stack, question, deps.cacheDir);
      const maxAge = watch !== undefined ? Math.min(LIVE_CACHE_SECONDS, watch) : LIVE_CACHE_SECONDS;
      const useCache = ctx.flags['no-cache'] !== true;

      // ---- Say what it costs, and ask, before the first call to AWS ---------------------------------
      const first = useCache ? readLiveCache(cacheFile, now(), maxAge) : undefined;
      if (first === undefined || watch !== undefined) {
        const lines = [
          `This reads stack '${stack}' with your own AWS CLI${awsOptions.profile ? ` (profile ${awsOptions.profile})` : ''}, read-only. Nothing is sent anywhere else.`,
          `It asks CloudWatch for up to ${estimate} metric${estimate === 1 ? '' : 's'} (GetMetricData), for the last ${minutes} minute${minutes === 1 ? '' : 's'}. CloudWatch makes a small per-metric charge; see CloudWatch pricing.`,
        ];
        if (wantSpend) lines.push(`It makes 1 request to Cost Explorer (GetCostAndUsage). ${SPEND_REQUIREMENTS}`);
        if (traceId !== undefined) lines.push('It makes 1 request to X-Ray (BatchGetTraces). X-Ray may charge for traces retrieved; see X-Ray pricing.');
        if (watch !== undefined) lines.push(`With --watch it does this again every ${watch} seconds until you stop it (Ctrl+C), and each time is charged.`);
        else lines.push(`Results are kept for ${LIVE_CACHE_SECONDS} seconds, so running this again within that time asks nothing.`);
        (json ? ctx.err : ctx.out)(lines.join('\n') + '\n');
        if (!ctx.flags['yes'] && !(ctx.interactive && (await ctx.confirm('Go on?')))) {
          ctx.err(`Nothing was asked of AWS.${ctx.interactive ? '' : ' Pass --yes to go on without being asked.'}\n`);
          return EXIT.pending;
        }
      }

      const cycle = async (): Promise<void> => {
        const at = now();
        let entry: LiveCacheEntry | undefined = useCache ? readLiveCache(cacheFile, at, maxAge) : undefined;
        const fromCache = entry !== undefined;
        if (entry === undefined) {
          const physical = await resolvePhysicalIds(stack, awsOptions);
          const queries = metricQueries(model, catalog, physical.ids, { minutes });
          const data = await getMetricData(queries, awsOptions);
          entry = { fetchedAt: data.fetchedAt, physicalIds: physical.ids, notes: physical.notes, results: data.results };
          if (wantSpend) entry.spend = await getSpend(stack, awsOptions, physical.stacks);
          if (traceId !== undefined) entry.trace = await getTrace(traceId, awsOptions);
          if (useCache) writeLiveCache(cacheFile, entry);
        }
        const problems: string[] = [];
        const queries = metricQueries(model, catalog, entry.physicalIds, { minutes, problems });
        const notes = [...entry.notes, ...problems];
        const missing = model.resources.filter((r) => catalog.kind(r.kind)?.cfnTypes !== undefined && r.kind !== 'aws.apigateway.endpoint' && !r.settings['external'] && !Object.prototype.hasOwnProperty.call(entry!.physicalIds, r.logicalId));
        if (missing.length > 0) notes.push(`Not found in the stack under their logical ID, so without numbers: ${missing.map((r) => r.label).join(', ')}. Deploy the diagram, or check the stack name.`);
        if (fromCache) notes.push(`These are the results read ${shortSeconds((at.getTime() - Date.parse(entry.fetchedAt)) / 1000)} ago; AWS was not asked again. Pass --no-cache to ask now.`);
        const snapshot = summarise(model, entry.results, { now: at.toISOString(), minutes, stack, queries, catalog, notes, ...(entry.spend ? { spend: entry.spend } : {}) });
        const trace: TracePath | undefined = traceId !== undefined ? tracePath(model, entry.physicalIds, entry.trace, traceId) : undefined;
        if (outPath !== undefined) fs.writeFileSync(outPath, renderLiveHtml(model, snapshot, { catalog, pageOrder: order, ...(trace ? { trace } : {}), ...(watch !== undefined ? { refreshSeconds: watch } : {}) }));
        if (json) ctx.out(JSON.stringify(trace ? { ...snapshot, trace } : snapshot, null, watch !== undefined ? undefined : 2) + '\n');
        else {
          ctx.out(`\n${formatSnapshot(snapshot)}`);
          if (trace) ctx.out(`\n${formatTrace(trace)}`);
          if (outFile !== undefined) ctx.out(`\nWrote ${outFile}.${watch !== undefined ? ` It reloads itself every ${watch} seconds.` : ' Open it in a browser.'}\n`);
        }
      };

      try {
        for (let n = 0; ; n++) {
          await cycle();
          if (watch === undefined || (deps.maxCycles !== undefined && n + 1 >= deps.maxCycles)) break;
          await sleep(watch * 1000);
        }
      } catch (e) {
        if (!(e instanceof AwsCliError)) throw e;
        ctx.err(`${e.message}\n${e.hint ? `${e.hint}\n` : ''}`);
        return EXIT.problems;
      }
      return EXIT.ok;
    },
  };
  return [live];
}

export const commands: Command[] = liveCommands();
