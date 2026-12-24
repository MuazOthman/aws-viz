import * as fs from 'fs';
import * as path from 'path';
import { FUNCTION, languageOf } from '../../core/kinds/aws/helpers';
import { defaultCatalog } from '../../core/kinds';
import { checkCapacity, formatCapacity, formatFailure, formatWalk, SimulationError, walkEvent, walkFailure, walkToTest, WalkInput } from '../../core/simulate';
import { isPlainObject } from '../../core/util';
import { loadConfig, planProject, ProjectError, resolveInside } from '../../node/project';
import { Command, CommandContext, EXIT } from '../command';

const HELP = `Subcommands:
  event     Follow one event through the diagram: which triggers fire, which filters match.
              aws-viz simulate event --start "POST /orders" --event request.json
  failure   Break one component and see what is retried, what is kept and what is lost.
              aws-viz simulate failure --break "Place Order"
  capacity  Carry request rates along the arrows and compare them with AWS's documented limits.
              aws-viz simulate capacity --rate "POST /orders=500/second"

The event file is JSON. Its fields depend on where the walk starts:
  endpoint  { "method": "POST", "path": "/orders", "body": {...} }  or  { "routeKey": "$connect" }
  bus       { "source": "orders", "detail-type": "OrderPlaced", "detail": {...} }
  topic     { "message": {...}, "attributes": { "type": "order" } }
  bucket    { "key": "uploads/a.jpg", "eventName": "s3:ObjectCreated:Put" }
  queue     { "body": {...} }
An optional "assume" object in the same file says what a function does, by name:
  { "assume": { "PlaceOrder": { "emits": [{ "to": "Orders Bus", "event": {...} }] }, "Ship": { "fails": true } } }

This models AWS's documented behaviour. It does not run your code, and limits are documented
defaults that were not read from your account.`;

function readJson(ctx: CommandContext, file: string): Record<string, unknown> {
  // The event file may live outside the project, so it is read relative to the project folder without confinement. It is only read.
  const full = path.resolve(ctx.cwd, file);
  let text: string;
  try {
    text = fs.readFileSync(full, 'utf-8');
  } catch {
    throw new ProjectError(`The event file '${file}' could not be read.`);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (e) {
    throw new ProjectError(`The event file '${file}' is not valid JSON: ${(e as Error).message}`);
  }
  if (!isPlainObject(value)) throw new ProjectError(`The event file '${file}' must hold a JSON object.`);
  return value;
}

const one = (v: string | boolean | string[] | undefined): string | undefined => (Array.isArray(v) ? v[v.length - 1] : typeof v === 'string' ? v : undefined);

export const simulate: Command = {
  name: 'simulate',
  summary: 'Follow an event, a failure or a load through the diagram',
  usage: 'aws-viz simulate event --start <name> [--event <file.json>] [--write-test <file>] | failure --break <name> | capacity --rate <name>=<rate>... [--json] [diagram...]',
  help: HELP,
  flags: {
    start: { type: 'string', value: 'name', doc: 'event: the resource where the event enters (its label or logical ID).' },
    event: { type: 'string', value: 'file.json', doc: 'event: a JSON file with the event, and optionally "assume".' },
    'write-test': { type: 'string', value: 'file', doc: 'event: also write a vitest file that calls each handler on the path. Never overwrites.' },
    break: { type: 'string', value: 'name', doc: 'failure: the component that fails.' },
    rate: { type: 'string', multiple: true, value: 'name=rate', doc: 'capacity: a rate for a resource, such as "POST /orders=500/second". Repeat for more.' },
    json: { type: 'boolean', doc: 'Print machine-readable JSON.' },
    plugins: { type: 'boolean', doc: 'Load the plugins named in the config. Plugins run code.' },
  },
  run(ctx) {
    const sub = ctx.args[0];
    if (sub !== 'event' && sub !== 'failure' && sub !== 'capacity') {
      ctx.err(`${sub === undefined ? 'Say what to simulate' : `'${sub}' is not something aws-viz can simulate`}: event, failure or capacity.\n\n${HELP}\n`);
      return EXIT.problems;
    }
    const diagrams = ctx.args.slice(1);
    const p = planProject({ root: ctx.cwd, ...(diagrams.length > 0 ? { diagrams } : {}), ...(ctx.flags['plugins'] ? { plugins: true } : {}) });
    const catalog = defaultCatalog();
    const json = ctx.flags['json'] === true;
    const errors = p.model.diagnostics.filter((d) => d.severity === 'error').length;
    if (errors > 0) ctx.err(`The diagram has ${errors} error${errors === 1 ? '' : 's'}; the simulation uses what could be read. Run 'aws-viz validate' for details.\n`);
    try {
      if (sub === 'event') {
        const start = one(ctx.flags['start']);
        if (!start) {
          ctx.err('Say where the event starts: --start <name>.\n');
          return EXIT.problems;
        }
        const input: WalkInput = { start };
        const file = one(ctx.flags['event']);
        if (file) {
          const { assume, ...event } = readJson(ctx, file);
          input.event = event;
          if (isPlainObject(assume)) input.assume = assume as WalkInput['assume'];
        }
        const walk = walkEvent(p.model, catalog, input);
        ctx.out(json ? JSON.stringify(walk, null, 2) + '\n' : formatWalk(walk, catalog));
        const target = one(ctx.flags['write-test']);
        if (target) {
          const config = loadConfig(ctx.cwd).config;
          const relative = target.split(path.sep).join('/');
          const full = resolveInside(ctx.cwd, relative);
          const skip = p.model.resources.filter((r) => r.kind === FUNCTION && languageOf(r, config) !== 'typescript').map((r) => r.logicalId);
          const text = walkToTest(walk, { handlersDirectory: config.handlers.directory, testFile: relative, skip });
          fs.mkdirSync(path.dirname(full), { recursive: true });
          try {
            // 'wx': fails if the file exists, so a test you have edited is never replaced.
            fs.writeFileSync(full, text, { flag: 'wx' });
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
            ctx.err(`'${relative}' already exists, so it was not written. Choose another name or delete it first.\n`);
            return EXIT.problems;
          }
          ctx.err(`Wrote ${relative}. It is a starting point: replace each "TODO: assert" with a real expectation.\n`);
        }
        return EXIT.ok;
      }
      if (sub === 'failure') {
        const broken = one(ctx.flags['break']);
        if (!broken) {
          ctx.err('Say what fails: --break <name>.\n');
          return EXIT.problems;
        }
        const report = walkFailure(p.model, catalog, { break: broken });
        ctx.out(json ? JSON.stringify(report, null, 2) + '\n' : formatFailure(report, catalog));
        return EXIT.ok;
      }
      const rates: Record<string, string> = {};
      // Not `list()`: a rate such as "1,000/second" contains a comma.
      const given = ctx.flags['rate'];
      for (const item of Array.isArray(given) ? given : typeof given === 'string' ? [given] : []) {
        const eq = item.lastIndexOf('=');
        if (eq <= 0 || eq === item.length - 1) {
          ctx.err(`'${item}' is not a rate. Write --rate <name>=<rate>, for example --rate "POST /orders=500/second".\n`);
          return EXIT.problems;
        }
        rates[item.slice(0, eq).trim()] = item.slice(eq + 1).trim();
      }
      const report = checkCapacity(p.model, catalog, { rates });
      ctx.out(json ? JSON.stringify(report, null, 2) + '\n' : formatCapacity(report, catalog));
      return EXIT.ok;
    } catch (e) {
      if (e instanceof SimulationError) {
        ctx.err(`${e.message}\n${e.hint ? `${e.hint}\n` : ''}`);
        return EXIT.problems;
      }
      throw e;
    }
  },
};

export const commands: Command[] = [simulate];
