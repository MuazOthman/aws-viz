# The diagram language

aws-viz reads ordinary draw.io files: `.drawio`, `.dio`, `.xml`, `.drawio.svg` and `.drawio.png`,
compressed or not, with any number of pages.

## Shapes

A shape is recognised by its **exact** draw.io shape name. The Lambda function shape is a function;
the similarly named VPC "Endpoints" icon is not an API endpoint. Both the resource shapes
(`lambda_function`) and the square service icons (`resIcon=lambda`) work. The full list is in
[Supported services](services.md).

- A shape can also declare what it is with the property `aws-viz.kind`, which makes any custom icon usable.
- An AWS shape aws-viz does not know gives the warning [AVZ201](diagnostics/AVZ201.md), with the nearest shape it does know.
- Text, boxes and other decoration are ignored. `aws-viz validate --verbose` lists them.

**The name is the label.** "Get Items" becomes the logical ID `GetItems` in the template. Two shapes
with the same name and kind, on the same page or on different pages, are the same resource: draw a
table once on each page that uses it. The same holds for a VPC. Settings can be on any one of the shapes, but
must not contradict each other ([AVZ204](diagnostics/AVZ204.md)). Capital letters and extra spaces make no
difference; anything else does, so `GET /user/name` and `GET /username` are two routes. In a route, the case of
the path counts.

A `logicalId` property chooses the name in the template: a letter, then letters and digits. A shape without
it joins the shape of the same name that has it. Two shapes with the same `logicalId` and different labels are
an error ([AVZ211](diagnostics/AVZ211.md)): draw.io copies the property when you duplicate a shape.

## Properties

Select a shape and choose **Edit Data** (Ctrl/Cmd+M). Add a property with a short name:

| On a… | Examples |
|---|---|
| Function | `runtime=nodejs26.x`, `memory=1024`, `timeout=60`, `concurrency=10`, `architecture=arm64`, `env.LOG_LEVEL=debug` |
| Table | `partitionKey=userId`, `sortKey=createdAt:N`, `ttl=expiresAt`, `index.byEmail=email`, `billing=provisioned` |
| Queue | `fifo=true`, `visibility=180`, `dlq=true`, `maxReceives=5`, `retention=14d` |
| Bucket | `versioning=true`, `expireAfter=90d`, `public=false` |
| Schedule | `expression=rate(5 minutes)`, `timezone=Asia/Dubai` |
| Any | `logicalId`, `description`, `tags.team=payments`, `external=arn:...`, `aws-viz.ignore` |

Properties are checked. A misspelt one is an error with a suggestion: `'memroy' is not a setting
here. Did you mean 'memory'?`

`external` marks a resource that already exists somewhere else. aws-viz grants access to it but does
not create it, and can't change it either: an existing table can't trigger a function from the diagram,
and an existing bucket only if it already sends its events to EventBridge (`via=eventbridge` on the
arrow). Give the ARN, or the name if it is in the same account and region. Functions can't be `external`.

`aws-viz import` sets two properties itself. You can see them with Edit Data:

| Property | Meaning |
|---|---|
| `aws-viz.event=Nightly`, on an arrow | The arrow is the event `Nightly` of the template. Without it, a second event would be added |
| `aws-viz.existing=/Resources/...`, on an arrow or a shape | It shows something the template already has, which aws-viz leaves as it is ([AVZ605](diagnostics/AVZ605.md)) |

A value that looks like a secret stops generation ([AVZ207](diagnostics/AVZ207.md)), also on a box and in
`aws-viz.config.json`. Keep secrets out of both.

Where a value comes from, highest priority first: the shape, the boxes around it (the innermost first), `defaults` in
the config, the built-in default.

## Arrows

**Direction means "acts on".** Function → Table: the function uses the table. Table → Function: the
table's stream triggers the function.

An arrow with no label uses the safest useful default. A label is an optional verb, then options,
separated by new lines or semicolons:

| Arrow | Label | Result |
|---|---|---|
| Function → Table | `read` | Read actions only |
| Bucket → Function | `s3:ObjectCreated:*` / `prefix=uploads/` / `suffix=.jpg` | Filtered trigger |
| Queue → Function | `batch=10; window=5; partial=true` | Batch settings, with partial failure reporting |
| Event bus → Function | `source=orders; detail-type=OrderPlaced; retries=3; dlq=Failed` | Rule, retry policy and dead-letter queue |
| Topic → Queue | `filter.type=refund; raw=true` | Filtered subscription |
| Function → Function | `invoke; async=true` | Invoke permission |

A value that contains `;` or `,` goes in quotes: `prefix="a;b/"`. An apostrophe inside a word needs none:
`prefix=men's/`. A key can't have `__proto__`, `constructor` or `prototype` in it.

Arrows must not form a loop in which each resource has to exist before the other, such as two functions
that call each other. CloudFormation can't create those, so they stop generation
([AVZ351](diagnostics/AVZ351.md)); a queue or an event bus between them breaks the loop. Terraform can
create functions that call each other. Two arrows that leave one bucket must not match the same objects
([AVZ362](diagnostics/AVZ362.md)): give them a `prefix` or `suffix`, or put a topic or event bus between.

Long settings can go in the arrow's own properties (Edit Data) instead of the label. Every arrow,
its default, its verbs and its options are in the [connection reference](connections.md).

Every arrow gives the function at its end the exact IAM actions it needs, and no more. The plan lists
them, so you see what a change grants before you merge it.

## API endpoints

An endpoint named with a method and path (`GET /items`, `ANY /{proxy+}`) is an HTTP route. An
endpoint whose arrows are labelled with route keys (`$connect`, `$disconnect`, `sendMessage`) is a
WebSocket API. An arrow from a function to a WebSocket API lets the function send messages to
connected clients.

The route can also be the label of the arrow: an endpoint `Orders API` with an arrow `GET /items` to a function is that
HTTP route. An endpoint is one route, so draw one for each, and draw each route once.

An endpoint with neither a route nor a route key, in its name or on an arrow, is an error
([AVZ208](diagnostics/AVZ208.md)), so a mistyped route such as `GET items` is not taken for something else.
To send every request to one function, name the endpoint `ANY /{proxy+}`. For a WebSocket API with one
route, label its arrow `$default`.

## Containers

| Container | Meaning |
|---|---|
| VPC group | Functions and databases inside are attached to it. Security groups come from the arrows |
| Box with `aws-viz.kind=stack` | Contents go to a nested stack. Arrows that cross become parameters and outputs |
| Box with `aws-viz.kind=group` | Its settings and tags apply to everything inside, also in boxes within it. One that nothing inside has is an error |
| Account, region | Recorded in the model |

A VPC or stack box keeps its name in the template when you change its label, as shapes do. Set `logicalId` on it to
choose the name.

VPC boxes with one name are one VPC, and their settings must agree ([AVZ204](diagnostics/AVZ204.md)). Two that were
generated under different names and only later got the same one stay two, because joining them would delete one. aws-viz
says so ([AVZ224](diagnostics/AVZ224.md)); the same `logicalId` on both joins them.

A shape belongs to its draw.io parent. If it is only drawn on top of a container, aws-viz warns
([AVZ206](diagnostics/AVZ206.md)) and offers a fix, instead of guessing.

## Environments

Values that differ by environment live in the config, not in copies of the diagram:

```json
{
  "environments": {
    "dev": {},
    "prod": {
      "defaults": { "aws.lambda.function": { "memory": 512 } },
      "resources": { "GetItems": { "memory": 1024 } }
    }
  }
}
```

aws-viz writes one template. Each value that differs becomes a lookup keyed by the `EnvironmentName`
parameter, so the same template deploys to every environment. Environments can change single values
such as memory, timeout, capacity and the value of a tag; they cannot add or remove resources or tags.

Under `resources`, a name is a logical ID or, if there is none, a label. With `"env": { "URL": "..." }` only that
variable changes. A function's memory, timeout and runtime can differ even if the shape does not set them; any other
setting needs a value on the shape too.

This works with the target `sam`. CDK and Terraform output has one value for every environment, so with those
targets a value that differs is an error ([AVZ214](diagnostics/AVZ214.md)).

## Turning a rule off

On one shape: the property `aws-viz.ignore` with a rule code and a reason, such as
`AVZ312: retries are handled by the caller`. For the project: `"rules": { "AVZ312": "off" }` in the
config.
