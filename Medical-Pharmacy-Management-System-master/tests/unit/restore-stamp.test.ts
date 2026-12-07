/**
 * Phase 9A.4 (A+C, C1): the restore stamp in SQLite's application_id, signed/unsigned handling, transactional
 * behaviour, and the WAL rule (header bytes are stale while a committed change is only in the -wal; the logical value
 * is read from a private copy, never from the originals).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import Database from 'better-sqlite3';
import {
  STAMP_MAGIC, stampFor, isReservedAppId, toSigned32, toUnsigned32, readHeaderAppId, appIdFromHeader, hashFile,
  hasNonEmptyWal, inspectLogical, logicalAppId, isRestoreId,
} from '../../server/backup/restoreStamp';
import { openDatabase, checkExistingDatabase } from '../../server/db/open';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-stamp-')); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const ID = '3f2b8c1e-9a4d-4c2b-8e1f-0a1b2c3d4e5f';
const VALUES = [0, 1, 0x7fffffff, -1, -2147483648, 0xb6ffffff | 0, 0xb7000000 | 0, 0xb7ffffff | 0, 0xb8000000 | 0, 0xb7123456 | 0];
const appId = (db: InstanceType<typeof Database>) => db.pragma('application_id', { simple: true }) as number;
const BETTER_SQLITE3 = require.resolve('better-sqlite3');

describe('stamp value', () => {
  it('magic byte 0xB7 + 24-bit tag from the restore id; reserved range is exactly 0xB7000000-0xB7FFFFFF (all negative)', () => {
    const s = stampFor(ID);
    expect(s).toBe(stampFor(ID));
    expect(s).toBeLessThan(0);
    expect(toUnsigned32(s) >>> 24).toBe(STAMP_MAGIC);
    expect(isReservedAppId(s)).toBe(true);
    expect(stampFor('11111111-2222-4333-8444-555555555555')).not.toBe(s);
    expect([0xb7000000 | 0, 0xb7ffffff | 0, -1224736768, -1207959553].every(isReservedAppId)).toBe(true);
    expect([0, 1, -1, 0x7fffffff, -2147483648, 0xb6ffffff | 0, 0xb8000000 | 0, -1224736769, -1207959552].some(isReservedAppId)).toBe(false);
  });

  it('only lower-case uuid v4 is a restore id', () => {
    expect(isRestoreId(ID)).toBe(true);
    for (const bad of [ID.toUpperCase(), ID.slice(1), '3f2b8c1e-9a4d-1c2b-8e1f-0a1b2c3d4e5f', '', 'x', 7]) expect(isRestoreId(bad)).toBe(false);
    expect(() => stampFor('nope')).toThrow();
  });

  it('signed <-> unsigned conversion round-trips for every boundary value', () => {
    for (const v of VALUES) {
      expect(toSigned32(toUnsigned32(v))).toBe(v);
      expect(toUnsigned32(v)).toBe(v >>> 0);
    }
    expect(toUnsigned32(0xb7000000 | 0)).toBe(0xb7000000);
    expect(toSigned32(0xb7000000)).toBe(-1224736768);
  });
});

describe('application_id in SQLite (the repository library)', () => {
  for (const mode of ['delete', 'wal']) {
    it(`${mode}: set inside a transaction, rollback restores, commit persists; header bytes 68-71 big-endian after close`, () => {
      for (const v of VALUES) {
        const f = path.join(dir, `${mode}-${toUnsigned32(v).toString(16)}.sqlite`);
        const db = new Database(f);
        db.pragma(`journal_mode = ${mode}`);
        db.exec('CREATE TABLE t (x)');
        const initial = appId(db);
        expect(initial).toBe(0);
        try { db.transaction(() => { db.pragma(`application_id = ${v}`); db.prepare('INSERT INTO t VALUES (1)').run(); throw new Error('boom'); })(); } catch { /* rolled back */ }
        expect(appId(db)).toBe(initial);
        expect(db.prepare('SELECT count(*) n FROM t').get()).toEqual({ n: 0 });
        db.transaction(() => db.pragma(`application_id = ${v}`))();
        expect(appId(db)).toBe(v);
        db.close();
        expect(readHeaderAppId(f)).toBe(v);
        const raw = fs.readFileSync(f).subarray(68, 72);
        expect(raw.readUInt32BE(0)).toBe(toUnsigned32(v));
        const ro = new Database(f, { readonly: true });
        expect(appId(ro)).toBe(v);
        ro.close();
      }
    });
  }

  it('header parsing refuses non-SQLite data', () => {
    expect(appIdFromHeader(Buffer.alloc(100))).toBeNull();
    expect(appIdFromHeader(Buffer.from('SQLite format 3\0'))).toBeNull();
    expect(readHeaderAppId(path.join(dir, 'missing'))).toBeNull();
  });

  it('integrity check and all migrations keep the original application_id (0, positive, negative, next to the reserved range)', async () => {
    for (const v of [0, 1, -1, 0x7fffffff, 0xb6ffffff | 0]) {
      const f = path.join(dir, `m-${toUnsigned32(v)}.sqlite`);
      const d = new Database(f);
      d.pragma(`application_id = ${v}`);
      d.close();
      expect(checkExistingDatabase(f)).toEqual([]);
      expect(readHeaderAppId(f)).toBe(v);
      const { db, migration } = await openDatabase(f, { backupDir: path.join(dir, `b-${toUnsigned32(v)}`), log: () => undefined });
      expect(migration.applied.length).toBeGreaterThan(5);
      expect(db.get<{ v: number }>('SELECT application_id AS v FROM pragma_application_id')!.v).toBe(v);
      db.close();
      expect(readHeaderAppId(f)).toBe(v);
    }
  }, 120_000);
});

describe('WAL rule: logical value from a private copy', () => {
  /** a database whose committed stamp is only in the -wal (the writer process ends without close or checkpoint) */
  function crashedWalDb(v: number): string {
    const f = path.join(dir, 'live.sqlite');
    const script = `const D=require(${JSON.stringify(BETTER_SQLITE3)});const d=new D(${JSON.stringify(f)});d.pragma('journal_mode=WAL');d.pragma('wal_autocheckpoint=0');
      d.exec('CREATE TABLE t(x)');d.pragma('wal_checkpoint(TRUNCATE)');d.transaction(()=>{d.pragma('application_id=${v}');d.prepare('INSERT INTO t VALUES (1)').run();})();process.exit(0);`;
    const r = spawnSync(process.execPath, ['-e', script]);
    expect(r.status).toBe(0);
    return f;
  }

  it('header bytes are stale while the change is only in the -wal; logical read is correct (also with the -shm missing)', () => {
    const v = stampFor(ID);
    const f = crashedWalDb(v);
    expect(hasNonEmptyWal(f)).toBe(true);
    expect(readHeaderAppId(f)).toBe(0); // stale header
    fs.rmSync(`${f}-shm`, { force: true });
    const before = [hashFile(f).sha256, hashFile(`${f}-wal`).sha256];
    const tmpBefore = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('bt-inspect-')).length;
    expect(logicalAppId(f)).toBe(v);
    const r = inspectLogical(f, (ro) => (ro.prepare('SELECT count(*) n FROM t').get() as { n: number }).n);
    expect(r).toEqual({ readable: true, appId: v, integrityOk: true, extra: 1 });
    // originals never opened: unchanged, and no -shm was created next to them; temporary copies are removed
    expect([hashFile(f).sha256, hashFile(`${f}-wal`).sha256]).toEqual(before);
    expect(fs.existsSync(`${f}-shm`)).toBe(false);
    expect(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('bt-inspect-')).length).toBe(tmpBefore);
  });

  it('without a WAL the header bytes are used; a non-SQLite file is reported unreadable', () => {
    const f = path.join(dir, 'plain.sqlite');
    const d = new Database(f); d.pragma('application_id = 42'); d.close();
    expect(hasNonEmptyWal(f)).toBe(false);
    expect(logicalAppId(f)).toBe(42);
    const junk = path.join(dir, 'junk.sqlite');
    fs.writeFileSync(junk, Buffer.alloc(8192, 7));
    expect(inspectLogical(junk).readable).toBe(false);
    expect(logicalAppId(path.join(dir, 'absent.sqlite'))).toBeNull();
  });
});
