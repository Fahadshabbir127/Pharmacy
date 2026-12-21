/**
 * Module 9 Group A: opening a .btbackup file for a restore (server/backup/btbackupRestore.ts).
 * In-memory files only; the lowest accepted scrypt work factor keeps the tests fast.
 */
import { describe, it, expect } from 'vitest';
import { encodeBackup, MIN_CHUNK_SIZE } from '../../server/backup/format';
import { openBtbackupForRestore, RestoreOpenError } from '../../server/backup/btbackupRestore';

const FAST = { N: 2 ** 15, r: 8, p: 1 };
const SECRET = 'Restore-Secret 2026';
const base = { secret: SECRET, kdf: FAST, chunkSize: MIN_CHUNK_SIZE, appVersion: '1.0.0', schemaVersion: 12, kind: 'manual' };

/** a buffer that looks like a SQLite file (header only; the restore swap opens and checks the real database) */
function fakeSqlite(appId = 0, size = 8192): Buffer {
  const b = Buffer.alloc(size, 7);
  Buffer.from('SQLite format 3\0', 'latin1').copy(b, 0);
  b.writeInt32BE(appId | 0, 68);
  return b;
}

async function code(p: Promise<unknown>): Promise<string> {
  try { await p; } catch (e) { if (e instanceof RestoreOpenError) return e.code; throw e; }
  return 'NO_ERROR';
}

describe('openBtbackupForRestore', () => {
  it('returns the decrypted database and header facts', async () => {
    const db = fakeSqlite(1234);
    const file = await encodeBackup(db, base);
    const r = await openBtbackupForRestore(file, SECRET);
    expect(r.database.equals(db)).toBe(true);
    expect(r.kind).toBe('manual');
    expect(r.createdAt).toMatch(/^\d{4}-\d\d-\d\dT/);
  });

  it('wrong or missing password', async () => {
    const file = await encodeBackup(fakeSqlite(), base);
    expect(await code(openBtbackupForRestore(file, 'Wrong-Secret 2026'))).toBe('RESTORE_UNREADABLE_WITH_PASSWORD');
    expect(await code(openBtbackupForRestore(file, ''))).toBe('BACKUP_PASSWORD_REQUIRED');
    expect(await code(openBtbackupForRestore(file, undefined))).toBe('BACKUP_PASSWORD_REQUIRED');
  });

  it('changed, truncated or extended files are refused as damaged', async () => {
    const file = await encodeBackup(fakeSqlite(), base);
    const flipped = Buffer.from(file); flipped[file.length - 40] ^= 0x01;
    expect(await code(openBtbackupForRestore(flipped, SECRET))).toBe('RESTORE_DAMAGED');
    const middle = Buffer.from(file); middle[Math.floor(file.length / 2)] ^= 0x80;
    expect(await code(openBtbackupForRestore(middle, SECRET))).toBe('RESTORE_DAMAGED');
    expect(await code(openBtbackupForRestore(file.subarray(0, file.length - 10), SECRET))).toBe('RESTORE_DAMAGED');
    expect(await code(openBtbackupForRestore(Buffer.concat([file, Buffer.from('extra')]), SECRET))).toBe('RESTORE_DAMAGED');
  });

  it('files that are not .btbackup are refused before any decryption', async () => {
    expect(await code(openBtbackupForRestore(fakeSqlite(), SECRET))).toBe('RESTORE_NOT_A_BACKUP');
    expect(await code(openBtbackupForRestore(Buffer.from('{"iv":"00","data":"AA=="}'), SECRET))).toBe('RESTORE_NOT_A_BACKUP');
    expect(await code(openBtbackupForRestore(Buffer.alloc(0), SECRET))).toBe('RESTORE_NOT_A_BACKUP');
  });

  it('an unsupported format version is refused', async () => {
    const file = await encodeBackup(fakeSqlite(), base);
    const future = Buffer.from(file); future.writeUInt16BE(99, 8);
    expect(await code(openBtbackupForRestore(future, SECRET))).toBe('RESTORE_UNSUPPORTED_VERSION');
  });

  it('decrypted content must be a SQLite database not marked as an unfinished restore', async () => {
    expect(await code(openBtbackupForRestore(await encodeBackup(Buffer.alloc(4096, 1), base), SECRET))).toBe('RESTORE_DAMAGED');
    expect(await code(openBtbackupForRestore(await encodeBackup(fakeSqlite(0xb7000001), base), SECRET))).toBe('RESTORE_UNSUPPORTED_FILE');
  });

  it('error messages contain neither the password nor file content', async () => {
    const file = await encodeBackup(fakeSqlite(), base);
    try { await openBtbackupForRestore(file, 'Wrong-Secret 2026'); } catch (e: any) {
      expect(e.message).not.toContain('Wrong-Secret');
      expect(e.message).not.toContain(SECRET);
      expect(e.message).toContain('Your data is unchanged');
    }
  });
});
