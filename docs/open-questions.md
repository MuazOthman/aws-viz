# Open questions

Things that are yours to decide or to do. Each has a recommendation. Nothing here blocks using what
was built; where a default was needed, the one in [decisions.md](decisions.md) was used.

## Things only you can do

**1. Move the extension into this repository?** (plan W-05)
The plan's default is yes. It was not done, because the Marketplace trusted-publishing policy names
the extension's current repository and workflow file, and only you can change it.
*Recommendation:* leave it where it is for now. The extension already detects the new library at run
time, so the two repositories release independently. Move it later only if keeping two repositories
in step becomes a burden. If you do move it: move the code with its history, update the Marketplace
policy, publish one version from the new place, then archive the old repository with a link.

**2. Publish order.**
The extension depends on `@muazothman/aws-viz` exactly at `0.0.19`, because the new library is not
published. Its new features (plan view, problems, preview, go to code, settings) switch on by
themselves once it runs with a library that exports `ENGINE_API`.
*Recommendation:* (a) merge the library pull request, (b) tag `v0.1.0-beta.1` and approve the staged
package, (c) try it on a real project, (d) tag `v0.1.0`, (e) in the extension change the dependency
to `0.1.0`, run `yarn install`, and tag a release. Until (e), extension users get the fixes
(D-32 to D-35) but not the new features.

**3. An AWS account for release tests.** (plan F-28, and question 2 of the plan)
Nothing was deployed. Templates were checked with cfn-lint and the SAM transform; CDK with
`cdk synth`; Terraform with `terraform validate` and `tofu validate`; AWS calls with stand-ins.
*Recommendation:* before `v0.1.0`, deploy two samples to a sandbox account, send one event through
each, and delete them: `Sample Files/web-app1.drawio` and `Sample Files/web-socket.drawio` cover most
of the original nine kinds. Before announcing the newer services, deploy each file in
`Sample Files/services/` once. The constructs most worth checking by deploying are listed under
"Not verified by deploying" in [status.md](status.md).

**4. Existing handlers that use AWS SDK v2.**
Adopted projects have handlers that import `aws-sdk`, which current runtimes do not include, and a
webpack config that leaves it out of the bundle. aws-viz does not touch handler files, so it warns
(AVZ410) and the migration guide gives two fixes.
*Options:* (a) keep it that way; (b) have `adopt` offer to edit `webpack.config.ts` and
`package.json` so `aws-sdk` is bundled; (c) keep adopted projects on their old runtime until you
change it. *Recommendation:* (a) for 0.1, and add (b) as an opt-in flag if users ask. Option (c)
does not help, because `nodejs14.x` can no longer be deployed at all.

**5. Repository settings the new workflows need.**

| Workflow | Needs |
|---|---|
| `pages.yml` (playground and docs site) | Pages enabled, with "GitHub Actions" as the source |
| `prices.yml` (weekly price update) | "Allow GitHub Actions to create and approve pull requests" |
| Extension `publish.yml`, Open VSX job | A secret `OVSX_TOKEN`, a namespace on open-vsx.org, and the publisher agreement. Without the secret the job is skipped |
| `action.yml` | The `version` default is the placeholder `0.0.0`, which the action refuses. Set it to the released version before moving a `v1` tag |

**6. Facts that came from memory and need checking.**

- The runtime retirement dates in `src/core/config.ts` (`RUNTIME_END_OF_LIFE`), and that
  `nodejs24.x` and `python3.13` are the right defaults today. *Check against the Lambda runtimes page.*
- The limits table in `src/core/simulate/limits.ts`. Every entry names the page to check; the SNS
  and EventBridge quotas are the least certain.
- CloudFront managed policy IDs in `src/core/kinds/aws/cloudfront.ts`.
- Action versions in the generated deployment pipeline (`PIPELINE_ACTIONS` in
  `src/core/ops/pipelines.ts`): `aws-actions/configure-aws-credentials@v5`, `aws-actions/setup-sam@v2`.
- The MCP protocol versions the server announces (`src/mcp/server.ts`).

*Recommendation:* check the runtime table before the first release; the rest can be checked when the
feature that uses them is announced.

**7. `npm stage publish --tag next`.**
Beta tags (`vX.Y.Z-beta.N`) are meant to publish under the `next` dist-tag. Whether the staged
publish command accepts `--tag` could not be tried from here.
*Recommendation:* the first beta tag is the test. If the flag is refused, the job fails before
anything is published, and the fix is one line in `publish.yml`.

**8. Marketplace pre-release numbers.**
The Marketplace needs a different `X.Y.Z` for every upload, and releases and pre-releases share one
line. So `v1.2.3-beta.1`, `v1.2.3-beta.2` and `v1.2.3` would collide.
*Recommendation:* use odd minor versions for pre-releases (`0.3.x`) and even for releases (`0.4.x`),
as VS Code's own guidance suggests. The workflow comment says the same.

## Choices that were made for you and are easy to reverse

**9. Unlabelled Function → Table stays read and write** (plan question 3), with the note AVZ306.
*Alternative:* make it read-only, which is safer but changes what existing diagrams grant.
*Recommendation:* keep it for 0.x; consider read-only at 1.0.

**10. Severity of the note on every SNS topic (AVZ505).** Every generated topic is reported as "not
encrypted with a key you control", and there is no topic setting to fix it. *Recommendation:* lower
it to info, or add an `encryption` setting to topics. It is a warning today.

**11. Kinesis consumers start at `LATEST`; table stream consumers at `TRIM_HORIZON`.** The Kinesis
default avoids replaying an existing stream. *Recommendation:* keep both, and say so in the docs
(the connection reference does).

**12. Container Insights is turned on for a cluster when a service scales on queue depth**, because
the documented scaling metric needs it. It is a paid feature. *Alternative:* scale on CPU instead.
*Recommendation:* keep it, and mention the cost in the service's documentation.

**13. `EnvironmentName` in CDK output** is a stack prop, then a context value, then a parameter with
the default `dev`. The parameter fallback keeps resource names stable when a stack that was deployed
with SAM is switched. *Recommendation:* keep.

**14. S3 notifications to a queue or topic allow the whole account**, not one bucket, in the
destination's policy. Naming the bucket would make a circular dependency, because S3 checks the
policy when the notification is created. *Alternative:* require a fixed bucket name.
*Recommendation:* keep; the review could gain a rule that mentions it.

**15. The API behind CloudFront is still reachable directly.** An HTTP API has no equivalent of
origin access control. *Recommendation:* document it; a shared-secret header check in the function
is the usual answer and is yours to write.

## Larger things left for you to schedule

**16. Split into npm packages** (decision D1). Do it when someone needs the engine without the CLI,
for example a much smaller extension bundle. Each package needs a trusted-publisher entry first.

**17. External security review** (plan T-18) of file handling and the GitHub Action. It cannot be
done from inside the project. The fork design, the path checks and the hostile-input tests are
described in `action/README.md` and [status.md](status.md) for the reviewer.

**18. Trademark and naming** (plan question 5 and the risk table). Check AWS's trademark guidelines
before promoting a 1.0. The non-affiliation notice is in both READMEs.

**19. Cross-account and multi-region connections** (plan T-15). Not built. Account and region boxes
are read and recorded in the model, so the diagram side is ready.

**20. What "1.0" means.** The plan freezes public formats at 1.0 (T-16). The config, lock file,
change set, service-definition format and diagnostic codes all carry versions and have tests, but
they were written in one pass and have not been used by anyone yet. *Recommendation:* release 0.1,
0.2 and 0.3 in the plan's order from this one branch, and freeze formats only after real use.
