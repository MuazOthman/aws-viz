# Status

What was built from the implementation plan, how each part was checked, and what is not done.
Decisions are in [decisions.md](decisions.md); what is yours to decide is in
[open-questions.md](open-questions.md).

**In one paragraph.** Every task in the plan's five releases was attempted in one pass. Almost all
of it is implemented and tested offline. Nothing was deployed to AWS, so anything that depends on AWS
is checked only by linters, transforms, validators and stand-ins. On GitHub, only the pull request
checks have run; the other workflows have not.
Six tasks are not done or only partly done; they are listed first.

## Not done, or only partly

| Task | What | State |
|---|---|---|
| F-28 | Real deployment check | **Not done.** No AWS account. See open question 3 |
| W-05 | Move the extension into this repository | **Not done**, on purpose. See open question 1 |
| T-15 | Cross-account and multi-region connections | **Not done.** Account and region boxes are read into the model only |
| T-18 | External security review | **Cannot be done here.** Hostile-input tests exist; a review by someone else does not |
| T-16 | Freeze public formats | **Partly.** Config, lock file and change set have versions, schemas or types and tests; nothing is declared frozen. See open question 20 |
| E-01 | Workspaces and packages | **Changed.** One package with the same internal boundaries. See decision D1 |

Smaller gaps inside tasks that are otherwise done:

- **Review rules (W-13):** 27 of the 30 rules report findings. AVZ507 (database reachable from the
  internet), AVZ509 (old TLS) and AVZ533 (NAT where an endpoint would do) are defined but report
  nothing yet.
- **Bedrock (E-20):** models only. Knowledge bases and agents are not supported.
- **AppSync (E-15):** data sources, and resolvers for functions named on an arrow. Resolvers for
  tables are yours to write.
- **CloudFront (E-13):** not included in cost estimates. An API behind it stays reachable directly.
- **Cost (W-16):** prices exist for the original nine kinds. Newer kinds show "not estimated".
- **Import (T-01):** the newer services import as shapes without their settings; their helper
  resources become plain boxes with a note.
- **CDK and Terraform (T-11, X-04):** cover the original nine kinds. Anything else in the diagram is
  reported (AVZ413), not silently dropped. Stack boxes are ignored by these targets, with a warning.
  Alarms are written for CDK; for Terraform they are reported.
- **Simulation (X-10 to X-12):** covers the original nine kinds; other arrows are followed and marked
  "no simulation rule".
- **Extension (W-11):** the settings editor is a pick-list and input box, not a form panel.
- **Playground (W-22):** no embedded draw.io editor; a static content security policy cannot be
  relaxed after the user opts in, and a weaker one was not acceptable.
## How things were checked

| Check | Result |
|---|---|
| Unit and behaviour tests (`pnpm test`) | 1,917 tests in 103 files pass on Linux with Node 22. The pull request checks also run them with Node 24 and 26, on Windows and on macOS |
| Lint and types (`pnpm lint`) | Clean. Strict TypeScript 7 and Oxlint; the engine may not import Node.js APIs |
| Generated-output checks (`pnpm check:output`) | All 26 sample diagrams pass all six checks: cfn-lint 1.64 with no errors; the SAM transform, then no circular dependency; every arrow changes the template; the generated project type-checks and bundles; its starter tests pass; a second run changes nothing |
| Random tests | Planning after applying is empty; order and position of shapes never change the output; no input makes a path outside the project; damaged files never crash the parser; random YAML edits leave untouched lines byte for byte |
| Python projects | One sample generated with Python handlers: compiles, starter tests pass, cfn-lint clean |
| SAM ↔ CDK (`pnpm check:cdk`) | Real `cdk synth` (aws-cdk-lib 2.279). For every sample: same stateful resources with the same logical IDs, identical permissions per role, identical routes and outputs |
| Terraform (`pnpm check:terraform`) | `terraform validate` (1.17.3) and `tofu validate` (1.13.13) pass for every sample, with provider hashicorp/aws 6.75 |
| Import round trip | Generate → import → rebuild gives the same model for every original sample; generating again writes nothing but the lock file |
| Playground | In Chromium: no network request after loading, hostile labels are inert, the zip equals the plan |
| Extension | 41 tests pass against aws-viz 0.0.19 (29 skipped: they need the new engine) and 69 against this library. Runs in real VS Code 1.101 and 1.151 on Linux passed with both |
| MCP server | The official clients connect with the 2026-07-28 protocol and with the older handshake |
| Prices | Downloaded from AWS's public price list on this run; dated 2026-12-15; seven regions |

## Not verified by deploying

Nothing below has run against AWS. Each was checked as far as offline tools allow.

- Every generated template. The constructs most worth a real deployment: the HTTP API to Step
  Functions integration; generated state machine definitions; Pipes with a Kinesis source; Firehose
  roles on first create; the Fargate queue-depth scaling policy; tasks pulling images through VPC
  endpoints; the HTTPS listener with a real certificate; Scheduler and Pipes role trust conditions.
- `aws-viz deploy`, `import --stack`, `drift --stack`, `live` and `switch --stack`: tested with
  stand-ins for the `sam` and `aws` commands. The shapes of AWS CLI output are from memory.
- The switch from SAM to CDK against a deployed stack.

## Not verified on GitHub

`build.yml` (lint, tests on three systems, and the generated-output checks) and the extension's
`ci.yml` ran on the pull requests and pass. Its first run found three portability problems, which
were fixed: a Git date format, line endings on Windows, and a Windows-only test bug.

The other workflows parse and their structure is tested, but none has run: `nightly.yml`,
`publish.yml` with beta tags, `prices.yml`, `pages.yml`, the Action (`action.yml`), the two example
pull request workflows, the generated deployment pipeline, the scheduled drift workflow, and the
extension's `publish.yml`.

Not opened in draw.io itself: the shape library, and diagrams written by `import`. Both are read
back correctly by aws-viz's own parser.

## Defects from section 2.2 of the plan

All 38 have a fix. D-01 to D-31 each have a named test in `src/__tests__/defects.spec.ts`. D-32 to
D-35 are fixed and tested in the extension's repository; the test for D-32 was written first and
failed against the old code. D-36 is the new `build.yml`; D-37 is strict TypeScript and typed
templates; D-38 is the removal of the snapshot tests.

Bugs found and fixed while building that the plan did not list:

- Numeric character references such as `&#10;` in plain labels were not decoded.
- A function that served a WebSocket route and also sent to the API depended on itself.
- A stream trigger with a failure queue had no permission to write to that queue.
- A queue that already exists was referenced by its name where a URL is needed.
- A stateful resource in a nested stack, or in a CDK or Terraform project, could be removed without
  confirmation. An automated review of the pull request found this.
- The EventBridge Scheduler shape was registered as a service icon, so it was never recognised.

## Every task

✔ done and tested · ◐ done with the gaps noted above · ✘ not done

### v0.1 Foundation

| Task | | Where |
|---|---|---|
| F-01 Test safety net | ✔ | `.github/workflows/build.yml`, `src/__tests__`, `scripts/check-output.js` |
| F-02 Typed model and pure engine | ✔ | `src/core`, lint rule in `.oxlintrc.json` |
| F-03 Diagnostics | ✔ | `src/core/diagnostics.ts`, [diagnostics.md](diagnostics.md) |
| F-04 Robust parser | ✔ | `src/core/parser` |
| F-05 Pages, identity and merging | ✔ | `src/core/build.ts` |
| F-06 Shape recognition table | ✔ | `src/core/kinds/registry.ts` |
| F-07 Names | ✔ | `src/core/names.ts` |
| F-08 Label parser | ✔ | `src/core/labels.ts` |
| F-09 to F-13 Correct templates | ✔ | `src/core/kinds/aws/serverless.ts` |
| F-14 Lock file | ✔ | `src/core/lock.ts`, `src/__tests__/lock.spec.ts` |
| F-15 Template editing that keeps your changes | ✔ | `src/core/yaml`, `src/core/merge.ts` |
| F-16 Planner and change set | ✔ | `src/core/plan.ts` |
| F-17 Safe apply | ✔ | `src/node/apply.ts` |
| F-18 Current runtimes and build | ✔ | Runtime table unverified: open question 6 |
| F-19 Handler generation | ✔ | `src/core/emit/handlers.ts` |
| F-20 to F-23 Command line | ✔ | `src/cli`, [cli.md](cli.md) |
| F-24 Compatibility wrapper | ✔ | `src/legacy.ts` |
| F-25 Prerelease publishing | ✔ | Both `publish.yml` files; untested on GitHub |
| F-26 Extension fixes | ✔ | Extension repository |
| F-27 Documentation | ◐ | No animated demo in the README |
| F-28 Real deployment check | ✘ | |

### v0.2 Expressive

| Task | | Where |
|---|---|---|
| E-01 Workspaces and packages | ◐ | One package; decision D1 |
| E-02, E-03 Service definitions | ✔ | `src/core/kinds` |
| E-04, E-05 Shape properties and arrow options | ✔ | `src/core/settings.ts`, `src/core/build.ts` |
| E-06 Plugins | ✔ | Services (with cost, simulation, live metrics and import), targets and languages, on the command line, in the GitHub Action, the MCP server and the playground: [extending.md](extending.md) and `examples/plugin-*`, outside the package |
| E-07 Containers and grouping | ✔ | `src/core/kinds/aws/network.ts` |
| E-08 VPC networking | ✔ | same |
| E-09 Multiple stacks | ✔ | `src/core/emit/stacks.ts` |
| E-10 Environments | ✔ | `src/core/environments.ts` |
| E-11 Step Functions | ✔ | `stepfunctions.ts` |
| E-12 Cognito | ✔ | `cognito.ts` |
| E-13 CloudFront | ◐ | `cloudfront.ts` |
| E-14 Kinesis and Firehose | ✔ | `kinesis.ts` |
| E-15 AppSync | ◐ | `appsync.ts` |
| E-16 Secrets Manager and Parameter Store | ✔ | `secrets.ts` |
| E-17 EventBridge targets, Pipes, Scheduler | ✔ | `eventing.ts` |
| E-18 Aurora Serverless | ✔ | `network.ts` |
| E-19 ECS on Fargate | ✔ | `ecs.ts` |
| E-20 Bedrock | ◐ | `bedrock.ts` |
| E-21 Python handlers | ✔ | `src/core/emit/handlers.ts` |
| E-22 Tests and sample events | ✔ | same |
| E-23 OpenAPI and event contracts | ✔ | `src/core/contracts` |
| E-24 Shape library | ✔ | `shape-library/`; not opened in draw.io |

### v0.3 Everywhere

| Task | | Where |
|---|---|---|
| W-01 to W-04 Rendering | ✔ | `src/core/render` |
| W-05 Move the extension | ✘ | Open question 1 |
| W-06 to W-11 Extension | ◐ | Extension repository; new features need the published library |
| W-12 to W-14 Review and permission diff | ◐ | `src/core/review`; 27 of 30 rules |
| W-15 to W-17 Prices and cost | ◐ | `src/core/cost`; original nine kinds |
| W-18 to W-20 GitHub Action | ✔ | `action.yml`, `action/`, `examples/workflows`; never run on GitHub |
| W-21 to W-23 Playground | ✔ | `playground/` |
| W-24 Documentation site | ✔ | `site/`, `.github/workflows/pages.yml` |

### v1.0 Two-way

| Task | | Where |
|---|---|---|
| T-01 to T-04, T-06 Import | ◐ | `src/core/import` |
| T-05 Import from a deployed stack | ✔ | `src/node/aws.ts`; stand-in only |
| T-07 to T-10 Drift | ✔ | `src/core/drift`; AWS side stand-in only |
| T-11 CDK output | ◐ | `src/core/emit/cdk`; original nine kinds |
| T-12 Switch from SAM to CDK | ✔ | `aws-viz switch`; not run against a stack |
| T-13 Alarms and dashboards | ✔ | `src/core/ops/alarms.ts`, config `alarms: true`; SAM and CDK |
| T-14 CI pipeline templates | ✔ | `aws-viz pipeline`; GitHub and SAM only |
| T-15 Cross-account and multi-region | ✘ | |
| T-16 Freeze public formats | ◐ | |
| T-17 Performance and large diagrams | ◐ | A 1,500-shape test, and one measurement (below); no benchmark in CI |
| T-18 External security review | ✘ | |

### After v1.0

| Task | | Where |
|---|---|---|
| X-01 to X-03 MCP server and assistant plugin | ✔ | `src/mcp`, `assistant-plugin/` |
| X-04 Terraform output | ◐ | `src/core/emit/terraform`; original nine kinds |
| X-05 Import from Terraform state | ✔ | `aws-viz import --terraform-state`; hand-built state only |
| X-06 OpenTofu | ✔ | `scripts/check-terraform.js` |
| X-07 to X-09 Live overlay | ✔ | `aws-viz live`; stand-in only |
| X-10 to X-13 Simulation | ◐ | `src/core/simulate`; limits table unverified |
| X-14 Pattern library | ✔ | `aws-viz init --pattern`, `Sample Files/patterns` |
| X-15 Architecture history | ✔ | `aws-viz history` |

## The plan's measures of success

| Measure | Target | Now |
|---|---|---|
| Sample diagrams that pass every generated-output check | 100% | 26 of 26 |
| `generate` twice with no change | Zero file changes | Holds for every sample, and in the random tests |
| Shapes and arrows accounted for | 100% used or reported | Holds for every sample, and in the random tests |
| Hand edits preserved in the regeneration tests | 100% | Holds |
| New user: install to a template that passes validation | Three commands | `init`, `generate`, `sam validate --lint`. The last was not run here: the SAM CLI is not installed. cfn-lint, which it uses, passes |
| Planning a 200-resource diagram | Under one second | About 0.2 s, measured once on this machine (100 functions, 100 tables and queues, 100 arrows), both for the first plan and for a plan after generating. There is no benchmark in CI |
