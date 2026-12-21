/**
 * Module 9 DATA-002: outcomes of whole-database restore requests, by request id.
 *
 * The window creates an unguessable id (UUID v4, 122 random bits) for each restore request and sends it in the
 * X-Restore-Request-Id header. The server records that request's own outcome under that id, so a window whose request
 * ended without a definite answer (timeout, connection lost) can ask for exactly its own result; nothing is matched by
 * time, and concurrent requests never overwrite each other.
 *
 * States:
 *   RECEIVED                  accepted, not yet holding the backup lock (opening / decrypting the file)
 *   RUNNING                   holds the backup lock; the database swap is in progress
 *   SUCCEEDED                 the database was replaced AND every post-swap step (history reconciliation) completed
 *   RESTORED_HISTORY_PENDING  the database was replaced, but the backup history could not be reconciled now (it is
 *                             reconciled again at the next start); the restored data is in use
 *   REFUSED                   not started (a backup or another restore held the lock); the data was not changed
 *   FAILED                    did not complete; `dataState` says what is in use:
 *                               UNCHANGED   the live database was never replaced
 *                               ROLLED_BACK the previous database was put back from the verified safety copy
 *                               UNKNOWN     not established here (e.g. the program stops for startup recovery)
 *
 * Memory only, bounded: at most `max` records; when full, the oldest FINISHED record is dropped. If every record is
 * still active (RECEIVED/RUNNING), a new request is refused rather than dropping a live record. Records hold codes and
 * times only: no paths, file names, passwords or messages.
 */
export type RestoreState = 'RECEIVED' | 'RUNNING' | 'SUCCEEDED' | 'RESTORED_HISTORY_PENDING' | 'REFUSED' | 'FAILED';
export type RestoreDataState = 'RESTORED' | 'UNCHANGED' | 'ROLLED_BACK' | 'UNKNOWN';

export interface RestoreRecord {
  state: RestoreState;
  receivedAt: string;
  finishedAt: string | null;
  code: string | null;
  dataState: RestoreDataState | null;
}

export const RESTORE_REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const MAX_RESTORE_RECORDS = 20;

const ACTIVE = new Set<RestoreState>(['RECEIVED', 'RUNNING']);
const now = () => new Date().toISOString();

/** codes of a restore that failed after it started, by what that failure means for the live data (restoreSwap) */
const ROLLED_BACK_CODES = new Set(['RESTORE_ROLLED_BACK', 'RESTORE_OPEN_FAILED']);
const UNCHANGED_CODES = new Set(['RESTORE_DAMAGED', 'RESTORE_UNSUPPORTED_FILE', 'RESTORE_DISK_SPACE', 'RESTORE_RECOVERY_REQUIRED']);

/** What a non-fatal restore failure code says about the live data; anything not established is UNKNOWN. */
export function dataStateForFailure(code: string, fatal: boolean): RestoreDataState {
  if (fatal) return 'UNKNOWN';
  if (ROLLED_BACK_CODES.has(code)) return 'ROLLED_BACK';
  if (UNCHANGED_CODES.has(code)) return 'UNCHANGED';
  return 'UNKNOWN';
}

export type BeginResult = { ok: true } | { ok: false; reason: 'INVALID_ID' | 'DUPLICATE_ID' | 'TOO_MANY' };

export class RestoreOutcomeRegistry {
  private readonly records = new Map<string, RestoreRecord>();

  constructor(private readonly max = MAX_RESTORE_RECORDS) {}

  /** Register a new request id (refuses malformed or reused ids; never drops an active record). */
  begin(id: unknown): BeginResult {
    if (typeof id !== 'string' || !RESTORE_REQUEST_ID.test(id)) return { ok: false, reason: 'INVALID_ID' };
    if (this.records.has(id)) return { ok: false, reason: 'DUPLICATE_ID' };
    if (this.records.size >= this.max) {
      let oldestFinished: string | null = null;
      for (const [k, r] of this.records) { if (!ACTIVE.has(r.state)) { oldestFinished = k; break; } } // Map keeps insertion order
      if (oldestFinished === null) return { ok: false, reason: 'TOO_MANY' };
      this.records.delete(oldestFinished);
    }
    this.records.set(id, { state: 'RECEIVED', receivedAt: now(), finishedAt: null, code: null, dataState: null });
    return { ok: true };
  }

  /** the request now holds the backup lock */
  running(id: string): void {
    const r = this.records.get(id);
    if (r && r.state === 'RECEIVED') r.state = 'RUNNING';
  }

  /** the definite outcome (only once; a finished record never changes again) */
  finish(id: string, state: Exclude<RestoreState, 'RECEIVED' | 'RUNNING'>, code: string | null, dataState: RestoreDataState): void {
    const r = this.records.get(id);
    if (!r || !ACTIVE.has(r.state)) return;
    Object.assign(r, { state, code, dataState, finishedAt: now() });
  }

  /**
   * Fallback when a request answered without an explicit finish: a request that never held the lock left the data
   * unchanged (409 = REFUSED, anything else = FAILED/UNCHANGED); one that was RUNNING is UNKNOWN unless it succeeded.
   */
  settleFromResponse(id: string, status: number, code: unknown): void {
    const r = this.records.get(id);
    if (!r || !ACTIVE.has(r.state)) return;
    const c = typeof code === 'string' && /^[A-Z_]{1,40}$/.test(code) ? code : null;
    if (r.state === 'RECEIVED') {
      if (status === 409) this.finish(id, 'REFUSED', c ?? 'CONFLICT', 'UNCHANGED');
      else if (status >= 400) this.finish(id, 'FAILED', c ?? 'RESTORE_FAILED', 'UNCHANGED');
      else this.finish(id, 'FAILED', 'NO_OUTCOME', 'UNKNOWN'); // a success never bypasses the explicit finish
      return;
    }
    this.finish(id, 'FAILED', c ?? 'RESTORE_FAILED', 'UNKNOWN');
  }

  get(id: string): RestoreRecord | null {
    const r = this.records.get(id);
    return r ? { ...r } : null;
  }

  /** newest first, without ids (for display) */
  recent(limit = 5): RestoreRecord[] {
    return [...this.records.values()].reverse().slice(0, limit).map((r) => ({ ...r }));
  }

  get size(): number { return this.records.size; }
}
