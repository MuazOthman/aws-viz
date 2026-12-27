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

**D9. Names.** `Get Items` becomes `GetItems`. A new project capitalises each word, so `users`
becomes `Users`. Without a lock file, a resource of the same type in the template keeps its name, so adopted
projects keep their logical IDs. HTTP endpoints and schedules keep the 0.0.x
rule (letters and digits only, no re-capitalising), because their names appear in event keys of
existing templates: `GET /items` gives the event `GETitemsApi`, as before.

**D10. Name clashes.** When two new shapes of different kinds have the same name, the one whose kind
sorts first keeps the plain name and the other gets its kind added (`Orders`, `OrdersQueue`), with
the warning AVZ205. The result is recorded in the lock file, so it never changes afterwards. Labels are compared
in full except for case and extra spaces, and routes by method and path. A name that belongs to a deployed resource
of another type counts as taken, because CloudFormation refuses a type change under one logical ID.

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

**D34. `deploy` runs your own tools and never deletes data unasked for.** It runs `sam build` and
`sam deploy --no-execute-changeset`, reads the change set, asks, executes it and waits. A change set that would or
could delete data, or can't be read, needs `--allow-data-loss`; answering yes is not enough. SAM's change set says
nothing about the inside of nested stacks, so a second one that includes them is made, read and deleted. It was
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

**D54. The MCP server speaks the new protocol version and the older ones, in one process.** A request that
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
templates, nested ones too. CDK and Terraform files are written anew, so there the run is refused (AVZ403). A drawn
shape that stops creating its resource, for example a topic newly marked `external`, is treated the same way.

**D53. The package is made of ES modules.** Node.js 22.13 and later can still `require()` it. The VS Code
extension bundles it into one CommonJS file, so nothing that `src/index.ts` exports may use top-level `await` or
`import.meta`; `packaging.spec.ts` checks that. Plugins are loaded with `createRequire`, which takes both module
formats and keeps the API synchronous. A lint rule refuses `require` and `__dirname`, because TypeScript does
not report them.

## Decisions from the review

Made while fixing what the review of 0.1.0 found. Some narrow or extend an earlier decision and say so.

**D55. An event or an output goes as a whole.** When its arrow is deleted, hand-made changes in it go too, as
with a resource (D21), and AVZ421 shows them, because what would be left has no `Type` or `Value`. If you
changed that `Type` or `Value` yourself, it is yours and stays.

**D56. What you deleted by hand comes back whole or not at all.** If the diagram wants something new in it, that
is one conflict for the resource or event, and `--accept-diagram` writes all of it.

**D57. The permissions in a plan are read from the template before and after the merge,** not from the lock
file, so an edited or hand-written policy counts as it is.

**D58. Changing the target asks about hand edits once.** The lock file records a target that writes files of its
own (`project.target`; missing means SAM). The first plan after a change compares the old templates with the
lock file and stops with AVZ425 until each edit is confirmed with `--accept-diagram`. *Why that option:*
dropping your edit in favour of the diagram is what it already means. `switch --yes` only sets the target;
nothing is lost until `generate`, which stops.

**D59. `--prune` follows D21.** A resource with data that `--prune` names also needs `--allow-remove`, even if
it would be retained.

**D60. A resource that changes template takes hand edits along** as a three-way merge of its old place with the
new one. A renamed stack box moves the whole file. Comments inside a single moved resource are lost, and the
plan says so.

**D61. Amends D23: table properties are the exception on adoption.** 0.0.x wrote them once and never again, so
what differs from its defaults is an edit, and is kept or is a conflict. It rewrote all other values it managed
on every run, so those are still shown as corrections.

**D62. `--keep-mine <path>` keeps any value it names; `*` settles conflicts only.** With `*` for everything, one
option would silently hold back every change from the diagram and record it as done.

**D63. `lock --repair` trusts the old lock file for names, the template for values.** Without a readable lock
file it stops when a shape may be a renamed resource (AVZ427); `logicalId` on the shape answers.

**D64. A new generated value for a secret counts as data loss** (AVZ404), although CloudFormation changes it in
place.

**D65.** Boxes that create something (VPC, nested stack) are in the lock file under `containers`. Replacing one
is a warning (AVZ222), but an error when the lock file is older than that record, because then the upgrade
itself may be the cause.

**D66.** Shapes an older version joined are split, and for resources with data that is an error until confirmed
with `logicalId` or the same label (AVZ220).

**D67.** The lock file says which diagrams a project was made from. A run that leaves out one that still exists
stops (AVZ230), because nobody took its shapes out of a diagram. The 0.0.x API reads those diagrams too, because
there calls always added up. A diagram that was deleted is not asked about. `validate`, and `ci report` with
named diagrams, do not report it.

**D68.** An endpoint is a WebSocket API only if something says so: a route key, an arrow from a function to it,
or `apiType`. A wrong guess created a second API beside the real one.

**D69.** Names with `__proto__`, `constructor` or `prototype` are refused, and nested values are built from own
properties only. Either would do; both are there because the names come from pull requests.

**D70. Loops are looked for in the finished template,** as a graph of what refers to what after the SAM
transform, because an arrow sees only its two ends. Functions that call each other are refused, not given fixed
names: a fixed name would replace deployed functions. Terraform is left out, because it creates policies and
notifications on their own.

**D71. A generated name that is taken gets a hash, and the lock file decides who keeps the plain one.** Only the
clashing resource gets a new name.

**D72. Across stacks a queue or topic policy admits all rules of the event bus,** not the one rule: the rule's
stack already needs the target's stack, so naming the rule would be a loop.

**D73. `spa=true` has two forms.** Error responses where the distribution serves only buckets, as before, and a
CloudFront Function where it also serves an API, because error responses apply to the whole distribution.

**D74. Labels are made safe where a function is described.** `describeFunction` gives every language, also one
from a plugin, labels that can be pasted into a comment or docstring. A backslash becomes `/`, because Python
and Java read it even there. In a string literal a language must still escape them.

**D75. A target without nested stacks is planned as one stack.** The lock file then has no nested stacks.
Leaving a nested stack whose template file exists needs `--allow-remove`. The old template files are left, as
`template.yaml` is, with the warning AVZ434.

**D76. The style of the HTTP API of a CDK app is in the lock file** (`project.httpApi`), because CloudFormation
creates the API again when it changes. It is forgotten when the target is SAM.

**D77. Python packages in CDK are installed with pip for Lambda's platform, and in a container only when that
fails.** Most packages have wheels, so most people don't need Docker.

**D78. `switch` counts every nested stack as holding data.** Its template is not read; a false stop costs a
look, a false go-ahead costs the data.

**D79. Code paths in a template are relative to the template,** rather than passing `--base-dir`, so that every
SAM command works without options.

**D80. Shared helper files get another name only when a function has theirs,** so existing imports of
`src/generated/runtime` keep working.

**D81. Import marks what it can't hand over.** For each arrow, import works out with the normal emitters what
aws-viz would write and compares it with the template. Same event, other name: the arrow carries
`aws-viz.event`. A second resource, or anything wider than the original: the arrow carries `aws-viz.existing`,
and nothing is written for it. The marks are in the diagram, not in the lock file, so they are visible, reviewed
and work without a lock. Review, cost and simulation do see marked arrows (D97).

**D82. Taking over a template keeps what the diagram has no words for.** This narrows D23: bus names, CORS
rules, indexes that can't be expressed and tags the diagram lacks are not corrected. The lock file records them
under `kept`, with a hash, so that drift can tell them from later hand edits.

**D83. Values of variables in Terraform state are not copied unless asked for.** No list of patterns recognises
every secret, and diagrams are shared.

**D84. An incomplete drift check is not agreement.** It exits with 1, or with 2 if it found differences all the
same. Acceptances about AWS belong to one stack and region.

**D85. Plain Lambda functions are not converted.** The two types have different properties and code settings; an
explanation is safer than a guess.

**D86. What the pull request report compares with.** GitHub's merge commit has the base branch as its first
parent, so that is the base. If something else is checked out, it is the merge base. The base commit in GitHub's
event is only a fallback, with a warning, because it stays the same when the base branch moves.

**D87. The review looks at the template on disk where there is one.** A value missing there counts as missing,
even if aws-viz would have written it, because a deleted value stays deleted (D22). After a change of the
diagram the review can therefore report something until `generate` has run.

**D88. A comparison lists what no shape explains.** New and removed template resources are listed unless their
shape is new, gone or replaced as a whole; a changed one only if no change of its shape or arrows can explain
it. Values by environment are always listed. A plain group changes only the drawing, so what is in it is not
marked as changed.

**D89. Whether a report comes from a fork is decided from GitHub's event only.** The artifact and the pull
request it names are not proof: a fork can have the same head commit.

**D90. The price file changes only with its content.** New versions and dates of the price lists alone are
ignored, so its date is that of the last list that changed something.

**D91. The hash of a plan covers the settings and the output,** not only the files read, so an approval holds
for exactly one plan.

**D92. Editing a diagram inside a picture changes only the diagram.** The picture shows the old label until
draw.io saves the file.

**D93. Loops in the cost estimate.** An arrow is cut where a loop comes back to the row being worked out, and
each row is worked out as if it were alone, so names don't matter. A loop with no usage given starts at an
endpoint, or at a bucket a client uploads to. Where following every way through the loops would take more than
20,000 steps, no arrow inside the group is counted.

**D94. A usage value with a word that is not known is refused.** Skipping it read '100 rps' as 100 a month. A
bare number is per month.

**D95. A SAM template that comes back into use is not trusted.** After another target, the lock file describes
files of that target, so an old value in `template.yaml` can't be told from a hand edit. Each difference stops
the plan once (AVZ445). `--accept-diagram '*'` updates what the diagram has a value for, but what only the file
has is removed only when its path is named.

**D96. Access by hand is followed to who gets it.** A role or policy that is a resource of its own counts for
the drawn functions that use it (AVZ510). What belongs to no drawn function is a finding of its own (AVZ525), a
warning, because notes are not shown on a pull request.

**D97.** What only shows part of the template is in the model with `existing`, and `managedModel()` takes it out
for everything that writes. Its `grants` are empty, because the template can allow less than an arrow would.
Settings are inferred without it, so that it never changes what is generated.

**D98.** On taking over a template, only resources of the types aws-viz 0.0.x wrote are corrected. Every other
resource is somebody's own: a value that differs, or that aws-viz would only add by default, is kept and
recorded under `kept` in the lock file.

**D99.** A target that writes only what a plain blueprint has says so with `partial: true`. What it leaves out
never stops a plan, unless the last run was with SAM: then a deployed stack may still have it. A plugin target
without the flag is taken to write everything, because a needless question is safer than a silent loss.

**D100.** Boxes with one label and two recorded IDs stay two, with a warning. Joining them would delete a
network, so it takes the same logicalId on both.

**D101.** `lock --repair` means there was a lock file, so a possible rename of something with data is an error.
`generate` treats it the same way. `adopt` is for projects that never had one, and the 0.0.x API can't ask, so there
it is a warning.

**D102.** `deploy` keeps a list of types that hold no data, not only one of types that do. A type on neither
list counts as holding data, because a wrong refusal costs one flag and a wrong go-ahead costs the data. A test
reads every type aws-viz writes from the source and fails if one is on neither list.

**D103.** Loops between resources are looked for after the merge, in the templates as they will be written
(`src/core/emit/loops.ts`), because hand edits win and can break or close a loop. A loop with nothing in it that
aws-viz writes is not reported. For CDK, whose edits are in code, what the output leaves out is taken out first.
`emitSam` and `splitStacks` by themselves no longer report loops.

**D104. The lock file remembers what aws-viz wrote to a template that is not in use.** While a target without a
template is used, the lock file keeps `kept`, and `written`: hashes of the policies and other list items aws-viz
wrote to the SAM template. Only those can go with `--accept-diagram '*'` afterwards; an unknown item counts as
the user's. This extends D95.

**D105. A value already in the template wins over a default, and is a conflict with a value the diagram sets.**
Drift lists what stays without having been announced. This extends D98.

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
