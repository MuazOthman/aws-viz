import { createServer, runStdio } from '../../mcp/server';
import { Command, EXIT } from '../command';

export const mcp: Command = {
  name: 'mcp',
  summary: 'Serve aws-viz to an AI assistant (Model Context Protocol, over stdio)',
  usage: 'aws-viz mcp [--cwd <folder>] [--read-only]',
  help: `Starts a Model Context Protocol server on standard input and output, for assistants such as
Claude Code. The assistant can read the drawing rules, validate a diagram, see the plan, review,
estimate cost and simulate. It can write only what you approved: 'generate' returns the plan first
and applies it only when called again with that plan's hash.

The server never loads plugins, never touches a path outside the project folder, and never removes
a resource that holds data: for that, run 'aws-viz generate --allow-remove <name>' yourself.

  --read-only   Offer no tool that writes files.

Example configuration (.mcp.json):
  { "mcpServers": { "aws-viz": { "command": "npx", "args": ["-y", "@muazothman/aws-viz", "mcp"] } } }`,
  flags: {
    'read-only': { type: 'boolean', doc: 'Offer only the tools that read: no generate, no import_template.' },
  },
  async run(ctx) {
    // Standard output carries only protocol messages, so nothing is printed through ctx.out.
    await runStdio(createServer({ cwd: ctx.cwd, readOnly: ctx.flags['read-only'] === true }));
    return EXIT.ok;
  },
};

export const commands: Command[] = [mcp];
