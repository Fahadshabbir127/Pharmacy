/**
 * Phase 9B M1b: records the outcome of an engine backup attempt in the backup history (history.ts).
 *
 * - Called by the runtime from the engine's hooks, i.e. while the backup lock is still held (decision D1). A history
 *   reconciliation also runs only under that lock, so it can never see a newly published file before its VERIFIED
 *   row exists, and the attempt id, start time, actor and cleanup count of the engine attempt are always kept.
 * - Never throws (decision D2). A history write that fails (invalid facts, e.g. after the clock moved backwards; a
 *   conflict; a database error) is logged as a fixed line with a code and a stage only, never a message, path, backup
 *   id or file name. A published backup is never reported as failed because of it; the next reconciliation adds the
 *   file back as UNVERIFIED (discoverable history).
 */
import type { DbAdapter } from '../db/adapter';
import type { CreateBackupResult } from './engine';
import { isBackupError } from './errors';
import { HistoryError, recordFailure, recordVerified } from './history';

/** what happened to the history row of an attempt */
export type HistoryOutcome = 'inserted' | 'upgraded' | 'unchanged' | 'not-recorded';

export interface AttemptContext {
  attemptId: string;
  startedAt: string;
  actorUserId?: number | null;
}

const SQLITE_CODE = /^SQLITE_[A-Z_]{1,40}$/;

/** a safe code for a history write error (no message text) */
export function historyErrorCode(e: unknown): string {
  if (e instanceof HistoryError) return e.code;
  if (e instanceof TypeError && e.message.startsWith('backup history: invalid')) return 'INVALID_FACTS';
  const code = (e as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && SQLITE_CODE.test(code)) return code;
  return 'UNEXPECTED';
}

/**
 * The history database, or a function that returns it. A function is called inside the recorder's own error handling
 * (M-1), so an error while getting the database is logged and reported like any other history write failure.
 */
export type HistoryDbSource = DbAdapter | (() => DbAdapter);
const resolveDb = (src: HistoryDbSource): DbAdapter => (typeof src === 'function' ? src() : src);

/** VERIFIED row for a published engine backup. */
export function recordPublished(src: HistoryDbSource, r: CreateBackupResult, appVersion: string, ctx: AttemptContext, log: (line: string) => void): HistoryOutcome {
  try {
    const db = resolveDb(src);
    return recordVerified(db, { ...r, appVersion }, { attemptId: ctx.attemptId, startedAt: ctx.startedAt, actorUserId: ctx.actorUserId ?? null });
  } catch (e) {
    log(`[BACKUP-HISTORY] the backup was created and verified, but its history entry was not saved (stage=record-verified code=${historyErrorCode(e)}); it is added back as unverified at the next reconciliation`);
    return 'not-recorded';
  }
}

/** FAILED / CANCELLED row for an attempt that failed after the engine took the lock. */
export function recordFailed(src: HistoryDbSource, kind: string, error: unknown, ctx: AttemptContext, log: (line: string) => void): HistoryOutcome {
  try {
    const db = resolveDb(src);
    return recordFailure(db, {
      attemptId: ctx.attemptId, kind, startedAt: ctx.startedAt, actorUserId: ctx.actorUserId ?? null,
      code: isBackupError(error) ? error.code : 'UNKNOWN', stage: isBackupError(error) ? error.stage : null,
    });
  } catch (e) {
    log(`[BACKUP-HISTORY] a failed backup attempt could not be recorded (stage=record-failure code=${historyErrorCode(e)})`);
    return 'not-recorded';
  }
}
