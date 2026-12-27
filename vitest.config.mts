import { defineConfig } from 'vitest/config';

// Tests are transpiled only: type checking is a separate step (pnpm typecheck).
export default defineConfig({
  test: {
    globals: true,
    // Some tests plan several projects, which takes over 5 seconds on the Windows machines of CI.
    testTimeout: 30_000,
    include: ['src/**/*.spec.ts'],
    coverage: { include: ['src/**/*.ts'], exclude: ['src/__tests__/**', 'src/testing.ts'] },
  },
});
