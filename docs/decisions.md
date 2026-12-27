# Decisions

Choices made while implementing the plan without stopping to ask. Each says what was chosen, why,
and what it would take to change. Questions that are still yours to answer are in
[open-questions.md](open-questions.md). What is done and what is not is in [status.md](status.md).

## The six questions in section 15 of the plan

The plan's defaults were used for all six.

| # | Question | Decision |
|---|---|---|
| 1 | Move the extension into the main repository? | **Not moved.** The plan's default is "yes, in v0.3", but the move needs you to change the Marketplace trusted-publishing policy, which names the current repository. The extension was upgraded in its own repository instead. See open question 1 |
| 2 | Is there an AWS account for release tests? | None, so nothing was deployed. Every check is offline. See "What was verified" in [status.md](status.md) |
| 3 | Should an unlabelled Function → Table arrow stay read and write? | Yes, with the note AVZ306 and a quick fix that makes it read-only |
| 4 | Is breaking `CodeGenerator` subclassing acceptable? | Yes. The classes are gone; plugins replace them. It is listed in the migration guide |
| 5 | Keep the name `@muazothman/aws-viz`? | Yes |
| 6 | Should the MCP server come before v1.0? | It was built in this pass with everything else, so the order no longer matters |

## Structure

**D1. One package, not workspaces.** The plan splits the code into about twelve npm packages from
v0.2. The code is split into the same parts, but as folders in one package (`src/core/...`,
`src/node`, `src/cli`, `src/mcp`). *Why:* each new npm package needs its own trusted-publisher entry
before its first release, which only you can create, and the "tag is the version" release keeps
working unchanged. A lint rule keeps `src/core` free of Node.js APIs, which is the boundary that
matters, and the browser build proves it. *To change:* the folders map one to one onto the plan's
packages.

**D2. The v0.2 service-definition format from the start.** The nine original kinds were written
directly as `defineKind` / `defineConnection` definitions, so there was never an engine with special
cases to migrate later (plan task E-03).

**D3. A small schema language of our own, not zod.** The plan's example uses zod for settings.
Settings are described as plain data (`{ type: 'duration', min, max, default, doc }`) instead.
*Why:* the config JSON Schema, the documentation tables, validation with "did you mean" hints and the
MCP descriptions are all generated from the same data, with no dependency and nothing to convert.

**D4. Dependencies.** Added `yaml` (to find positions in YAML text). Removed `yaml-cfn`, `deepmerge`,
`lodash.isequal`, `lodash.uniq`. SHA-256 is implemented in the engine so it has no dependency on
Node's `crypto` and runs in a browser. The CLI uses Node's built-in argument parser. Node.js 22.13 is
the minimum.

**D5. An own layout engine, not ELK.** Import lays diagrams out with a small layered layout written
for it. *Why:* ELK is a large dependency for one command. *To change:* `src/core/import/layout.ts`
has one entry point.

## Reading diagrams

**D6. HTML or plain text.** A label is treated as HTML when the shape has `html=1` or the text
contains a tag; otherwise it is plain text and its line breaks are kept. draw.io stores both forms.

**D7. Unknown properties are errors.** A property on a recognised shape that is not a setting of its
kind is AVZ203, with a suggestion, as the plan's diagnostic table says. Properties draw.io itself
uses (`tooltip`, `link`, `placeholders`, `tags`) and any property starting with `x-` are ignored, so
you can keep notes on shapes.

**D8. Limits.** Files over 20 MB and pages over 50 MB after decompression are refused (AVZ103). Files
that declare XML entities are refused rather than expanded (AVZ101).

**D9. Names.** `Get Items` becomes `GetItems`. Names that are already letters and digits are kept
exactly, so adopted projects keep their logical IDs. HTTP endpoints and schedules keep the 0.0.x
rule (letters and digits only, no re-capitalising), because their names appear in event keys of
existing templates: `GET /items` gives the event `GETitemsApi`, as before.

**D10. Name clashes.** When two new shapes of different kinds have the same name, the one whose kind
sorts first keeps the plain name and the other gets its kind added (`Orders`, `OrdersQueue`), with
the warning AVZ205. The result is recorded in the lock file, so it never changes afterwards.

**D11. Runtime retirement is judged against a fixed date.** "Retired" and "retiring soon" are
decided against a constant in the code (`RUNTIME_REFERENCE_DATE`, 27 December 2026), not today's
date. *Why:* the plan's rule "same input, same output" rules out reading the clock. *Cost:* the date
and the table in `src/core/config.ts` (`RUNTIME_END_OF_LIFE`) need updating with each release. The table
was copied on that date from the two tables in the Lambda documentation: supported runtimes and
deprecated runtimes. It holds two dates for each runtime: when support ends, and when AWS stops
accepting new functions on it, which can be more than a year later. The messages say which has passed.

## Templates

**D12. Defaults that changed from 0.0.x.**

- Runtime `nodejs26.x` (was `nodejs14.x`), and `python3.15` for Python. Memory stays 128 MB and timeout 29 s.
- Buckets get `DeletionPolicy: Retain`, as tables always had.
- The `EnvironmentName` parameter gets the default `dev`, so `sam validate` and a first deploy work
  without parameters.
- `AWS_NODEJS_CONNECTION_REUSE_ENABLED` is no longer written (it only affected SDK v2). It is left
  alone where it already exists.
- Empty `Policies`, `Environment` and `Events` blocks are no longer written.

**D13. One policy entry per permission.** Each grant is its own item in a function's `Policies`, so
adding or removing an arrow adds or removes exactly one item, and policies you add yourself are
never disturbed.

**D14. Queue visibility is raised automatically.** Lambda refuses a queue trigger when the function
timeout is longer than the queue's visibility timeout. If you did not set `visibility` and a
consumer's timeout is over 30 s, aws-viz sets visibility to six times the timeout. If you set it too
low yourself, that is the warning AVZ313.

**D15. S3 events through EventBridge when there would be a cycle** (plan F-10), and also when the
bucket and the function are in different nested stacks. The note AVZ303 says the event format differs.

**D16. WebSocket deployments.** The deployment's logical ID ends in a hash of the routes, as the
plan describes, so new routes go live. Invoke permissions are limited to the API's ARN.

**D17. Environments are one template with lookups.** Values that differ by environment become
`Fn::FindInMap` lookups in a `Mappings` table keyed by the `EnvironmentName` parameter. *Why:* one
template that deploys everywhere is simpler to review than one per environment. *Limit:* only single
values that exist in every environment can differ; anything else is AVZ214.

**D18. Nested stacks sit beside the main template.** A stack box named "Orders" becomes
`template.Orders.yaml`, as an `AWS::Serverless::Application`. *Why beside, not in a folder:* `CodeUri`
paths are relative to the template file. SAM needs an HTTP API, or a bucket that notifies a function
directly, in the same template as the function, so those cases are errors (AVZ213) with the way out.
Moving a table or bucket between stacks needs `--allow-remove`, because CloudFormation would delete
it and create an empty one.

**D19. VPCs.** A VPC group creates private subnets in two zones. With `nat=false` (the default) it
creates a gateway endpoint for S3 and DynamoDB and an interface endpoint for each other service the
functions inside actually call; with `nat=true` it creates one NAT gateway instead. *Why endpoints
by default:* cost, and no route to the internet. `external=vpc-…` with `subnets=…` uses an existing VPC.

**D20. Databases use a managed password.** Aurora clusters are created with
`ManageMasterUserPassword`, so no password is ever in the template or the diagram. They must be
inside a VPC and are reachable only from functions with an arrow to them.

## Regeneration

**D21. Removing a resource removes all of it.** When a shape is removed, the whole resource leaves
the template, including properties you added to it by hand. The plan shows the removal first.
Anything stateful still needs `--allow-remove`.

**D22. When you delete a value aws-viz wrote, it stays deleted** unless the diagram later wants a
different value, which is reported as a conflict.

**D23. Adoption starts from what is in the template.** `adopt` records the current values as the
starting point, so the next plan shows every correction as an ordinary change you can read before
accepting. Policies written by 0.0.x (`DynamoDBCrudPolicy` and the like) are recognised and replaced
by exact permissions; any other policy on the function is left alone. Resources that are not in the
diagram are listed and never removed unless you pass `--prune`.

**D24. Adopted projects keep webpack.** If `webpack.config.ts` exists when a project is adopted, the
lock file records `build: webpack`, and `CodeUri`, `Handler`, scripts and dev dependencies are left
as they are. New projects use SAM's esbuild support.

**D25. Existing SDK v2 handlers are not converted.** Handler files are yours and are never modified.
The warning AVZ410 names handlers that import `aws-sdk`, because they will not start on current
runtimes; the migration guide gives two fixes. See open question 4.

**D26. The 0.0.x API never removes on its first run.** `AWSViz.updateWorkspace` on a project without
a lock file adopts it and applies additions and corrections, but keeps anything it would remove
until the next run.

**D27. `rename` works through the diagram.** It sets the new label and a `logicalId` property on the
shape, then plans normally: the old resource is removed and a new one added, with the usual
confirmation for stateful resources. Your handler folder is moved and its imports updated.

**D28. Conflicts exit with code 3**, errors with 1, even though a conflict is also listed as the
diagnostic AVZ402.

## Generated projects

**D29. Environment values are read when first used**, through getters (`env.itemsTableName`), not at
import as in the plan's sketch. *Why:* the starter tests can import a handler without setting every
variable.

**D30. One client per service**, exported from the generated file (`dynamodb`, `s3`, `sqs`, …), not
one per target as in the plan's sketch. The table name, queue URL and so on are in `env`.

**D31. Starter tests use vitest; sample events are in `events/`.** They are offered once: delete one
and it is not created again. A missing handler file *is* created again, because the build needs it.

**D52. Generated versions sit in one file, `src/core/emit/versions.ts`.** They were spread over six, and the
drift check had fallen behind the deployment pipeline. The Terraform provider must be 6.58 or later: older
versions refuse the runtimes `nodejs26.x` and `python3.15`, and before 6.37 removing one index written with
`key_schema` deleted them all.

**D32. Python.** `handler.py` is yours; `aws_viz_generated.py` beside it is rewritten. It sits in the
handler folder, not in `src/generated`, because SAM packages one folder per Python function.

## Command line

**D33. `generate` needs `--yes` when there is no terminal.** In CI it refuses rather than writing
unasked; `--check` is the CI mode.

**D34. `deploy` runs your own tools.** It runs `sam build`, `sam deploy --no-execute-changeset`,
reads the change set with `aws cloudformation describe-change-set`, asks, then executes it. It was
tested with stand-ins for `sam` and `aws`, not against AWS.

**D35. Plugins are off unless asked for** (`--plugins`, or a trusted workspace in VS Code). How
the GitHub Action, the MCP server and the playground ask is in D46 to D48.

**D42. Languages and targets are definitions, like services.** TypeScript, Python, SAM, CDK and Terraform
are registered in the catalog through the interfaces a plugin uses, so there is one way to add another.
`target` and `handlers.language` are therefore checked when planning, not when the config is read. The
change plan is still worked out from the SAM template for every target: a target only writes files.

**D43. CDK and Terraform write a service outside the original nine only when it says how** (`emit.cdk`,
`emit.terraform`). The other built-in services have not been given these entries, because each needs
checking with the real tools; they are reported as AVZ413, as before.

**D44. A VPC box is reported by CDK and Terraform.** It used to be dropped without a message, which
created its functions outside the VPC.

**D45. What a plugin says about cost, simulation, metrics and import sits on the kind or the arrow**
(`cost`, `simulate`, `live`, `import`), beside `emit`, so that everything about a service is in one place.
An answer that can't be used, or a hook that throws, takes out only its own part and is reported. Numbers
from a plugin are marked as not checked by aws-viz. aws-viz still filters secrets out of what a plugin
reads from Terraform state. The built-in services keep their own code for these four.

**D46. The GitHub Action loads plugins for the repository's own branches, not for forks** (`plugins: auto`).
Whoever can push a branch can already run code in a workflow, so this adds no right; a fork can't, so for a
fork it takes `plugins: true`. The action installs a project's packages only if it needs a plugin from
them, with `npm ci` and without install scripts. `aws-viz ci report` itself still needs `--plugins`.

**D47. The MCP server loads plugins once, at the start, with `--plugins`.** The configurations we document
have it. No tool can turn plugins on, and one added to the config later waits for a restart, because an
assistant can edit the config: otherwise it could run code nobody approved. While plugins are on, standard
output belongs to the protocol and everything else printed goes to standard error.

**D52. The MCP server speaks the new protocol version and the older ones, in one process.** A request that
carries its own version (2026-07-28) is answered from that request alone; any other is answered as before.
Older assistants keep working, and the server still has no dependency. Clients may keep the list of tools for
five minutes and may not share it, because it depends on the project's plugins and on `--read-only`. The
versions are in `src/mcp/server.ts` and were checked against the published specification.

**D48. The playground runs a plugin file the person chooses,** and can be built with plugins inside. For
this its policy allows scripts with a `blob:` address, which only script that already runs can create.
`connect-src 'none'` stays and also holds for plugins. A plugin could still send the browser to another
address, so the page says to choose only files you trust. The public playground has no plugins built in.

**D49. A comparison with a commit reads the whole project as it was then:** diagrams, config, lock file and
templates. A deleted diagram shows as removed, and a changed default shows as a change. A resource whose
logical ID or nested stack changes counts as replaced, because CloudFormation creates a new, empty one. If you
name diagrams, only those are compared. Plugins are the ones installed now.

**D51. What loses data is decided from the template, not from the shape.** One shape can create several
resources, and one setting can force a replacement. Changing the key of a table, adding `fifo` to a queue or
turning off `dlq` therefore needs `--allow-remove` (AVZ403, AVZ404), or the approval label on a pull request.
Log groups are left out: they go with the function or service they belong to.

**D50. `watch --write` stops if a removal can't be avoided.** With SAM, what is no longer drawn stays in the
templates, nested ones too. CDK and Terraform files are written anew, so there the run is refused (AVZ403).

**D53. The package is made of ES modules.** Node.js 22.13 and later can still `require()` it. The VS Code
extension bundles it into one CommonJS file, so nothing that `src/index.ts` exports may use top-level `await` or
`import.meta`; `packaging.spec.ts` checks that. Plugins are loaded with `createRequire`, which takes both module
formats and keeps the API synchronous. A lint rule refuses `require` and `__dirname`, because TypeScript does
not report them.

## Releases and CI

**D36. Beta tags.** `vX.Y.Z-beta.N` publishes to npm under the `next` dist-tag. The workflow file
keeps its name. Whether `npm stage publish` accepts `--tag` could not be checked from here; see open
question 7.

**D37. CI.** Pull requests run lint and types, tests on Linux (Node 22, 24, 26), Windows and macOS,
and the generated-output checks. A nightly job runs the random tests with many more cases against
the newest cfn-lint.

**D38. Snapshot tests were deleted**, not updated: they had locked in several defects. Tests now
assert behaviour.

## Later features

**D39. Review rule severities and thresholds** not given in the plan were chosen and are listed in
the generated diagnostics pages. "Too many responsibilities" (AVZ544) means more than six connected
resources. Three rules (AVZ507, AVZ509, AVZ533) are defined but report nothing yet.

**D40. Icons.** The renderers draw simple shapes of their own. AWS's architecture icons are not
bundled, because their terms were not checked (the plan says to use neutral icons if in doubt).

**D41. Prices** come from AWS's public price list, extracted into a dated data file by
`scripts/update-prices.js`; a weekly workflow opens a pull request when they change. Each price is
the first tier that is not free. With no usage given, an estimate is a low/medium/high range, never
one number.
