/**
 * Phase 9B M-3A: header-only authentication of a .btbackup file (server/backup/headerCheck.ts).
 * Temporary folders only; the lowest accepted scrypt work factor keeps the tests fast.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decodeBackup, encodeBackup, MIN_CHUNK_SIZE, PREAMBLE_BYTES } from '../../server/backup/format';
import { authenticateBackupHeader } from '../../server/backup/headerCheck';

const FAST = { N: 2 ** 15, r: 8, p: 1 };
const SECRET = 'Header-Secret 2026';
const OTHER = 'Another-Secret 77';
const isWin = process.platform === 'win32';

let dir: string;
let file: Buffer;
const put = (name: string, data: Buffer) => { const p = path.join(dir, name); fs.writeFileSync(p, data); return p; };

beforeAll(async () => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hdr-check-')));
  // a payload larger than the header, so a header-only read is distinguishable from a full read
  file = await encodeBackup(Buffer.alloc(4 * MIN_CHUNK_SIZE, 9), { secret: SECRET, kdf: FAST, chunkSize: MIN_CHUNK_SIZE, appVersion: '1.0.0', schemaVersion: 12, kind: 'manual' });
});
afterAll(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('authenticateBackupHeader', () => {
  it('the right password: AUTHENTICATED with the header facts (backup id, kind, creation time)', async () => {
    const r = await authenticateBackupHeader(put('ok.btbackup', file), SECRET);
    const full = await decodeBackup(file, SECRET);
    expect(r).toMatchObject({ status: 'AUTHENTICATED', backupId: full.info.backupId, kind: 'manual', createdAt: full.info.createdAt });
  });

  it('another password: UNREADABLE_WITH_PASSWORD (neutral), never a "wrong password" result', async () => {
    const r = await authenticateBackupHeader(put('other.btbackup', file), OTHER);
    expect(r).toEqual({ status: 'UNREADABLE_WITH_PASSWORD' });
    expect(JSON.stringify(r)).not.toMatch(/wrong/i);
  });

  it('a changed header byte with the right password: also UNREADABLE_WITH_PASSWORD (cannot be told apart)', async () => {
    const bad = Buffer.from(file);
    bad[PREAMBLE_BYTES + 5] ^= 0x01;
    const r = await authenticateBackupHeader(put('tampered.btbackup', bad), SECRET);
    expect(['UNREADABLE_WITH_PASSWORD', 'DAMAGED']).toContain(r.status);
    expect(r.status).not.toBe('AUTHENTICATED');
  });

  it('reads only the header: damaged or missing data records do not matter', async () => {
    const r = await authenticateBackupHeader(put('cut.btbackup', file.subarray(0, file.length - 3 * MIN_CHUNK_SIZE)), SECRET);
    expect(r.status).toBe('AUTHENTICATED');
  });

  it('not a backup, empty, truncated header, unsupported version', async () => {
    expect(await authenticateBackupHeader(put('plain.btbackup', Buffer.from('SQLite format 3\0' + 'x'.repeat(200), 'latin1')), SECRET)).toEqual({ status: 'NOT_A_BACKUP' });
    expect(await authenticateBackupHeader(put('empty.btbackup', Buffer.alloc(0)), SECRET)).toEqual({ status: 'NOT_A_BACKUP' });
    expect(await authenticateBackupHeader(put('short.btbackup', file.subarray(0, PREAMBLE_BYTES + 10)), SECRET)).toEqual({ status: 'DAMAGED' });
    const v2 = Buffer.from(file);
    v2.writeUInt16BE(2, 8);
    expect(await authenticateBackupHeader(put('v2.btbackup', v2), SECRET)).toEqual({ status: 'UNSUPPORTED_VERSION' });
  });

  it('missing file, folder and link are refused without following anything', async () => {
    expect(await authenticateBackupHeader(path.join(dir, 'nope.btbackup'), SECRET)).toEqual({ status: 'MISSING' });
    fs.mkdirSync(path.join(dir, 'folder.btbackup'));
    expect(await authenticateBackupHeader(path.join(dir, 'folder.btbackup'), SECRET)).toEqual({ status: 'NOT_A_FILE' });
  });

  it.skipIf(isWin)('a symbolic link to a valid backup is NOT_A_FILE (never followed)', async () => {
    const target = put('target.btbackup', file);
    fs.symlinkSync(target, path.join(dir, 'link.btbackup'));
    expect(await authenticateBackupHeader(path.join(dir, 'link.btbackup'), SECRET)).toEqual({ status: 'NOT_A_FILE' });
  });

  it('invalid arguments are TypeErrors; results never contain the password or a path', async () => {
    await expect(authenticateBackupHeader('relative.btbackup', SECRET)).rejects.toThrow(TypeError);
    await expect(authenticateBackupHeader(path.join(dir, 'ok.btbackup'), '')).rejects.toThrow(TypeError);
    const results = [
      await authenticateBackupHeader(put('ok2.btbackup', file), SECRET),
      await authenticateBackupHeader(put('ok3.btbackup', file), OTHER),
    ];
    const text = JSON.stringify(results);
    for (const s of [SECRET, OTHER, dir]) expect(text).not.toContain(s);
  });
});
