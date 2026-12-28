# aws-viz-plugin-serverless-framework

A worked example of a plugin that adds an infrastructure-as-code framework.

```json
{ "version": 1, "plugins": ["aws-viz-plugin-serverless-framework"], "target": "serverless-framework" }
```

```bash
npx @muazothman/aws-viz generate --plugins
```

`serverless.yml` is yours. It reads `serverless.generated.json`, which follows the diagram.

It is an example, not a complete target. It writes functions with their tags, HTTP routes, queues, table
streams with their failure queue, topics, fixed schedules, every permission, and any service that is plain
CloudFormation. It reports (AVZ413) what it leaves out: WebSocket APIs, bucket and event bus triggers,
schedules with a time zone, workflows and VPCs.

`serverless.yml` asks for version 4 of the framework, which bundles TypeScript handlers itself. Version 4
runs only after a sign-in (`serverless login`) or with a licence key, also in CI, and organisations with
more than $2 million in annual revenue need a paid subscription.

The output was checked with `serverless package` in version 3 and with cfn-lint. It was not run with
version 4, which needs an account, and it was not deployed.
See [Extending aws-viz](../../docs/extending.md) for how to add another framework.
