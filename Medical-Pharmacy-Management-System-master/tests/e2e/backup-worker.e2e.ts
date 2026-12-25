/**
 * Phase 9A.4 (T1): the backup worker inside the REAL desktop runtime (Electron main -> utilityProcess backend ->
 * worker_threads worker from dist-electron/backup-worker.cjs). Requires `npm run build:desktop` first.
 *
 * The backup is started only through the test-only environment variable PHARMACY_TEST_BACKUP_SELFTEST, read once at
 * backend start; there is no HTTP route for it. Results are read from logs/backend.log ([BACKUP-SELFTEST] lines,
 * codes only) and from the data folder.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { launch, quit, tempRoot, runWizardLocal, sleep, Instance } from './helpers';

const ADMIN = { store: 'Backup Test Pharmacy', owner: 'Test Owner', user: 'owner', password: 'Str0ngPass!', demo: true };
const SECRET = 'E2E-Backup Pass 1';
let base: string;
let dataRoot: string;

const backendLog = () => { try { return fs.readFileSync(path.join(dataRoot, 'logs', 'backend.log'), 'utf8'); } catch { return ''; } };
const backupsDir = () => path.join(dataRoot, 'data', 'backups');
const list = (d: string) => (fs.existsSync(d) ? fs.readdirSync(d) : []);

/** start the app with the self-test variable and wait for its result line (only lines written by this launch) */
async function selfTest(mode: string): Promise<{ result: string; lines: string[]; inst: Instance }> {
  const offset = backendLog().length;
  const inst = await launch(base, { PHARMACY_TEST_BACKUP_SELFTEST: JSON.stringify({ secret: SECRET, mode }) });
  const deadline = Date.now() + 150_000;
  let lines: string[] = [];
  while (Date.now() < deadline) {
    lines = backendLog().slice(offset).split('\n').filter((l) => l.includes('[BACKUP-SELFTEST]'));
    const result = lines.find((l) => l.includes('[BACKUP-SELFTEST] result'));
    if (result) return { result, lines, inst };
    await sleep(250);
  }
  await quit(inst);
  throw new Error(`no self-test result in backend.log; lines: ${lines.join(' | ')}`);
}

beforeAll(async () => {
  base = tempRoot('backup-worker');
  const inst = await launch(base); // first run: no self-test variable
  dataRoot = inst.dataRoot;
  await runWizardLocal(inst.win, 'standalone', ADMIN);
  await quit(inst);
  expect(backendLog()).not.toContain('[BACKUP-SELFTEST]'); // inert without the variable
}, 240_000);
afterAll(() => { if (base) fs.rmSync(base, { recursive: true, force: true }); });

describe('backup worker in the Electron utilityProcess', () => {
  it('ok: the bundled worker starts, a backup with the default KDF is published and verifies; nothing is left in .work', async () => {
    const { result, lines, inst } = await selfTest('ok');
    try {
      expect(lines[0]).toMatch(/start mode=ok worker=backup-worker\.cjs worker-present=true$/);
      expect(lines.some((l) => l.endsWith('stage snapshot'))).toBe(true);
      expect(lines.some((l) => l.endsWith('stage encrypt'))).toBe(true);
      expect(result).toMatch(/result ok name=manual-\S+ verified=true cleanupPending=0$/);
      const name = /name=(\S+)/.exec(result)![1];
      expect(list(path.join(backupsDir(), 'encrypted'))).toEqual([name]);
      expect(list(path.join(backupsDir(), '.work')).filter((f) => f !== 'backup.lock')).toEqual([]);
      // the backend keeps serving normally afterwards
      expect(await inst.win.evaluate(async () => (await fetch('/api/health')).status)).toBeLessThan(500);
    } finally { await quit(inst); }
    const log = backendLog();
    expect(log).not.toContain(SECRET);
    expect(log).not.toContain(dataRoot); // no absolute paths
  }, 240_000);

  it('cancel: CANCELLED, nothing new published, temporary files removed', async () => {
    const before = list(path.join(backupsDir(), 'encrypted'));
    const { result, inst } = await selfTest('cancel');
    await quit(inst);
    expect(result).toMatch(/result failed code=CANCELLED /);
    expect(list(path.join(backupsDir(), 'encrypted'))).toEqual(before);
    expect(list(path.join(backupsDir(), '.work')).filter((f) => f !== 'backup.lock')).toEqual([]);
  }, 240_000);

  it('missing worker file: a safe startup failure (WORKER_FAILED), the backend keeps running', async () => {
    const { result, inst } = await selfTest('missing-worker');
    try {
      expect(result).toMatch(/result failed code=WORKER_FAILED /);
      expect(await inst.win.evaluate(async () => (await fetch('/api/health')).status)).toBeLessThan(500);
    } finally { await quit(inst); }
    expect(list(path.join(backupsDir(), '.work')).filter((f) => f !== 'backup.lock')).toEqual([]);
  }, 240_000);

  it('worker crash (heap too small): reported as a failure code, the backend process survives and cleans up', async () => {
    const before = list(path.join(backupsDir(), 'encrypted'));
    const { result, inst } = await selfTest('crash-worker');
    try {
      expect(result).toMatch(/result failed code=(WORKER_FAILED|WORKER_CRASHED|OUT_OF_MEMORY) /);
      expect(await inst.win.evaluate(async () => (await fetch('/api/health')).status)).toBeLessThan(500);
    } finally { await quit(inst); }
    expect(list(path.join(backupsDir(), 'encrypted'))).toEqual(before);
    expect(list(path.join(backupsDir(), '.work')).filter((f) => f !== 'backup.lock')).toEqual([]);
  }, 240_000);

  it('a normal app start (no variable) runs no backup', async () => {
    const offset = backendLog().length;
    const inst = await launch(base);
    await sleep(3000);
    await quit(inst);
    expect(backendLog().slice(offset)).not.toContain('[BACKUP-SELFTEST]');
  }, 120_000);
});
