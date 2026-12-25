# aws-viz shape library for draw.io

`aws-viz.xml` is a draw.io library. It holds every kind of shape aws-viz understands, with its settings
already there as properties, so you edit values instead of remembering names.

- **One shape for every kind** (Lambda function, DynamoDB table, SQS queue, VPC, ...), drawn with the AWS
  icon aws-viz recognises. Select a shape and choose **Edit data** (Ctrl/Cmd+M) to see its settings.
- **Recipes**: Queue with dead-letter queue, FIFO queue, Table with TTL and point-in-time recovery,
  Function (arm64, 512 MB), Schedule every 5 minutes, Private bucket, VPC with a function inside.
- **Arrows with their labels written**: Read-only access (`read`), Write-only access (`write`), Queue
  consumer with partial failures (`batch=10; partial=true`), Filtered event rule
  (`source=orders; detail-type=OrderPlaced`), Bucket trigger for a folder (`prefix=uploads/`).
  Drop one on the page, then drag each end onto a shape until the shape is highlighted.

## Loading it

### draw.io on the web (app.diagrams.net) and draw.io Desktop

**File → Open library from → Device...** and choose `aws-viz.xml` (in some versions the menu reads
**File → Open library...**). The library appears in the shapes panel on the left as "aws-viz".

### From a URL

Put the file where a browser can fetch it, and add it to the address of the editor as a custom library.
The value of `clibs` is the letter `U` followed by the URL-encoded address of the file:

```
https://app.diagrams.net/?clibs=Uhttps%3A%2F%2Fraw.githubusercontent.com%2FMuazOthman%2Faws-viz%2Fmaster%2Fshape-library%2Faws-viz.xml
```

Several libraries are separated by `;`. The server that holds the file must allow cross-origin requests
(raw.githubusercontent.com does). The address above assumes the file is on the `master` branch of the
aws-viz repository: change it to where your copy is.

### The Draw.io Integration extension for VS Code (`hediet.vscode-drawio`)

Add the library to the extension's `hediet.vscode-drawio.customLibraries` setting, in `settings.json`:

```json
"hediet.vscode-drawio.customLibraries": [
  {
    "entryId": "aws-viz",
    "libName": "aws-viz",
    "file": "${workspaceFolder}/shape-library/aws-viz.xml"
  }
]
```

`file` must be an absolute path; `${workspaceFolder}` may be used. Instead of `file`, an entry can have
`url` (an address to fetch) or `xml` (the content of the file as text). Then enable "aws-viz" under
**More shapes** at the bottom of the shapes panel if it is not shown.

## What was checked, and what was not

Checked by the tests in `src/__tests__/library.spec.ts`:

- the file is the format draw.io documents and reads: a JSON array inside `<mxlibrary>`, each entry
  with `xml` (an uncompressed `mxGraphModel`), `w`, `h`, `title` and `aspect`;
- every entry, pasted into a diagram, is read by aws-viz as the kind it is meant to be, with the settings
  it shows, and without diagnostics once it has what the table below says it needs;
- the file in this folder is exactly what `buildShapeLibrary` gives for the current catalog.

Checked by reading the source of draw.io (`EditorUi.js`, `App.js`) and the `package.json` of the VS Code
extension, not by running them: that draw.io accepts library entries whose `xml` is plain XML (it
decompresses only entries that do not start with `<`), that `clibs=U<url>` loads a library from a URL,
the names of the fields of `hediet.vscode-drawio.customLibraries`, and the menu names (from draw.io's
resource file).

**Not checked**: none of the three ways of loading was tried in a running editor. The file was never
opened in draw.io on the web, in draw.io Desktop or in VS Code, so how the shapes look in the panel
(icon, size, the preview of the arrows) and the exact wording of the menus have not been seen. The URL in
the `clibs` example was not fetched.

## Things to know

- **A value on a shape wins over `aws-viz.config.json`.** The shapes carry the defaults of their kind
  (for example `billing=on-demand` on a table, `memory=128` on a function). Delete a property in
  **Edit data** if you want the value to come from the `defaults` of your configuration instead.
- **Do not leave a property empty.** To aws-viz an empty property is a value, not "unset": delete the
  property instead. That is why the library never contains empty properties, only real values.
- **Rename every shape you drop.** Two shapes of one kind with the same name are the same resource.
  An API endpoint is named by its route (`GET /items`).
- Some shapes mean nothing on their own, and aws-viz says so until they have company:

  | Shape | Needs |
  |---|---|
  | CloudFront distribution | an arrow to a bucket or an HTTP endpoint (its origin) |
  | Firehose delivery stream | an arrow to a bucket |
  | EventBridge pipe | an arrow from a queue or stream, and an arrow to a target |
  | Aurora Serverless database | to be inside a VPC |
  | Step Functions workflow | an arrow to a task (or a `definition` file) |
  | ECS service on Fargate | to be inside a VPC, and your own `image` in place of the example |
  | Application Load Balancer | to be inside a VPC, an arrow to a service, and a `certificate` for HTTPS |
  | Bedrock model | your own `model` ID in place of the example |
  | Parameter Store parameter | your own `value` in place of `change-me`, or `external` |

## Rebuilding

The file is generated from the catalog of kinds. After adding or changing a kind:

```
node scripts/build-shape-library.js           # writes shape-library/aws-viz.xml
node scripts/build-shape-library.js --check   # fails if the file is out of date (for CI)
```

No build is needed: the script loads the TypeScript sources through `ts-node` without type checking.
With `--dist` it uses the built package instead, which needs `yarn build` first.
