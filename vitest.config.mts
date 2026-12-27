import { defineConfig } from 'vitest/config';

// Tests are transpiled only: type checking is a separate step (pnpm typecheck).
export default defineConfig({
  test: {
    globals: true,
    include: ['src/**/*.spec.ts'],
    coverage: { include: ['src/**/*.ts'], exclude: ['src/__tests__/**', 'src/testing.ts'] },
  },
});
