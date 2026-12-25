/**
 * Phase 9B M3: migration 0013 (backup_history rebuilt with two relaxed CHECKs for journal-recovered rows).
 * - appended as version 13 after 0012;
 * - on copies of every legacy database, with history rows of every kind present: every row, id and the AUTOINCREMENT
 *   counter survive unchanged; indexes and triggers are recreated exactly; integrity and foreign keys stay clean;
 * - the update rules and the no-delete rule still hold after the rebuild;
 * - newly accepted: UNVERIFIED from an attempt journal (with a start time), and such a row becoming VERIFIED with its
 *   origin and attempt id unchanged; everything else 0012 refused is still refused;
 * - a failure inside 0013 rolls everything back.
 * Temporary copies only; the fixture originals are never written.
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
import { backupHistoryJournalOrigin } from '../../server/db/migrations/0013_backup_history_journal_origin';

const FIXTURE_DIR = path.join(PROJECT_ROOT, 'tests', '.fixtures', 'legacy');
const ALL = ['fresh-first-boot', 'after-restart', 'busy-store', 'multi-tenant', 'orphans', 'pre-tenant-raw', 'pre-tenant-migrated-by-original', 'inventory-edge-cases', 'payments-edge-cases'];
const UP_TO_12 = MIGRATIONS.filter((m) => m.version <= 12);
const sha = (f: string) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const uuid = () => crypto.randomUUID();
const T = '2026-12-01T10:00:00.000Z';
const T2 = '2026-12-01T10:05:00.000Z';
const SHA = 'a'.repeat(64);
const name = (n: number) => `manual-20261201T1005${String(n).padStart(2, '0')}Z-0a1b2c3d.btbackup`;

const objects = (db: DbAdapter) => db.all<{ type: string; name: string }>("SELECT type, name FROM sqlite_master WHERE tbl_name = 'backup_history' AND name NOT LIKE 'sqlite_%' ORDER BY type, name");
const indexAndTriggerSql = (db: DbAdapter) => db.all<{ name: string; sql: string }>("SELECT name, sql FROM sqlite_master WHERE tbl_name = 'backup_history' AND type IN ('index', 'trigger') ORDER BY name");
const allRows = (db: DbAdapter) => db.all<any>('SELECT * FROM backup_history ORDER BY id');
const seqOf = (db: DbAdapter) => db.get<{ seq: number }>("SELECT seq FROM sqlite_sequence WHERE name = 'backup_history'")?.seq ?? null;
const insert = (db: DbAdapter, row: Record<string, unknown>) => {
  const cols = Object.keys(row);
  return db.run(`INSERT INTO backup_history (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, cols.map((c) => row[c] as any));
};
const verifiedFacts = { backup_id: uuid(), plaintext_bytes: 4096, plaintext_sha256: SHA, schema_version: 12, app_version: '1.0.0', kdf_n: 131072, kdf_r: 8, kdf_p: 1, verified_at: T2 };

/** one row of every shape 0012 allows, a deleted row, a checked row, and a gap in the ids (counter ahead of max id) */
function seedHistory(db: DbAdapter) {
  insert(db, { attempt_id: uuid(), kind: 'manual', status: 'VERIFIED', origin: 'ENGINE', started_at: T, finished_at: T2, file_name: name(1), file_bytes: 2048, duration_ms: 1500, ...verifiedFacts, backup_id: uuid() });
  insert(db, { attempt_id: uuid(), kind: 'scheduled', status: 'FAILED', origin: 'ENGINE', started_at: T, finished_at: T2, error_code: 'DISK_SPACE', error_stage: 'snapshot' });
  insert(db, { attempt_id: uuid(), kind: 'manual', status: 'CANCELLED', origin: 'ENGINE', started_at: T, finished_at: T2, error_code: 'CANCELLED' });
  insert(db, { attempt_id: uuid(), kind: 'prerestore', status: 'INTERRUPTED', origin: 'ATTEMPT_JOURNAL', started_at: T, finished_at: T2 });
  insert(db, { attempt_id: uuid(), kind: 'manual', status: 'UNVERIFIED', origin: 'DISK_SCAN', finished_at: T2, file_name: name(2), file_bytes: 2048 });
  insert(db, { attempt_id: uuid(), kind: 'manual', status: 'UNVERIFIED', origin: 'DISK_SCAN', finished_at: T2, file_name: name(3), file_bytes: 2048 });
  db.run("UPDATE backup_history SET deleted_at = ?, deleted_reason = 'MISSING' WHERE file_name = ?", [T2, name(3)]);
  db.run("UPDATE backup_history SET last_check_at = ?, last_check_code = 'UNREADABLE_WITH_PASSWORD' WHERE file_name = ?", [T2, name(2)]);
  // a rolled-back insert leaves the AUTOINCREMENT counter ahead of the highest id; the counter must survive exactly
  db.run("UPDATE sqlite_sequence SET seq = seq + 5 WHERE name = 'backup_history'");
}

function copy(fixture: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh13-mig-'));
  const file = path.join(dir, 'data', 'pharmacy.sqlite');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.copyFileSync(path.join(FIXTURE_DIR, `${fixture}.sqlite`), file);
  return { dir, file };
}

beforeAll(async () => { await ensureFixtures(FIXTURE_DIR); }, 600_000);

describe('0013 is appended correctly', () => {
  it('is the last migration, version 13, directly after 0012', () => {
    expect(MIGRATIONS[MIGRATIONS.length - 1]).toBe(backupHistoryJournalOrigin);
    expect(backupHistoryJournalOrigin).toMatchObject({ version: 13, name: 'backup_history_journal_origin' });
    expect(MIGRATIONS[MIGRATIONS.length - 2]).toBe(backupHistory);
    expect(MIGRATIONS.map((m) => m.version)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
  });
});

describe('0013 on every legacy database with history rows (copies; originals untouched)', () => {
  for (const fixture of ALL) {
    it(`${fixture}: every row, id and the id counter survive; indexes and triggers identical; integrity clean`, async () => {
      const original = path.join(FIXTURE_DIR, `${fixture}.sqlite`);
      const originalSha = sha(original);
      const { dir, file } = copy(fixture);
      const db = DbAdapter.open(file);
      try {
        await migrate(db, UP_TO_12, { backupDir: path.join(dir, 'b0') });
        seedHistory(db);
        const rows = allRows(db);
        const seq = seqOf(db);
        const counts = db.rowCounts();
        const tables = db.tableNames();
        const objs = objects(db);
        const sql = indexAndTriggerSql(db);
        expect(rows).toHaveLength(6);

        const report = await migrate(db, MIGRATIONS, { backupDir: path.join(dir, 'b1') });
        expect(report.applied).toEqual([{ version: 13, name: 'backup_history_journal_origin' }]);
        expect(report.backupFile).not.toBeNull(); // the framework's verified pre-migration backup
        expect(currentVersion(db)).toBe(13);
        expect(allRows(db)).toEqual(rows);
        expect(seqOf(db)).toBe(seq);
        expect(db.tableNames()).toEqual(tables);
        const after = db.rowCounts();
        for (const [t, n] of Object.entries(counts)) expect(after[t], t).toBe(t === 'schema_migrations' ? n + 1 : n);
        expect(objects(db)).toEqual(objs);
        expect(indexAndTriggerSql(db)).toEqual(sql);
        expect(db.integrityCheck()).toEqual([]);
        expect(db.foreignKeyViolations()).toEqual([]);
        // a new row continues after the carried-over counter (ids are never reused)
        insert(db, { attempt_id: uuid(), kind: 'manual', status: 'INTERRUPTED', origin: 'ATTEMPT_JOURNAL', started_at: T, finished_at: T2 });
        expect(db.get<{ id: number }>('SELECT MAX(id) id FROM backup_history')!.id).toBe(seq! + 1);
        // a second run applies nothing
        expect((await migrate(db, MIGRATIONS, { backupDir: path.join(dir, 'b2') })).applied).toEqual([]);
      } finally {
        db.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
      expect(sha(original)).toBe(originalSha);
    }, 120_000);
  }

  it('an empty history (no counter yet) migrates cleanly and gets no counter row', async () => {
    const { dir, file } = copy('fresh-first-boot');
    const db = DbAdapter.open(file);
    try {
      await migrate(db, UP_TO_12, { backupDir: path.join(dir, 'b0') });
      expect(seqOf(db)).toBeNull();
      await migrate(db, MIGRATIONS, { backupDir: path.join(dir, 'b1') });
      expect(currentVersion(db)).toBe(13);
      expect(seqOf(db)).toBeNull();
      expect(db.get<{ n: number }>("SELECT COUNT(*) n FROM sqlite_sequence WHERE name = 'backup_history_new'")!.n).toBe(0);
      expect(db.integrityCheck()).toEqual([]);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});

describe('a failing 0013 leaves the database exactly as it was', () => {
  it('a failure at the end of 0013 rolls back the rebuild; the real 0013 then succeeds', async () => {
    const { dir, file } = copy('busy-store');
    const db = DbAdapter.open(file);
    try {
      await migrate(db, UP_TO_12, { backupDir: path.join(dir, 'b0') });
      seedHistory(db);
      const rows = allRows(db);
      const seq = seqOf(db);
      const counts = db.rowCounts();
      const tables = db.tableNames();
      const schemaSql = db.all("SELECT type, name, sql FROM sqlite_master WHERE tbl_name = 'backup_history' ORDER BY type, name");
      const broken: Migration = { ...backupHistoryJournalOrigin, up: (d) => { backupHistoryJournalOrigin.up(d); throw new Error('injected failure at the end of 13'); } };
      await expect(migrate(db, [...UP_TO_12, broken], { backupDir: path.join(dir, 'b1') })).rejects.toThrow(/injected failure/);
      expect(currentVersion(db)).toBe(12);
      expect(allRows(db)).toEqual(rows);
      expect(seqOf(db)).toBe(seq);
      expect(db.tableNames()).toEqual(tables);
      expect(db.rowCounts()).toEqual(counts);
      expect(db.all("SELECT type, name, sql FROM sqlite_master WHERE tbl_name = 'backup_history' ORDER BY type, name")).toEqual(schemaSql);
      // 0012's rule is still in force: no UNVERIFIED row from an attempt journal
      expect(() => insert(db, { attempt_id: uuid(), kind: 'manual', status: 'UNVERIFIED', origin: 'ATTEMPT_JOURNAL', started_at: T, finished_at: T2, file_name: name(9) })).toThrow();
      await migrate(db, MIGRATIONS, { backupDir: path.join(dir, 'b2') });
      expect(currentVersion(db)).toBe(13);
      expect(allRows(db)).toEqual(rows);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});

describe('backup_history after 0013: new rows allowed, old rules kept', () => {
  let dir: string;
  let db: DbAdapter;
  const fresh = async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh13-chk-'));
    db = DbAdapter.open(path.join(dir, 'h.sqlite'));
    await migrate(db, MIGRATIONS, { backupDir: path.join(dir, 'b') });
    expect(currentVersion(db)).toBe(13);
  };
  const done = () => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); };
  const journalRow = (o: Record<string, unknown> = {}) => ({
    attempt_id: uuid(), kind: 'manual', status: 'UNVERIFIED', origin: 'ATTEMPT_JOURNAL', started_at: T, finished_at: T2, file_name: name(1), file_bytes: 2048, actor_user_id: 1, ...o,
  });
  const row = () => db.get<any>('SELECT * FROM backup_history WHERE file_name = ?', [name(1)]);
  const verify = (extra = '') => db.run(`UPDATE backup_history SET status = 'VERIFIED', backup_id = ?, plaintext_bytes = 4096, plaintext_sha256 = '${SHA}',
    schema_version = 12, app_version = '1.0.0', kdf_n = 131072, kdf_r = 8, kdf_p = 1, verified_at = '${T2}'${extra} WHERE file_name = ?`, [uuid(), name(1)]);

  it('accepts UNVERIFIED from an attempt journal (with a start time) and its later upgrade to VERIFIED; origin and attempt id stay', async () => {
    await fresh();
    try {
      const r = journalRow();
      insert(db, r);
      expect(row()).toMatchObject({ status: 'UNVERIFIED', origin: 'ATTEMPT_JOURNAL', attempt_id: r.attempt_id, started_at: T });
      verify();
      expect(row()).toMatchObject({ status: 'VERIFIED', origin: 'ATTEMPT_JOURNAL', attempt_id: r.attempt_id, started_at: T, file_bytes: 2048 });
    } finally { done(); }
  });

  it('accepts the UNVERIFIED check code for such a row (neutral UNREADABLE_WITH_PASSWORD) without changing anything else', async () => {
    await fresh();
    try {
      insert(db, journalRow());
      const before = row();
      db.run("UPDATE backup_history SET last_check_at = ?, last_check_code = 'UNREADABLE_WITH_PASSWORD' WHERE file_name = ?", [T2, name(1)]);
      expect(row()).toEqual({ ...before, last_check_at: T2, last_check_code: 'UNREADABLE_WITH_PASSWORD' });
    } finally { done(); }
  });

  const stillRefused: Array<[string, Record<string, unknown>]> = [
    ['UNVERIFIED from an attempt journal without a start time', journalRow({ started_at: null })],
    ['UNVERIFIED from an attempt journal without a file', journalRow({ file_name: null })],
    ['UNVERIFIED from an attempt journal with verified_at', journalRow({ verified_at: T2 })],
    ['UNVERIFIED from an attempt journal with an error code', journalRow({ error_code: 'CORRUPT' })],
    ['UNVERIFIED from the engine', journalRow({ origin: 'ENGINE' })],
    ['UNVERIFIED with an unknown origin', journalRow({ origin: 'USER' })],
    ['VERIFIED from an attempt journal without facts', journalRow({ status: 'VERIFIED' })],
    ['INTERRUPTED from the engine', { attempt_id: uuid(), kind: 'manual', status: 'INTERRUPTED', origin: 'ENGINE', started_at: T, finished_at: T2 }],
    ['INTERRUPTED from a disk scan', { attempt_id: uuid(), kind: 'manual', status: 'INTERRUPTED', origin: 'DISK_SCAN', started_at: T, finished_at: T2 }],
    ['INTERRUPTED with a file', { attempt_id: uuid(), kind: 'manual', status: 'INTERRUPTED', origin: 'ATTEMPT_JOURNAL', started_at: T, finished_at: T2, file_name: name(1) }],
    ['FAILED from an attempt journal', { attempt_id: uuid(), kind: 'manual', status: 'FAILED', origin: 'ATTEMPT_JOURNAL', started_at: T, finished_at: T2, error_code: 'CORRUPT' }],
  ];
  for (const [what, r] of stillRefused) {
    it(`still refused: ${what}`, async () => {
      await fresh();
      try {
        expect(() => insert(db, r)).toThrow();
        expect(db.get<{ n: number }>('SELECT COUNT(*) n FROM backup_history')!.n).toBe(0);
      } finally { done(); }
    });
  }

  it('the update rules and the no-delete rule still hold after the rebuild', async () => {
    await fresh();
    try {
      insert(db, journalRow());
      insert(db, { attempt_id: uuid(), kind: 'manual', status: 'INTERRUPTED', origin: 'ATTEMPT_JOURNAL', started_at: T, finished_at: T2 });
      const refusedUpdates: string[] = [
        `UPDATE backup_history SET attempt_id = '${uuid()}' WHERE file_name = '${name(1)}'`,
        `UPDATE backup_history SET origin = 'DISK_SCAN' WHERE file_name = '${name(1)}'`,
        `UPDATE backup_history SET started_at = '${T2}' WHERE file_name = '${name(1)}'`,
        `UPDATE backup_history SET file_name = '${name(4)}' WHERE file_name = '${name(1)}'`,
        "UPDATE backup_history SET status = 'UNVERIFIED', file_name = 'x' WHERE status = 'INTERRUPTED'",
        "UPDATE backup_history SET status = 'UNVERIFIED' WHERE status = 'INTERRUPTED'",
      ];
      const before = db.all<any>('SELECT * FROM backup_history ORDER BY id');
      for (const sql of refusedUpdates) expect(() => db.run(sql), sql).toThrow(/BACKUP_HISTORY|constraint/i);
      expect(() => db.run('DELETE FROM backup_history')).toThrow(/never deleted/);
      expect(db.all<any>('SELECT * FROM backup_history ORDER BY id')).toEqual(before);
      // the permitted forms still work: mark deleted once
      db.run("UPDATE backup_history SET deleted_at = ?, deleted_reason = 'MISSING' WHERE file_name = ?", [T2, name(1)]);
      expect(row()).toMatchObject({ deleted_reason: 'MISSING' });
      // a deleted row is never revived to VERIFIED
      expect(() => verify()).toThrow();
    } finally { done(); }
  });

  it('upgrade to VERIFIED cannot change the journal attempt id or origin at the same time', async () => {
    await fresh();
    try {
      insert(db, journalRow());
      expect(() => verify(`, attempt_id = '${uuid()}'`)).toThrow(/BACKUP_HISTORY/);
      expect(() => verify(", origin = 'DISK_SCAN'")).toThrow(/BACKUP_HISTORY/);
      expect(row().status).toBe('UNVERIFIED');
    } finally { done(); }
  });
});
