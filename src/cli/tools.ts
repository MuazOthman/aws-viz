import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

/** Runs the programs `deploy` needs (sam, aws). On Windows, sam is a batch file, which only cmd.exe can run. */

/** Characters that mean something to cmd.exe outside quotes. A caret in front makes them ordinary. */
const CMD_META = /([()\][%!^"`<>&|;, *?])/g;

/**
 * One argument for a batch file. It is quoted for the program at the end, then escaped twice: once for the
 * cmd.exe we start, and once more because the batch file passes `%*` on through cmd.exe again.
 */
export function quoteForBatch(arg: string): string {
  if (/[\r\n\0]/.test(arg)) throw new Error('An argument with a line break cannot be passed to a batch file on Windows.');
  const quoted = `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
  return quoted.replace(CMD_META, '^$1').replace(CMD_META, '^$1');
}

/** The text after `cmd.exe /d /s /c` that runs a batch file with exactly these arguments. */
export function batchCommandLine(file: string, args: string[]): string {
  return `"${[path.win32.normalize(file).replace(CMD_META, '^$1'), ...args.map(quoteForBatch)].join(' ')}"`;
}

/** Finds a program on the PATH the way Windows does, except that the current folder is not searched. */
export function findOnWindows(name: string, env: NodeJS.ProcessEnv, exists: (file: string) => boolean = fs.existsSync): string | undefined {
  const get = (key: string) => Object.entries(env).find(([k]) => k.toUpperCase() === key)?.[1];
  const extensions = (get('PATHEXT') ?? '.COM;.EXE;.BAT;.CMD').split(';').filter((e) => /^\.(com|exe|bat|cmd)$/i.test(e));
  for (const dir of (get('PATH') ?? '').split(';').map((d) => d.replace(/^"|"$/g, '')).filter(Boolean)) {
    for (const extension of extensions) {
      const file = path.win32.join(dir, name + extension.toLowerCase());
      if (exists(file)) return file;
    }
  }
  return undefined;
}

export interface Invocation {
  file: string;
  args: string[];
  /** Hand the arguments to Windows as they are: they are already quoted. */
  verbatim: boolean;
}

/** What to start for a program and its arguments, never through a shell that could read them. Undefined if it is not installed. */
export function invocation(name: string, args: string[], env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform, exists?: (file: string) => boolean): Invocation | undefined {
  if (platform !== 'win32') return { file: name, args, verbatim: false };
  const file = findOnWindows(name, env, exists);
  if (file === undefined) return undefined;
  if (!/\.(cmd|bat)$/i.test(file)) return { file, args, verbatim: false };
  const shell = Object.entries(env).find(([k]) => k.toUpperCase() === 'COMSPEC')?.[1] ?? 'cmd.exe';
  return { file: shell, args: ['/d', '/s', '/c', batchCommandLine(file, args)], verbatim: true };
}

export interface ToolResult {
  /** The exit code; null if the program did not run to its end. */
  status: number | null;
  stdout: string;
  /** True if the program is not installed. */
  missing: boolean;
}

/** Runs a program in the project folder. With `capture` its standard output is returned instead of shown. */
export function runTool(name: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; capture?: boolean }): ToolResult {
  const what = invocation(name, args, options.env);
  if (!what) return { status: null, stdout: '', missing: true };
  const r = spawnSync(what.file, what.args, {
    cwd: options.cwd,
    env: options.env,
    stdio: options.capture ? ['inherit', 'pipe', 'inherit'] : 'inherit',
    encoding: 'utf-8',
    // The description of a change set can be several megabytes. The default is one.
    maxBuffer: 256 * 1024 * 1024,
    windowsVerbatimArguments: what.verbatim,
  });
  // `error` is also set when there was too much output. Then the output is incomplete, and must not be used.
  return { status: r.error ? null : r.status, stdout: r.error ? '' : (r.stdout ?? ''), missing: (r.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT' };
}
