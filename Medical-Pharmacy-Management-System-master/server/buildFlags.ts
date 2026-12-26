/**
 * Build flags shared by the desktop main process and the backend.
 *
 * The desktop PRODUCTION bundles are built with `__BPX_TEST_HOOKS__ = false` (scripts/build-electron.mjs), so every
 * test-only switch read through `testEnv` is undefined there, whatever the environment contains. The test bundles
 * (`npm run build:desktop:test`, used by the end-to-end tests) and unbundled code (unit and characterization tests,
 * development) keep them. The production bundles are checked for direct reads of these variables at build time.
 */
declare const __BPX_TEST_HOOKS__: boolean | undefined;

export const TEST_HOOKS: boolean = typeof __BPX_TEST_HOOKS__ === 'undefined' ? true : __BPX_TEST_HOOKS__ === true;

/** A test-only environment variable: always undefined in a production desktop bundle. */
export function testEnv(name: string): string | undefined {
  return TEST_HOOKS ? process.env[name] : undefined;
}
