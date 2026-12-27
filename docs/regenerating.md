# Regenerating safely

Running `aws-viz generate` a second time is the normal way to work. This page explains what it will
and will not touch.

## Who owns each file

| Files | Owner | On regeneration |
|---|---|---|
| `template.yaml` | Shared | Merged value by value (below) |
| `src/generated/**` | aws-viz | Always rewritten; marked "do not edit" |
| `src/handlers/**` | You | Created once, never changed again |
| `package.json` | Shared | Missing entries are added; nothing is changed or removed |
| `tsconfig.json`, `.gitignore` | You | Created once by `init` |
| `aws-viz.lock.json` | aws-viz | Always rewritten |

Handlers are split in two for this reason. Your file holds your code. The generated file holds the
event types, SDK clients and environment names, so a new arrow updates them without touching your code.

## Newer versions of aws-viz

- The versions in your `package.json` are never changed. Newer defaults are used only for packages that are missing.
- The runtime of functions is different: if nothing in your project sets one, functions move to the new
  default the next time you generate. `plan` shows it first. To stay, set it in `aws-viz.config.json`:
  `"defaults": { "aws.lambda.function": { "runtime": "nodejs24.x" } }`.
- In a Terraform project, run `terraform plan` and read it before you apply files from a newer version.

## The lock file

`aws-viz.lock.json` is committed next to the diagram. It records, for each shape, the resource it
became and every value aws-viz wrote for it. It is sorted, with one value per line, so Git diffs and
merges stay readable. Two people generating from the same diagram get the same file.

After a bad merge, rebuild it:

```bash
npx aws-viz lock --repair
```

### How a shape is matched to a resource

1. An explicit `logicalId` property on the shape.
2. The same file, page and shape ID as last time.
3. The same kind and the same name. This covers shapes that were cut and pasted, and diagrams
   redrawn with new IDs. The plan notes "matched by name" so you can check it.
4. Otherwise it is a new resource.

## Renaming

**Renaming a shape does not rename the deployed resource.** Changing a logical ID makes
CloudFormation create a new resource and drop the old one; for a table that means an empty
replacement. So the logical ID, the handler folder and the variable names stay, and only the label
changes:

```text
  = Orders          table       label is now "Customer Orders" (was "Orders"); deployed name unchanged
```

For a full rename, which does replace the resource:

```bash
npx aws-viz rename Orders CustomerOrders
```

It shows what would be replaced, and moves your handler folder with the function.

## Removing

Removing a function removes it from the template; your handler file is kept. Removing anything that
holds data is refused until you confirm it by name:

```text
  ! Sessions        table       REMOVED. The deployed resource is kept but no longer managed.
                                Confirm with --allow-remove Sessions
```

The plan says whether the data would be kept (the resource has `DeletionPolicy: Retain`, so it is
orphaned) or destroyed.

## Hand edits to the template

For each value aws-viz manages it compares three versions: the one it last wrote, the one in the
file now, and the one it wants.

| The file | The diagram | Result |
|---|---|---|
| Unchanged | Unchanged | Nothing to do |
| Unchanged | Changed | Updated |
| You changed it | Unchanged | Your edit is kept |
| You changed it | Changed to the same value | Nothing to do |
| You changed it | Changed to a different value | **Conflict.** Yours is kept, and the plan stops |
| You deleted it | Unchanged | Stays deleted |
| Not there before | Wanted | Added. If you already wrote one, yours is kept |

Anything aws-viz never wrote is never touched: your own resources, extra properties, comments and
blank lines all stay exactly as they are. Lists of policies are merged item by item, so a policy you
added stays when aws-viz adds or removes its own.

A conflict looks like this, and is resolved either way:

```text
  1 conflict: you and the diagram changed the same value
    /Resources/Worker/Properties/MemorySize
      yours: 300   diagram: 512   before: 256
      --keep-mine /Resources/Worker/Properties/MemorySize   or   --accept-diagram /Resources/Worker/Properties/MemorySize
```

## A template that aws-viz did not write

The first `generate` over a template you had already (after `import` or `adopt`) starts from its present values.
What the diagram has no words for is not replaced:

- An arrow whose trigger or permission says more than its label can is only shown: a filter, an authoriser, a
  schedule that is turned off, a permission for one action. The same goes for triggers that are resources of their
  own. aws-viz writes nothing for it, so it is neither doubled nor widened ([AVZ605](diagnostics/AVZ605.md)). To hand it
  over, remove the original from the template and delete the property `aws-viz.existing` from the arrow.
- The name of an event bus, the CORS rules of a bucket, lifecycle rules, tags that are not plain text, and indexes
  such as those with several key attributes are kept ([AVZ607](diagnostics/AVZ607.md)).
- A function whose code is in another folder is named first ([AVZ609](diagnostics/AVZ609.md)): `CodeUri` will point at
  the new handler, so move your code there before you deploy.
- Functions of the type `AWS::Lambda::Function` stop the plan ([AVZ608](diagnostics/AVZ608.md)) until you have made SAM
  functions of them.

`aws-viz drift` finds hand edits later. It also reads the templates of nested stacks, and lists policies you added
without counting them as drift. A difference in AWS that you accept is accepted for that stack only.

## Applying

`generate` refuses to write if any file changed after the plan was made. It writes every file beside
its target and swaps them in, and puts everything back if one step fails. It never writes outside
the project folder, including through symbolic links.
