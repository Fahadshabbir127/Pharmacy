/**
 * Phase 9B M-3A: authenticate only the header of a .btbackup file with a password (approved decision 4: startup
 * recovery checks a recovered file's header with the current password; decision 2: the backup id is read only after
 * the header has been authenticated).
 *
 * Reads at most the preamble, the header and its MAC (never the data records); writes nothing. The file is opened
 * without following links (O_NOFOLLOW where the platform has it) and must be a regular file. The key derivation is
 * the normal scrypt step, run asynchronously in the thread pool and bounded by KDF_BOUNDS. Derived keys are wiped
 * before returning.
 *
 * A failed authentication is UNREADABLE_WITH_PASSWORD: the password may differ from the one the backup was made with,
 * or the header may be damaged. It never means "wrong password" (approved decision: never infer a wrong password from
 * a failed decryption). The result never contains the password, a path or key material.
 */
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { isBackupError } from './errors';
import { BackupReader, MAC_BYTES, PREAMBLE_BYTES, parsePreamble, type BackupHeaderInfo } from './format';

export type HeaderCheckResult =
  | { status: 'AUTHENTICATED'; backupId: string; kind: string; createdAt: string; info: BackupHeaderInfo }
  | { status: 'UNREADABLE_WITH_PASSWORD' }
  | { status: 'NOT_A_BACKUP' }
  | { status: 'UNSUPPORTED_VERSION' }
  | { status: 'DAMAGED' }
  | { status: 'MISSING' }
  | { status: 'NOT_A_FILE' };

async function readExactly(handle: FileHandle, length: number, position: number): Promise<Buffer | null> {
  const buf = Buffer.alloc(length);
  let n = 0;
  while (n < length) {
    const { bytesRead } = await handle.read(buf, n, length - n, position + n);
    if (bytesRead === 0) return null; // the file ends early
    n += bytesRead;
  }
  return buf;
}

/** Authenticate the header of `file` (an absolute path) with `secret`. Throws only for invalid arguments. */
export async function authenticateBackupHeader(file: string, secret: string): Promise<HeaderCheckResult> {
  if (typeof file !== 'string' || !path.isAbsolute(file)) throw new TypeError('header check: the file must be an absolute path');
  if (typeof secret !== 'string' || secret.length === 0) throw new TypeError('header check: a password is required');

  let st;
  try { st = await fs.lstat(file); } catch (e: any) { return { status: e?.code === 'ENOENT' ? 'MISSING' : 'NOT_A_FILE' }; }
  if (st.isSymbolicLink() || !st.isFile()) return { status: 'NOT_A_FILE' };

  let handle: FileHandle;
  try {
    handle = await fs.open(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch (e: any) {
    return { status: e?.code === 'ENOENT' ? 'MISSING' : 'NOT_A_FILE' };
  }
  let reader: BackupReader | null = null;
  try {
    // the opened file must be the regular file that was checked (not swapped between lstat and open)
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== st.dev || opened.ino !== st.ino) return { status: 'NOT_A_FILE' };

    const preamble = await readExactly(handle, PREAMBLE_BYTES, 0);
    if (!preamble) return { status: opened.size === 0 ? 'NOT_A_BACKUP' : 'DAMAGED' };
    let headerLength: number;
    try {
      headerLength = parsePreamble(preamble).headerLength;
    } catch (e) {
      if (isBackupError(e, 'NOT_A_BACKUP')) return { status: 'NOT_A_BACKUP' };
      if (isBackupError(e, 'UNSUPPORTED_VERSION')) return { status: 'UNSUPPORTED_VERSION' };
      return { status: 'DAMAGED' };
    }
    const rest = await readExactly(handle, headerLength + MAC_BYTES, PREAMBLE_BYTES);
    if (!rest) return { status: 'DAMAGED' };

    reader = new BackupReader(secret);
    try {
      await reader.push(Buffer.concat([preamble, rest]));
    } catch (e) {
      if (isBackupError(e, 'WRONG_SECRET_OR_HEADER_DAMAGED')) return { status: 'UNREADABLE_WITH_PASSWORD' };
      if (isBackupError(e, 'NOT_A_BACKUP')) return { status: 'NOT_A_BACKUP' };
      if (isBackupError(e, 'UNSUPPORTED_VERSION')) return { status: 'UNSUPPORTED_VERSION' };
      return { status: 'DAMAGED' }; // HEADER_INVALID, KDF_PARAMS_REJECTED, CORRUPT, ...
    }
    const info = reader.info;
    if (!info) return { status: 'DAMAGED' };
    return { status: 'AUTHENTICATED', backupId: info.backupId, kind: info.kind, createdAt: info.createdAt, info };
  } catch {
    return { status: 'DAMAGED' }; // read errors
  } finally {
    // declaring the (header-only) input complete fails the reader on purpose, which wipes its derived keys
    if (reader) { try { reader.end(); } catch { /* expected: TRUNCATED */ } }
    await handle.close().catch(() => undefined);
  }
}
