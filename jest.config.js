module.exports = {
  testEnvironment: 'node',
  // Tests are transpiled only: type checking is a separate step (yarn typecheck).
  transform: { '^.+\\.ts$': ['ts-jest', { diagnostics: false, isolatedModules: true }] },
  setupFilesAfterEnv: ['jest-extended/all'],
  testMatch: ['<rootDir>/src/**/*.spec.ts'],
  testPathIgnorePatterns: ['/node_modules/', '/dist/'],
  coveragePathIgnorePatterns: ['/node_modules/', 'spec.ts', 'src/testing.ts'],
};
