# aws-viz on pull requests

When a pull request changes a draw.io diagram, this action shows what the change does to the AWS
application, and checks it. It puts one comment on the pull request and keeps it up to date.

## Which workflow to use

| Your repository | Use |
|---|---|
| Accepts pull requests from forks (most public repositories) | [`examples/workflows/aws-viz-pr.yml`](../examples/workflows/aws-viz-pr.yml): two workflows |
| Only gets pull requests from branches of the same repository | [`examples/workflows/aws-viz-same-repo.yml`](../examples/workflows/aws-viz-same-repo.yml): one workflow |

Copy the file (for the first, each of its two parts) into `.github/workflows/` on your default branch.
If you are not sure, use the first: it is safe in both cases.

The shortest form, for the second case:

```yaml
permissions:
  contents: read
  pull-requests: write
steps:
  - uses: actions/checkout@v7
    with:
      fetch-depth: 0          # the base commit is needed too
      persist-credentials: false
  - uses: MuazOthman/aws-viz@v1
```

## Inputs

| Input | Default | Meaning |
|---|---|---|
| `working-directory` | `.` | Folder of the aws-viz project in the repository. |
| `base-ref` | base commit of the pull request | What the diagram is compared with. |
| `fail-on` | `errors,stale,stateful-removal` | What fails the check. See below. |
| `version` | the version released with the action | Version of the npm package `@muazothman/aws-viz` to run. |
| `comment` | `true` | Write the comment. Only works for pull requests from the same repository; set `false` in the two-workflow design. |
| `labels` | labels of the pull request | JSON list of label names, used for the approval label. |
| `approval-label` | `allow-remove` | Label that approves removing stateful resources. |
| `artifact-name` | `aws-viz-report` | Name of the artifact with the report. |
| `node-version` | `22` | Node.js to install. |
| `github-token` | the workflow's token | Token used to write the comment. |

Outputs: `conclusion` (`success` or `failure`) and `report-dir`.

The action runs `aws-viz ci report`, which you can also run yourself:

```
npx @muazothman/aws-viz ci report --base origin/main
```

It writes `comment.md`, `report.html` and `result.json` into `.aws-viz-report` and changes nothing else.

## What the comment contains

1. One line that sums it up, for example
   `2 added, 1 changed, 1 removed · 3 permission changes · 2 new findings · generated files out of date`.
2. The diagram, drawn by GitHub from Mermaid text, with added, changed and removed resources marked.
   Removed resources are still drawn, with dashed lines.
3. The resource changes as a table, and the plan as text (folded).
4. Permission changes: who may now do what to what, with a risk level.
5. The change in estimated monthly cost.
6. New findings only: problems that are in the diagram now and were not there before the pull request.
   Findings that were already there are counted, not listed.
7. The generated files that are out of date, if any.

A comment that would be too long for GitHub is shortened, largest part first, and says where the whole
report is: `report.html`, in the artifact of the workflow run. That file works offline.

The same text is the job summary of the workflow run. Findings are also shown as annotations.

## When the check fails

`fail-on` is a list of:

| Name | Fails when | Default |
|---|---|---|
| `errors` | The diagram has an error. | yes |
| `stale` | Generated files do not match the diagram: someone changed the diagram and did not run `aws-viz generate`. | yes |
| `stateful-removal` | A resource that holds data (a table, a bucket, a queue) is removed or replaced, and nobody approved it. | yes |
| `warnings` | The diagram has a warning. | no |
| `new-findings` | The pull request adds a finding of any kind. | no |

`fail-on: none` never fails: the comment is still written.

### Approving the removal of a stateful resource

Removing a table from the diagram deletes the table, and its data, at the next deployment. So the check
fails until someone with the right to label pull requests says it is meant:

- add the label **`allow-remove`** to the pull request to approve every removal in it, or
- add **`allow-remove:<LogicalId>`**, for example `allow-remove:OrdersTable`, to approve one resource.

Only people with triage rights or more can add labels, so a contributor from a fork cannot approve their
own change. The example workflows run again when a label is added or removed. Another name for the label
can be set with `approval-label`. Label names are at most 50 characters: for a longer logical ID use the
plain label.

## Security design, in plain words

A pull request from a fork can contain anything: a diagram with hostile text in its labels, a config
that names a plugin, changed workflow files. The design assumes all of it is hostile.

**The job that reads the pull request cannot do harm.** It runs on `pull_request`, where GitHub gives
a fork's pull request a read-only token and no secrets. aws-viz itself only reads there:
`aws-viz ci report` writes its three files and nothing else, refuses to write through links, never
loads plugins (plugins are code), and is installed from npm from a folder outside the checkout, so
an `.npmrc` in the pull request is not used.

**The job that can write never touches the pull request.** The comment is written by a second
workflow, on `workflow_run`. It runs the workflow file of your default branch, not the fork's. It does
not check out the pull request and runs nothing from it. It downloads the report artifact and treats
it as data:

- the pull request number must be digits only;
- the comment is only posted on a pull request whose head commit is the commit the report was made for,
  so a report cannot be aimed at somebody else's pull request;
- the comment must start with the aws-viz marker, hold it once, be under GitHub's size limit and have
  no control characters;
- only the files `comment.md` and `pr-number.txt` are read, and only if they are plain files;
- a line is added that says the report comes from a fork and is unchecked, and every `@name` in it is
  made inert, so that it cannot notify anyone.

The existing comment is found by its marker **and** its author (the Actions bot), so nobody can make
the action overwrite another comment by writing the marker in it.

**Text from the diagram stays text.** Labels, names and messages are escaped before they go into the
comment: they cannot become HTML, links, images, mentions, issue references, tables or code, cannot
close the folded section, and cannot put a second marker in the comment. In annotations they are
encoded so that they cannot start a workflow command of their own.

**Inputs do not reach scripts as text.** In `action.yml`, values from `inputs` and from the event are
passed to shell steps as environment variables only, never written into the script. A test checks it.

### What this does not protect against

- The first workflow runs the workflow file of the pull request. A hostile fork can change it and
  upload a made-up report. The second workflow then posts made-up text (marked as unchecked, with
  mentions inert, on that same pull request only), and the fork's own check shows whatever it wants.
  Review changes to `.github/workflows/` as you would any code, and do not treat a green check on
  a pull request that changes workflow files as proof.
- Projects that use aws-viz plugins: the report is made without them, so resources of plugin kinds are
  reported as unknown and the generated files can look out of date. Use `fail-on` without `stale` for
  such a project.

## For maintainers of this action

- `action.yml` at the repository root is the action. Set the default of the `version` input to the
  package version being released before moving the `v1` tag; until then the action refuses to run
  without an explicit `version`.
- `action/post-comment.js` posts the comment. It has no dependencies. `action/post-comment/action.yml`
  wraps it for the second workflow.
- Tests: `src/__tests__/action.spec.ts` (the YAML files and the script), `src/__tests__/report.spec.ts`
  and `src/__tests__/report-cli.spec.ts` (the comment, the check and the command).
