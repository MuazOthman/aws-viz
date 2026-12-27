# aws-viz plugin for Claude Code

Lets an assistant design AWS serverless applications with you as draw.io diagrams, with aws-viz doing
the checking:

1. the assistant draws or edits the diagram;
2. aws-viz validates it and returns precise errors (a code, the shape, a hint);
3. the assistant corrects them until the diagram is valid;
4. aws-viz shows the plan: what would be created, changed and removed, and which permissions;
5. **you** approve the plan, and only then are files written.

## What is in the folder

| File | What it does |
|---|---|
| `.claude-plugin/plugin.json` | Names the plugin |
| `.mcp.json` | Starts the aws-viz MCP server: `npx -y @muazothman/aws-viz mcp --plugins` |
| `commands/design.md` | `/aws-viz:design <request>`: draw, validate, fix, show the plan, ask |
| `commands/review.md` | `/aws-viz:review`: security, reliability, cost and clarity findings |
| `commands/explain.md` | `/aws-viz:explain`: plain-language description; follow an event or a failure |

## Install

From a clone of the aws-viz repository:

```
claude --plugin-dir ./assistant-plugin
```

Or add only the server to a project, in `.mcp.json`:

```json
{ "mcpServers": { "aws-viz": { "command": "npx", "args": ["-y", "@muazothman/aws-viz", "mcp", "--plugins"] } } }
```

The server works in the folder it is started in. Use `--cwd <folder>` for another one, and
`--read-only` to leave out the tools that write.

## Tools

Read-only: `describe_conventions`, `list_services`, `validate_diagram`, `plan`, `review`,
`estimate_cost`, `explain_architecture`, `simulate_event`, `simulate_failure`, `simulate_capacity`.

Writing: `generate`, `import_template`.

## What the server will not do

- **Apply something nobody saw.** `generate` and `import_template` return the plan and a hash first.
  They write only when called again with that hash, and refuse if any file changed in between, the config included.
- **Remove data.** A plan that removes or replaces a table, bucket, queue or other resource that
  holds data is refused. Run `aws-viz generate --allow-remove <name>` yourself if you mean it.
- **Leave the project folder.** Every path is checked, including through symbolic links.
- **Load a plugin that you did not start it with.** See below.
- **Deploy.** It writes files. `sam build` and `sam deploy` stay with you.

## aws-viz plugins

aws-viz plugins named in `aws-viz.config.json` are code from the project. With `--plugins`, which is in the
configuration above, the server loads them once, when it starts, with your permissions. Claude Code asks
whether you trust a folder before it starts anything in it: say no to a project you don't trust, or take
`--plugins` out of the arguments. An assistant can edit the config, but a plugin it adds is reported and
not loaded until you restart the server.

Simulation, review and cost results are models and estimates built from the diagram. They do not run
your code and read nothing from your AWS account.

## With the draw.io MCP server

This plugin checks and generates; it does not draw pictures. It works alongside draw.io's own MCP
server, which can open a diagram in the editor and look up shapes. Install that server separately, as
its own documentation describes, and the assistant can use both: draw.io's for drawing and shape
lookup, aws-viz's for the rules, the validation and the plan.

The two are separate programs that talk to the assistant, not to each other. draw.io's MCP server is
licensed under AGPL-3.0; aws-viz is MIT. aws-viz connects to nothing of it and contains none of its
code or its shape index: the shapes aws-viz accepts come from its own catalog
(`describe_conventions`). Keep it that way in contributions.
