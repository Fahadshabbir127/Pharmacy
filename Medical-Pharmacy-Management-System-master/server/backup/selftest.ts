/**
 * Phase 9A.4 (T1), TESTS ONLY: run one backup inside the running server process, so tests can prove that the backup
 * worker starts and behaves correctly in the real runtime (in the desktop app: inside Electron's utilityProcess).
 *
 * Triggered only by the environment variable PHARMACY_TEST_BACKUP_SELFTEST (JSON: {"secret": "...", "mode": "..."})
 * at server start. Unset (normal operation) nothing happens. There is no HTTP route or other way to trigger it.
 * The outcome is logged as fixed lines with codes only; the password, keys and paths are never logged.
 *   mode "ok"              back up with the production worker and default KDF, then verify the published file
 *   mode "cancel"          cancel the backup as soon as the worker reports its first stage
 *   mode "missing-worker"  point the engine at a worker file that does not exist (startup failure)
 *   mode "crash-worker"    start the real worker with a heap limit too small to run (worker crash)
 */
import fs from 'node:fs';
import path from 'node:path';
import { defaultWorkerEntry, verifyBackupFile } from './engine';
import { isBackupError } from './errors';
import { BackupRuntime } from './runtime';

export const SELFTEST_ENV = 'PHARMACY_TEST_BACKUP_SELFTEST';
const MODES = ['ok', 'cancel', 'missing-worker', 'crash-worker'] as const;
type Mode = (typeof MODES)[number];

function parseSpec(raw: string): { secret: string; mode: Mode } | null {
  try {
    const v = JSON.parse(raw);
    if (!v || typeof v !== 'object' || typeof v.secret !== 'string' || v.secret.length === 0) return null;
    const mode = (v.mode ?? 'ok') as Mode;
    return MODES.includes(mode) ? { secret: v.secret, mode } : null;
  } catch {
    return null;
  }
}

/** Run the self-test described by `raw` (the environment variable's value). Never throws; logs codes only. */
export async function runBackupSelfTest(runtime: BackupRuntime, raw: string, log: (line: string) => void, opts: { dataDir: string; dbFile: string; appVersion: string }): Promise<void> {
  const spec = parseSpec(raw);
  if (!spec) { log('[BACKUP-SELFTEST] invalid specification'); return; }
  const entry = defaultWorkerEntry();
  log(`[BACKUP-SELFTEST] start mode=${spec.mode} worker=${path.basename(entry.file)} worker-present=${fs.existsSync(entry.file)}`);
  let rt = runtime;
  if (spec.mode === 'missing-worker') {
    rt = new BackupRuntime({ ...opts, workerEntry: { ...entry, file: path.join(path.dirname(entry.file), 'backup-worker-missing.cjs') } });
  } else if (spec.mode === 'crash-worker') {
    rt = new BackupRuntime({ ...opts, workerResourceLimits: { maxOldGenerationSizeMb: 1, maxYoungGenerationSizeMb: 1, codeRangeSizeMb: 1 } });
  }
  const controller = new AbortController();
  const seen: string[] = [];
  try {
    const r = await rt.runBackup({
      secret: spec.secret, kind: 'manual', signal: controller.signal,
      onProgress: (p) => {
        if (seen[seen.length - 1] !== p.stage) { seen.push(p.stage); log(`[BACKUP-SELFTEST] stage ${p.stage}`); }
        if (spec.mode === 'cancel' && p.stage !== 'prepare') controller.abort();
      },
    });
    const v = await verifyBackupFile(r.path, spec.secret);
    log(`[BACKUP-SELFTEST] result ok name=${r.name} verified=${v.manifest.plaintextSha256 === r.plaintextSha256} cleanupPending=${r.cleanupPending}`);
    log(`[BACKUP-SELFTEST] history ${r.history}`); // Phase 9B M1b: inserted / not-recorded / disabled
  } catch (e) {
    log(`[BACKUP-SELFTEST] result failed code=${isBackupError(e) ? e.code : 'UNEXPECTED'} stage=${isBackupError(e) ? e.stage : 'unknown'}`);
  }
}
