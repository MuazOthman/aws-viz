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
| `base-ref` | what the pull request would be merged into | What the diagram is compared with: a commit, a branch such as `main`, or a tag. See [below](#what-it-is-compared-with). |
| `fail-on` | `errors,stale,stateful-removal` | What fails the check. See below. |
| `version` | the version released with the action | Version of the npm package `@muazothman/aws-viz` to run. |
| `comment` | `true` | Write the comment. Only works for pull requests from the same repository; set `false` in the two-workflow design. |
| `plugins` | `auto` | Load the plugins named in `aws-viz.config.json`. See [Plugins](#plugins). |
| `labels` | labels of the pull request | JSON list of label names, used for the approval label. |
| `approval-label` | `allow-remove` | Label that approves removing stateful resources. |
| `comment-id` | the project's folder | Which report this is, if a pull request gets more than one. See [Several projects](#several-projects-in-one-repository). |
| `artifact-name` | `aws-viz-report` | Name of the artifact with the report. |
| `node-version` | `26` | Node.js to install. |
| `github-token` | the workflow's token | Token used to write the comment. |
| `comment-author` | found out from the token | Login of the account `github-token` belongs to, such as `my-app[bot]`. Only a comment by this account is updated. Set it if the log warns that a second comment would be added. |

Outputs: `conclusion` (`success` or `failure`) and `report-dir`.

The action runs `aws-viz ci report`, which you can also run yourself:

```
npx @muazothman/aws-viz ci report --base origin/main
```

It writes `comment.md`, `report.html` and `result.json` into `.aws-viz-report` and changes nothing else.

## What it is compared with

`actions/checkout` checks out a merge commit that GitHub makes: the base branch with the pull request on top. The
report compares it with the base branch in that commit, so changes other people have merged since the pull
request was opened are not shown as part of it. If something else is checked out, such as the head of the
pull request, the report compares it with the commit where that left the base branch.

With `fetch-depth: 0` everything needed is there. Otherwise the action fetches it, which needs credentials in a
private repository: `persist-credentials: false` then only works together with `fetch-depth: 0`.

## Several projects in one repository

Use the action once for each folder, with its own `working-directory` and its own `artifact-name`. Each project gets
a comment of its own, with the folder in the heading. For two reports on one folder, set `comment-id` as well.
In the two-workflow design, the second workflow then downloads and posts each artifact.

## What the comment contains

1. One line that sums it up, for example
   `2 added, 1 changed, 1 removed · 3 permission changes · 2 new findings · generated files out of date`.
2. The diagram, drawn by GitHub from Mermaid text, with added, changed and removed resources marked.
   Removed resources are still drawn, with dashed lines.
3. The resource changes as a table, and the plan as text (folded). Changed boxes, and changes of the template
   that come from a box or the config (a NAT gateway, alarms, a value for one environment), are listed too.
4. Permission changes: who may now do what to what, with a risk level. Access that was added to the template by
   hand is included, and marked as such.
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

## Plugins

If `aws-viz.config.json` names plugins, the report needs them: without them, their services are unknown and
the generated files look out of date. Plugins are code, and the report runs them as they are in the pull
request. So `plugins` decides:

| Value | Plugins are loaded for |
|---|---|
| `auto` | Pull requests from branches of this repository, and pushes. Not for forks. |
| `true` | Every pull request, forks too. Read the next section first. |
| `false` | None |

A plugin that is a file of the project (`"./plugins/mine.js"`) needs nothing else. A plugin that is a
package has to be installed: if there is no `node_modules` folder, the action runs `npm ci` in the
project, without install scripts, when there is a `package-lock.json`. With another package manager, a
workspace or a private registry, install the dependencies in a step before this one.

A plugin that can't be loaded is an error, and fails the check. A plugin that was left out because the
pull request comes from a fork is a warning in the report. If forks are common in such a project, use
`fail-on` without `stale`.

## Security design, in plain words

A pull request from a fork can contain anything: a diagram with hostile text in its labels, a config
that names a plugin, changed workflow files. The design assumes all of it is hostile.

**The job that reads the pull request cannot do harm.** It runs on `pull_request`, where GitHub gives
a fork's pull request a read-only token and no secrets. aws-viz itself only reads there:
`aws-viz ci report` writes its three files and nothing else, refuses to write through links, loads no
plugin of a fork and installs nothing for it (plugins are code), and comes from npm through a folder
outside the checkout, so an `.npmrc` in the pull request does not decide which aws-viz runs.

**Plugins run with what the job has.** For a branch of this repository, code from the pull request runs
in the job: someone who can push a branch could change a workflow file as well, so this gives them
nothing new. With `plugins: true`, a fork's code runs too. Do that only in the first of the two
workflows, where the token is read-only and there are no secrets, and never in a workflow that runs on
`pull_request_target` or has a token that can write. Its report is then worth as much as the fork's word.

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
  made inert, so that it cannot notify anyone. This is left out only if GitHub's own event says that the run
  was for a branch of this repository; nothing in the artifact can switch it off.

The existing comment is found by its marker **and** its author (the Actions bot, or the account of your own
token), so nobody can make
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
- What a plugin does. Review a plugin, and a new version of one, as you would any dependency of your build.

## For maintainers of this action

- `action.yml` at the repository root is the action. Set the default of the `version` input to the
  package version being released before moving the `v1` tag; until then the action refuses to run
  without an explicit `version`.
- `action/post-comment.js` posts the comment. It has no dependencies. `action/post-comment/action.yml`
  wraps it for the second workflow.
- Tests: `src/__tests__/action.spec.ts` (the YAML files and the script), `src/__tests__/report.spec.ts`
  and `src/__tests__/report-cli.spec.ts` (the comment, the check and the command).
