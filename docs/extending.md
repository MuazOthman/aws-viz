# Extending aws-viz

A plugin can add AWS services, infrastructure-as-code frameworks and programming languages. It is a plain
object, usually an npm package, and needs no change to aws-viz:

```js
export default {
  name: 'aws-viz-plugin-mine',
  kinds: [],       // AWS services and constructs
  rules: [],       // arrows between them
  targets: [],     // frameworks: Pulumi, CDK for C#, the Serverless Framework
  languages: [],   // for function code: C#, Java, Go
  reviewRules: [], // architecture rules
};
```

Name it in `plugins` in `aws-viz.config.json`: the name of an installed package, or a file of the project
such as `"./plugins/mine.mjs"`.

A plugin can be an ES module with a default export, as here, or CommonJS with `module.exports`. Give a single
file the ending `.mjs` or `.cjs`; a package can say `"type": "module"` in its `package.json`.

## Loading plugins

Plugins run code, with the permissions of whoever runs aws-viz. So they are loaded only when you ask:

| Where | How | |
|---|---|---|
| Command line | `--plugins` | Without it, the plan has a warning for each plugin that was left out |
| VS Code | Trust the workspace | |
| GitHub Action | On for branches of your own repository | Not for pull requests from forks unless you set `plugins: true`. See the [action's README](https://github.com/MuazOthman/aws-viz/blob/master/action/README.md#plugins) |
| MCP server | `aws-viz mcp --plugins` | Loaded once, when the server starts. Restart it after you change `plugins` |
| Playground | Choose the file under "Plugins" | One JavaScript file, CommonJS or an ES module, that needs nothing but aws-viz itself |

To host a playground with your plugins in it, build it with them. They must not need Node.js:

```bash
node playground/build.mjs --plugin ./plugins/mine.mjs --plugin aws-viz-plugin-other
```

## How the parts fit

The three axes are independent. A service does not know the languages, a language does not know the
frameworks, and a framework does not know either. Each says what it needs in neutral terms:

```
diagram ─▶ model ─┬─▶ services describe themselves as CloudFormation ─┬─▶ target ─▶ project files
                  └─▶ functions are described neutrally ─▶ language ──┘
```

Worked examples, which are part of the tests:

| Example | Adds |
|---|---|
| [`plugin-example`](https://github.com/MuazOthman/aws-viz/tree/master/examples/plugin-example) | A service: Amazon Location place indexes, for every target, with cost, simulation, metrics and import |
| [`plugin-java`](https://github.com/MuazOthman/aws-viz/tree/master/examples/plugin-java) | A language: Java with Maven |
| [`plugin-serverless-framework`](https://github.com/MuazOthman/aws-viz/tree/master/examples/plugin-serverless-framework) | A framework: the Serverless Framework |

The types are exported by the package: `Plugin`, `KindDefinition`, `ConnectionRule`, `TargetDefinition`,
`TargetContext`, `LanguageDefinition`, `FunctionDescription`, `KindCost`, `KindSimulation`, `KindLive`,
`KindImport`, `RuleCost`, `RuleSimulation`, `RuleImport`.

## Adding an AWS service

A **kind** says which shapes mean the service, its settings, and how it is created. A **rule** says what
an arrow means: `resolve` computes exact permissions, once, for every output.

`emit.sam` describes the service as CloudFormation. It is always needed: the change plan is worked out
from it whatever the target. Then say how other targets write it:

| Entry in `emit` | Meaning |
|---|---|
| `sam(resource, ctx)` | Adds CloudFormation or SAM to the template |
| `cdk: 'cloudformation'` | The CDK app creates the CloudFormation resources `sam` describes |
| `terraform(resource, ctx)` | Returns `{ hcl, attributes }`: the blocks, and what `${Name}` and `${Name.Arn}` mean in them |
| Any other name | For a target from a plugin that has a convention of its own |

A rule has the same entries, and `terraform` returns only HCL (or `''`). Permissions and environment
variables are carried over without it. A service or arrow with no entry is reported as
[AVZ413](diagnostics/AVZ413.md), never dropped silently; so is one marked `'cloudformation'` that uses
something only the SAM transform understands, such as `Events` of a function.

If the service holds data, set `stateful: true`, its `cfnTypes`, and `createOnly`: the properties
CloudFormation can't change in place. Changing one of those then needs confirmation, as removing it does.

For code in functions, `sdk` holds the client for TypeScript and Python, and `sdk.languages.java` (or any
other name) the client for other languages. `trigger` on a rule describes the event a function receives.

### Cost, simulation, metrics and import

Four more fields say how the service behaves once it exists. All are optional. They are plain functions of
the diagram: they can't read AWS or files.

| Command | On the kind | On the arrow |
|---|---|---|
| `cost` | `cost`: the usage names people can write as `cost.<name>`, a price model, and where the prices come from | `cost.feeds`: how usage at one end becomes usage at the other |
| `simulate` | `simulate.capacity`: its limits. `whileUnavailable`: what is kept when it is down | `simulate.follow`: whether an event passes, and what arrives. `delivery`, `load` and `failure`: retries, batches, what is lost |
| `live` | `live.metrics`: its CloudWatch metrics. `failureOf` marks one that counts failures. `live.judge` decides the health if that is not enough | |
| `import` | `import.settings`: settings from CloudFormation properties. `import.terraform`: how a Terraform resource maps to CloudFormation | `import.arrows`: how to recognise the arrow, for example from an event source mapping |

```js
{
  kind: 'example.location.placeindex',
  cost: {
    usage: [{ name: 'searches', type: 'rate', doc: 'Searches.', example: '1M/month' }],
    priceSource: 'the AWS price list, read on 2026-12-01.',
    estimate: (resource, ctx) => ({ usd: (use) => (use('searches') / 1000) * 0.5 }),
  },
  import: {
    settings: (r) => ({ provider: r.properties.DataSource }),
    terraform: {
      aws_location_place_index: {
        arn: 'index_arn',
        read: (r, ctx) => ({ type: 'AWS::Location::PlaceIndex', properties: { DataSource: r.attributes.data_source } }),
      },
    },
  },
}
```

Usage flows both ways between built-in services and yours: a function's invocations can become searches,
and records in your stream can become invocations. The same holds for events and load in `simulate`.

- Arrows from a function are found from its permissions, without `import.arrows`.
- An arrow found by `import.arrows` stays connected to `generate` when its rule writes a resource of the same logical ID and
  type. Otherwise the arrow only shows what the template has, so that nothing is created twice.
- For `import`, a kind needs `cfnTypes`: Terraform state is first rewritten as CloudFormation.
- Values Terraform marks as sensitive never reach the plugin, and what looks like a secret in its answer is
  left out.
- Reports say which prices, limits and behaviour come from a plugin, because aws-viz has not checked them.
- A function that throws loses only its own part, and the output says so.
- A plugin can't replace how aws-viz reads a Terraform type it already knows.

## Adding a framework

A **target** has a `name`, a `title` and `emit(ctx)`, which returns files:

- `generated` files are rewritten on every run. `scaffolds` are created once and are the person's own.
  Keep the two apart, so that nothing has to be merged.
- `dependencies`, `devDependencies` and `scripts` go to `package.json` in projects that have one. Set
  `npm: true` if the framework itself needs it.

What `ctx` offers, besides the model:

| | Use it for |
|---|---|
| `ctx.blueprint()` | A framework with constructs of its own (CDK for C#, Pulumi). Functions, roles, triggers and data stores as plain data, with nothing left to the SAM transform |
| `ctx.blueprint({ cloudFormation: true })` | A framework that also accepts raw CloudFormation. Every other service is then in `cloudFormation` |
| `ctx.template` | The finished SAM template as data |
| `ctx.artifactOf(fn)` | Where a function's code is and how it is packaged, in any language |
| `environments: true` on the target | Saying that you write the lookups and `Mappings` of `ctx.template`. Without it, values that differ by environment are an error |
| `partial: true` on the target | Saying that your output has only what a plain `ctx.blueprint()` has: other services and VPC boxes are left out. A plan then does not stop because of what would happen to them |
| `httpApi` in the result, and `ctx.httpApi` | Remembering in the lock file whether the HTTP API is written as routes or as an OpenAPI document. Changing it gives a deployed API a new address |
| `ctx.unsupported(message, on)` | Reporting what the target leaves out |

References in a blueprint are `Fn::Sub` strings such as `${Orders.Arn}`. `parseSub` splits them into parts.

Plans, confirmation before data is removed, the lock file and permission reports work for a new target
without further code, because they come from the model. `aws-viz deploy` runs SAM only; for other targets
it shows the command in `deploy`.

## Adding a programming language

A **language** has:

| | |
|---|---|
| `matches(runtime)`, `defaultRuntime` | Which Lambda runtimes it runs on |
| `artifact(fn, config)` | Where the code is: for `sam build`, and for targets that upload a finished folder or archive. Paths are relative to the project folder |
| `emit(description, out, ctx)` | Writes the files of one function |
| `finish(functions, out, ctx)` | Files shared by all functions, such as a solution file |
| `contracts(...)` | Types for the event schemas a function uses |
| `package` | How the Terraform build script packages it |
| `endOfLife` | Dates of runtimes, for the warnings AVZ210 and AVZ511. They win over the built-in ones |
| `gitignore`, `cdkRuntimeFamily`, `npm` | Smaller facts |

`description` lists the function's `triggers` (what invokes it), `targets` (what it uses, with the name of
the environment variable) and a sample event. It is the same for every language.
Labels in it, and `what` of a trigger, can be pasted into a comment or a docstring as they are: they are on one line and
can't end it. In a string literal they still need escaping.

`endOfLife` maps a runtime to `{ supportEnds, creationBlocked }`: the day its support ends, and the day from
which no new functions can be created on it. A plain date, such as `'2029-06-30'`, means that both happen on
that day. The dates of AWS's own runtimes are built in, so most languages can leave this out.

Follow the split the built-in languages use: a generated file with clients and names, which is rewritten,
and a handler that is written once. List files a person may delete in `out.optional`.

For C#, `artifact` would return the handler `MyFunction::MyFunction.Function::Handle`, the project folder for
SAM, and the publish folder for the others.

## What a plugin can't add yet

- `switch` compares SAM with CDK only.
- A setting for the config file other than `defaults` for its kinds.
