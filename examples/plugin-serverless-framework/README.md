# aws-viz-plugin-serverless-framework

A worked example of a plugin that adds an infrastructure-as-code framework.

```json
{ "version": 1, "plugins": ["aws-viz-plugin-serverless-framework"], "target": "serverless-framework" }
```

```bash
npx aws-viz generate --plugins
```

`serverless.yml` is yours. It reads `serverless.generated.json`, which follows the diagram.

It is an example, not a complete target. It writes HTTP routes, queues, table streams, topics, fixed
schedules, every permission, and any service that is plain CloudFormation. It reports (AVZ413) what it
leaves out: WebSocket APIs, bucket and event bus triggers, schedules with a time zone, workflows and VPCs.

Its output was checked with `serverless package` (version 3) and cfn-lint; it was not deployed. Version 3
needs the `serverless-esbuild` plugin for TypeScript handlers; version 4 bundles them itself.
See [Extending aws-viz](../../docs/extending.md) for how to add another framework.
