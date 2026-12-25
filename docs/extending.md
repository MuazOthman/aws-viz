# Extending aws-viz

A plugin can add AWS services, infrastructure-as-code frameworks and programming languages. It is a plain
object, usually an npm package, and needs no change to aws-viz:

```js
module.exports = {
  name: 'aws-viz-plugin-mine',
  kinds: [],       // AWS services and constructs
  rules: [],       // arrows between them
  targets: [],     // frameworks: Pulumi, CDK for C#, the Serverless Framework
  languages: [],   // for function code: C#, Java, Go
  reviewRules: [], // architecture rules
};
```

Name it in `plugins` in `aws-viz.config.json` and pass `--plugins`. Plugins run code, so they are never
loaded otherwise; the GitHub Action, the MCP server and the playground never load them.

The three axes are independent. A service does not know the languages, a language does not know the
frameworks, and a framework does not know either. Each says what it needs in neutral terms:

```
diagram ─▶ model ─┬─▶ services describe themselves as CloudFormation ─┬─▶ target ─▶ project files
                  └─▶ functions are described neutrally ─▶ language ──┘
```

Worked examples, which are part of the tests:

| Example | Adds |
|---|---|
| [`plugin-example`](https://github.com/MuazOthman/aws-viz/tree/master/examples/plugin-example) | A service: Amazon Location place indexes, for every target |
| [`plugin-java`](https://github.com/MuazOthman/aws-viz/tree/master/examples/plugin-java) | A language: Java with Maven |
| [`plugin-serverless-framework`](https://github.com/MuazOthman/aws-viz/tree/master/examples/plugin-serverless-framework) | A framework: the Serverless Framework |

The types are exported by the package: `Plugin`, `KindDefinition`, `ConnectionRule`, `TargetDefinition`,
`TargetContext`, `LanguageDefinition`, `FunctionDescription`.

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

For code in functions, `sdk` holds the client for TypeScript and Python, and `sdk.languages.java` (or any
other name) the client for other languages. `trigger` on a rule describes the event a function receives.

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
| `artifact(fn, config)` | Where the code is: for `sam build`, and for targets that upload a finished folder or archive |
| `emit(description, out, ctx)` | Writes the files of one function |
| `finish(functions, out, ctx)` | Files shared by all functions, such as a solution file |
| `contracts(...)` | Types for the event schemas a function uses |
| `package` | How the Terraform build script packages it |
| `endOfLife`, `gitignore`, `cdkRuntimeFamily`, `npm` | Smaller facts |

`description` lists the function's `triggers` (what invokes it), `targets` (what it uses, with the name of
the environment variable) and a sample event. It is the same for every language.

Follow the split the built-in languages use: a generated file with clients and names, which is rewritten,
and a handler that is written once. List files a person may delete in `out.optional`.

For C#, `artifact` would return the handler `MyFunction::MyFunction.Function::Handle`, the project folder for
SAM, and the publish folder for the others.

## What a plugin can't add yet

- Prices for a new service, its behaviour in `simulate`, and metrics in `live`. `cost` lists it as having
  no price, and `simulate` assumes its arrows go through.
- Import from Terraform state. Import from a template reads `cfnTypes`.
- `switch` compares SAM with CDK only.
- A setting for the config file other than `defaults` for its kinds.
