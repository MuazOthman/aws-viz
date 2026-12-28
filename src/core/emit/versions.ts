/**
 * Every version aws-viz writes into generated files, in one place.
 * Projects keep the versions they already have in package.json; these are for what is missing.
 */

/** Runtime of functions when neither the shape nor aws-viz.config.json sets one. */
export const NODE_RUNTIME = 'nodejs26.x';
export const PYTHON_RUNTIME = 'python3.15';

/** Major version of Node.js in the generated workflows. */
export const NODE_MAJOR = 26;

/** For every `@aws-sdk/*` client a handler uses. */
export const AWS_SDK_VERSION = '^3.1197.0';

const NODE_TYPES = '^26.0.0';
export const ESBUILD = '^0.28.2';
const TYPESCRIPT = '^7.1.2';

/** devDependencies of a project with TypeScript handlers. */
export const TYPESCRIPT_DEV_DEPENDENCIES = {
  '@types/aws-lambda': '^8.10.166',
  '@types/node': NODE_TYPES,
  esbuild: ESBUILD,
  typescript: TYPESCRIPT,
  vitest: '^5.1.2',
};

export const CDK_DEPENDENCIES = { 'aws-cdk-lib': '^2.279.0', constructs: '^10.8.0' };
export const CDK_DEV_DEPENDENCIES = { 'aws-cdk': '^2.1152.0', esbuild: ESBUILD, tsx: '^4.23.16', typescript: TYPESCRIPT, '@types/node': NODE_TYPES };

export const TERRAFORM_VERSION = '>= 1.5';
/**
 * 6.58 is the first version that accepts the runtimes nodejs26.x and python3.15. It also has the fixes for
 * `key_schema` on global secondary indexes: before 6.37, removing one index deleted them all.
 */
export const TERRAFORM_AWS_PROVIDER = '>= 6.58';

/** The actions the generated workflows use. Pinned by major version, as the workflows of aws-viz itself are. */
export const WORKFLOW_ACTIONS = {
  checkout: 'actions/checkout@v7',
  setupNode: 'actions/setup-node@v7',
  setupPython: 'actions/setup-python@v7',
  uploadArtifact: 'actions/upload-artifact@v7',
  downloadArtifact: 'actions/download-artifact@v8',
  setupSam: 'aws-actions/setup-sam@v3',
  awsCredentials: 'aws-actions/configure-aws-credentials@v6',
} as const;
