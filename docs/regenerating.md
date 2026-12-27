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
| `tsconfig.json`, `.gitignore` | You | Created once by `init`. After changing `handlers.directory`, change `include` too |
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
kept. If the old file is missing or nothing in it can be read, and a shape or box may be something that has another name
in the template, it stops and asks you to set `logicalId` on it ([AVZ427](diagnostics/AVZ427.md)). With a missing file it
stops only for what can hold data or is a VPC or a stack; the rest is a warning. `generate` without a lock file stops in the
same cases, also when a table or bucket is now drawn in another stack than the one it is in, because it would write an empty
twin. If you did move it, confirm with `--allow-remove`. `adopt` writes no template, so there it is a warning. Edits you made by hand to
values aws-viz manages count as generated afterwards, so read the next `plan`.

### How a shape is matched to a resource

1. An explicit `logicalId` property on the shape.
2. The same file, page and shape ID as last time.
3. The same kind and the same name. This covers shapes that were cut and pasted, and diagrams
   redrawn with new IDs. The plan notes "matched by name" so you can check it.
4. Otherwise it is a new resource.

When a shape becomes another kind and keeps its name, the new resource gets the kind added to its logical ID
(`Orders`, then `OrdersBucket`), because CloudFormation can't change the type of a resource. The old one is
removed, which needs `--allow-remove` if it holds data.

VPC and stack boxes are matched in the same way.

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
| You deleted the whole resource, event or output | Something in it changed | **Conflict.** Taking the diagram's version writes all of it again |
| You changed it | No longer wanted | Yours is kept, with the note AVZ420 |
| Not there before | Wanted | Added |
| You wrote one before aws-viz did | Set on the shape or arrow, to a different value | **Conflict**, also for a resource that you draw later |
| You wrote one before aws-viz did | Not set, so a default | Yours is kept, and `drift` lists the difference |

Anything aws-viz never wrote is never touched: your own resources, extra properties, comments and
blank lines all stay exactly as they are. Lists of policies are merged item by item, so a policy you
added stays when aws-viz adds or removes its own. A single policy (`Policies: SomePolicy`) becomes the
first item of the list. Tags are compared one by one, and keep the order they have in the file.

Three cases to know about:

- When you delete an arrow, the event it made is removed as a whole, with what you changed or added in it,
  because an event without its `Type` is not valid. The warning AVZ421 shows what went. Outputs work the
  same way. If you changed the `Type` of the event, or the `Value` of the output, it is yours and stays.
- If you put a function such as `!If` where aws-viz writes a map or a list, it can't add to it. When the
  diagram wants something new there, that is a conflict.
- When you delete an arrow whose policy you edited, your version of the policy stays and still gives
  access. The plan says so (AVZ420) and doesn't list the permission as removed.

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
that are yours first, above all an authoriser on an API. If aws-viz never wrote the template, the same list names what
it says and the diagram does not.

Going back to `sam`, `template.yaml` is as old as the last run with that target. `generate` stops and lists every place
in which it differs from the diagram, because nothing tells an old value from an edit of yours
([AVZ445](diagnostics/AVZ445.md)). `--accept-diagram <path>` updates a place, `--keep-mine <path>` leaves it. What the
template lacks is added. What only the template has is removed only if you name its path: `--accept-diagram '*'` leaves your
own policies, tags and indexes, also in a list that aws-viz writes to. What was kept when the template was taken over
(below) is still kept, and not asked about again, unless the diagram has asked for something else there since.

## A template that aws-viz did not write

The first `generate` over a template you had already (after `import` or `adopt`) starts from its present values.
What the diagram has no words for is not replaced:

- An arrow whose trigger or permission says more than its label can is only shown: a filter, an authoriser, a
  schedule that is turned off, a permission for one action. The same goes for triggers that are resources of their
  own. aws-viz writes nothing for it, so it is neither doubled nor widened ([AVZ605](diagnostics/AVZ605.md)). `review`,
  `simulate`, `cost` and `render` see it like any other arrow. To hand it over, remove the original from the template
  and delete the property `aws-viz.existing` from the arrow.
- A resource that aws-viz can't write as it is, such as a database that is not drawn inside a VPC, is only shown in the
  same way, with its arrows.
- The name of an event bus, the CORS rules of a bucket, lifecycle rules, tags that are not plain text, and indexes
  such as those with several key attributes are kept ([AVZ607](diagnostics/AVZ607.md)). So is a value that a parameter
  or a condition decides, also in `Globals`, and a resource whose type aws-viz writes in another way, such as
  `AWS::Serverless::SimpleTable`.
- Secrets, state machines, user pools and other services that aws-viz 0.0.x did not write keep what they say, and get
  nothing that aws-viz would only have added by default. A secret never gets a new value this way. Set the value on the
  shape, or name the place with `--accept-diagram <path>`, to take what aws-viz writes.
- A function that would run other code is named first ([AVZ609](diagnostics/AVZ609.md)), also if it takes `CodeUri` or
  `Handler` from `Globals`: both will point at the new handler, so move your code there before you deploy.
- Functions of the type `AWS::Lambda::Function` stop the plan ([AVZ608](diagnostics/AVZ608.md)) until you have made SAM
  functions of them.

`aws-viz drift` finds hand edits later. It also reads the templates of nested stacks, and lists policies you added
without counting them as drift. A difference in AWS that you accept is accepted for that stack only.

## Applying

`generate` refuses to write if any file changed after the plan was made. It writes every file beside
its target and swaps them in, and puts everything back if one step fails. It never writes outside
the project folder, including through symbolic links.

Nothing is written either if a file exists but can't be read (AVZ423), if a file to edit is not UTF-8
(AVZ422), or if a folder is where a file should go (AVZ424).
