/**
 * Phase 9A.4 (A+C): the "restore pending" stamp in SQLite's application_id header field, and reading a database's
 * LOGICAL state safely.
 *
 * application_id is a signed 32-bit big-endian integer at header offset 68 (PRAGMA application_id returns it signed).
 * Stamp = top byte 0xB7 (reserved range 0xB7000000-0xB7FFFFFF, i.e. -1224736768 .. -1207959553 as signed values; no
 * registered value in SQLite's magic.txt starts with 0xB7) + a 24-bit tag = the first 3 bytes of SHA-256 over the 16
 * raw bytes of the restore id. The stamp only SIGNALS an unfinished restore; the full restore id, SHA-256 values,
 * integrity and the audit row decide identity.
 *
 * WAL rule (verified by experiment): a committed application_id change can live only in the -wal file, so the header
 * bytes on disk are authoritative ONLY when there is no non-empty -wal. Otherwise the logical value is read from a
 * private COPY of the main file + -wal in the OS temp folder (a read-only SQLite connection creates -shm next to the
 * file it opens, so originals are never opened). Source hashes are compared before and after copying.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

export const STAMP_MAGIC = 0xb7;
const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'latin1');

export const toUnsigned32 = (signed: number): number => signed >>> 0;
export const toSigned32 = (unsigned: number): number => unsigned | 0;
/** true when the (signed) application_id lies in the reserved stamp range */
export const isReservedAppId = (signed: number): boolean => ((signed >>> 24) & 0xff) === STAMP_MAGIC;

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const isRestoreId = (v: unknown): v is string => typeof v === 'string' && UUID_V4.test(v);

/** the signed application_id value that marks a database as "restore <restoreId> pending" */
export function stampFor(restoreId: string): number {
  if (!isRestoreId(restoreId)) throw new TypeError('invalid restore id');
  const raw = Buffer.from(restoreId.replace(/-/g, ''), 'hex');
  const h = crypto.createHash('sha256').update(raw).digest();
  return toSigned32(((STAMP_MAGIC << 24) | (h[0] << 16) | (h[1] << 8) | h[2]) >>> 0);
}

/** application_id from the first 100 bytes of a database image (null when it is not a SQLite file) */
export function appIdFromHeader(header: Buffer): number | null {
  if (header.length < 100 || !header.subarray(0, 16).equals(SQLITE_MAGIC)) return null;
  return header.readInt32BE(68);
}

/** header application_id of a file on disk; null when missing, too short or not SQLite. Not authoritative with a WAL. */
export function readHeaderAppId(file: string): number | null {
  let fd: number;
  try { fd = fs.openSync(file, 'r'); } catch { return null; }
  try {
    const b = Buffer.alloc(100);
    const n = fs.readSync(fd, b, 0, 100, 0);
    return n < 100 ? null : appIdFromHeader(b);
  } finally {
    fs.closeSync(fd);
  }
}

export interface FileFacts { size: number; sha256: string }

/** size and SHA-256 of a file, read in chunks */
export function hashFile(file: string): FileFacts {
  const fd = fs.openSync(file, 'r');
  try {
    const h = crypto.createHash('sha256');
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let size = 0;
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, size);
      if (n === 0) break;
      h.update(buf.subarray(0, n));
      size += n;
    }
    return { size, sha256: h.digest('hex') };
  } finally {
    fs.closeSync(fd);
  }
}

const sizeOf = (f: string): number => { try { return fs.statSync(f).size; } catch { return -1; } };
/** true when <dbFile>-wal exists with content */
export const hasNonEmptyWal = (dbFile: string): boolean => sizeOf(`${dbFile}-wal`) > 0;

export interface LogicalInspection<T> {
  /** false when the file (or file + WAL) cannot be opened as SQLite */
  readable: boolean;
  appId: number | null;
  integrityOk: boolean;
  extra: T | null;
}

/**
 * Read application_id, integrity_check and `extra` in ONE read transaction from a private copy of dbFile (+ its -wal
 * when present). The originals are never opened. Throws SOURCE_CHANGED when a source file changed while copying.
 */
export function inspectLogical<T = null>(dbFile: string, extra?: (ro: InstanceType<typeof Database>) => T): LogicalInspection<T> {
  const sources = [dbFile, `${dbFile}-wal`].filter((f) => fs.existsSync(f));
  const before = sources.map((f) => hashFile(f).sha256);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-inspect-'));
  try {
    const copy = path.join(dir, 'db.sqlite');
    fs.copyFileSync(dbFile, copy, fs.constants.COPYFILE_EXCL);
    if (sources.length > 1) fs.copyFileSync(`${dbFile}-wal`, `${copy}-wal`, fs.constants.COPYFILE_EXCL);
    const after = sources.map((f) => hashFile(f).sha256);
    if (before.join() !== after.join()) throw Object.assign(new Error('source changed while copying'), { code: 'SOURCE_CHANGED' });
    let ro: InstanceType<typeof Database>;
    try { ro = new Database(copy, { readonly: true, fileMustExist: true }); } catch { return { readable: false, appId: null, integrityOk: false, extra: null }; }
    try {
      ro.exec('BEGIN');
      const appId = ro.pragma('application_id', { simple: true }) as number;
      const ic = ro.pragma('integrity_check') as { integrity_check: string }[];
      const integrityOk = ic.length === 1 && ic[0].integrity_check === 'ok';
      const x = extra ? extra(ro) : null;
      ro.exec('COMMIT');
      return { readable: true, appId, integrityOk, extra: x };
    } catch {
      return { readable: false, appId: null, integrityOk: false, extra: null };
    } finally {
      try { ro.close(); } catch { /* ignore */ }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** the logical application_id: header bytes when there is no non-empty WAL, otherwise from a private copy */
export function logicalAppId(dbFile: string): number | null {
  if (!fs.existsSync(dbFile)) return null;
  if (!hasNonEmptyWal(dbFile)) return readHeaderAppId(dbFile);
  return inspectLogical(dbFile).appId;
}
