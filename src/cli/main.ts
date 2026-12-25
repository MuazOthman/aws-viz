#!/usr/bin/env node
import * as fs from 'fs';
import * as path from 'path';
import * as readline from 'readline';
import { parseArgs } from 'util';
import { ProjectError } from '../node/project';
import { Command, CommandContext, EXIT } from './command';
import { commands } from './commands';

const GLOBAL_FLAGS = {
  cwd: { type: 'string', short: 'C', doc: 'Project folder. Defaults to the current folder.', value: 'folder' },
  'no-color': { type: 'boolean', doc: 'Never use colour.' },
  help: { type: 'boolean', short: 'h', doc: 'Show help.' },
} as const;

export interface Io {
  out(text: string): void;
  err(text: string): void;
  isTTY: boolean;
  env: NodeJS.ProcessEnv;
  cwd: string;
  /** Answers confirmation prompts in tests. */
  answer?: (question: string) => Promise<boolean>;
}

function version(): string {
  try {
    return (JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf-8')) as { version: string }).version;
  } catch {
    return 'unknown';
  }
}

function overview(): string {
  const width = Math.max(...commands.map((c) => c.name.length));
  return (
    `aws-viz ${version()}: plan and generate AWS applications from a draw.io diagram\n\nUsage: aws-viz <command> [options]\n\nCommands:\n` +
    commands.map((c) => `  ${c.name.padEnd(width)}  ${c.summary}`).join('\n') +
    `\n\nRun 'aws-viz <command> --help' for the options of a command.\nExit codes: 0 success, 1 problems in the diagram, 2 changes pending, 3 conflicts, 4 internal error.\n`
  );
}

function commandHelp(c: Command): string {
  const flags = { ...c.flags, ...GLOBAL_FLAGS };
  const rows = Object.entries(flags).map(([name, f]) => [`${'short' in f && f.short ? `-${f.short}, ` : '    '}--${name}${f.type === 'string' ? ` <${('value' in f && f.value) || 'value'}>` : ''}`, f.doc]);
  const width = Math.max(...rows.map((r) => r[0].length));
  return `${c.summary}\n\nUsage: ${c.usage}\n${c.help ? `\n${c.help}\n` : ''}\nOptions:\n${rows.map((r) => `  ${r[0].padEnd(width)}  ${r[1]}`).join('\n')}\n`;
}

export async function main(argv: string[], io: Io): Promise<number> {
  const name = argv[0];
  if (name === undefined || name === 'help' || name === '--help' || name === '-h') {
    const target = name === 'help' ? commands.find((c) => c.name === argv[1]) : undefined;
    io.out(target ? commandHelp(target) : overview());
    return EXIT.ok;
  }
  if (name === '--version' || name === '-V' || name === 'version') {
    io.out(`${version()}\n`);
    return EXIT.ok;
  }
  const command = commands.find((c) => c.name === name);
  if (!command) {
    io.err(`'${name}' is not an aws-viz command. Run 'aws-viz help' for the list.\n`);
    return EXIT.problems;
  }
  let parsed: ReturnType<typeof parseArgs>;
  try {
    const options: Record<string, { type: 'boolean' | 'string'; multiple?: boolean; short?: string }> = {};
    for (const [flag, spec] of Object.entries({ ...command.flags, ...GLOBAL_FLAGS })) {
      options[flag] = { type: spec.type, ...('multiple' in spec && spec.multiple ? { multiple: true } : {}), ...('short' in spec && spec.short ? { short: spec.short } : {}) };
    }
    parsed = parseArgs({ args: argv.slice(1), options, allowPositionals: true });
  } catch (e) {
    io.err(`${(e as Error).message}\n\n${commandHelp(command)}`);
    return EXIT.problems;
  }
  if (parsed.values['help']) {
    io.out(commandHelp(command));
    return EXIT.ok;
  }
  const cwd = path.resolve(io.cwd, typeof parsed.values['cwd'] === 'string' ? parsed.values['cwd'] : '.');
  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
    io.err(`'${cwd}' is not a folder.\n`);
    return EXIT.problems;
  }
  // Colour is used only on a terminal, and never when NO_COLOR is set.
  const color = io.isTTY && !parsed.values['no-color'] && !io.env['NO_COLOR'];
  const paint = (text: string) =>
    !color
      ? text
      : text
          .replace(/^( {2}\+ .*)$/gm, '\u001b[32m$1\u001b[0m')
          .replace(/^( {2}- .*)$/gm, '\u001b[31m$1\u001b[0m')
          .replace(/^( {2}! .*)$/gm, '\u001b[1;31m$1\u001b[0m')
          .replace(/^( {2}~ .*)$/gm, '\u001b[33m$1\u001b[0m')
          .replace(/\b(AVZ\d{3})\b/g, '\u001b[1m$1\u001b[0m');
  const ctx: CommandContext = {
    cwd,
    args: parsed.positionals,
    flags: parsed.values as CommandContext['flags'],
    out: (t) => io.out(paint(t)),
    err: (t) => io.err(t),
    color,
    interactive: io.isTTY || io.answer !== undefined,
    env: io.env,
    confirm: async (question) => {
      if (io.answer) return io.answer(question);
      if (!io.isTTY) return false;
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      const answer = await new Promise<string>((resolve) => rl.question(`${question} [y/N] `, resolve));
      rl.close();
      return /^y(es)?$/i.test(answer.trim());
    },
  };
  try {
    return await command.run(ctx);
  } catch (e) {
    if (e instanceof ProjectError) {
      io.err(`${e.message}\n${e.hint ? `${e.hint}\n` : ''}`);
      return EXIT.problems;
    }
    io.err(`aws-viz failed unexpectedly: ${(e as Error).stack ?? String(e)}\nPlease report this at https://github.com/MuazOthman/aws-viz/issues\n`);
    return EXIT.internal;
  }
}

if (require.main === module) {
  main(process.argv.slice(2), {
    out: (t) => process.stdout.write(t),
    err: (t) => process.stderr.write(t),
    isTTY: Boolean(process.stdout.isTTY && process.stdin.isTTY),
    env: process.env,
    cwd: process.cwd(),
  }).then(
    (code) => {
      process.exitCode = code;
    },
    (e) => {
      process.stderr.write(`${String(e)}\n`);
      process.exitCode = EXIT.internal;
    },
  );
}
