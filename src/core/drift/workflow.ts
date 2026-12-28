import { NODE_MAJOR, WORKFLOW_ACTIONS as A } from '../emit/versions.js';

/**
 * A GitHub Actions workflow that checks for drift on a schedule. Copy it to
 * `.github/workflows/drift.yml`, then set the two variables it names.
 * It signs in to AWS with OpenID Connect: no access keys are stored in the repository.
 */
export const DRIFT_WORKFLOW = `# Checks every weekday morning that the diagram, the template and the deployed stack still agree.
# Printed by: aws-viz drift --print-workflow
#
# Set two repository variables (Settings > Secrets and variables > Actions > Variables):
#   AWS_VIZ_DRIFT_ROLE   ARN of an IAM role that GitHub may assume through OIDC, with the read-only
#                        policy printed by 'aws-viz import --print-policy' and read access to every
#                        resource in the stack, which CloudFormation needs to detect drift
#   AWS_VIZ_STACK        name of the CloudFormation stack to compare with
# and, if the stack is not in us-east-1, AWS_REGION.
name: Drift check

on:
  schedule:
    - cron: '17 6 * * 1-5'
  workflow_dispatch:

permissions:
  id-token: write # to sign in to AWS with OIDC
  contents: read
  issues: write # to open an issue when drift is found

concurrency:
  group: aws-viz-drift
  cancel-in-progress: false

jobs:
  drift:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
      - uses: ${A.checkout}

      - uses: ${A.setupNode}
        with:
          node-version: ${NODE_MAJOR}

      - name: Sign in to AWS (OIDC, no stored keys)
        uses: ${A.awsCredentials}
        with:
          role-to-assume: \${{ vars.AWS_VIZ_DRIFT_ROLE }}
          aws-region: \${{ vars.AWS_REGION || 'us-east-1' }}

      - name: Check for drift
        id: drift
        env:
          STACK: \${{ vars.AWS_VIZ_STACK }}
        run: |
          set +e
          npx --yes @muazothman/aws-viz drift --stack "$STACK" --json > drift.json
          code=$?
          echo "code=$code" >> "$GITHUB_OUTPUT"
          cat drift.json
          # 0: everything agrees. 2: drift. Anything else: the check failed or could not be completed.
          if [ "$code" -ne 0 ] && [ "$code" -ne 2 ]; then exit "$code"; fi

      - name: Open or update an issue
        if: steps.drift.outputs.code == '2'
        env:
          GH_TOKEN: \${{ github.token }}
          RUN_URL: \${{ github.server_url }}/\${{ github.repository }}/actions/runs/\${{ github.run_id }}
        run: |
          {
            echo "The scheduled check found differences between the diagram, the template and the deployed stack."
            echo
            echo "Run: $RUN_URL"
            echo
            echo '\`\`\`json'
            head -c 60000 drift.json
            echo '\`\`\`'
            echo
            echo "Resolve each one by updating the diagram, deploying, or accepting it with"
            echo "\\\`aws-viz drift --accept <id> --reason <text>\\\` and committing aws-viz.drift-accepted.json."
          } > body.md
          existing=$(gh issue list --state open --search 'in:title "aws-viz: drift found"' --json number --jq '.[0].number')
          if [ -n "$existing" ]; then
            gh issue comment "$existing" --body-file body.md
          else
            gh issue create --title "aws-viz: drift found" --body-file body.md
          fi

      - name: Fail when drift was found
        if: steps.drift.outputs.code == '2'
        run: |
          echo "::error::Drift found. See the issue, or drift.json above."
          exit 1
`;
