module.exports = {
  root: true,
  extends: ['plugin:@typescript-eslint/recommended', 'plugin:prettier/recommended'],
  parser: '@typescript-eslint/parser',
  parserOptions: { ecmaVersion: 2022, sourceType: 'module' },
  rules: {
    'prettier/prettier': 'off',
    '@typescript-eslint/no-explicit-any': 'error',
    '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
    '@typescript-eslint/no-non-null-assertion': 'off',
  },
  overrides: [
    {
      // The engine is pure: it runs in Node.js, in VS Code and in a browser.
      files: ['src/core/**/*.ts'],
      rules: {
        'no-restricted-imports': [
          'error',
          {
            paths: ['fs', 'path', 'os', 'child_process', 'crypto', 'http', 'https', 'net', 'url', 'util', 'stream', 'zlib', 'readline'].flatMap((name) => [
              { name, message: 'src/core must stay free of Node.js APIs. Put file and process access in src/node.' },
              { name: `node:${name}`, message: 'src/core must stay free of Node.js APIs. Put file and process access in src/node.' },
            ]),
            patterns: [{ group: ['**/node/*', '**/cli/*'], message: 'src/core must not depend on src/node or src/cli.' }],
          },
        ],
        'no-restricted-globals': ['error', 'process', 'Buffer', '__dirname', '__filename', 'require'],
      },
    },
    { files: ['src/**/*.spec.ts', 'src/__tests__/**'], rules: { '@typescript-eslint/no-explicit-any': 'off' } },
  ],
};
