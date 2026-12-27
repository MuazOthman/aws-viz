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
