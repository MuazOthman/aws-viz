# aws-viz

**Draw it. Review it. Ship it. The diagram stays true.**

aws-viz treats a draw.io file in your repository as the reviewed source of truth for an AWS
application. It plans changes from the diagram, generates the code, checks it, and tells you when
the diagram and the code disagree.

```text
$ aws-viz plan

architecture.drawio: 4 resources, 3 connections

  + Client          client      new
  + GETitems        endpoint    new
  + GetItems        function    new
  + Items           table       new

  Permissions
  + GetItems  dynamodb:GetItem, BatchGetItem, Query, Scan, ConditionCheckItem   on Items

  Files: 10 new
```

## Start in three commands

You need Node.js 22.13 or later. To deploy, you also need the [AWS SAM CLI](https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/install-sam-cli.html).

```bash
npx @muazothman/aws-viz init
```

```bash
npx @muazothman/aws-viz generate
```

```bash
sam validate --lint
```

`init` creates a starter diagram (`architecture.drawio`), a config file and the project files.
Open the diagram in [draw.io](https://app.diagrams.net) or the
[Draw.io VS Code extension](https://marketplace.visualstudio.com/items?itemName=hediet.vscode-drawio),
change it, and run `generate` again.

## What it does

- **Plans before it writes.** Every command produces a list of changes first: resources, exact IAM
  permissions, and files. Nothing is written until you accept it.
- **Keeps your edits.** aws-viz changes only the values it generated. Comments, spacing and anything
  you added to `template.yaml` stay byte for byte. If you and the diagram change the same value, it
  stops and asks.
- **Makes renames and deletions safe.** A lock file gives each shape a lasting identity. Renaming a
  shape changes its label, not the deployed resource. Removing anything that holds data needs
  `--allow-remove`.
- **Reports everything it does not use.** An unknown shape, a loose arrow or a label it can't read
  gets a message with a code, never silence.
- **Generates ordinary code.** A SAM template, TypeScript or Python handlers on AWS SDK v3, starter
  tests and sample events. If you stop using aws-viz, the project still builds and deploys.
- **Works offline.** Reading, planning and generating need no network, no AWS account and send no
  telemetry.

## Commands

| Command | What it does |
|---|---|
| `aws-viz init` | Creates a config, a starter diagram and project files |
| `aws-viz validate` | Checks the diagram only |
| `aws-viz plan` | Shows what would change |
| `aws-viz generate` | Plans, asks, then writes. `--check` fails if files are out of date, for CI |
| `aws-viz watch` | Validates and plans on each save |
| `aws-viz diff <git-ref>` | Compares the diagram with an earlier commit |
| `aws-viz rename <old> <new>` | Renames a resource fully, including its deployed name |
| `aws-viz adopt` | Creates a lock file for a project made with aws-viz 0.0.x |
| `aws-viz review` | Checks the architecture for security, reliability and cost problems |
| `aws-viz cost` | Estimates monthly cost |
| `aws-viz render` | Draws the diagram as SVG, Mermaid or an HTML report |
| `aws-viz deploy` | Checks files are current, then builds and deploys with SAM |

The full list, with every option, is in [docs/cli.md](docs/cli.md).

## Documentation

| | |
|---|---|
| [Getting started](docs/getting-started.md) | From an empty folder to a deployed stack |
| [The diagram language](docs/diagram-language.md) | Shapes, properties, arrows and labels |
| [Supported services](docs/services.md) | Every kind of shape and its settings |
| [Connection reference](docs/connections.md) | What each arrow creates |
| [Diagnostics](docs/diagnostics.md) | Every message code, and what to do about it |
| [Command line](docs/cli.md) | Every command and option |
| [Regenerating safely](docs/regenerating.md) | The lock file, hand edits and conflicts |
| [Migrating from 0.0.x](docs/migration.md) | Adopting an existing project |
| [Extending aws-viz](docs/extending.md) | Adding AWS services, frameworks and programming languages |
| [How aws-viz is built](docs/internals.md) | For contributors |
| [Decisions](docs/decisions.md) and [open questions](docs/open-questions.md) | Choices made while building this, and what is still yours to decide |
| [Status](docs/status.md) | What is implemented, verified, and not done |

## Use it from code

```ts
import { planProject, applyPlan, formatChangeSet } from '@muazothman/aws-viz';

const plan = planProject({ root: process.cwd() });
console.log(formatChangeSet(plan.changeSet, plan.model));
if (!plan.blocked) applyPlan(process.cwd(), plan);
```

The API of 0.0.x (`new AWSViz(options).listFilesToBeUpdated(...)`, `.updateWorkspace(...)`) still
works and runs on the new engine.

## Local development

You need Node.js 22.13 or later and [pnpm 12](https://pnpm.io/installation). In your clone of this
repository, install the dependencies, build, and link the command:

```bash
pnpm install --frozen-lockfile
```

```bash
pnpm build
```

```bash
pnpm add -g .
```

`pnpm add -g .` puts a link to your clone on your PATH, so `aws-viz` runs your local build from any
folder. `aws-viz --version` prints `0.0.0` for a local build. Try it in an empty folder, because
`init` writes files:

```bash
aws-viz init
```

After you change the code, run `pnpm build` again; the link stays in place. To rebuild on every save:

```bash
npx tsc -p tsconfig.build.json --watch
```

Before you open a pull request, run the linter and the tests:

```bash
pnpm lint
```

```bash
pnpm test
```

To remove the link:

```bash
pnpm remove -g @muazothman/aws-viz
```

[How aws-viz is built](docs/internals.md) describes the code.

## Not affiliated with AWS

aws-viz is not affiliated with, endorsed by, or connected to Amazon Web Services or diagrams.net.

## Licence

MIT
