/** A deployment workflow for the project aws-viz generates (GitHub Actions, credentials through OIDC). */
import { NODE_MAJOR, WORKFLOW_ACTIONS } from '../emit/versions.js';
import { samBuildArguments } from '../targets/index.js';

export interface PipelineOptions {
  /** Environments in the order they are deployed, for example ['dev', 'prod']. Each is a GitHub environment. */
  environments: string[];
  /** AWS region. Default us-east-1. */
  region?: string;
  /** Start of the stack name; the environment is added: `my-app-dev`. Default 'my-app'. */
  stackName?: string;
  /** Major version of Node.js. Default 26. */
  nodeVersion?: number;
  /** Version of @muazothman/aws-viz that checks the generated files. Default: the newest. */
  awsVizVersion?: string;
  /** The SAM template, relative to the project. Default 'template.yaml'. */
  template?: string;
  /** The project has npm packages to install and npm scripts to test with. Default true. */
  npm?: boolean;
  /** TypeScript is bundled with webpack, as in projects from aws-viz 0.0.x. `sam build` then packages what webpack wrote to build/. */
  webpack?: boolean;
  /** Python versions of the functions, such as ['3.15']. `sam build` needs each of them. Default: none. */
  python?: string[];
  /** Folder of the handlers, for the packages of Python functions. Default 'src/handlers'. */
  handlersDirectory?: string;
  /** The template has nested stacks, which need one more capability. */
  nestedStacks?: boolean;
  /** Load the plugins the config names when the generated files are checked. */
  plugins?: boolean;
}

export { WORKFLOW_ACTIONS as PIPELINE_ACTIONS };

/** Name of the variable (of the repository, or of each GitHub environment) that holds the ARN of the role to assume. */
export const DEPLOY_ROLE_VARIABLE = 'AWS_DEPLOY_ROLE_ARN';
export const PIPELINE_PATH = '.github/workflows/deploy.yml';

/**
 * Trust policy of the IAM role the workflow assumes. Replace the placeholders in angle brackets.
 * Create one role per environment, so that a job for `dev` cannot deploy to `prod`.
 */
export const OIDC_TRUST_POLICY = `{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": {
        "Federated": "arn:aws:iam::<ACCOUNT_ID>:oidc-provider/token.actions.githubusercontent.com"
      },
      "Action": "sts:AssumeRoleWithWebIdentity",
      "Condition": {
        "StringEquals": {
          "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
          "token.actions.githubusercontent.com:sub": "repo:<GITHUB_OWNER>/<GITHUB_REPOSITORY>:environment:<ENVIRONMENT>"
        }
      }
    }
  ]
}
`;

/** What the user has to do once, in plain words. */
export const PIPELINE_EXPLANATION = `How this workflow gets into your AWS account

The workflow stores no AWS keys. Each time it runs, GitHub gives the job a short-lived token that says
which repository and which environment the job belongs to. AWS checks that token and hands back
credentials that stop working after an hour. This is called OIDC.

Set it up once:

1. In AWS IAM, add an identity provider of type OpenID Connect with the URL
   https://token.actions.githubusercontent.com and the audience sts.amazonaws.com.
   One per AWS account is enough.
2. For each environment, create an IAM role with the trust policy that comes with this workflow.
   Replace <ACCOUNT_ID>, <GITHUB_OWNER>, <GITHUB_REPOSITORY> and <ENVIRONMENT>. The last line of the
   policy is what stops any other repository, and any other environment, from using the role.
3. Give each role the permissions CloudFormation needs to deploy your application, and no more.
4. In GitHub, under Settings > Environments, create an environment for each name in the workflow.
   In each, add a variable ${DEPLOY_ROLE_VARIABLE} with the ARN of that environment's role.
   A role ARN is not a secret, so a variable is the right place.
5. On the production environment, add "Required reviewers". The deployment then waits until one of
   them approves it.

The workflow runs on every push to main: it checks that the generated files match the diagram, runs
your tests, builds once, and deploys that one build to each environment in order.
`;

const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/;

function checked(what: string, value: string, pattern: RegExp): string {
  if (!pattern.test(value)) throw new Error(`${what} '${value.replace(/[^\x20-\x7e]/g, '?').slice(0, 40)}' can't be used in a workflow. Use letters, digits and dashes.`);
  return value;
}

/**
 * The files of a deployment pipeline, by path. `kind` is the CI system; GitHub Actions is the only one.
 *
 * The workflow runs on a push to main: `aws-viz generate --check`, the tests, `sam build`, then
 * `sam deploy` to each environment in turn. AWS credentials are short-lived and come through OIDC: the
 * role to assume is read from a variable, and no key is stored anywhere. Every deployment job names its
 * GitHub environment, so production can wait for approval.
 */
export function pipelineTemplate(kind: 'github', options: PipelineOptions): Record<string, string> {
  if (kind !== 'github') throw new Error(`There is no pipeline template for '${String(kind)}'. Use 'github'.`);
  const environments = options.environments.map((e) => checked('The environment', e, NAME));
  if (environments.length === 0) throw new Error('A pipeline needs at least one environment.');
  if (new Set(environments.map((e) => e.toLowerCase())).size !== environments.length) throw new Error('Every environment of a pipeline needs its own name.');
  const region = checked('The region', options.region ?? 'us-east-1', /^[a-z]{2}(-[a-z]+)+-\d{1,2}$/);
  const stackName = checked('The stack name', options.stackName ?? 'my-app', /^[A-Za-z][A-Za-z0-9-]{0,99}$/);
  const node = options.nodeVersion ?? NODE_MAJOR;
  if (!Number.isInteger(node) || node < 18 || node > 99) throw new Error('The Node.js version must be a major version, such as 26.');
  const version = options.awsVizVersion === undefined ? '' : `@${checked('The aws-viz version', options.awsVizVersion, /^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/)}`;
  const template = checked('The template', options.template ?? 'template.yaml', /^[A-Za-z0-9_./][A-Za-z0-9_./ -]*$/);
  const handlers = checked('The folder of the handlers', options.handlersDirectory ?? 'src/handlers', /^[A-Za-z0-9_./][A-Za-z0-9_./ -]*$/);
  const python = (options.python ?? []).map((v) => checked('The Python version', v, /^3\.\d{1,2}$/));
  const npm = options.npm !== false;
  const A = WORKFLOW_ACTIONS;

  const lines: string[] = [
    '# Deploys the application on every push to main. Made by aws-viz; yours to change.',
    '#',
    '# No AWS keys are stored: each deployment job gets short-lived credentials through OIDC.',
    `# The role it assumes is named by the variable ${DEPLOY_ROLE_VARIABLE} of its GitHub environment.`,
    '# Give the production environment required reviewers, and its deployment waits for approval.',
    'name: Deploy',
    '',
    'on:',
    '  push:',
    '    branches: [main]',
    '',
    '# Each job asks for what it needs.',
    'permissions: {}',
    '',
    '# One deployment at a time; a newer push waits for the one that is running.',
    'concurrency:',
    '  group: deploy',
    '  cancel-in-progress: false',
    '',
    'env:',
    `  AWS_REGION: ${region}`,
    `  STACK_NAME: ${stackName}`,
    '',
    'jobs:',
    '  build:',
    '    runs-on: ubuntu-latest',
    '    permissions:',
    '      contents: read',
    '    steps:',
    `      - uses: ${A.checkout}`,
    '        with:',
    '          persist-credentials: false',
    `      - uses: ${A.setupNode}`,
    '        with:',
    `          node-version: ${node}`,
    ...(python.length > 0 ? [`      - uses: ${A.setupPython}`, '        with:', '          python-version: |', ...python.map((v) => `            ${v}`)] : []),
    ...(npm ? ['      - name: Install dependencies', '        run: npm ci'] : []),
    '      - name: Check that the generated files match the diagram',
    `        run: npx --yes @muazothman/aws-viz${version} generate --check${options.plugins ? ' --plugins' : ''}`,
    ...(npm ? ['      - name: Test', '        run: npm test --if-present'] : []),
    ...(python.length > 0
      ? [
          '      - name: Test the Python functions',
          '        run: |',
          '          python -m pip install pytest boto3',
          `          for file in "${handlers}"/*/requirements.txt; do`,
          '            if [ -f "$file" ]; then python -m pip install -r "$file"; fi',
          '          done',
          '          # Exit code 5 means that there are no tests.',
          '          python -m pytest || [ $? -eq 5 ]',
        ]
      : []),
    `      - uses: ${A.setupSam}`,
    '        with:',
    '          use-installer: true',
    // Without it, SAM finds no code, says so in passing, and still succeeds with empty functions.
    ...(options.webpack ? ['      - name: Bundle with webpack', '        run: npx --no-install webpack'] : []),
    '      - name: Build',
    // SAM looks for esbuild on the PATH, and it is one of the project's packages.
    `        run: ${npm ? 'PATH="$PATH:$PWD/node_modules/.bin" ' : ''}sam ${samBuildArguments(template).join(' ')}`,
    `      - uses: ${A.uploadArtifact}`,
    '        with:',
    '          name: sam-build',
    '          path: .aws-sam/build',
    '          include-hidden-files: true',
    '          if-no-files-found: error',
  ];
  environments.forEach((environment, i) => {
    lines.push(
      '',
      `  deploy-${environment}:`,
      `    needs: ${i === 0 ? 'build' : `deploy-${environments[i - 1]}`}`,
      '    runs-on: ubuntu-latest',
      `    environment: ${environment}`,
      '    permissions:',
      '      # Lets the job ask GitHub for the token that AWS exchanges for credentials.',
      '      id-token: write',
      '      contents: read',
      '    steps:',
      `      - uses: ${A.downloadArtifact}`,
      '        with:',
      '          name: sam-build',
      '          path: .aws-sam/build',
      `      - uses: ${A.setupSam}`,
      '        with:',
      '          use-installer: true',
      `      - uses: ${A.awsCredentials}`,
      '        with:',
      `          role-to-assume: \${{ vars.${DEPLOY_ROLE_VARIABLE} }}`,
      `          aws-region: ${region}`,
      '      - name: Deploy',
      '        env:',
      `          ENVIRONMENT: ${environment}`,
      '        run: >-',
      '          sam deploy',
      '          --template-file .aws-sam/build/template.yaml',
      '          --stack-name "$STACK_NAME-$ENVIRONMENT"',
      '          --parameter-overrides "EnvironmentName=$ENVIRONMENT"',
      `          --capabilities CAPABILITY_IAM${options.nestedStacks ? ' CAPABILITY_AUTO_EXPAND' : ''}`,
      '          --resolve-s3',
      '          --no-confirm-changeset',
      '          --no-fail-on-empty-changeset',
    );
  });
  return { [PIPELINE_PATH]: lines.join('\n') + '\n' };
}
