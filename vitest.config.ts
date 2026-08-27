import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Unit and contract tests only by default. Integration tests need an
    // ephemeral Postgres and are opted into with INTEGRATION_DATABASE_URL.
    include: ['apps/**/test/**/*.test.ts', 'packages/**/test/**/*.test.ts'],
    environment: 'node',
    setupFiles: ['apps/worker/test/setup-env.ts'],
    globals: false,
    testTimeout: 15_000,
    coverage: { provider: 'v8', reporter: ['text', 'lcov'] },
  },
  resolve: {
    alias: {
      '@mailtriage/contracts/crypto': new URL(
        './packages/contracts/src/crypto.ts',
        import.meta.url,
      ).pathname,
      '@mailtriage/contracts': new URL('./packages/contracts/src/index.ts', import.meta.url).pathname,
    },
  },
});
