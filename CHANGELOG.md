# Changelog

## Unreleased: 0.1.0

aws-viz is rebuilt around a typed model, a lock file and a planner. Projects made with 0.0.x keep
working; see [docs/migration.md](docs/migration.md).

### Fixed

- Shapes with custom properties, tooltips or links are read. They used to disappear, with their arrows.
- Compressed files without the `compressed` attribute, large compressed pages and shapes without a
  style no longer crash the reader.
- Shape IDs that repeat across pages no longer overwrite each other.
- Service icons (`resIcon=…`) are recognised. The VPC "Endpoints" icon is no longer read as an API endpoint.
- Topic → Queue and Topic → Function create subscriptions.
- An unlabelled Bucket → Function arrow fires on object creation instead of never.
- A function triggered by a bucket it also uses no longer creates a circular dependency.
- Names with spaces or punctuation become valid logical IDs. Two shapes with one name and different
  kinds both work.
- Tables no longer share one properties object; a stream is enabled only where something consumes it.
- Function → Function grants invoke permission.
- Repeated filter keys add up instead of keeping the last value.
- WebSocket APIs are recognised without a colour mapping, and new routes are deployed.
- Renamed, disconnected and deleted shapes no longer leave functions, permissions and routes behind.
- Hand edits and comments in `template.yaml` are kept.
- `DependsOn` is kept, and points at the right resource, when a diagram has nested stacks.
- Generated handlers compile, use AWS SDK v3 and run on a current runtime.
- Permissions for Bedrock inference profiles of India (`in.`) name the profile and the model behind it.

### Added

- A command line: `init`, `validate`, `plan`, `generate`, `watch`, `diff`, `rename`, `adopt`,
  `deploy`, and more. See [docs/cli.md](docs/cli.md).
- A lock file, `aws-viz.lock.json`, that gives each shape a lasting identity.
- A plan before every write, listing resources, exact IAM permissions and files.
- Diagnostics with codes for everything that is not used or not understood.
- Settings on shapes and options on arrows, checked, with suggestions for typos.
- Permissions computed as exact actions on exact resources.
- Handlers split into your file and a generated file; starter tests and sample events; Python handlers.
- VPCs, nested stacks, groups and environments.
- New services: Step Functions, Cognito, CloudFront, Kinesis and Firehose, AppSync, Secrets Manager
  and Parameter Store, more EventBridge targets, Pipes and Scheduler, Aurora Serverless, ECS on
  Fargate, Bedrock.
- Plugins, which add AWS services, infrastructure-as-code frameworks and programming languages, with a
  worked example of each. A service from a plugin can also have prices, simulation rules, live metrics and
  import from templates and Terraform state. The GitHub Action, the MCP server and the playground load
  plugins too. See [docs/extending.md](docs/extending.md).
- Architecture review, cost estimates, and rendering as SVG, Mermaid and an HTML report.
- A GitHub Action that comments on pull requests, a browser playground and a documentation site.
- Import from a template, a deployed stack or Terraform state; drift detection.
- CDK and Terraform output; `switch` from SAM to CDK.
- An MCP server and an assistant plugin; simulation of events, failures and load. The server speaks MCP
  2026-07-28 and the older versions back to 2024-11-05.
- Alarms and dashboards; a deployment pipeline for GitHub Actions; a draw.io shape library;
  ready-made patterns; architecture history; a live overlay of metrics.

### Fixed after the review of this release

The review found these in versions of this branch before the release.

**Data and safety**

- `deploy` never runs a change set that would or could delete data, or that can't be read, without
  `--allow-data-loss`. A resource type it does not know counts as holding data. It also looks into nested stacks,
  and exits with 1 if the deployment fails.
- Changing the target lists the hand edits that would be left behind, such as an authoriser, and asks first
  (AVZ425). `switch cdk` stops when a nested stack would be deleted. Going back to `sam` lists what is out of
  date in the old template (AVZ445).
- `import` no longer widens permissions, expiry rules or triggers, and no longer copies values of environment
  variables from Terraform state unless you pass `--env-values`. What the diagram has no words for is kept as it
  is. One exception: a function with `DynamoDBReadPolicy` gains `dynamodb:ConditionCheckItem`; the plan lists it.
- Naming only some of a project's diagrams no longer removes what the others hold (AVZ230).
- `--prune` asks before data is lost and refuses a resource that is still used (AVZ429).
- Changing how a secret's value is generated needs `--allow-remove`, because it replaces the live value.

**Security**

- A label or property named `__proto__`, `constructor` or `prototype` is refused. Such a label could switch off
  the pull request check.
- Routes that one user pool protects with different `client=` values each accept only the tokens of their own client.
- Labels can no longer end the comment or docstring they are written into and become code.
- The review and the pull request report read the committed templates, so access added by hand is shown.
- The guides use `npx @muazothman/aws-viz` everywhere. `npx aws-viz` is another package.

**Plan and templates**

- The first resource on a blank diagram is written to the template.
- The plan lists changes to shared settings, such as a newer default runtime, and permissions as they really are
  in the template.
- Hand edits go along when a resource moves into or out of a stack box. Tags are compared one by one.
- Upgrading a 0.0.x project keeps logical IDs such as `users`, and table settings changed by hand.
- `lock --repair` keeps earlier renames and reads both sides of a merge conflict. Without a lock file, `generate`
  stops before it writes an empty twin of a resource that can hold data (AVZ427).
- A value set in the diagram for a resource that was already in the template is a conflict (AVZ402), not ignored.
- A new label on a VPC or stack box no longer replaces it.
- Names that differ in punctuation, or in letters of another script, are different resources.
- Files that can't be read or are not UTF-8 stop the run with nothing written.

**What AWS refuses is reported before it is deployed**

- Resources that need each other in a loop, overlapping bucket notifications, impossible queue batches, address
  ranges and variable names, and services a VPC without a NAT gateway can't reach (AVZ351, AVZ362 to AVZ364).
- `external=` works on tables, buckets and topics, one-time schedules work, and narrower CloudFront paths come
  first. `spa=true` no longer turns errors of an API into pages.

**Projects, CDK and Terraform**

- `sam build` works on a new TypeScript project and with the template in a subfolder. In an existing project,
  move `esbuild` to `dependencies` or run `npm run build`.
- `pipeline` writes a workflow for the languages and stacks of the project, and refuses targets other than `sam`.
- CDK installs `requirements.txt` for Python functions and creates alarms. Deleting the unused SAM template no
  longer changes the address of its HTTP API.

**GitHub Action**

- The pull request check compares with what the pull request would be merged into. `base-ref` takes a branch
  name. `untrusted` is `auto` by default.
- Several projects in one repository each get a comment of their own (`comment-id`), and a `github-token` of your
  own updates the earlier comment (`comment-author`).

**Drift, cost and live metrics**

- `drift` exits with 1 when the check was incomplete, and reads nested stacks. What you accept about AWS counts
  for one stack, so accept earlier entries again.
- Cost estimates handle loops, buses and schedules, refuse usage they can't read (AVZ701), and say when a NAT
  gateway is not included.
- `live` covers rules to queues and topics, nested stacks, and the account and region of the environment.

### Changed

- Node.js 22.13 or later is needed, and the package is made of ES modules. See
  [docs/migration.md](docs/migration.md).
- The default runtime is `nodejs26.x`, and `python3.15` for Python. A project that relies on the default
  moves to it the next time it is generated. Set `runtime` in `defaults` to stay on another one.
- New TypeScript projects use TypeScript 7, Vitest 5 and the types of Node.js 26. CDK apps run with `tsx`
  instead of `ts-node`. Versions already in a `package.json`, and an existing `cdk.json`, are never changed.
- `typescript-eslint` can't be installed beside TypeScript 7. Use Oxlint, or TypeScript 6 if you need ESLint.
- Terraform: indexes of tables use `key_schema` blocks instead of the deprecated `hash_key` and `range_key`,
  and the AWS provider must be 6.58 or later, the first version that accepts the new default runtimes. Run
  `terraform init -upgrade`, then `terraform plan`, and read the plan before you apply it to an existing table.
- The generated drift check and deployment pipeline use the same, current versions of the GitHub actions,
  and Node.js 26.
- A CloudFront distribution with your own domain uses the security policy `TLSv1.2_2025`.
- AVZ210 and AVZ511 tell the end of support apart from the day new functions are blocked. The dates come from
  the Lambda documentation, and Java, .NET, Ruby and OS-only runtimes are included.
- New projects use SAM's esbuild support instead of webpack. Adopted projects keep webpack.

### Removed

- `SAMGenerator.CodeGenerator`, `SAMGenerator.DefaultCodeGenerator` and `TSGenerator.CodeGenerator`.
  Write a plugin instead.

Nothing in this release has been deployed to AWS from this repository's checks.
See [docs/status.md](docs/status.md) for what was and was not verified.
