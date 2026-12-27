/** The options of `node dist/mcp/bin.js [--cwd <folder>] [--read-only] [--plugins]`: the server on its own, without the rest of the CLI. */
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
