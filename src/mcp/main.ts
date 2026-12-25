#!/usr/bin/env node
import * as fs from 'fs';
import * as path from 'path';
import { serveStdio } from './server';

/** `node dist/mcp/main.js [--cwd <folder>] [--read-only] [--plugins]`: the server on its own, without the rest of the CLI. */
export function parseArguments(argv: string[]): { cwd: string; readOnly: boolean; plugins: boolean; problem?: string } {
  let cwd = '.';
  let readOnly = false;
  let plugins = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--read-only') readOnly = true;
    else if (a === '--plugins') plugins = true;
    else if (a === '--cwd' || a === '-C') {
      if (argv[i + 1] === undefined) return { cwd, readOnly, plugins, problem: '--cwd needs a folder.' };
      cwd = argv[++i];
    } else if (a.startsWith('--cwd=')) cwd = a.slice('--cwd='.length);
    else return { cwd, readOnly, plugins, problem: `Unknown option '${a}'. Options: --cwd <folder>, --read-only, --plugins.` };
  }
  return { cwd, readOnly, plugins };
}

if (require.main === module) {
  const options = parseArguments(process.argv.slice(2));
  const cwd = path.resolve(process.cwd(), options.cwd);
  if (options.problem || !fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
    // Standard output carries only protocol messages, so problems go to standard error.
    process.stderr.write(`${options.problem ?? `'${cwd}' is not a folder.`}\n`);
    process.exitCode = 1;
  } else {
    void serveStdio({ cwd, readOnly: options.readOnly, plugins: options.plugins });
  }
}
