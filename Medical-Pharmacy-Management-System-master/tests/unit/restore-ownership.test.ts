/**
 * W1 (C1): ownership records for a restore's temporary files (server/backup/restoreOwnership.ts).
 * Format and strict validation, names with a random value, no replacement of an existing record, durable write
 * (folder sync on POSIX), and refusal of anything that is not exactly a valid record. Nothing here deletes a record.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildOwnershipRecord, displacedPartialName, DISPLACED_PARTIAL_NAME, newNonce, OWNERSHIP_MAX_BYTES, OWNERSHIP_RECORD_NAME, ownershipRecordName,
  parseOwnershipRecord, readOwnershipRecord, restoreTmpName, RESTORE_TMP_NAME, writeOwnershipRecord,
} from '../../server/backup/restoreOwnership';
import { checksumOf, REAL_IO, type RestoreIo } from '../../server/backup/restoreMarker';

const ID = '3f2b8c1e-9a4d-4c2b-8e1f-0a1b2c3d4e5f';
const OTHER = '11111111-2222-4333-8444-555555555555';
const SAFETY = 'pre-restore-2026-11-16T10-00-00-000Z.sqlite';
const NONCE = '0123456789abcdef0123456789abcdef';
const DISP = `recovery-displaced-${ID}-startup-002.sqlite`;
const AT = new Date('2026-12-29T10:00:00.000Z');

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-own-')); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const tmpRecord = () => buildOwnershipRecord({ kind: 'tmp', restoreId: ID, nonce: NONCE, names: [restoreTmpName(SAFETY, NONCE)], createdAt: AT });
const dispRecord = () => buildOwnershipRecord({
  kind: 'displaced', restoreId: ID, nonce: NONCE, createdAt: AT,
  names: ['', '-wal', '-shm'].map((s) => displacedPartialName(`${DISP}${s}`, NONCE)),
});

describe('names', () => {
  it('a fresh 128-bit random value each time', () => {
    const a = newNonce();
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(new Set(Array.from({ length: 50 }, newNonce)).size).toBe(50);
  });

  it('temporary names carry the random value; the patterns accept exactly those names', () => {
    const t = restoreTmpName(SAFETY, NONCE);
    expect(t).toBe(`${SAFETY}.${NONCE}.tmp`);
    expect(RESTORE_TMP_NAME.exec(t)?.slice(1)).toEqual([SAFETY, NONCE]);
    expect(RESTORE_TMP_NAME.test(`${SAFETY}.tmp`)).toBe(false); // the older name is NOT ours
    expect(RESTORE_TMP_NAME.test(`${SAFETY}.${NONCE.slice(1)}.tmp`)).toBe(false);
    const d = displacedPartialName(`${DISP}-wal`, NONCE);
    expect(d).toBe(`${DISP}-wal.${NONCE}.partial`);
    expect(DISPLACED_PARTIAL_NAME.exec(d)?.slice(1)).toEqual([`${DISP}-wal`, ID, 'startup', '002', NONCE]);
    expect(DISPLACED_PARTIAL_NAME.test(`${DISP}.partial`)).toBe(false);
    expect(() => restoreTmpName('pharmacy.sqlite', NONCE)).toThrow(TypeError);
    expect(() => restoreTmpName(SAFETY, 'XYZ')).toThrow(TypeError);
    expect(() => displacedPartialName(`${DISP}.partial`, NONCE)).toThrow(TypeError);
    expect(() => displacedPartialName('recovery-displaced-x.sqlite', NONCE)).toThrow(TypeError);
  });

  it('record names: one per restore for the temporary copy, one per attempt for displaced copies', () => {
    expect(ownershipRecordName(ID)).toBe(`.restore-own-${ID}.json`);
    expect(ownershipRecordName(ID, 2)).toBe(`.restore-own-${ID}-p002.json`);
    expect(OWNERSHIP_RECORD_NAME.test(ownershipRecordName(ID, 999))).toBe(true);
    for (const bad of [0, 1000, 1.5, -1]) expect(() => ownershipRecordName(ID, bad)).toThrow(TypeError);
    expect(() => ownershipRecordName('not-a-uuid')).toThrow(TypeError);
  });
});

describe('build and parse (strict)', () => {
  it('builds valid records of both kinds; they parse only under their own file name', () => {
    const t = tmpRecord();
    expect(t).toMatchObject({ v: 1, kind: 'tmp', restoreId: ID, nonce: NONCE, createdAt: AT.toISOString() });
    expect(parseOwnershipRecord(JSON.stringify(t), ownershipRecordName(ID))).toEqual(t);
    expect(parseOwnershipRecord(JSON.stringify(t), ownershipRecordName(ID, 2))).toBeNull();
    expect(parseOwnershipRecord(JSON.stringify(t), ownershipRecordName(OTHER))).toBeNull();
    const d = dispRecord();
    expect(d.names).toHaveLength(3);
    expect(parseOwnershipRecord(JSON.stringify(d), ownershipRecordName(ID, 2))).toEqual(d);
    expect(parseOwnershipRecord(JSON.stringify(d), ownershipRecordName(ID, 3))).toBeNull(); // attempt must match the names
    expect(parseOwnershipRecord(JSON.stringify(d), ownershipRecordName(ID))).toBeNull();
  });

  it('refuses invalid input when building (nothing is written)', () => {
    const base = { kind: 'tmp' as const, restoreId: ID, nonce: NONCE, names: [restoreTmpName(SAFETY, NONCE)] };
    expect(() => buildOwnershipRecord({ ...base, nonce: 'abc' })).toThrow(TypeError);
    expect(() => buildOwnershipRecord({ ...base, restoreId: 'x' })).toThrow(TypeError);
    expect(() => buildOwnershipRecord({ ...base, names: [] })).toThrow(TypeError);
    expect(() => buildOwnershipRecord({ ...base, names: [`${SAFETY}.tmp`] })).toThrow(TypeError);
    expect(() => buildOwnershipRecord({ ...base, names: [restoreTmpName(SAFETY, 'f'.repeat(32))] })).toThrow(TypeError); // other nonce
    expect(() => buildOwnershipRecord({ ...base, names: [base.names[0], base.names[0]] })).toThrow(TypeError);
    expect(() => buildOwnershipRecord({ ...base, kind: 'other' as any })).toThrow(TypeError);
    const other = displacedPartialName(`recovery-displaced-${OTHER}-startup-002.sqlite`, NONCE);
    expect(() => buildOwnershipRecord({ kind: 'displaced', restoreId: ID, nonce: NONCE, names: [other] })).toThrow(TypeError); // other restore
    const mixed = [displacedPartialName(DISP, NONCE), displacedPartialName(`recovery-displaced-${ID}-startup-003.sqlite-wal`, NONCE)];
    expect(() => buildOwnershipRecord({ kind: 'displaced', restoreId: ID, nonce: NONCE, names: mixed })).toThrow(TypeError); // two attempts
    const src = [displacedPartialName(DISP, NONCE), displacedPartialName(`recovery-displaced-${ID}-a7-002.sqlite-wal`, NONCE)];
    expect(() => buildOwnershipRecord({ kind: 'displaced', restoreId: ID, nonce: NONCE, names: src })).toThrow(TypeError); // two sources
    const four = [...dispRecord().names, displacedPartialName(DISP, NONCE).replace('.sqlite.', '.sqlite-x.')];
    expect(() => buildOwnershipRecord({ kind: 'displaced', restoreId: ID, nonce: NONCE, names: four })).toThrow(TypeError);
  });

  it('parse refuses: bad JSON, extra/missing keys, a changed field (checksum), a recomputed checksum with bad fields, bad dates', () => {
    const name = ownershipRecordName(ID);
    const t = tmpRecord();
    const resign = (o: Record<string, unknown>) => { const { checksum: _c, ...rest } = o; return JSON.stringify({ ...rest, checksum: checksumOf(rest) }); };
    expect(parseOwnershipRecord('not json', name)).toBeNull();
    expect(parseOwnershipRecord('[]', name)).toBeNull();
    expect(parseOwnershipRecord(JSON.stringify({ ...t, extra: 1 }), name)).toBeNull();
    const { createdAt: _drop, ...missing } = t;
    expect(parseOwnershipRecord(JSON.stringify(missing), name)).toBeNull();
    expect(parseOwnershipRecord(JSON.stringify({ ...t, nonce: 'f'.repeat(32) }), name)).toBeNull(); // checksum no longer matches
    expect(parseOwnershipRecord(resign({ ...t, v: 2 }), name)).toBeNull();
    expect(parseOwnershipRecord(resign({ ...t, createdAt: 'yesterday' }), name)).toBeNull();
    expect(parseOwnershipRecord(resign({ ...t, createdAt: `${'9'.repeat(31)}` }), name)).toBeNull();
    expect(parseOwnershipRecord(resign({ ...t, names: [`${SAFETY}.tmp`] }), name)).toBeNull();
    expect(parseOwnershipRecord(resign({ ...t, kind: 'displaced' }), name)).toBeNull();
    expect(parseOwnershipRecord(resign({ ...t }), name)).toEqual(t);
  });
});

describe('write and read (durable, no replacement, read back)', () => {
  it('writes a record, reads it back exactly; the temporary name is gone', () => {
    const t = tmpRecord();
    expect(writeOwnershipRecord(dir, t)).toEqual(t);
    expect(readOwnershipRecord(dir, ownershipRecordName(ID))).toEqual(t);
    expect(fs.readdirSync(dir)).toEqual([ownershipRecordName(ID)]);
    const d = dispRecord();
    writeOwnershipRecord(dir, d);
    expect(readOwnershipRecord(dir, ownershipRecordName(ID, 2))).toEqual(d);
  });

  it('never replaces an existing record (the existing one stays byte for byte)', () => {
    const name = ownershipRecordName(ID);
    fs.writeFileSync(path.join(dir, name), 'existing content');
    expect(() => writeOwnershipRecord(dir, tmpRecord())).toThrow(expect.objectContaining({ code: 'RESTORE_PUBLISH_CONFLICT' }));
    expect(fs.readFileSync(path.join(dir, name), 'utf8')).toBe('existing content');
    expect(fs.readdirSync(dir)).toEqual([name]); // its own temporary name was cleaned up, nothing else touched
  });

  it('fsyncs the record before publishing it and publishes with link (no rename that could replace)', () => {
    const calls: string[] = [];
    const io: RestoreIo = {
      ...REAL_IO,
      fsyncSync: (fd: number) => { calls.push('fsync'); return REAL_IO.fsyncSync(fd); },
      linkSync: (a: any, b: any) => { calls.push('link'); return REAL_IO.linkSync(a, b); },
      unlinkSync: (a: any) => { calls.push('unlink'); return REAL_IO.unlinkSync(a); },
      renameSync: () => { throw new Error('rename must not be used'); },
    };
    writeOwnershipRecord(dir, tmpRecord(), io);
    expect(calls).toEqual(['fsync', 'link', 'unlink']);
  });

  it.skipIf(process.platform === 'win32')('POSIX: the folder is synced after the record is published', async () => {
    const real = fs.fsyncSync;
    const opened: string[] = [];
    const openSpy = vi.spyOn(fs, 'openSync');
    const fsyncSpy = vi.spyOn(fs, 'fsyncSync').mockImplementation((fd: number) => real(fd));
    try {
      writeOwnershipRecord(dir, tmpRecord());
      for (const c of openSpy.mock.calls) opened.push(String(c[0]));
      expect(opened).toContain(dir); // syncDirSync opens the folder itself
      expect(fsyncSpy).toHaveBeenCalled();
    } finally {
      openSpy.mockRestore();
      fsyncSpy.mockRestore();
    }
  });

  it('read returns null (fail closed) for: missing, wrong name pattern, symlink, hard link, too large, torn or invalid content', () => {
    const name = ownershipRecordName(ID);
    expect(readOwnershipRecord(dir, name)).toBeNull();
    expect(readOwnershipRecord(dir, 'record.json')).toBeNull();
    const good = JSON.stringify(tmpRecord());
    fs.writeFileSync(path.join(dir, 'elsewhere.json'), good);
    if (process.platform !== 'win32') {
      fs.symlinkSync(path.join(dir, 'elsewhere.json'), path.join(dir, name));
      expect(readOwnershipRecord(dir, name)).toBeNull();
      fs.unlinkSync(path.join(dir, name));
    }
    fs.linkSync(path.join(dir, 'elsewhere.json'), path.join(dir, name));
    expect(readOwnershipRecord(dir, name)).toBeNull(); // two names
    fs.unlinkSync(path.join(dir, name));
    fs.writeFileSync(path.join(dir, name), good.slice(0, good.length - 7)); // torn
    expect(readOwnershipRecord(dir, name)).toBeNull();
    fs.writeFileSync(path.join(dir, name), good + ' '.repeat(OWNERSHIP_MAX_BYTES));
    expect(readOwnershipRecord(dir, name)).toBeNull();
    fs.writeFileSync(path.join(dir, name), good);
    expect(readOwnershipRecord(dir, name)).toEqual(tmpRecord());
  });
});
