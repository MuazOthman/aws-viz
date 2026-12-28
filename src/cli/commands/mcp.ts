import { serveStdio } from '../../mcp/server.js';
import { packageVersion } from '../../node/version.js';
import { Command, EXIT } from '../command.js';

export const mcp: Command = {
  name: 'mcp',
  summary: 'Serve aws-viz to an AI assistant (Model Context Protocol, over stdio)',
  usage: 'aws-viz mcp [--cwd <folder>] [--read-only] [--plugins]',
  help: `Starts a Model Context Protocol server on standard input and output, for assistants such as
Claude Code. The assistant can read the drawing rules, validate a diagram, see the plan, review,
estimate cost and simulate. It can write only what you approved: 'generate' returns the plan first
and applies it only when called again with that plan's hash.

The server never touches a path outside the project folder, and never removes a resource that holds
data: for that, run 'aws-viz generate --allow-remove <name>' yourself.

Plugins run code. With --plugins, those named in aws-viz.config.json are loaded once, when the server
starts; the assistant cannot load others. Leave it out for projects you do not trust.

  --read-only   Offer no tool that writes files.
  --plugins     Load the plugins named in the config.

Example configuration (.mcp.json):
  { "mcpServers": { "aws-viz": { "command": "npx", "args": ["-y", "@muazothman/aws-viz", "mcp", "--plugins"] } } }`,
  flags: {
    'read-only': { type: 'boolean', doc: 'Offer only the tools that read: no generate, no import_template.' },
    plugins: { type: 'boolean', doc: 'Load the plugins named in the config, once, at the start. Plugins run code.' },
  },
  async run(ctx) {
    // Standard output carries only protocol messages, so nothing is printed through ctx.out.
    await serveStdio({ cwd: ctx.cwd, readOnly: ctx.flags['read-only'] === true, plugins: ctx.flags['plugins'] === true, version: packageVersion() });
    return EXIT.ok;
  },
};

export const commands: Command[] = [mcp];
