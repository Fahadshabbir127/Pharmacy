/**
 * Phase 9A.4 (A+C): startup recovery state table (recoverAtStartup) on constructed states in temporary folders.
 * Crash states produced by really killing a process are covered in restore-crash.test.ts.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { openDatabase } from '../../server/db/open';
import { BackupLock } from '../../server/backup/lock';
import { backupLayout } from '../../server/backup/paths';
import { ensurePrivateDir } from '../../server/backup/privateDir';
import { recoverAtStartup, processStartupPendingAudits } from '../../server/backup/restoreRecovery';
import { restorePaths, type RestorePaths } from '../../server/backup/restoreSwap';
import { writeMarker, listRestoreFiles, incomingNameFor, markerNameFor, pendingNameFor, isRestoreFailure, type MarkerState, type Facts } from '../../server/backup/restoreMarker';
import { hashFile, stampFor, readHeaderAppId } from '../../server/backup/restoreStamp';
import { auditPrefix, countAuditRows } from '../../server/backup/restoreAuditPending';

const ID = '3f2b8c1e-9a4d-4c2b-8e1f-0a1b2c3d4e5f';
const OTHER = '11111111-2222-4333-8444-555555555555';
const SAFETY = 'pre-restore-2026-11-16T10-00-00-000Z.sqlite';
const BETTER_SQLITE3 = require.resolve('better-sqlite3');
let root: string;
let p: RestorePaths;
let live: Facts;
let restored: Facts;
let restoredFile: string;
const logs: string[] = [];
const opts = () => ({ dataDir: p.dataDir, dbFile: p.dbFile, log: (l: string) => { logs.push(l); } });

async function makeDb(file: string, category: string): Promise<void> {
  const { db } = await openDatabase(file, { backupDir: path.join(root, 'scratch'), log: () => undefined });
  db.run('INSERT INTO categories (name) VALUES (?)', [category]);
  db.close();
}
const setAppId = (file: string, v: number) => { const d = new Database(file); d.pragma(`application_id = ${v}`); d.close(); };
const cats = (file: string) => { const d = new Database(file, { readonly: true }); try { return (d.prepare('SELECT name FROM categories').all() as any[]).map((r) => r.name); } finally { d.close(); } };

beforeEach(async () => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'bt-recover-')));
  const data = path.join(root, 'data');
  fs.mkdirSync(data);
  p = restorePaths(data, path.join(data, 'pharmacy.sqlite'));
  fs.mkdirSync(p.backupDir, { recursive: true });
  await ensurePrivateDir(p.workDir);
  await makeDb(p.dbFile, 'LIVE');
  live = hashFile(p.dbFile);
  fs.copyFileSync(p.dbFile, path.join(p.backupDir, SAFETY));
  restoredFile = path.join(root, 'restored.sqlite');
  await makeDb(restoredFile, 'RESTORED');
  setAppId(restoredFile, stampFor(ID));
  restored = hashFile(restoredFile);
  logs.length = 0;
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const marker = (phase: MarkerState['phase'], over: Partial<MarkerState> = {}) => writeMarker(p.workDir, {
  restoreId: ID, phase, dbName: 'pharmacy.sqlite', incomingName: incomingNameFor('pharmacy.sqlite', ID), safetyName: SAFETY, originalAppId: 0,
  live: phase === 'PREPARED' ? null : live, incoming: phase === 'PREPARED' ? null : restored, issuedSequences: phase === 'PREPARED' ? null : [], actorUserId: 1, source: null, preserved: null, ...over,
});
const stop = async (code: string) => {
  const e = await recoverAtStartup(opts()).then(() => null, (x) => x);
  expect(isRestoreFailure(e), String(e)).toBe(true);
  expect(e.code).toBe(code);
};
const restoreFiles = () => { const l = listRestoreFiles(p.workDir); return [...l.markers, ...l.pendings].map((x) => x.name); };
const installRestored = () => { fs.copyFileSync(restoredFile, p.dbFile); };

describe('no restore files', () => {
  it('unstamped database -> normal start; nothing created', async () => {
    expect(await recoverAtStartup(opts())).toBe('none');
    expect(restoreFiles()).toEqual([]);
  });

  it('stamped database without markers (markers lost) -> STOP RESTORE_DB_STAMPED', async () => {
    setAppId(p.dbFile, stampFor(ID));
    await stop('RESTORE_DB_STAMPED');
  });

  it('stamp only in a non-empty WAL (header stale) is still detected (C1)', async () => {
    const script = `const D=require(${JSON.stringify(BETTER_SQLITE3)});const d=new D(${JSON.stringify(p.dbFile)});d.pragma('wal_autocheckpoint=0');d.transaction(()=>d.pragma('application_id=${stampFor(ID)}'))();process.exit(0);`;
    expect(spawnSync(process.execPath, ['-e', script]).status).toBe(0);
    expect(readHeaderAppId(p.dbFile)).toBe(0);
    await stop('RESTORE_DB_STAMPED');
  });

  it('missing database: first start when there is no restore evidence; STOP with any restore artifact', async () => {
    fs.rmSync(p.dbFile);
    fs.rmSync(path.join(p.backupDir, SAFETY));
    fs.writeFileSync(path.join(p.backupDir, 'pre-migration-v1-to-v11-x.sqlite'), 'x'); // unrelated copies are not evidence
    fs.mkdirSync(path.join(p.backupDir, 'encrypted'));
    fs.writeFileSync(path.join(p.backupDir, 'encrypted', 'manual-x.btbackup'), 'x');
    expect(await recoverAtStartup(opts())).toBe('none');
    for (const [dir, name] of [[p.backupDir, SAFETY], [p.backupDir, `recovery-displaced-${ID}-a7-001.sqlite`], [p.dataDir, `pharmacy.sqlite.restore-${ID}.incoming`], [p.workDir, pendingNameFor(ID)]]) {
      fs.writeFileSync(path.join(dir, name), 'x');
      await stop('RESTORE_EVIDENCE_WITHOUT_DB');
      fs.rmSync(path.join(dir, name));
    }
  });
});

describe('marker and pending-file rules', () => {
  it('markers of two different restores -> STOP RESTORE_MARKERS_AMBIGUOUS, nothing deleted', async () => {
    marker('SAFETY_READY');
    marker('SAFETY_READY', { restoreId: OTHER, incomingName: incomingNameFor('pharmacy.sqlite', OTHER) });
    await stop('RESTORE_MARKERS_AMBIGUOUS');
    expect(restoreFiles()).toHaveLength(2);
  });

  it('only invalid markers -> STOP RESTORE_MARKERS_INVALID; a malformed marker-like name -> STOP; files kept', async () => {
    fs.writeFileSync(path.join(p.workDir, markerNameFor(ID, 1)), 'damaged');
    await stop('RESTORE_MARKERS_INVALID');
    expect(fs.readFileSync(path.join(p.workDir, markerNameFor(ID, 1)), 'utf8')).toBe('damaged');
    fs.rmSync(path.join(p.workDir, markerNameFor(ID, 1)));
    fs.writeFileSync(path.join(p.workDir, `restore-${ID.toUpperCase()}-0001.marker.json`), '{}');
    await stop('RESTORE_MARKERS_INVALID');
  });

  it('invalid pending record of the SAME restore as an active marker -> STOP', async () => {
    marker('SAFETY_READY');
    fs.writeFileSync(path.join(p.workDir, pendingNameFor(ID)), 'garbage');
    await stop('RESTORE_AUDIT_PENDING_INVALID');
    expect(fs.readFileSync(path.join(p.workDir, pendingNameFor(ID)), 'utf8')).toBe('garbage');
  });

  it('invalid pending record without a marker -> startup continues; record kept; warning after init', async () => {
    fs.writeFileSync(path.join(p.workDir, pendingNameFor(ID)), 'garbage');
    expect(await recoverAtStartup(opts())).toBe('pending-only');
    const { db } = await openDatabase(p.dbFile, { backupDir: p.backupDir, log: () => undefined });
    await processStartupPendingAudits(db, opts());
    db.close();
    expect(fs.readFileSync(path.join(p.workDir, pendingNameFor(ID)), 'utf8')).toBe('garbage');
    expect(logs.join('\n')).toContain(`RESTORE_AUDIT_PENDING_INVALID restoreId=${ID}`);
  });

  it('the shared lock cannot be taken -> STOP RESTORE_LOCK_UNAVAILABLE (no in-process fallback)', async () => {
    marker('SAFETY_READY');
    const lock = await BackupLock.acquire(backupLayout(p.dataDir, p.dbFile));
    try { await stop('RESTORE_LOCK_UNAVAILABLE'); } finally { lock.release(); }
    expect(restoreFiles()).toHaveLength(1);
  });

  it('a crash between link and unlink of a marker is resolved, then recovery proceeds', async () => {
    const m = marker('SAFETY_READY');
    fs.linkSync(path.join(p.workDir, markerNameFor(ID, m.seq)), path.join(p.workDir, `${markerNameFor(ID, m.seq)}.tmp`));
    expect(await recoverAtStartup(opts())).toBe('cleaned');
    expect(fs.readdirSync(p.workDir).filter((n) => n.startsWith('restore-'))).toEqual([]);
  });
});

describe('state decisions', () => {
  it('PREPARED + unstamped database -> cleaned (incoming leftover removed, safety copy kept)', async () => {
    marker('PREPARED');
    fs.writeFileSync(path.join(p.dataDir, incomingNameFor('pharmacy.sqlite', ID)), 'partial');
    expect(await recoverAtStartup(opts())).toBe('cleaned');
    expect(fs.readdirSync(p.dataDir).sort()).toEqual(['backups', 'pharmacy.sqlite']);
    expect(fs.existsSync(path.join(p.backupDir, SAFETY))).toBe(true);
    expect(restoreFiles()).toEqual([]);
  });

  it('PREPARED + database stamped by this restore -> STOP (the safety copy binding is unknown)', async () => {
    marker('PREPARED');
    installRestored();
    await stop('RESTORE_DB_STAMPED');
  });

  it('SAFETY_READY + database is exactly the old live one -> cleaned; with the safety copy missing -> STOP', async () => {
    marker('SAFETY_READY');
    fs.rmSync(path.join(p.backupDir, SAFETY));
    await stop('RESTORE_SAFETY_COPY_INVALID');
    expect(restoreFiles()).toHaveLength(1);
    fs.copyFileSync(p.dbFile, path.join(p.backupDir, SAFETY));
    expect(await recoverAtStartup(opts())).toBe('cleaned');
    expect(restoreFiles()).toEqual([]);
    expect(hashFile(p.dbFile)).toEqual(live);
  });

  for (const [label, setup] of [
    ['stamped by this restore', () => installRestored()],
    ['missing', () => fs.rmSync(p.dbFile)],
    ['damaged (not SQLite)', () => fs.writeFileSync(p.dbFile, Buffer.alloc(16384, 9))],
  ] as const) {
    it(`REPLACED + database ${label} -> verified rollback; current file preserved; pending audit written after init`, async () => {
      marker('REPLACED');
      const before = fs.existsSync(p.dbFile) ? hashFile(p.dbFile) : null;
      setup();
      const current = fs.existsSync(p.dbFile) ? hashFile(p.dbFile) : null;
      expect(await recoverAtStartup(opts())).toBe('rolled-back');
      expect(hashFile(p.dbFile)).toEqual(live);
      expect(cats(p.dbFile)).toEqual(['LIVE']);
      expect(fs.existsSync(path.join(p.backupDir, SAFETY))).toBe(true);
      const displaced = fs.readdirSync(p.backupDir).filter((n) => n.startsWith(`recovery-displaced-${ID}-startup-001.sqlite`));
      if (current) expect(hashFile(path.join(p.backupDir, `recovery-displaced-${ID}-startup-001.sqlite`))).toEqual(current);
      else expect(displaced).toEqual([]);
      expect(listRestoreFiles(p.workDir).markers).toEqual([]);
      expect(listRestoreFiles(p.workDir).pendings.map((x) => x.id)).toEqual([ID]);
      const { db } = await openDatabase(p.dbFile, { backupDir: p.backupDir, log: () => undefined });
      await processStartupPendingAudits(db, opts());
      expect(countAuditRows(db, ID)).toBe(1);
      db.close();
      expect(listRestoreFiles(p.workDir).pendings).toEqual([]);
      void before;
    }, 60_000);
  }

  it('REPLACED + database stamped by ANOTHER restore -> STOP RESTORE_DB_STAMPED', async () => {
    marker('REPLACED');
    installRestored();
    setAppId(p.dbFile, stampFor(OTHER));
    await stop('RESTORE_DB_STAMPED');
  });

  it('SAFETY_READY + an intact foreign database (no stamp, not old, not incoming, no audit row) -> STOP RESTORE_DB_FOREIGN; nothing changed', async () => {
    marker('SAFETY_READY');
    await makeDb(path.join(root, 'foreign.sqlite'), 'FOREIGN');
    fs.copyFileSync(path.join(root, 'foreign.sqlite'), p.dbFile);
    const before = hashFile(p.dbFile);
    await stop('RESTORE_DB_FOREIGN');
    expect(hashFile(p.dbFile)).toEqual(before);
    expect(fs.readdirSync(p.backupDir).filter((n) => n.startsWith('recovery-displaced-'))).toEqual([]);
  });

  async function committedRestored(over: { audit?: number; appId?: number; seq?: number } = {}) {
    installRestored();
    const d = new Database(p.dbFile);
    for (let i = 0; i < (over.audit ?? 1); i++) d.prepare("INSERT INTO audit_logs (action_type, description) VALUES ('BACKUP_RESTORE', ?)").run(`${auditPrefix(ID)} Restored`);
    d.prepare("INSERT INTO invoice_sequences (tenant_id, next_value, updated_at) VALUES (1, ?, 'x') ON CONFLICT(tenant_id) DO UPDATE SET next_value = excluded.next_value").run(over.seq ?? 1005);
    d.pragma(`application_id = ${over.appId ?? 0}`);
    d.close();
  }

  it('REPLACED/FINALIZED + complete commit evidence -> completed (markers removed, restored data kept)', async () => {
    marker('FINALIZED', { issuedSequences: [{ tenant_id: 1, next_value: 1005 }] });
    await committedRestored();
    expect(await recoverAtStartup(opts())).toBe('completed');
    expect(cats(p.dbFile)).toEqual(['RESTORED']);
    expect(restoreFiles()).toEqual([]);
  });

  for (const [label, over] of [['two audit rows', { audit: 2 }], ['stamp still set', { appId: stampFor(ID) }], ['sequences lower than issued', { seq: 1000 }]] as const) {
    it(`contradictory commit evidence (${label}) -> STOP RESTORE_DB_CONTRADICTION, nothing changed`, async () => {
      marker('REPLACED', { issuedSequences: [{ tenant_id: 1, next_value: 1005 }] });
      await committedRestored(over);
      const before = hashFile(p.dbFile);
      await stop('RESTORE_DB_CONTRADICTION');
      expect(hashFile(p.dbFile)).toEqual(before);
    });
  }

  it('FINALIZED without commit evidence -> STOP (a rollback would discard committed work)', async () => {
    marker('FINALIZED');
    installRestored();
    await stop('RESTORE_DB_CONTRADICTION');
  });
});
