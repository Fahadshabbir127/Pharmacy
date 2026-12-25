import { defineConfig } from 'vitest/config';

// Stage 2 Windows EXE verification: tests of the PACKAGED app (tests/e2e-packaged), run only by
// .github/workflows/windows-exe-verify-stage2.yml. Not part of `npm test` or `npm run test:e2e`.
// The JSON report (read by the workflow to map each test to its check ID) goes to BPX_VITEST_JSON.
export default defineConfig({
  test: {
    include: ['tests/e2e-packaged/**/*.e2e.ts'],
    environment: 'node',
    fileParallelism: false,
    pool: 'forks',
    testTimeout: 180_000,
    hookTimeout: 180_000,
    reporters: process.env.BPX_VITEST_JSON ? ['default', 'json'] : ['default'],
    outputFile: process.env.BPX_VITEST_JSON ? { json: process.env.BPX_VITEST_JSON } : undefined,
  },
});
