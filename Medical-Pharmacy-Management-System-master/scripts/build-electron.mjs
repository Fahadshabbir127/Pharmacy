/**
 * Builds the desktop runtime into dist-electron/:
 *   main.cjs     Electron main process
 *   preload.cjs  sandboxed preload (window.braintech)
 *   server.cjs   Express backend, run by Electron's utilityProcess (no separate Node.js needed)
 *   backup-worker.cjs  encrypted-backup worker thread (Phase 9A.3), started by the backup engine next to server.cjs
 *   ui/          setup wizard, connection settings and the ownership blocking page
 *
 * Phase 1: the default build is the PRODUCTION build: `__BPX_TEST_HOOKS__` is false, so every test-only switch
 * (server/buildFlags.ts: BRAINTECH_DATA_ROOT, PHARMACY_TEST_*, JWT_SECRET, ...) is inert, and the bundles are
 * checked for direct reads of those variables. `--test-hooks` builds the test variant used by the end-to-end tests
 * (`npm run build:desktop:test`). dist-electron/build-flags.json records which variant was built.
 * The React UI itself is built by `vite build` into dist/.
 * Only `electron` and the native `better-sqlite3` (Node-API prebuilds) stay external.
 */
import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const testHooks = process.argv.includes('--test-hooks');
const out = path.join(root, 'dist-electron');
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });

// ESM dependencies (e.g. node-cron 4) read import.meta.url; in a CommonJS bundle it must be derived from __filename.
const importMetaShim = {
  define: { 'import.meta.url': '__bt_import_meta_url', __BPX_TEST_HOOKS__: testHooks ? 'true' : 'false' },
  banner: { js: "const __bt_import_meta_url = require('node:url').pathToFileURL(__filename).href;" },
};
const common = { bundle: true, platform: 'node', format: 'cjs', target: 'node22', sourcemap: true, logLevel: 'info', legalComments: 'none', ...importMetaShim };

await build({ ...common, entryPoints: [path.join(root, 'electron/main.ts')], outfile: path.join(out, 'main.cjs'), external: ['electron', 'better-sqlite3'] });
// the sandboxed preload may only require 'electron': no shim/banner there
await build({ ...common, define: undefined, banner: undefined, entryPoints: [path.join(root, 'electron/preload.ts')], outfile: path.join(out, 'preload.cjs'), external: ['electron'], sourcemap: false });
await build({ ...common, entryPoints: [path.join(root, 'server.ts')], outfile: path.join(out, 'server.cjs'), external: ['better-sqlite3', 'vite'] });
// the backup engine starts this file as a worker thread from the folder of the bundle that contains the engine
await build({ ...common, entryPoints: [path.join(root, 'server/backup/worker.ts')], outfile: path.join(out, 'backup-worker.cjs'), external: ['better-sqlite3'] });

fs.cpSync(path.join(root, 'electron/ui'), path.join(out, 'ui'), { recursive: true });

// Phase 1: a production bundle must not read any test-only variable directly (only through testEnv, which is inert)
const FORBIDDEN = /process\.env(?:\.|\[\s*['"`])(?:PHARMACY_TEST_\w*|BRAINTECH_\w+|JWT_SECRET|PHARMACY_LOCAL_TOKEN|PHARMACY_TLS_\w+)/;
if (!testHooks) {
  for (const f of ['main.cjs', 'server.cjs', 'backup-worker.cjs', 'preload.cjs']) {
    const text = fs.readFileSync(path.join(out, f), 'utf8');
    const m = text.match(FORBIDDEN);
    if (m) { console.error(`error: ${f} reads a test-only variable directly (${m[0]}); use testEnv() from server/buildFlags.ts`); process.exit(1); }
    if (text.includes('__BPX_TEST_HOOKS__')) { console.error(`error: ${f}: __BPX_TEST_HOOKS__ was not replaced`); process.exit(1); }
  }
}
fs.writeFileSync(path.join(out, 'build-flags.json'), JSON.stringify({ testHooks }, null, 2) + '\n');
if (!fs.existsSync(path.join(root, 'dist', 'index.html'))) {
  console.warn('warning: dist/index.html is missing - run `npm run build:web` first');
}
console.log(`desktop runtime built in dist-electron/ (${testHooks ? 'TEST build: test-only switches enabled' : 'production build'})`);
