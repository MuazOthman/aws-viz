# Migrating from 0.0.x

Projects made with aws-viz 0.0.x keep working. This page lists what changes and how to move.

## Move an existing project

```bash
npx @muazothman/aws-viz adopt
```

```bash
npx @muazothman/aws-viz plan
```

`adopt` matches the template to the diagram and writes `aws-viz.lock.json`. It changes nothing else.

The first `plan` then lists what aws-viz would now correct. Typical entries:

- The default runtime moves from `nodejs14.x`, which Lambda no longer accepts, to `nodejs26.x`.
- Broad policies such as `DynamoDBCrudPolicy` are replaced by the exact actions each arrow needs.
- Topic → Queue and Topic → Function arrows get the subscriptions that were missing.
- An unlabelled Bucket → Function arrow gets `s3:ObjectCreated:*` instead of an empty event list.

Read the plan before you accept it. To keep a value as it is in the template, pass `--keep-mine <path>`, for
example `--keep-mine /Globals/Function/Runtime`.

Settings of a table that you changed by hand (keys, attributes, indexes, billing, encryption, stream) are kept, as
0.0.x kept them. If a property on the shape asks for something else, that is a conflict.

Resources that are in the template but not in the diagram (leftovers from earlier renames, or things
you added) are listed as [AVZ406](diagnostics/AVZ406.md) and left alone. Remove a leftover with
`--prune <LogicalId>`; one that holds data also needs `--allow-remove <LogicalId>`. One that something still uses,
such as the role of a function, is not a leftover.

## Existing handlers and AWS SDK v2

aws-viz never modifies a handler file. Handlers written by 0.0.x import `aws-sdk` (version 2), and
the generated `webpack.config.ts` leaves `aws-sdk` out of the bundle, because old runtimes included
it. Node.js 18 and later runtimes do not include it, so **after the runtime moves, those handlers
fail at start-up until you do one of these:**

1. Quick fix: add `aws-sdk` to `dependencies`, and remove `'aws-sdk'` from `externals` in
   `webpack.config.ts`, so it is bundled.
2. Better: move the handler to AWS SDK v3. `src/generated/<Function>.ts` already exports v3 clients
   and the environment names; import them and replace the v2 calls.

`plan` warns about this ([AVZ410](diagnostics/AVZ410.md)) and names the handlers, until you have done one of them.

## What stays the same

| 0.0.x | Now |
|---|---|
| `new AWSViz(options)`, `listFilesToBeUpdated`, `updateWorkspace` | Same signatures, new engine. Without a lock file, the first run adopts the project and removes nothing |
| `aws-viz.config.json` with `readerOptions` and `codeGeneratorOptions` | Works as it is. `aws-viz config upgrade` rewrites it in the new format |
| Colour mappings for runtime and API type | Still supported, under `legacy` in the new format |
| `ignoreBusNamePattern` | Still supported. The `external` property on a shape is the replacement |
| `afterAppCompiled` callback | Still called, with the old model shape |
| Webpack-based projects | Keep their webpack build, `CodeUri` and `Handler` |
| Handler files | Never modified |

## What breaks

- **Subclassing `SAMGenerator.CodeGenerator` or `TSGenerator.CodeGenerator`.** These classes are gone.
  To add services or change output, write a plugin: see [Extending aws-viz](extending.md).
- **`Diagram.Model.Application` is read-only.** `registerComponent`, `registerConnection` and
  `merge` are gone; the model is built by the engine.
- **Errors are reported, not ignored.** A diagram that 0.0.x read silently may now stop with an error:
  an unnamed function ([AVZ202](diagnostics/AVZ202.md)), an arrow between kinds that can't be
  connected ([AVZ301](diagnostics/AVZ301.md)), an event rule with no filter
  ([AVZ305](diagnostics/AVZ305.md)). Each message says what to change.
- **WebSocket APIs are recognised from the diagram.** A colour mapping is no longer needed; it still
  works as an override.
- **Node.js 22.13 or later** is needed to run aws-viz.
- **The package is made of ES modules.** `require('@muazothman/aws-viz')` still works. A CommonJS TypeScript
  project with `"module": "node16"` needs `"nodenext"` instead (TypeScript 5.8 or later). Files under `dist/`
  can no longer be imported on their own.

## New projects

New projects use SAM's built-in esbuild support in place of webpack, AWS SDK v3, and handlers split
into your file and a generated file. See [Getting started](getting-started.md).
