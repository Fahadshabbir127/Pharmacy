/**
 * Module 9 Group A: open an encrypted backup (.btbackup) for a restore.
 *
 * The whole file is authenticated and decrypted in memory (format.decodeBackup: every record is checked and the final
 * manifest must match the decrypted data), then the plaintext must be a SQLite database that is not marked as an
 * unfinished restore. Nothing is written here: the caller passes the database to restoreSwap.performRestore, which
 * writes it to its own temporary file, checks it again (integrity, application id), keeps a verified safety copy and
 * can roll back. Any failure leaves the current data untouched.
 *
 * Errors are RestoreOpenError with a fixed message and code; nothing derived from the password or file content.
 */
import { decodeBackup } from './format';
import { DETECT_BYTES, detectBackupBytes } from './detect';
import { isBackupError } from './errors';
import { MAX_DATABASE_BYTES } from './paths';
import { appIdFromHeader, isReservedAppId } from './restoreStamp';

/**
 * Largest backup file a restore reads (the file and the decrypted database are both held in memory, as in the
 * existing restore path). A pharmacy database is normally far smaller.
 */
export const RESTORE_MAX_FILE_BYTES = 1024 * 1024 * 1024;

export type RestoreOpenCode =
  | 'BACKUP_PASSWORD_REQUIRED'
  | 'RESTORE_NOT_A_BACKUP'
  | 'RESTORE_UNSUPPORTED_VERSION'
  | 'RESTORE_UNREADABLE_WITH_PASSWORD'
  | 'RESTORE_DAMAGED'
  | 'RESTORE_TOO_LARGE'
  | 'RESTORE_UNSUPPORTED_FILE';

const MESSAGES: Record<RestoreOpenCode, string> = {
  BACKUP_PASSWORD_REQUIRED: 'Enter the password this backup was made with.',
  RESTORE_NOT_A_BACKUP: 'This file is not a BrainPharmX encrypted backup (.btbackup). Your data is unchanged.',
  RESTORE_UNSUPPORTED_VERSION: 'This backup was made by a newer or unknown version of the program and cannot be read. Your data is unchanged.',
  // Phase 9B M-3A (decision 7): a failed header check is reported neutrally; it never claims the password is wrong
  RESTORE_UNREADABLE_WITH_PASSWORD: 'The backup could not be opened with this password: the password may be different from the one this backup was made with, or the beginning of the file is damaged. Your data is unchanged.',
  RESTORE_DAMAGED: 'The backup file is damaged or was changed after it was made. Your data is unchanged.',
  RESTORE_TOO_LARGE: 'This backup file is larger than the supported size for a restore. Your data is unchanged.',
  RESTORE_UNSUPPORTED_FILE: 'This backup cannot be restored by this program (it is marked as an unfinished restore). Your data is unchanged.',
};

export const RESTORE_OPEN_STATUS: Record<RestoreOpenCode, number> = {
  BACKUP_PASSWORD_REQUIRED: 400, RESTORE_NOT_A_BACKUP: 400, RESTORE_UNSUPPORTED_VERSION: 400, RESTORE_UNREADABLE_WITH_PASSWORD: 400,
  RESTORE_DAMAGED: 400, RESTORE_TOO_LARGE: 413, RESTORE_UNSUPPORTED_FILE: 400,
};

export class RestoreOpenError extends Error {
  constructor(readonly code: RestoreOpenCode) {
    super(MESSAGES[code]);
    this.name = 'RestoreOpenError';
  }
}

const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'latin1');
/** decrypt in pieces of this size (the reader checks each record as it arrives) */
const PIECE_BYTES = 4 * 1024 * 1024;

/** Authenticate, decrypt and check a .btbackup file held in memory. Returns the SQLite database bytes. */
export async function openBtbackupForRestore(file: Buffer, password: unknown): Promise<{ database: Buffer; kind: string; createdAt: string }> {
  if (typeof password !== 'string' || password.length === 0) throw new RestoreOpenError('BACKUP_PASSWORD_REQUIRED');
  if (file.length > RESTORE_MAX_FILE_BYTES) throw new RestoreOpenError('RESTORE_TOO_LARGE');
  const detected = detectBackupBytes(file.subarray(0, DETECT_BYTES));
  if (detected.kind !== 'btbackup') throw new RestoreOpenError('RESTORE_NOT_A_BACKUP');
  if (!detected.supported) throw new RestoreOpenError('RESTORE_UNSUPPORTED_VERSION');
  let decoded: Awaited<ReturnType<typeof decodeBackup>>;
  try {
    decoded = await decodeBackup(file, password, PIECE_BYTES, { maxPlaintextBytes: MAX_DATABASE_BYTES });
  } catch (e) {
    if (isBackupError(e)) {
      switch (e.code) {
        case 'WRONG_SECRET_OR_HEADER_DAMAGED': throw new RestoreOpenError('RESTORE_UNREADABLE_WITH_PASSWORD');
        case 'UNSUPPORTED_VERSION': throw new RestoreOpenError('RESTORE_UNSUPPORTED_VERSION');
        case 'NOT_A_BACKUP': throw new RestoreOpenError('RESTORE_NOT_A_BACKUP');
        case 'FILE_TOO_LARGE': throw new RestoreOpenError('RESTORE_TOO_LARGE');
        case 'EMPTY_SECRET': throw new RestoreOpenError('BACKUP_PASSWORD_REQUIRED');
        default: throw new RestoreOpenError('RESTORE_DAMAGED'); // CORRUPT, TRUNCATED, TRAILING_DATA, MANIFEST/RECORD/HEADER_INVALID, KDF_*
      }
    }
    throw new RestoreOpenError('RESTORE_DAMAGED');
  }
  const database = decoded.data;
  if (decoded.info.payload !== 'sqlite3' || database.length < 100 || !database.subarray(0, SQLITE_MAGIC.length).equals(SQLITE_MAGIC)) {
    throw new RestoreOpenError('RESTORE_DAMAGED');
  }
  const appId = appIdFromHeader(database.subarray(0, 100));
  if (appId === null) throw new RestoreOpenError('RESTORE_DAMAGED');
  if (isReservedAppId(appId)) throw new RestoreOpenError('RESTORE_UNSUPPORTED_FILE');
  return { database, kind: decoded.info.kind, createdAt: decoded.info.createdAt };
}
