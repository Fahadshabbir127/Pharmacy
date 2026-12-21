/**
 * Phase 9B M1a: migration 0012 (backup_history) on copies of databases made by the ORIGINAL application, plus the
 * table's CHECK constraints and its two triggers (no DELETE; UPDATE only in the three permitted forms).
 * Temporary copies only; the fixture originals are never written.
 * Since 0013 (M3) rebuilt the table with two relaxed CHECKs, these tests migrate only up to 12, so they keep describing
 * exactly what 0012 created (0013 has its own test file).
 */
import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { ensureFixtures } from '../legacy/generate-fixtures';
import { PROJECT_ROOT } from '../helpers/server';
import { DbAdapter } from '../../server/db/adapter';
import { migrate, currentVersion, type Migration } from '../../server/db/migrate';
import { MIGRATIONS } from '../../server/db/migrations';
import { backupHistory } from '../../server/db/migrations/0012_backup_history';

const FIXTURE_DIR = path.join(PROJECT_ROOT, 'tests', '.fixtures', 'legacy');
const ALL = ['fresh-first-boot', 'after-restart', 'busy-store', 'multi-tenant', 'orphans', 'pre-tenant-raw', 'pre-tenant-migrated-by-original', 'inventory-edge-cases', 'payments-edge-cases'];
const sha = (f: string) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
/** the migrations up to and including 0012 (0013 and later are tested in their own files) */
const UP_TO_12 = MIGRATIONS.filter((m) => m.version <= 12);

function copy(name: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-mig-'));
  const file = path.join(dir, 'data', 'pharmacy.sqlite');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.copyFileSync(path.join(FIXTURE_DIR, `${name}.sqlite`), file);
  return { dir, file };
}
const objects = (db: DbAdapter) => db.all<{ type: string; name: string }>("SELECT type, name FROM sqlite_master WHERE tbl_name = 'backup_history' AND name NOT LIKE 'sqlite_%' ORDER BY type, name");
const triggerSql = (db: DbAdapter) => db.all("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name");

beforeAll(async () => { await ensureFixtures(FIXTURE_DIR); }, 600_000);

describe('0012 is appended correctly', () => {
  it('is version 12, directly after 0011 (0013 follows it)', () => {
    const i = MIGRATIONS.indexOf(backupHistory);
    expect(backupHistory.version).toBe(12);
    expect(MIGRATIONS[i - 1].version).toBe(11);
    expect(UP_TO_12.map((m) => m.version)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(UP_TO_12[UP_TO_12.length - 1]).toBe(backupHistory);
  });
});

describe('0012 on every legacy database (copies; originals untouched)', () => {
  for (const name of ALL) {
    it(`${name}: adds only backup_history (empty); every other table keeps its rows; integrity and foreign keys clean`, async () => {
      const original = path.join(FIXTURE_DIR, `${name}.sqlite`);
      const originalSha = sha(original);
      const { dir, file } = copy(name);
      const db = DbAdapter.open(file);
      try {
        await migrate(db, MIGRATIONS.filter((m) => m.version <= 11), { backupDir: path.join(dir, 'b0') });
        const before = db.rowCounts();
        const tables = db.tableNames();
        const report = await migrate(db, UP_TO_12, { backupDir: path.join(dir, 'b1') });
        expect(report.applied).toEqual([{ version: 12, name: 'backup_history' }]);
        expect(currentVersion(db)).toBe(12);
        expect(db.tableNames()).toEqual([...tables, 'backup_history'].sort());
        const after = db.rowCounts();
        expect(after.backup_history).toBe(0);
        for (const [t, n] of Object.entries(before)) expect(after[t], t).toBe(t === 'schema_migrations' ? n + 1 : n);
        expect(db.integrityCheck()).toEqual([]);
        expect(db.foreignKeyViolations()).toEqual([]);
        expect(objects(db)).toEqual([
          { type: 'index', name: 'idx_backup_history_finished' },
          { type: 'index', name: 'idx_backup_history_verified' },
          { type: 'table', name: 'backup_history' },
          { type: 'trigger', name: 'trg_backup_history_no_delete' },
          { type: 'trigger', name: 'trg_backup_history_update_rules' },
        ]);
        // a second run applies nothing
        const again = await migrate(db, UP_TO_12, { backupDir: path.join(dir, 'b2') });
        expect(again.applied).toEqual([]);
      } finally {
        db.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
      expect(sha(original)).toBe(originalSha);
    }, 120_000);
  }
});

describe('a failing 0012 leaves the database exactly as it was', () => {
  it('a failure at the end of 0012 rolls back the table, indexes and triggers; the real 0012 then succeeds', async () => {
    const { dir, file } = copy('busy-store');
    const db = DbAdapter.open(file);
    try {
      await migrate(db, MIGRATIONS.filter((m) => m.version <= 11), { backupDir: path.join(dir, 'b0') });
      const counts = db.rowCounts();
      const tables = db.tableNames();
      const triggers = triggerSql(db);
      const broken: Migration = { ...backupHistory, up: (d) => { backupHistory.up(d); throw new Error('injected failure at the end of 12'); } };
      await expect(migrate(db, [...MIGRATIONS.filter((m) => m.version < 12), broken], { backupDir: path.join(dir, 'b1') })).rejects.toThrow(/injected failure/);
      expect(currentVersion(db)).toBe(11);
      expect(db.tableNames()).toEqual(tables);
      expect(triggerSql(db)).toEqual(triggers);
      expect(objects(db)).toEqual([]);
      expect(db.rowCounts()).toEqual(counts);
      await migrate(db, UP_TO_12, { backupDir: path.join(dir, 'b2') });
      expect(currentVersion(db)).toBe(12);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});

// ---------------------------------------------------------------------------------------------------------------
// constraints and triggers on a fresh migrated database

describe('backup_history constraints and triggers', () => {
  let dir: string;
  let db: DbAdapter;
  const T = '2026-12-01T10:00:00.000Z';
  const T2 = '2026-12-01T10:05:00.000Z';
  const NAME = 'manual-20261201T100500Z-0a1b2c3d.btbackup';
  const SHA = 'a'.repeat(64);
  const uuid = () => crypto.randomUUID();

  const fresh = async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-chk-'));
    db = DbAdapter.open(path.join(dir, 'h.sqlite'));
    await migrate(db, UP_TO_12, { backupDir: path.join(dir, 'b') });
  };
  const done = () => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); };

  const verifiedRow = (o: Record<string, unknown> = {}) => ({
    attempt_id: uuid(), backup_id: uuid(), kind: 'manual', status: 'VERIFIED', origin: 'ENGINE', started_at: T, finished_at: T2,
    file_name: NAME, file_bytes: 2048, plaintext_bytes: 4096, plaintext_sha256: SHA, schema_version: 12, app_version: '1.0.0',
    kdf_n: 131072, kdf_r: 8, kdf_p: 1, duration_ms: 1500, verified_at: T2, ...o,
  });
  const insert = (row: Record<string, unknown>) => {
    const cols = Object.keys(row);
    return db.run(`INSERT INTO backup_history (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, cols.map((c) => row[c] as any));
  };
  const unverifiedRow = (o: Record<string, unknown> = {}) => ({
    attempt_id: uuid(), kind: 'manual', status: 'UNVERIFIED', origin: 'DISK_SCAN', finished_at: T2, file_name: NAME, file_bytes: 2048, ...o,
  });
  const row = () => db.get<any>('SELECT * FROM backup_history WHERE file_name = ?', [NAME]);

  it('accepts a complete VERIFIED, FAILED, CANCELLED, INTERRUPTED and UNVERIFIED row', async () => {
    await fresh();
    try {
      insert(verifiedRow());
      insert({ attempt_id: uuid(), kind: 'scheduled', status: 'FAILED', origin: 'ENGINE', started_at: T, finished_at: T2, error_code: 'DISK_SPACE', error_stage: 'verify:WRONG_SECRET_OR_HEADER_DAMAGED' });
      insert({ attempt_id: uuid(), kind: 'onclose', status: 'CANCELLED', origin: 'ENGINE', started_at: T, finished_at: T2, error_code: 'CANCELLED' });
      insert({ attempt_id: uuid(), kind: 'prerestore', status: 'INTERRUPTED', origin: 'ATTEMPT_JOURNAL', started_at: T, finished_at: T2 });
      insert(unverifiedRow({ file_name: 'scheduled-20261201T100500Z-0a1b2c3e.btbackup' }));
      // the kind is checked by shape only: a future kind needs no table rebuild
      insert(unverifiedRow({ file_name: 'premigration-20261201T100500Z-0a1b2c3f.btbackup', kind: 'premigration' }));
      expect(db.get<{ n: number }>('SELECT COUNT(*) n FROM backup_history')!.n).toBe(6);
    } finally { done(); }
  });

  const refusedInserts: Array<[string, Record<string, unknown>]> = [
    ['kind in upper case', { kind: 'Manual' }],
    ['kind with a dash', { kind: 'pre-restore' }],
    ['kind longer than 16', { kind: 'a'.repeat(17) }],
    ['empty kind', { kind: '' }],
    ['kind starting with a digit', { kind: '1manual' }],
    ['unknown status', { status: 'OK' }],
    ['unknown origin', { origin: 'USER' }],
    ['VERIFIED without the plaintext hash', { plaintext_sha256: null }],
    ['VERIFIED without a backup id', { backup_id: null }],
    ['VERIFIED without key-derivation parameters', { kdf_n: null, kdf_r: null, kdf_p: null }],
    ['VERIFIED without app version', { app_version: null }],
    ['VERIFIED without verified_at', { verified_at: null }],
    ['VERIFIED with an error code', { error_code: 'CORRUPT' }],
    ['VERIFIED from an attempt journal', { origin: 'ATTEMPT_JOURNAL' }],
    ['partial key-derivation parameters', { kdf_p: null }],
    ['N not a power of two', { kdf_n: 131071 }],
    ['N below the minimum', { kdf_n: 16384 }],
    ['r out of range', { kdf_r: 4 }],
    ['file name with a slash', { file_name: 'a/manual-20261201T100500Z-0a1b2c3d.btbackup' }],
    ['file name with a backslash', { file_name: 'a\\manual-20261201T100500Z-0a1b2c3d.btbackup' }],
    ['file name with a colon', { file_name: 'C:manual-20261201T100500Z-0a1b2c3d.btbackup' }],
    ['file name of a plain sqlite copy', { file_name: 'pre-restore-2026-12-01T10-00-00-000Z.sqlite' }],
    ['timestamp without milliseconds', { finished_at: '2026-12-01T10:05:00Z' }],
    ['timestamp with an offset', { finished_at: '2026-12-01T10:05:00.000+05:00' }],
    ['plaintext hash in upper case', { plaintext_sha256: 'A'.repeat(64) }],
    ['plaintext hash too short', { plaintext_sha256: 'a'.repeat(63) }],
    ['zero file size', { file_bytes: 0 }],
    ['file size as non-numeric text', { file_bytes: '2kb' }],
    ['deleted_at without a reason', { deleted_at: T2 }],
    ['deletion reason without deleted_at', { deleted_reason: 'MISSING' }],
    ['unknown deletion reason', { deleted_at: T2, deleted_reason: 'GONE' }],
    ['attempt id with upper case', { attempt_id: crypto.randomUUID().toUpperCase() }],
    ['attempt id too short', { attempt_id: 'abc' }],
    ['ENGINE row without a start time', { started_at: null }],
    ['actor id zero', { actor_user_id: 0 }],
    ['check code without check time', { last_check_code: 'CORRUPT' }],
  ];
  for (const [what, o] of refusedInserts) {
    it(`refuses: ${what}`, async () => {
      await fresh();
      try { expect(() => insert(verifiedRow(o))).toThrow(/CHECK constraint failed|datatype mismatch/); } finally { done(); }
    });
  }

  const refusedOther: Array<[string, Record<string, unknown>]> = [
    ['FAILED without an error code', { attempt_id: uuid(), kind: 'manual', status: 'FAILED', origin: 'ENGINE', started_at: T, finished_at: T2 }],
    ['FAILED with a file name', { attempt_id: uuid(), kind: 'manual', status: 'FAILED', origin: 'ENGINE', started_at: T, finished_at: T2, error_code: 'CORRUPT', file_name: NAME }],
    ['FAILED from a disk scan', { attempt_id: uuid(), kind: 'manual', status: 'FAILED', origin: 'DISK_SCAN', finished_at: T2, error_code: 'CORRUPT' }],
    ['error code in lower case', { attempt_id: uuid(), kind: 'manual', status: 'FAILED', origin: 'ENGINE', started_at: T, finished_at: T2, error_code: 'corrupt' }],
    ['error stage with a space', { attempt_id: uuid(), kind: 'manual', status: 'FAILED', origin: 'ENGINE', started_at: T, finished_at: T2, error_code: 'CORRUPT', error_stage: 'bad stage' }],
    ['INTERRUPTED from the engine', { attempt_id: uuid(), kind: 'manual', status: 'INTERRUPTED', origin: 'ENGINE', started_at: T, finished_at: T2 }],
    ['INTERRUPTED with a file', { attempt_id: uuid(), kind: 'manual', status: 'INTERRUPTED', origin: 'ATTEMPT_JOURNAL', started_at: T, finished_at: T2, file_name: NAME }],
    ['INTERRUPTED without a start time', { attempt_id: uuid(), kind: 'manual', status: 'INTERRUPTED', origin: 'ATTEMPT_JOURNAL', finished_at: T2 }],
    ['UNVERIFIED from the engine', { attempt_id: uuid(), kind: 'manual', status: 'UNVERIFIED', origin: 'ENGINE', started_at: T, finished_at: T2, file_name: NAME }],
    ['UNVERIFIED without a file', { attempt_id: uuid(), kind: 'manual', status: 'UNVERIFIED', origin: 'DISK_SCAN', finished_at: T2 }],
    ['UNVERIFIED with verified_at', { ...unverifiedRow(), verified_at: T2 }],
  ];
  for (const [what, r] of refusedOther) {
    it(`refuses: ${what}`, async () => {
      await fresh();
      try { expect(() => insert(r)).toThrow(/CHECK constraint failed/); } finally { done(); }
    });
  }

  it('uniqueness: attempt id, file name and backup id', async () => {
    await fresh();
    try {
      const a = verifiedRow();
      insert(a);
      expect(() => insert(verifiedRow({ attempt_id: a.attempt_id, file_name: 'manual-20261201T100500Z-0a1b2c3e.btbackup' }))).toThrow(/UNIQUE/);
      expect(() => insert(verifiedRow())).toThrow(/UNIQUE/); // same file name
      expect(() => insert(verifiedRow({ backup_id: a.backup_id, file_name: 'manual-20261201T100500Z-0a1b2c3e.btbackup' }))).toThrow(/UNIQUE/);
    } finally { done(); }
  });

  it('DELETE is refused for every row', async () => {
    await fresh();
    try {
      insert(verifiedRow());
      expect(() => db.run('DELETE FROM backup_history')).toThrow(/history rows are never deleted/);
      expect(db.get<{ n: number }>('SELECT COUNT(*) n FROM backup_history')!.n).toBe(1);
    } finally { done(); }
  });

  // ---- UPDATE rules: only three forms are permitted -------------------------------------------------------------
  const refusedOnVerified: Array<[string, string]> = [
    ['status VERIFIED -> FAILED', "status = 'FAILED', error_code = 'CORRUPT'"],
    ['status VERIFIED -> UNVERIFIED', "status = 'UNVERIFIED', verified_at = NULL"],
    ['the file name', "file_name = 'manual-20261201T100500Z-0a1b2c3e.btbackup'"],
    ['the kind', "kind = 'scheduled'"],
    ['the origin', "origin = 'DISK_SCAN'"],
    ['the finish time', `finished_at = '${T}'`],
    ['the start time', `started_at = '${T2}'`],
    ['the attempt id', `attempt_id = '${crypto.randomUUID()}'`],
    ['the backup id', `backup_id = '${crypto.randomUUID()}'`],
    ['the plaintext hash', `plaintext_sha256 = '${'b'.repeat(64)}'`],
    ['the file size', 'file_bytes = 4096'],
    ['the plaintext size', 'plaintext_bytes = 8192'],
    ['the schema version', 'schema_version = 11'],
    ['the app version', "app_version = '2.0.0'"],
    ['the key-derivation parameters', 'kdf_n = 262144'],
    ['verified_at', `verified_at = '${T}'`],
    ['the duration', 'duration_ms = 1'],
    ['the cleanup count', 'cleanup_pending = 1'],
    ['the actor', 'actor_user_id = 7'],
    ['the row id', 'id = id + 100'],
    ['a check together with another column', `last_check_at = '${T2}', kind = 'scheduled'`],
    ['a deletion together with another column', `deleted_at = '${T2}', deleted_reason = 'MANUAL', file_bytes = 1`],
  ];
  for (const [what, set] of refusedOnVerified) {
    it(`UPDATE refused on a VERIFIED row: ${what}`, async () => {
      await fresh();
      try {
        insert(verifiedRow());
        const before = row();
        expect(() => db.run(`UPDATE backup_history SET ${set}`)).toThrow(/recorded facts cannot be changed|CHECK constraint failed/);
        expect(row()).toEqual(before);
      } finally { done(); }
    });
  }

  it('permitted: setting the deletion once; clearing or changing it later is refused', async () => {
    await fresh();
    try {
      insert(verifiedRow());
      db.run(`UPDATE backup_history SET deleted_at = '${T2}', deleted_reason = 'RETENTION'`);
      expect(row()).toMatchObject({ deleted_at: T2, deleted_reason: 'RETENTION' });
      for (const set of ['deleted_at = NULL, deleted_reason = NULL', "deleted_reason = 'MANUAL'", `deleted_at = '${T}'`]) {
        expect(() => db.run(`UPDATE backup_history SET ${set}`)).toThrow(/recorded facts cannot be changed|CHECK constraint failed/);
      }
      expect(row()).toMatchObject({ deleted_at: T2, deleted_reason: 'RETENTION' });
    } finally { done(); }
  });

  it('permitted: only the check columns; a code requires a check time', async () => {
    await fresh();
    try {
      insert(verifiedRow());
      db.run(`UPDATE backup_history SET last_check_at = '${T2}', last_check_code = 'CORRUPT'`);
      db.run(`UPDATE backup_history SET last_check_at = '${T2}', last_check_code = NULL`);
      expect(row()).toMatchObject({ last_check_at: T2, last_check_code: null, status: 'VERIFIED' });
      expect(() => db.run("UPDATE backup_history SET last_check_code = 'corrupt'")).toThrow(/CHECK constraint failed/);
    } finally { done(); }
  });

  it('permitted: UNVERIFIED -> VERIFIED with complete facts; incomplete facts are refused by the CHECK', async () => {
    await fresh();
    try {
      insert(unverifiedRow());
      const complete = `status = 'VERIFIED', backup_id = '${crypto.randomUUID()}', plaintext_bytes = 4096, plaintext_sha256 = '${SHA}',
        schema_version = 12, app_version = '1.0.0', kdf_n = 131072, kdf_r = 8, kdf_p = 1, verified_at = '${T2}'`;
      expect(() => db.run(`UPDATE backup_history SET status = 'VERIFIED', verified_at = '${T2}'`)).toThrow(/CHECK constraint failed/);
      expect(row().status).toBe('UNVERIFIED');
      db.run(`UPDATE backup_history SET ${complete}`);
      expect(row()).toMatchObject({ status: 'VERIFIED', origin: 'DISK_SCAN', file_bytes: 2048 });
    } finally { done(); }
  });

  const refusedUpgrades: Array<[string, string]> = [
    ['changing the file size found on disk', 'file_bytes = 4096'],
    ['changing the kind', "kind = 'scheduled'"],
    ['changing the finish time', `finished_at = '${T}'`],
    ['setting the deletion at the same time', `deleted_at = '${T2}', deleted_reason = 'MANUAL'`],
    ['setting a check at the same time', `last_check_at = '${T2}'`],
  ];
  for (const [what, extra] of refusedUpgrades) {
    it(`UNVERIFIED -> VERIFIED refused when ${what}`, async () => {
      await fresh();
      try {
        insert(unverifiedRow());
        expect(() => db.run(`UPDATE backup_history SET status = 'VERIFIED', backup_id = '${crypto.randomUUID()}', plaintext_bytes = 4096,
          plaintext_sha256 = '${SHA}', schema_version = 12, app_version = '1.0.0', kdf_n = 131072, kdf_r = 8, kdf_p = 1, verified_at = '${T2}', ${extra}`))
          .toThrow(/recorded facts cannot be changed/);
        expect(row().status).toBe('UNVERIFIED');
      } finally { done(); }
    });
  }

  it('a deleted UNVERIFIED row can never become VERIFIED (no revival)', async () => {
    await fresh();
    try {
      insert(unverifiedRow({ deleted_at: T2, deleted_reason: 'MISSING' }));
      expect(() => db.run(`UPDATE backup_history SET status = 'VERIFIED', backup_id = '${crypto.randomUUID()}', plaintext_bytes = 4096,
        plaintext_sha256 = '${SHA}', schema_version = 12, app_version = '1.0.0', kdf_n = 131072, kdf_r = 8, kdf_p = 1, verified_at = '${T2}'`))
        .toThrow(/recorded facts cannot be changed/);
      expect(row()).toMatchObject({ status: 'UNVERIFIED', deleted_reason: 'MISSING' });
    } finally { done(); }
  });

  it('other status changes are refused: FAILED -> VERIFIED, INTERRUPTED -> FAILED', async () => {
    await fresh();
    try {
      const f = uuid();
      insert({ attempt_id: f, kind: 'manual', status: 'FAILED', origin: 'ENGINE', started_at: T, finished_at: T2, error_code: 'CORRUPT' });
      expect(() => db.run("UPDATE backup_history SET status = 'CANCELLED', error_code = 'CANCELLED' WHERE attempt_id = ?", [f])).toThrow(/recorded facts cannot be changed/);
      const i = uuid();
      insert({ attempt_id: i, kind: 'manual', status: 'INTERRUPTED', origin: 'ATTEMPT_JOURNAL', started_at: T, finished_at: T2 });
      expect(() => db.run("UPDATE backup_history SET status = 'FAILED', origin = 'ENGINE', error_code = 'CORRUPT' WHERE attempt_id = ?", [i])).toThrow(/recorded facts cannot be changed/);
    } finally { done(); }
  });
});
