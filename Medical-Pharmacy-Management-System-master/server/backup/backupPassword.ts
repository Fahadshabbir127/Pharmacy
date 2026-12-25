/**
 * Module 9 Group A: the backup password used to encrypt the backups (.btbackup) made on this computer.
 *
 * Storage is delegated to a vault:
 *   - desktop app: the Electron main process keeps the password encrypted with safeStorage (DPAPI on Windows) in
 *     <data root>/backup-password.enc. The plaintext only crosses the in-memory parentPort channel between the main
 *     process and this server process; it is never put in the environment, a plain file or a log.
 *   - without the desktop app (development, tests): memory only, never written; lost when the server stops.
 *
 * Rules:
 *   - the password is never returned by any API and never logged; errors carry fixed texts only;
 *   - setting it requires an explicit acknowledgement that it cannot be recovered (a backup cannot be restored on a new
 *     computer without it);
 *   - changing an existing password requires the current one, so it is never changed silently. Backups made before a
 *     change keep needing the password they were made with;
 *   - when the stored copy exists but cannot be decrypted (for example another Windows account), the state is
 *     UNREADABLE: no backup can run until an administrator sets a password again (with the same acknowledgement);
 *   - DATA-001: when the save of a new password cannot be confirmed (the main process did not answer in time), it is
 *     NOT known whether the old or the new password is stored. The state becomes UNCERTAIN: no backup runs (so no backup
 *     is made with a password the stored setting may not match) until either the late answer arrives (the state then
 *     follows it exactly: SET with the new password if it was saved, SET with the previous one if not) or an
 *     administrator sets the password again. `changedAt` (when the stored password was last written) is shown so the
 *     administrator can see which save is in effect.
 */
import crypto from 'node:crypto';

export type BackupPasswordState = 'NOT_SET' | 'SET' | 'UNREADABLE' | 'UNCERTAIN';

export interface BackupPasswordStatus {
  state: BackupPasswordState;
  /** false: kept in memory only (development / tests): it is lost when the server stops */
  persistent: boolean;
  /** false: the encrypted storage (DPAPI) is not available, so a password cannot be saved on this computer */
  storageAvailable: boolean;
  /** when the stored password was last written (ISO time), if known */
  changedAt: string | null;
}

/** called by a vault when the answer to a save that already timed out arrives after all */
export type LateStoreResult = (r: { ok: true; changedAt: string | null } | { ok: false }) => void;

export interface BackupPasswordVault {
  readonly persistent: boolean;
  /** the state when the server starts (the secret only when state is SET) */
  initial(): { state: 'NOT_SET' | 'SET' | 'UNREADABLE'; secret?: string; storageAvailable: boolean; changedAt?: string | null };
  /**
   * Store the secret durably and resolve with the time it was written. Throws BackupPasswordError:
   * STORAGE_UNAVAILABLE / STORAGE_FAILED (definitely not stored) or STORAGE_UNCONFIRMED (no answer in time: maybe
   * stored); for STORAGE_UNCONFIRMED, `onLate` receives the real answer if it still arrives.
   * `seq` (M-1) numbers the saves of this server process in increasing order; the desktop app writes them in that
   * order and refuses an older one after a newer one.
   */
  store(secret: string, onLate?: LateStoreResult, seq?: number): Promise<{ changedAt: string | null }>;
}

export type BackupPasswordErrorCode =
  | 'PASSWORD_WEAK'
  | 'PASSWORD_MISMATCH'
  | 'CURRENT_PASSWORD_REQUIRED'
  | 'CURRENT_PASSWORD_WRONG'
  | 'ACKNOWLEDGEMENT_REQUIRED'
  | 'STORAGE_UNAVAILABLE'
  | 'STORAGE_FAILED'
  | 'STORAGE_UNCONFIRMED'
  | 'BUSY';

const MESSAGES: Record<BackupPasswordErrorCode, string> = {
  PASSWORD_WEAK: 'The backup password must be 10 to 128 characters long and contain letters and digits or symbols.',
  PASSWORD_MISMATCH: 'The new password and its confirmation do not match.',
  CURRENT_PASSWORD_REQUIRED: 'Enter the current backup password to change it.',
  CURRENT_PASSWORD_WRONG: 'The current backup password is not correct. The password was not changed.',
  ACKNOWLEDGEMENT_REQUIRED: 'Confirm that you have written the password down: it cannot be recovered.',
  STORAGE_UNAVAILABLE: 'This computer cannot store the backup password securely (Windows data protection is not available for this account). The password was not saved.',
  STORAGE_FAILED: 'The backup password could not be saved. The previous setting is unchanged.',
  STORAGE_UNCONFIRMED: 'It could not be confirmed whether the new backup password was saved. Backups are paused until this is settled: wait a moment and reload, or set the backup password again.',
  BUSY: 'The backup password is being saved. Try again in a moment.',
};

export const BACKUP_PASSWORD_STATUS: Record<BackupPasswordErrorCode, number> = {
  PASSWORD_WEAK: 400, PASSWORD_MISMATCH: 400, CURRENT_PASSWORD_REQUIRED: 400, CURRENT_PASSWORD_WRONG: 403,
  ACKNOWLEDGEMENT_REQUIRED: 400, STORAGE_UNAVAILABLE: 503, STORAGE_FAILED: 500, STORAGE_UNCONFIRMED: 503, BUSY: 409,
};

export class BackupPasswordError extends Error {
  constructor(readonly code: BackupPasswordErrorCode) {
    super(MESSAGES[code]);
    this.name = 'BackupPasswordError';
  }
}

export const MIN_BACKUP_PASSWORD_LENGTH = 10;
export const MAX_BACKUP_PASSWORD_LENGTH = 128;

/** true when the password meets the rule (length 10..128, at least one letter and one digit or symbol) */
export function isAcceptableBackupPassword(p: unknown): p is string {
  if (typeof p !== 'string') return false;
  const len = [...p].length;
  if (len < MIN_BACKUP_PASSWORD_LENGTH || len > MAX_BACKUP_PASSWORD_LENGTH) return false;
  if (p.trim() !== p) return false; // leading/trailing spaces are almost always a typing mistake
  return /\p{L}/u.test(p) && /[^\p{L}\s]/u.test(p);
}

/** constant-time comparison of two strings (through their SHA-256 digests, so lengths do not leak) */
function sameSecret(a: string, b: string): boolean {
  const da = crypto.createHash('sha256').update(a, 'utf8').digest();
  const db = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(da, db);
}

export interface SetBackupPasswordInput {
  newPassword: unknown;
  confirmPassword: unknown;
  currentPassword?: unknown;
  acknowledged: unknown;
}

export class BackupPasswordManager {
  private state: BackupPasswordState;
  private secret: string | null;
  private changedAt: string | null;
  private readonly storageAvailable: boolean;
  private saving = false;
  /** increases with every save attempt: a late answer only counts for the attempt that is still the latest */
  private generation = 0;
  /** M-1: the generation of the save whose password is in effect (0: none from this process) */
  private committedGeneration = 0;

  /**
   * @param onLateSettled called once when a save that ended UNCERTAIN is settled by its late answer (STORED or FAILED),
   *   with the `context` given to that set() call (e.g. who started the save, for the audit log). Never receives the
   *   password. Not called for a superseded save (the generation guard ignores its answer), except ORDER_CONFLICT:
   *   an older save confirmed after a newer one was committed (M-1), which makes the state UNCERTAIN.
   */
  constructor(
    private readonly vault: BackupPasswordVault,
    private readonly log: (line: string) => void = () => undefined,
    private readonly onLateSettled: (outcome: 'STORED' | 'FAILED' | 'ORDER_CONFLICT', context: unknown) => void = () => undefined,
  ) {
    const i = vault.initial();
    this.storageAvailable = i.storageAvailable;
    this.changedAt = typeof i.changedAt === 'string' ? i.changedAt : null;
    if (i.state === 'SET' && typeof i.secret === 'string' && i.secret.length > 0) {
      this.state = 'SET';
      this.secret = i.secret;
    } else {
      this.state = i.state === 'UNREADABLE' ? 'UNREADABLE' : 'NOT_SET';
      this.secret = null;
    }
  }

  status(): BackupPasswordStatus {
    return { state: this.state, persistent: this.vault.persistent, storageAvailable: this.storageAvailable, changedAt: this.changedAt };
  }

  /** the password for a new backup, or null when none is set or the stored setting is uncertain (never via an API) */
  current(): string | null {
    return this.state === 'SET' ? this.secret : null;
  }

  /**
   * Set (first time / after UNREADABLE / after UNCERTAIN) or change (needs the current password) the backup password.
   * After UNCERTAIN no current password can be required: it is not known which password is stored.
   */
  async set(input: SetBackupPasswordInput, context?: unknown): Promise<{ changed: boolean }> {
    if (this.saving) throw new BackupPasswordError('BUSY');
    if (input.acknowledged !== true) throw new BackupPasswordError('ACKNOWLEDGEMENT_REQUIRED');
    if (!isAcceptableBackupPassword(input.newPassword)) throw new BackupPasswordError('PASSWORD_WEAK');
    if (input.confirmPassword !== input.newPassword) throw new BackupPasswordError('PASSWORD_MISMATCH');
    const changing = this.state === 'SET';
    if (changing) {
      if (typeof input.currentPassword !== 'string' || input.currentPassword.length === 0) throw new BackupPasswordError('CURRENT_PASSWORD_REQUIRED');
      if (!sameSecret(input.currentPassword, this.secret!)) throw new BackupPasswordError('CURRENT_PASSWORD_WRONG');
    }
    if (this.vault.persistent && !this.storageAvailable) throw new BackupPasswordError('STORAGE_UNAVAILABLE');
    const newSecret = input.newPassword;
    const before = { state: this.state, secret: this.secret, changedAt: this.changedAt };
    const generation = ++this.generation;
    this.saving = true;
    try {
      let saved: { changedAt: string | null } | undefined;
      try {
        saved = await this.vault.store(newSecret, (late) => this.settleLate(generation, newSecret, before, late, context), generation);
      } catch (e) {
        const err = e instanceof BackupPasswordError ? e : new BackupPasswordError('STORAGE_FAILED');
        if (err.code === 'STORAGE_UNCONFIRMED') {
          // maybe stored, maybe not: never keep using either password silently
          this.state = 'UNCERTAIN';
          this.secret = null;
        }
        throw err;
      }
      this.secret = newSecret;
      this.state = 'SET';
      this.changedAt = saved?.changedAt ?? new Date().toISOString();
      this.committedGeneration = generation;
      return { changed: changing };
    } finally {
      this.saving = false;
    }
  }

  /** the answer to a save that timed out: follow it exactly, unless a newer save has been started since */
  private settleLate(generation: number, newSecret: string, before: { state: BackupPasswordState; secret: string | null; changedAt: string | null }, late: Parameters<LateStoreResult>[0], context: unknown): void {
    if (late.ok && generation < this.committedGeneration) {
      // M-1 defence: an older save says it was stored after a newer one took effect. The desktop app writes saves in
      // order, so this should not happen; if it does, the file may hold the older password: trust neither
      this.state = 'UNCERTAIN';
      this.secret = null;
      this.log('[BACKUP-PASSWORD] an older backup password save was confirmed after a newer one; backups are paused until the backup password is set again');
      try { this.onLateSettled('ORDER_CONFLICT', context); } catch { /* reporting must never change the state */ }
      return;
    }
    if (generation !== this.generation || this.state !== 'UNCERTAIN') return;
    if (late.ok) this.committedGeneration = generation;
    this.settleLateState(newSecret, before, late);
    try { this.onLateSettled(late.ok ? 'STORED' : 'FAILED', context); } catch { /* reporting must never change the state */ }
  }

  private settleLateState(newSecret: string, before: { state: BackupPasswordState; secret: string | null; changedAt: string | null }, late: Parameters<LateStoreResult>[0]): void {
    if (late.ok) {
      this.state = 'SET';
      this.secret = newSecret;
      this.changedAt = late.changedAt ?? new Date().toISOString();
      this.log('[BACKUP-PASSWORD] the delayed save was confirmed; the new backup password is in effect');
    } else {
      // nothing new was stored: the setting from before this save is in effect again (if that itself was UNCERTAIN,
      // it stays UNCERTAIN: still nobody knows which password is stored)
      this.state = before.state;
      this.secret = before.secret;
      this.changedAt = before.changedAt;
      this.log('[BACKUP-PASSWORD] the delayed save failed; the previous backup password setting is in effect');
    }
  }
}

/** Vault without the desktop app: memory only, never written anywhere. */
export function memoryBackupPasswordVault(): BackupPasswordVault {
  return {
    persistent: false,
    initial: () => ({ state: 'NOT_SET', storageAvailable: true, changedAt: null }),
    store: async () => ({ changedAt: new Date().toISOString() }),
  };
}

/** what the Electron main process sends in the startup message (see electron/backupPassword.ts) */
export interface StartupBackupPassword {
  state: 'NOT_SET' | 'SET' | 'UNREADABLE';
  secret?: string;
  storageAvailable: boolean;
  changedAt?: string | null;
}

interface MessagePort {
  postMessage(m: unknown): void;
  on(event: 'message', fn: (e: any) => void): void;
}

export const BACKUP_PASSWORD_STORE_TIMEOUT_MS = 20_000;
/** how long an answer to a timed-out save is still accepted (afterwards the state stays UNCERTAIN until set again) */
export const BACKUP_PASSWORD_LATE_ANSWER_MS = 10 * 60_000;

const isoOrNull = (v: unknown): string | null => (typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/.test(v) ? v : null);

/**
 * Vault of the desktop app: the main process encrypts and stores the password. Request/response over the
 * utilityProcess parentPort: { type: 'backup-password:store', id, secret, seq } -> { type: 'backup-password:stored', id,
 * ok, code?, changedAt? }. A missing or malformed startup field means "not set, storage unavailable" (fail closed).
 * No answer within `timeoutMs` -> STORAGE_UNCONFIRMED; an answer that still arrives within `lateMs` is passed to the
 * caller's `onLate`.
 */
export function parentPortBackupPasswordVault(port: MessagePort, startup: unknown, timeoutMs = BACKUP_PASSWORD_STORE_TIMEOUT_MS, lateMs = BACKUP_PASSWORD_LATE_ANSWER_MS): BackupPasswordVault {
  const s = startup as Partial<StartupBackupPassword> | null | undefined;
  const storageAvailable = s?.storageAvailable === true;
  const state: 'NOT_SET' | 'SET' | 'UNREADABLE' = s?.state === 'SET' && typeof s.secret === 'string' && s.secret.length > 0 ? 'SET' : s?.state === 'UNREADABLE' ? 'UNREADABLE' : 'NOT_SET';
  const initialSecret = state === 'SET' ? s!.secret : undefined;
  const initialChangedAt = state === 'NOT_SET' ? null : isoOrNull(s?.changedAt);
  type Waiting = { resolve: (r: { changedAt: string | null }) => void; reject: (e: unknown) => void; timer: ReturnType<typeof setTimeout> };
  const waiting = new Map<string, Waiting>();
  const late = new Map<string, { onLate?: LateStoreResult; timer: ReturnType<typeof setTimeout> }>();
  port.on('message', (e: any) => {
    const m = e?.data ?? e;
    if (!m || m.type !== 'backup-password:stored' || typeof m.id !== 'string') return;
    const w = waiting.get(m.id);
    if (w) {
      waiting.delete(m.id);
      clearTimeout(w.timer);
      if (m.ok === true) w.resolve({ changedAt: isoOrNull(m.changedAt) });
      else w.reject(new BackupPasswordError(m.code === 'STORAGE_UNAVAILABLE' ? 'STORAGE_UNAVAILABLE' : 'STORAGE_FAILED'));
      return;
    }
    const l = late.get(m.id);
    if (l) {
      late.delete(m.id);
      clearTimeout(l.timer);
      l.onLate?.(m.ok === true ? { ok: true, changedAt: isoOrNull(m.changedAt) } : { ok: false });
    }
  });
  return {
    persistent: true,
    initial: () => ({ state, secret: initialSecret, storageAvailable, changedAt: initialChangedAt }),
    store: (secret: string, onLate?: LateStoreResult, seq?: number) => new Promise<{ changedAt: string | null }>((resolve, reject) => {
      const id = crypto.randomUUID();
      const timer = setTimeout(() => {
        waiting.delete(id);
        // keep listening for a late answer for a while, so the real outcome can still settle the state
        const lt = setTimeout(() => late.delete(id), lateMs);
        (lt as { unref?: () => void }).unref?.();
        late.set(id, { onLate, timer: lt });
        reject(new BackupPasswordError('STORAGE_UNCONFIRMED'));
      }, timeoutMs);
      waiting.set(id, { resolve, reject, timer });
      try {
        port.postMessage({ type: 'backup-password:store', id, secret, seq });
      } catch {
        // the message was never sent: definitely not stored
        waiting.delete(id);
        clearTimeout(timer);
        reject(new BackupPasswordError('STORAGE_FAILED'));
      }
    }),
  };
}
