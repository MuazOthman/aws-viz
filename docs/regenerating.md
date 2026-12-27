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
  default the next time you generate. `plan` shows it first, under "Shared settings". To stay, set it in `aws-viz.config.json`:
  `"defaults": { "aws.lambda.function": { "runtime": "nodejs24.x" } }`.
- In a Terraform project, run `terraform plan` and read it before you apply files from a newer version.

## The lock file

`aws-viz.lock.json` is committed next to the diagram. It records, for each shape, the resource it
became and every value aws-viz wrote for it. It is sorted, with one value per line, so Git diffs and
merges stay readable. Two people generating from the same diagram get the same file.

After a bad merge, rebuild it:

```bash
npx @muazothman/aws-viz lock --repair
```

It records the values that are in the templates now, those of nested stacks included. Which shape is which
resource comes from the old lock file, or from both sides of the merge conflict in it, so earlier renames are
kept. If nothing in the old file can be read, and a shape may be a resource that has another name in the template,
it stops and asks you to set `logicalId` on the shape ([AVZ427](diagnostics/AVZ427.md)). Edits you made by hand to
values aws-viz manages count as generated afterwards, so read the next `plan`.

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
npx @muazothman/aws-viz rename Orders CustomerOrders
```

It shows what would be replaced, and moves your handler folder with the function. If a handler folder with the
new name already exists, it stops, because the function would use the code in there.

## Removing

Removing a function removes it from the template; your handler file is kept. Removing anything that
holds data is refused until you confirm it by name:

```text
  ! Sessions        table       REMOVED. The deployed resource is kept but no longer managed.
                                Confirm with --allow-remove Sessions
```

The plan says whether the data would be kept (the resource has `DeletionPolicy: Retain`, so it is
orphaned) or destroyed. A resource that `--prune` names is shown and confirmed the same way, and is refused while
something still uses it. Changing how a secret's value is generated (`length`, `excludePunctuation`) also needs
`--allow-remove`, because Secrets Manager then replaces the value the secret holds. What you already deleted from the
template yourself is not asked about.

Changes that belong to no single shape, such as `Globals`, parameters, outputs and the HTTP API, are listed under
"Shared settings".

## Several diagrams

Name all diagrams of a project, or none. With none, aws-viz reads those under `diagrams` in the config, or else
every diagram in the project folder. `aws-viz generate a.drawio` means that a.drawio is the whole project, so
what comes from another diagram would be removed. If the lock file knows another diagram that still exists,
the run stops ([AVZ230](diagnostics/AVZ230.md)) and says what would go.

`app.drawio` and `./app.drawio` are the same diagram.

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

`--keep-mine` with a path also keeps a value that only the diagram changed. `--keep-mine '*'` settles conflicts only.

### Moving to another template

When a resource moves into or out of a stack box, your edits to it go along. Comments inside it don't, and the plan
says so. When a stack box is renamed, its whole template moves to the new file as it is. If an edit refers to
something the new template does not have, the plan stops ([AVZ426](diagnostics/AVZ426.md)).

### Changing the target

CDK and Terraform projects have no template to merge, so hand edits in `template.yaml` are not carried over. The
first plan for the new target, and `aws-viz switch cdk`, list each one, and `generate` stops until you confirm
them with `--accept-diagram` ([AVZ425](diagnostics/AVZ425.md)). Make the same changes in the files of the new project
that are yours first, above all an authoriser on an API.

## Applying

`generate` refuses to write if any file changed after the plan was made. It writes every file beside
its target and swaps them in, and puts everything back if one step fails. It never writes outside
the project folder, including through symbolic links.
