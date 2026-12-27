# How aws-viz is built

This is the map for anyone changing aws-viz. User documentation is in the other files of this folder.

## Pipeline

```
.drawio text ─ parseDrawio ─▶ cells ─ buildModel ─▶ AppModel ─ emitSam ─▶ wanted template ─┐
                                 ▲                                        emitHandlers ────┤
                       lock file ┘                                                         ▼
existing files ──────────────────────────────────────────────▶ plan() ─▶ Plan (ChangeSet + writes)
                                                                              │
                                                              node/apply.ts ◀─┘  (the only writer)
```

Everything under `src/core` is pure: text and data in, data out. It must not import `fs`, `path`,
`child_process` or anything else that only exists in Node.js (a lint rule enforces this), because the
same code runs in VS Code, in a browser and in tests. File access lives in `src/node`; the command line
in `src/cli`.

## Folders

| Folder | What is there |
|---|---|
| `src/core/model.ts` | `AppModel`, `Resource`, `Connection`, `Grant`, `ShapeRef`, `Diagnostic`, `ChangeSet` |
| `src/core/parser` | `parseDrawio(text, file, diagnostics)`: XML, compression, `<object>` wrappers, HTML labels |
| `src/core/kinds` | The catalog. `registry.ts` has `defineKind`, `defineConnection`, `Catalog`. `aws/*.ts` are the services |
| `src/core/build.ts` | `buildModel`: recognise shapes, match the lock file, name things, read settings and arrows |
| `src/core/context.ts` | `createContext(model, config, catalog, diagnostics)`: lookups used by definitions, emitters and rules |
| `src/core/emit` | `sam.ts` (template as data), `handlers.ts` (handler files, through the languages), `template.ts` (`TemplateBuilder`) |
| `src/core/emit/versions.ts` | Every version written into generated files: runtimes, packages, the Terraform provider, GitHub actions |
| `src/core/yaml` | `cfn.ts` reads and writes YAML with CloudFormation tags. `edit.ts` edits text by position |
| `src/core/merge.ts` | The three-way comparison between the lock file, the template on disk and the wanted template |
| `src/core/plan.ts` | `plan(input)`: everything above, returning a `Plan` |
| `src/core/format.ts`, `diff.ts` | Text for plans; comparing two models |
| `src/core/environments.ts`, `emit/stacks.ts` | Per-environment values as lookups; splitting into nested stacks |
| `src/core/languages` | What aws-viz knows about TypeScript and Python. `types.ts` is the interface, `describe.ts` describes a function without a language |
| `src/core/targets` | What aws-viz knows about SAM, CDK and Terraform as targets. `types.ts` is the interface |
| `src/core/emit/cdk`, `emit/terraform` | The other targets. `cdk/blueprint.ts` spells out what the SAM transform would add |
| `src/core/render` | SVG, Mermaid and the HTML report |
| `src/core/review`, `cost`, `simulate` | Architecture rules and the permission diff; cost estimates and price data; event, failure and capacity walks |
| `src/core/import`, `drift` | Template or Terraform state → diagram; comparing diagram, code and stack |
| `src/core/contracts`, `ops`, `report` | OpenAPI and event types; alarms and the deployment pipeline; the pull request comment |
| `src/core/library`, `patterns`, `history`, `live` | The draw.io shape library; ready-made diagrams; Git history; live metrics on the diagram |
| `src/mcp` | The MCP server |
| `src/browser.ts`, `playground/`, `site/` | The browser build of the engine, the playground and the documentation site |
| `src/core/diagram-edit.ts` | `applyDiagramEdits(text, edits)`: change a label, property or parent in a `.drawio` file |
| `src/node` | `planProject(options)` reads a folder and plans it; `applyPlan(root, plan)` writes safely |
| `src/cli` | `main.ts` and one file per group of commands in `commands/` |
| `src/legacy.ts` | The 0.0.x API (`AWSViz`, `Diagram.Reader`) on top of the new engine |
| `src/testing.ts` | `drawio({ shapes, edges })` builds a diagram; `memoryProject(files)` plans without a disk |

## The model in one paragraph

A `Resource` has a stable `id` (kept in the lock file), a `kind` such as `aws.sqs.queue`, the `label`
the diagram shows, the `logicalId` the template uses, validated `settings`, and the `shapes` it came
from. A `Connection` joins two resources, with an `intent`, validated `options`, free `filters`
(event patterns and subscription filters) and `grants`: the exact IAM actions the arrow implies, with
resources written as `Fn::Sub` strings such as `${Orders.Arn}`. Every output reads permissions from
`grants`, so all outputs agree.

## Adding a service

Add a file in `src/core/kinds/aws/`, export a `Plugin` (`{ name, kinds, rules }`), and add it to
`builtInPlugins` in `src/core/kinds/index.ts`. Use `aws/serverless.ts` as the example.

- `defineKind` declares the shapes (matched exactly), the settings schema (`src/core/settings.ts`), whether
  the kind is stateful, how it is referenced (`refSub`, `arnSub`), and `emit.sam(resource, ctx)`.
- `defineConnection` declares one arrow: its verbs, options, what unknown `key=value` pairs mean,
  `resolve` (computes `grants` and diagnostics while the model is built) and `emit.sam(connection, ctx)`.
- Emitters call `ctx.t` (`TemplateBuilder`): `ctx.t.resource(ownerId, logicalId, body)`,
  `ctx.t.merge(path, value)`, `ctx.t.push(path, item)`. They never write YAML.
- To let functions use the kind from code, set `sdk` on the kind. To describe what a function receives
  from an arrow, set `trigger` on the rule. The handler generator reads both.
- Report problems with `ctx.diag(code, message, [resourcesOrConnections], hint?, fix?)`. Add the code to
  `CODES` in `src/core/diagnostics.ts`.

## Extending aws-viz

Five things can be added, all through one `Plugin` object and without changing the engine. What is built
in uses the same definitions. [extending.md](extending.md) is the guide, with an example of each.

| To add | Set on the plugin | Chosen with |
|---|---|---|
| An AWS service or construct | `kinds`, `rules` | The shape, or `aws-viz.kind` |
| Its cost, simulation, metrics and import | `cost`, `simulate`, `live`, `import` on a kind or a rule (`src/core/kinds/hooks.ts`) | With the service |
| An infrastructure-as-code framework | `targets` | `target` in the config |
| A programming language for functions | `languages` | `handlers.language`, or the runtime of a shape |
| An architecture rule | `reviewRules` | Always on |

Nothing outside `src/core/languages` and `src/core/targets` may test for the name of a language or a
target in order to decide what to generate. If a new one needs something the interface lacks, extend the interface.

## Rules that must hold

- **Same input, same output.** No dates, random values or iteration over unsorted data in the engine.
- **Never silent.** A shape or arrow that is not used gets a diagnostic or an entry in `model.unused`.
- **Emitters only read the model.** Anything two outputs must agree on is computed in `resolve`/`infer`.
- **Only `node/apply.ts` writes project files**, and only from a `Plan`.

## Tests

`pnpm test` runs everything in `src/**/*.spec.ts` with Vitest (transpile only). `pnpm typecheck` checks
types. `pnpm check:output` runs `cfn-lint`, the SAM transform and the generated-project checks over
every sample. `pnpm check:cdk` and `pnpm check:terraform` run real `cdk synth` and `terraform validate`.
`pnpm run docs` regenerates the reference pages and the config schema; `pnpm shape-library` the draw.io library. Prefer behaviour
tests ("this arrow creates this subscription") built with `drawio()` and `memoryProject()` over snapshots.
