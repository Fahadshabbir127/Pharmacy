/**
 * Phase 9A.4: the backup engine inside the running server.
 *
 * BackupRuntime (one per server process):
 *   - startupSweep(): removes leftovers of interrupted backups from the private .work folder, under the backup lock.
 *     Never stops startup; a failure is logged as an error code only (no paths, no secrets).
 *   - runBackup(): at most one backup at a time in this process; refused while shutting down. Each run has its own
 *     AbortController so shutdown can cancel it. The engine holds the shared BackupLock until the worker has exited
 *     and every temporary file is cleaned up, then releases it.
 *   - exclusive(fn): runs fn (the database restore) while holding the SAME shared BackupLock, so a backup and a
 *     restore can never run at the same time against the same database. Fail closed: if the lock cannot be taken
 *     (another backup/restore, or the private folder cannot be verified) fn is not run at all.
 *   - shutdown(deadlineMs): stops accepting work, cancels a running backup and waits (bounded) until it and any
 *     running restore have finished, including cleanup and lock release.
 *   - Phase 9B M1b, when `history` is given: every engine attempt gets an attempt id and start time; its outcome
 *     (VERIFIED, or FAILED/CANCELLED once the lock was taken) is recorded from the engine's hooks while the backup
 *     lock is still held, and reconcileHistory() runs the history reconciliation under the same lock (decision D1).
 *     A history write that fails never fails a published backup (decision D2; historyRecorder.ts).
 *
 * gracefulShutdown(): the server's shutdown order, with injectable steps and timers for deterministic tests.
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import type { ResourceLimits } from 'node:worker_threads';
import { BackupError, isBackupError, type BackupErrorCode } from './errors';
import { cleanupStaleArtifacts, createBackup, type BackupKind, type BackupProgress, type CreateBackupResult, type WorkerEntry } from './engine';
import type { RetryOptions, StatfsFn } from './fsSafe';
import type { ScryptParams } from './kdf';
import { reconcile, type ReconcileResult } from './history';
import { historyErrorCode, recordFailed, recordPublished, type HistoryOutcome } from './historyRecorder';
import { BackupLock, type SweepResult } from './lock';
import { backupLayout, type BackupLayout } from './paths';
import { ensurePrivateDir, type PrivateDirOptions } from './privateDir';
import type { DbAdapter } from '../db/adapter';

export interface BackupRuntimeOptions {
  dataDir: string;
  dbFile: string;
  appVersion: string;
  /** receives fixed-text log lines (error codes and counts only) */
  log?: (line: string) => void;
  /** Phase 9B M1b: the live database that holds `backup_history` (read on every use: a restore replaces it) */
  history?: { getDb: () => DbAdapter };
  // injection for tests only
  privateDir?: PrivateDirOptions;
  retry?: RetryOptions;
  statfs?: StatfsFn;
  workerEntry?: WorkerEntry;
  workerResourceLimits?: ResourceLimits;
}

export interface RunBackupOptions {
  secret: string;
  kind: BackupKind;
  kdf?: ScryptParams;
  chunkSize?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
  idleTimeoutMs?: number;
  onProgress?: (p: BackupProgress) => void;
  /** Phase 9B M1b: the user who started the backup (stored in the history; null for automatic backups) */
  actorUserId?: number | null;
}

/** Phase 9B M1b: the engine's result plus this attempt's id, start time and what happened to its history row. */
export interface RunBackupResult extends CreateBackupResult {
  attemptId: string;
  startedAt: string;
  /** 'disabled' when this runtime has no history; 'not-recorded' when the write failed (the backup is still valid) */
  history: HistoryOutcome | 'disabled';
}

export type HistoryReconcileOutcome = ReconcileResult | { skipped: 'disabled' | 'no-folder' | 'shutting-down' } | { error: string };

export type ShutdownOutcome = 'idle' | 'completed' | 'deadline';

const codeOf = (e: unknown): BackupErrorCode | 'UNEXPECTED' => (isBackupError(e) ? e.code : 'UNEXPECTED');

export class BackupRuntime {
  readonly layout: BackupLayout;
  private closing = false;
  private backup: { controller: AbortController; done: Promise<unknown> } | null = null;
  private restore: Promise<unknown> | null = null;
  private readonly log: (line: string) => void;

  constructor(private readonly o: BackupRuntimeOptions) {
    this.layout = backupLayout(o.dataDir, o.dbFile);
    this.log = o.log ?? (() => undefined);
  }

  get shuttingDown(): boolean { return this.closing; }
  get busy(): boolean { return this.backup !== null || this.restore !== null; }

  /** Remove leftovers of interrupted backups. Never throws. */
  async startupSweep(): Promise<SweepResult | { error: BackupErrorCode | 'UNEXPECTED' }> {
    try {
      const r = await cleanupStaleArtifacts({ dataDir: this.o.dataDir, dbFile: this.o.dbFile, privateDir: this.o.privateDir, retry: this.o.retry });
      if (r.removed || r.failed) this.log(`[BACKUP] startup cleanup: removed ${r.removed} leftover file(s)${r.failed ? `, ${r.failed} could not be removed yet` : ''}`);
      return r;
    } catch (e) {
      const code = codeOf(e);
      this.log(`[BACKUP] startup cleanup skipped (${code})`);
      return { error: code };
    }
  }

  /** Create one encrypted backup. BACKUP_IN_PROGRESS if one is running here; CANCELLED while shutting down. */
  async runBackup(r: RunBackupOptions): Promise<RunBackupResult> {
    if (this.closing) throw new BackupError('CANCELLED', 'shutdown');
    if (this.backup) throw new BackupError('BACKUP_IN_PROGRESS', 'runtime');
    const controller = new AbortController();
    const onOuterAbort = () => controller.abort();
    if (r.signal?.aborted) controller.abort(); else r.signal?.addEventListener('abort', onOuterAbort, { once: true });
    // M1b: the attempt's identity is fixed before the engine starts and recorded from the engine's hooks, which run
    // while the backup lock is still held (no reconciliation can see the published file before its row exists)
    const ctx = { attemptId: crypto.randomUUID(), startedAt: new Date().toISOString(), actorUserId: r.actorUserId ?? null };
    const h = this.o.history;
    let history: HistoryOutcome | 'disabled' = 'disabled';
    const done = createBackup({
      dataDir: this.o.dataDir, dbFile: this.o.dbFile, appVersion: this.o.appVersion,
      secret: r.secret, kind: r.kind, kdf: r.kdf, chunkSize: r.chunkSize, signal: controller.signal,
      timeoutMs: r.timeoutMs, idleTimeoutMs: r.idleTimeoutMs, onProgress: r.onProgress,
      // getDb is passed as a function so the recorder calls it inside its own error handling (M-1)
      onPublished: h ? (res) => { history = recordPublished(h.getDb, res, this.o.appVersion, ctx, this.log); } : undefined,
      onFailed: h ? (e) => { recordFailed(h.getDb, r.kind, e, ctx, this.log); } : undefined,
      privateDir: this.o.privateDir, retry: this.o.retry, statfs: this.o.statfs, workerEntry: this.o.workerEntry, workerResourceLimits: this.o.workerResourceLimits,
    });
    this.backup = { controller, done };
    try {
      const res = await done; // settles only after the worker has exited, cleanup has run and the lock is released
      return { ...res, attemptId: ctx.attemptId, startedAt: ctx.startedAt, history };
    } finally {
      r.signal?.removeEventListener('abort', onOuterAbort);
      this.backup = null;
    }
  }

  /**
   * Phase 9B M1b: bring the backup history in line with backups/encrypted/ (history.reconcile) while holding the
   * shared backup lock, so it never runs while a backup is being published or recorded, nor during a restore.
   * Never throws; errors are logged as codes only. Nothing to do without history or without the encrypted folder.
   * Must not be called from inside exclusive() (the lock is not re-entrant: it would fail with BACKUP_IN_PROGRESS).
   */
  async reconcileHistory(): Promise<HistoryReconcileOutcome> {
    const h = this.o.history;
    if (!h) return { skipped: 'disabled' };
    if (this.closing) return { skipped: 'shutting-down' };
    if (!(await fs.lstat(this.layout.encryptedDir).catch(() => null))) return { skipped: 'no-folder' };
    let lock: BackupLock | null = null;
    try {
      await ensurePrivateDir(this.layout.workDir, this.o.privateDir ?? {});
      lock = await BackupLock.acquire(this.layout, { ...(this.o.privateDir ?? {}), retry: this.o.retry });
      const r = reconcile(h.getDb(), this.layout.encryptedDir);
      if (r.discovered || r.markedMissing) this.log(`[BACKUP-HISTORY] reconciled: ${r.discovered} backup file(s) added as unverified, ${r.markedMissing} entry(ies) marked missing`);
      if (r.folderUnavailable) this.log('[BACKUP-HISTORY] reconciliation skipped (the backup folder could not be read)');
      return r;
    } catch (e) {
      const code = isBackupError(e) ? e.code : historyErrorCode(e);
      this.log(`[BACKUP-HISTORY] reconciliation skipped (${code})`);
      return { error: code };
    } finally {
      lock?.release();
    }
  }

  /**
   * Run fn while holding the shared backup lock (used by the database restore). Fail closed: if this runtime is
   * shutting down, another restore runs here, or the lock cannot be acquired or verified, fn is NOT run and the
   * error is thrown (BACKUP_IN_PROGRESS, PERMISSIONS_UNVERIFIED, PATH_REJECTED, ...).
   */
  async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    if (this.closing) throw new BackupError('BACKUP_IN_PROGRESS', 'shutdown');
    if (this.restore) throw new BackupError('BACKUP_IN_PROGRESS', 'restore');
    let release: () => void = () => undefined;
    const tracked = new Promise<void>((r) => { release = r; });
    this.restore = tracked;
    let lock: BackupLock | null = null;
    try {
      try { await fs.mkdir(this.layout.backupsDir, { recursive: true }); } catch { throw new BackupError('WRITE_FAILED', 'backups-dir'); }
      await ensurePrivateDir(this.layout.workDir, this.o.privateDir ?? {});
      lock = await BackupLock.acquire(this.layout, { ...(this.o.privateDir ?? {}), retry: this.o.retry });
      return await fn();
    } finally {
      lock?.release();
      this.restore = null;
      release();
    }
  }

  /**
   * Stop accepting work, cancel a running backup and wait until it (cleanup and lock release included) and any running
   * restore have finished, but no longer than deadlineMs. 'deadline' means something was still running.
   */
  async shutdown(deadlineMs: number, timers: Pick<typeof globalThis, 'setTimeout' | 'clearTimeout'> = globalThis): Promise<ShutdownOutcome> {
    this.closing = true;
    const pending: Promise<unknown>[] = [];
    if (this.backup) {
      this.backup.controller.abort();
      pending.push(this.backup.done.catch(() => undefined));
    }
    if (this.restore) pending.push(this.restore.catch(() => undefined));
    if (pending.length === 0) return 'idle';
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<ShutdownOutcome>((r) => { timer = timers.setTimeout(() => r('deadline'), deadlineMs); });
    const outcome = await Promise.race([Promise.all(pending).then(() => 'completed' as const), deadline]);
    timers.clearTimeout(timer);
    return outcome;
  }
}

/** Server shutdown limits (approved): the HTTP part keeps its previous 5 s; the whole shutdown is bounded by 30 s. */
export const HTTP_CLOSE_GRACE_MS = 5_000;
export const SERVER_SHUTDOWN_DEADLINE_MS = 30_000;

export interface GracefulShutdownSteps {
  /** stop accepting connections and wait for open requests (may never resolve if a client keeps a connection) */
  closeHttp: () => Promise<void>;
  /** cancel backup work and wait for cleanup + lock release, bounded by the given time */
  stopBackups: (deadlineMs: number) => Promise<ShutdownOutcome>;
  closeDatabase: () => void;
  exit: (code: number) => void;
  log?: (line: string) => void;
  httpGraceMs?: number;
  deadlineMs?: number;
  timers?: Pick<typeof globalThis, 'setTimeout' | 'clearTimeout'>;
}

/**
 * Order: stop HTTP (wait up to httpGraceMs, as before) and, in parallel, cancel backups and wait for their cleanup
 * and lock release; then close the database (checkpoint) and exit. A force exit after deadlineMs always bounds the
 * whole sequence; if it fires while a snapshot is still running, the operating system releases the lock with the
 * process and the leftovers in .work are removed by the next startup sweep (nothing partial is ever published).
 */
export async function gracefulShutdown(s: GracefulShutdownSteps): Promise<void> {
  const timers = s.timers ?? globalThis;
  const log = s.log ?? (() => undefined);
  const deadlineMs = s.deadlineMs ?? SERVER_SHUTDOWN_DEADLINE_MS;
  const httpGraceMs = s.httpGraceMs ?? HTTP_CLOSE_GRACE_MS;
  let finished = false;
  const finish = (forced: boolean) => {
    if (finished) return;
    finished = true;
    if (forced) log('[SHUTDOWN] deadline reached; forcing exit (backup leftovers are cleaned up at the next start)');
    try { s.closeDatabase(); } catch { log('[SHUTDOWN] database close failed'); }
    s.exit(0);
  };
  const force = timers.setTimeout(() => finish(true), deadlineMs);
  (force as { unref?: () => void })?.unref?.();
  const httpDone = Promise.race([
    s.closeHttp().catch(() => undefined),
    new Promise<void>((r) => { const t = timers.setTimeout(r, httpGraceMs); (t as { unref?: () => void })?.unref?.(); }),
  ]);
  const backupsDone = s.stopBackups(deadlineMs).then((o) => { if (o !== 'idle') log(`[SHUTDOWN] backup work ${o === 'completed' ? 'stopped and cleaned up' : 'still running at the deadline'}`); }, () => undefined);
  await Promise.all([httpDone, backupsDone]);
  if (finished) return;
  timers.clearTimeout(force);
  finish(false);
}
