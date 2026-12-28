# Getting started

This takes an empty folder to a template that passes validation, and then to a deployed stack.

## 1. Create the project

```bash
mkdir my-app
```

```bash
cd my-app
```

```bash
npx @muazothman/aws-viz init
```

`init` asks before it writes (without a terminal, pass `--yes`), then creates:

| File | What it is |
|---|---|
| `architecture.drawio` | A starter diagram: a client, the route `GET /items`, a function and a table |
| `aws-viz.config.json` | Settings, with a schema so your editor completes it |
| `template.yaml` | The SAM template |
| `src/handlers/GetItems/GetItems.ts` | Your handler. Created once; never changed again |
| `src/generated/GetItems.ts` | Types, clients and environment names for that handler. Rewritten on every run |
| `aws-viz.lock.json` | The identity of each shape, and what aws-viz last wrote. Commit it |
| `package.json`, `tsconfig.json`, `.gitignore` | Created if missing |

A folder that already has diagrams gets no starter diagram: the config lists every diagram in it.

For Python handlers, run `npx @muazothman/aws-viz init --language python`.

## 2. Change the diagram

Open `architecture.drawio` in [draw.io](https://app.diagrams.net) or in VS Code with the Draw.io
extension. Shapes come from the **AWS 2019** and later shape libraries (search "aws4" in draw.io).

Try this: add a queue named `Jobs`, and draw an arrow from the function to it. Save, then:

```bash
npx @muazothman/aws-viz plan
```

```text
  + Jobs            queue       new
  ~ GetItems        function    + Environment.Variables.JobsQueueUrl: {"Ref":"Jobs"}
                                1 permission change (below)

  Permissions
  + GetItems  sqs:SendMessage   on Jobs
```

Nothing has been written yet. When the plan is what you want:

```bash
npx @muazothman/aws-viz generate
```

Your handler file is untouched. `src/generated/GetItems.ts` now exports an SQS client and
`env.jobsQueueUrl`, ready to import.

## 3. Check it

```bash
npm install
```

```bash
npm run typecheck
```

```bash
npm test
```

```bash
sam validate --lint
```

The project has no linter. If you want one, [Oxlint](https://oxc.rs) works with TypeScript 7, which new
projects use. `npm install typescript-eslint` fails there, because it accepts only TypeScript versions below
6.1. If you need ESLint, change `typescript` in `package.json` to `~6.0.0` first; aws-viz keeps your version.

## 4. Deploy it

```bash
npx @muazothman/aws-viz deploy --stack-name my-app
```

`deploy` first checks that the generated files are up to date. It then runs `sam build` (after webpack, in a project from 0.0.x), creates a
CloudFormation change set with `sam deploy`, shows it, and asks before going on. If the change set
would or could replace or delete anything that holds data, or can't be checked, `deploy` stops, whatever
you answer: only `--allow-data-loss` lets it go on. A type of resource that aws-viz does not know counts as
holding data. So does a new value for a secret. It waits for the result, and exits with code 1 if the
deployment fails or is rolled back. aws-viz never holds credentials: this uses your own SAM CLI and AWS CLI
profile.

Unless `samconfig.toml` or arguments after `--` say otherwise, `sam deploy` gets `--resolve-s3` (SAM keeps
your code in a bucket it manages) and `--capabilities CAPABILITY_IAM` (your functions need roles).

`npx @muazothman/aws-viz pipeline` writes a GitHub Actions workflow that does the same on every push. It fits the project
as it is now: write it again (delete the file first) after you add functions in another language, or stack boxes.

If `sam build` by itself says `Cannot find esbuild`, your project has `esbuild` under `devDependencies`, which
SAM does not install. Move it to `dependencies`, or use `npm run build`.

## 5. Keep it true

Add this to your CI. It fails when someone changes the diagram without regenerating, or edits a file in
`src/generated`:

```bash
npx @muazothman/aws-viz generate --check
```

It does not fail for hand edits to `template.yaml`, because aws-viz [keeps those on purpose](regenerating.md#hand-edits-to-the-template).
`npx @muazothman/aws-viz drift` lists the values that were changed by hand, and `npx @muazothman/aws-viz review` warns
when a hand edit gives a function more access than its arrows do.

## Next

- [The diagram language](diagram-language.md): properties on shapes, labels on arrows
- [Regenerating safely](regenerating.md): renames, removals, hand edits
- [Supported services](services.md)
