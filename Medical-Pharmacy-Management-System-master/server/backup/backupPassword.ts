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
 *     UNREADABLE: no backup can run until an administrator sets a password again (with the same acknowledgement).
 */
import crypto from 'node:crypto';

export type BackupPasswordState = 'NOT_SET' | 'SET' | 'UNREADABLE';

export interface BackupPasswordStatus {
  state: BackupPasswordState;
  /** false: kept in memory only (development / tests): it is lost when the server stops */
  persistent: boolean;
  /** false: the encrypted storage (DPAPI) is not available, so a password cannot be saved on this computer */
  storageAvailable: boolean;
}

export interface BackupPasswordVault {
  readonly persistent: boolean;
  /** the state when the server starts (the secret only when state is SET) */
  initial(): { state: BackupPasswordState; secret?: string; storageAvailable: boolean };
  /** store the secret durably; throws BackupPasswordError('STORAGE_UNAVAILABLE' | 'STORAGE_FAILED') */
  store(secret: string): Promise<void>;
}

export type BackupPasswordErrorCode =
  | 'PASSWORD_WEAK'
  | 'PASSWORD_MISMATCH'
  | 'CURRENT_PASSWORD_REQUIRED'
  | 'CURRENT_PASSWORD_WRONG'
  | 'ACKNOWLEDGEMENT_REQUIRED'
  | 'STORAGE_UNAVAILABLE'
  | 'STORAGE_FAILED'
  | 'BUSY';

const MESSAGES: Record<BackupPasswordErrorCode, string> = {
  PASSWORD_WEAK: 'The backup password must be 10 to 128 characters long and contain letters and digits or symbols.',
  PASSWORD_MISMATCH: 'The new password and its confirmation do not match.',
  CURRENT_PASSWORD_REQUIRED: 'Enter the current backup password to change it.',
  CURRENT_PASSWORD_WRONG: 'The current backup password is not correct. The password was not changed.',
  ACKNOWLEDGEMENT_REQUIRED: 'Confirm that you have written the password down: it cannot be recovered.',
  STORAGE_UNAVAILABLE: 'This computer cannot store the backup password securely (Windows data protection is not available for this account). The password was not saved.',
  STORAGE_FAILED: 'The backup password could not be saved. The previous setting is unchanged.',
  BUSY: 'The backup password is being saved. Try again in a moment.',
};

export const BACKUP_PASSWORD_STATUS: Record<BackupPasswordErrorCode, number> = {
  PASSWORD_WEAK: 400, PASSWORD_MISMATCH: 400, CURRENT_PASSWORD_REQUIRED: 400, CURRENT_PASSWORD_WRONG: 403,
  ACKNOWLEDGEMENT_REQUIRED: 400, STORAGE_UNAVAILABLE: 503, STORAGE_FAILED: 500, BUSY: 409,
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
  private readonly storageAvailable: boolean;
  private saving = false;

  constructor(private readonly vault: BackupPasswordVault) {
    const i = vault.initial();
    this.storageAvailable = i.storageAvailable;
    if (i.state === 'SET' && typeof i.secret === 'string' && i.secret.length > 0) {
      this.state = 'SET';
      this.secret = i.secret;
    } else {
      this.state = i.state === 'UNREADABLE' ? 'UNREADABLE' : 'NOT_SET';
      this.secret = null;
    }
  }

  status(): BackupPasswordStatus {
    return { state: this.state, persistent: this.vault.persistent, storageAvailable: this.storageAvailable };
  }

  /** the password for a new backup, or null when none is set (never exposed through an API) */
  current(): string | null {
    return this.state === 'SET' ? this.secret : null;
  }

  /** Set (first time / after UNREADABLE) or change (needs the current password) the backup password. */
  async set(input: SetBackupPasswordInput): Promise<{ changed: boolean }> {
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
    this.saving = true;
    try {
      try {
        await this.vault.store(input.newPassword);
      } catch (e) {
        throw e instanceof BackupPasswordError ? e : new BackupPasswordError('STORAGE_FAILED');
      }
      this.secret = input.newPassword;
      this.state = 'SET';
      return { changed: changing };
    } finally {
      this.saving = false;
    }
  }
}

/** Vault without the desktop app: memory only, never written anywhere. */
export function memoryBackupPasswordVault(): BackupPasswordVault {
  return {
    persistent: false,
    initial: () => ({ state: 'NOT_SET', storageAvailable: true }),
    store: async () => undefined,
  };
}

/** what the Electron main process sends in the startup message (see electron/backupPassword.ts) */
export interface StartupBackupPassword {
  state: 'NOT_SET' | 'SET' | 'UNREADABLE';
  secret?: string;
  storageAvailable: boolean;
}

interface MessagePort {
  postMessage(m: unknown): void;
  on(event: 'message', fn: (e: any) => void): void;
}

export const BACKUP_PASSWORD_STORE_TIMEOUT_MS = 20_000;

/**
 * Vault of the desktop app: the main process encrypts and stores the password. Request/response over the
 * utilityProcess parentPort: { type: 'backup-password:store', id, secret } -> { type: 'backup-password:stored', id,
 * ok, code? }. A missing or malformed startup field means "not set, storage unavailable" (fail closed).
 */
export function parentPortBackupPasswordVault(port: MessagePort, startup: unknown, timeoutMs = BACKUP_PASSWORD_STORE_TIMEOUT_MS): BackupPasswordVault {
  const s = startup as Partial<StartupBackupPassword> | null | undefined;
  const storageAvailable = s?.storageAvailable === true;
  const state: BackupPasswordState = s?.state === 'SET' && typeof s.secret === 'string' && s.secret.length > 0 ? 'SET' : s?.state === 'UNREADABLE' ? 'UNREADABLE' : 'NOT_SET';
  const initialSecret = state === 'SET' ? s!.secret : undefined;
  const waiting = new Map<string, { resolve: () => void; reject: (e: unknown) => void; timer: ReturnType<typeof setTimeout> }>();
  port.on('message', (e: any) => {
    const m = e?.data ?? e;
    if (!m || m.type !== 'backup-password:stored' || typeof m.id !== 'string') return;
    const w = waiting.get(m.id);
    if (!w) return;
    waiting.delete(m.id);
    clearTimeout(w.timer);
    if (m.ok === true) w.resolve();
    else w.reject(new BackupPasswordError(m.code === 'STORAGE_UNAVAILABLE' ? 'STORAGE_UNAVAILABLE' : 'STORAGE_FAILED'));
  });
  return {
    persistent: true,
    initial: () => ({ state, secret: initialSecret, storageAvailable }),
    store: (secret: string) => new Promise<void>((resolve, reject) => {
      const id = crypto.randomUUID();
      const timer = setTimeout(() => { waiting.delete(id); reject(new BackupPasswordError('STORAGE_FAILED')); }, timeoutMs);
      waiting.set(id, { resolve, reject, timer });
      try {
        port.postMessage({ type: 'backup-password:store', id, secret });
      } catch {
        waiting.delete(id);
        clearTimeout(timer);
        reject(new BackupPasswordError('STORAGE_FAILED'));
      }
    }),
  };
}
