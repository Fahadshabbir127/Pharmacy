/**
 * Phase 9A.4 A+C audit fixes, regression tests:
 *   H1 - a failure AFTER the live file was replaced (folder sync, step callback) never enters the "nothing was
 *        replaced" path: the restored, stamped file is never served; verified rollback, or fatal with evidence kept.
 *   M1 - the REPLACED marker cannot be published (RestoreFailure or raw ENOSPC): rollback or fatal; never a running
 *        server with a closed adapter (restoreFailureIsFatal is the server's rule).
 *   M2 - a completed rollback whose marker cleanup failed is recognised at the next start (exact evidence only),
 *        even after the database was used; every other contradiction still stops.
 * Isolated temporary databases only; failures injected through the internal `deps` parameter.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { openDatabase } from '../../server/db/open';
import type { DbAdapter } from '../../server/db/adapter';
import { BackupLock } from '../../server/backup/lock';
import { backupLayout } from '../../server/backup/paths';
import { ensurePrivateDir } from '../../server/backup/privateDir';
import { performRestore, restorePaths, restoreFailureIsFatal, REAL_DEPS, type RestoreDeps, type RestoreEnv, type RestorePaths } from '../../server/backup/restoreSwap';
import { recoverAtStartup, processStartupPendingAudits } from '../../server/backup/restoreRecovery';
import { listRestoreFiles, writeMarker, markerNameFor, incomingNameFor, RestoreFailure, REAL_IO, type MarkerState, type Facts } from '../../server/backup/restoreMarker';
import { writePending, auditPrefix } from '../../server/backup/restoreAuditPending';
import { hashFile, readHeaderAppId, isReservedAppId, stampFor } from '../../server/backup/restoreStamp';

let root: string;
let p: RestorePaths;
let lock: BackupLock | null;
let current: DbAdapter;
const logs: string[] = [];

async function makeDb(file: string, cat: string): Promise<Buffer> {
  const { db } = await openDatabase(file, { backupDir: path.join(root, 'scratch'), log: () => undefined });
  db.run('INSERT INTO categories (name) VALUES (?)', [cat]);
  db.close();
  return fs.readFileSync(file);
}
const cats = (db: DbAdapter) => db.all<{ name: string }>('SELECT name FROM categories ORDER BY name').map((r) => r.name);
const appIdOf = (db: DbAdapter) => db.get<{ v: number }>('SELECT application_id AS v FROM pragma_application_id')!.v;
const rows = (db: DbAdapter, types: string[]) => db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM audit_logs WHERE action_type IN (${types.map(() => '?').join(',')})`, types)!.n;
const ROLLBACK_TYPES = ['RESTORE_ROLLED_BACK_AT_STARTUP', 'RESTORE_ROLLED_BACK_AFTER_OPEN_FAILURE'];

beforeEach(async () => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'bt-fixpaths-')));
  const data = path.join(root, 'data');
  fs.mkdirSync(data);
  p = restorePaths(data, path.join(data, 'pharmacy.sqlite'));
  fs.mkdirSync(p.backupDir, { recursive: true });
  await ensurePrivateDir(p.workDir);
  await makeDb(p.dbFile, 'LIVE');
  current = (await openDatabase(p.dbFile, { backupDir: p.backupDir, log: () => undefined })).db;
  lock = await BackupLock.acquire(backupLayout(p.dataDir, p.dbFile));
  logs.length = 0;
});
afterEach(() => {
  try { if (current?.isOpen) current.close(); } catch { /* closed */ }
  lock?.release();
  lock = null;
  fs.rmSync(root, { recursive: true, force: true });
});

const env = (over: Partial<RestoreEnv> = {}): RestoreEnv => ({
  paths: p, getDb: () => current, setDb: (d) => { current = d; },
  openDb: async (f) => (await openDatabase(f, { backupDir: p.backupDir, log: () => undefined })).db,
  log: (l) => { logs.push(l); }, ...over,
});
const deps = (over: Partial<RestoreDeps> = {}): RestoreDeps => ({ ...REAL_DEPS, freeBytes: async () => 1e15, ...over });
/** the restore request (or the process) ended: the lock it held is released, as BackupRuntime.exclusive / the OS do */
const requestEnded = () => { lock?.release(); lock = null; };
const err = (code: string) => Object.assign(new Error(`injected ${code}`), { code });
const backup = () => makeDb(path.join(root, `src-${Math.random().toString(16).slice(2)}.sqlite`), 'RESTORED');
const req = (buffer: Buffer) => ({ buffer, actorUserId: 1, actorName: 'Owner', ip: '127.0.0.1', userAgent: 'test' });
const restoreFiles = () => { const l = listRestoreFiles(p.workDir); return [...l.markers, ...l.markerTmps, ...l.pendings, ...l.pendingTmps].map((x) => x.name); };
const run = (e: RestoreEnv, d: RestoreDeps) => performRestore(e, req(fs.readFileSync(path.join(root, 'b.sqlite'))), d).then(() => null, (x) => x);
async function prepareBackup() { fs.writeFileSync(path.join(root, 'b.sqlite'), await backup()); }

/** the common checks after a post-replacement failure that was rolled back in-process */
function expectRolledBackInProcess(e: any, code: string) {
  expect(e).toBeInstanceOf(RestoreFailure);
  expect(e.code).toBe(code);
  expect(e.fatal).toBe(false);
  expect(restoreFailureIsFatal(e, current.isOpen)).toBe(false);
  expect(current.isOpen).toBe(true);
  expect(cats(current)).toEqual(['LIVE']);                 // the previous database is active again
  expect(isReservedAppId(appIdOf(current))).toBe(false);   // never the stamped restored file
  expect(rows(current, ['BACKUP_RESTORE'])).toBe(0);
  expect(rows(current, ROLLBACK_TYPES)).toBe(1);
  expect(restoreFiles()).toEqual([]);
  expect(fs.readdirSync(p.backupDir).filter((n) => n.startsWith('pre-restore-'))).toHaveLength(1);
  const displaced = fs.readdirSync(p.backupDir).filter((n) => /^recovery-displaced-.*\.sqlite$/.test(n));
  expect(displaced).toHaveLength(1);
  expect(isReservedAppId(readHeaderAppId(path.join(p.backupDir, displaced[0]))!)).toBe(true); // restored file kept, stamped
  // the pre-replacement handler (which reopens p.dbFile and deletes markers) was not used
  expect(logs.join('\n')).toContain('a step after replacing the database failed');
  expect(logs.join('\n')).not.toContain('cleanup after a failed restore');
  expect(fs.readdirSync(p.workDir).filter((n) => n.endsWith('.tmp'))).toEqual([]);
}

describe('H1: failures after the rename never take the "nothing was replaced" path', () => {
  it('rename succeeds, then the folder sync throws -> verified rollback in process (RESTORE_ROLLED_BACK); a later start is clean', async () => {
    await prepareBackup();
    const e = await run(env(), deps({ syncDir: (d) => { if (d === p.dataDir) throw err('EIO'); } }));
    expectRolledBackInProcess(e, 'RESTORE_ROLLED_BACK');
    current.close();
    expect(await recoverAtStartup({ dataDir: p.dataDir, dbFile: p.dbFile, log: () => undefined })).toBe('none');
  }, 60_000);

  it('rename succeeds, then the post-rename step callback throws -> verified rollback in process', async () => {
    await prepareBackup();
    const e = await run(env(), deps({ onStep: (s) => { if (s === 'replaced') throw err('EIO'); } }));
    expectRolledBackInProcess(e, 'RESTORE_ROLLED_BACK');
  }, 60_000);

  it('rollback impossible (safety copy changed) -> fatal, adapter closed, evidence kept; the next start stops with the accurate code', async () => {
    await prepareBackup();
    const e = await run(env(), deps({ syncDir: (d) => {
      if (d !== p.dataDir) return;
      const sc = fs.readdirSync(p.backupDir).find((n) => n.startsWith('pre-restore-'))!;
      fs.appendFileSync(path.join(p.backupDir, sc), 'tamper');
      throw err('EIO');
    } }));
    expect(e.code).toBe('RESTORE_SAFETY_COPY_INVALID');
    expect(e.fatal).toBe(true);
    expect(current.isOpen).toBe(false);                                   // the server would answer and exit
    expect(restoreFailureIsFatal(e, current.isOpen)).toBe(true);
    const l = listRestoreFiles(p.workDir);
    expect(l.markers.length).toBeGreaterThanOrEqual(2);                   // SAFETY_READY (+ RECOVERING) kept
    const id = l.markers[0].id;
    expect(readHeaderAppId(p.dbFile)).toBe(stampFor(id));                 // restored file in place, never served
    const before = hashFile(p.dbFile);
    requestEnded();
    await expect(recoverAtStartup({ dataDir: p.dataDir, dbFile: p.dbFile, log: () => undefined })).rejects.toMatchObject({ code: 'RESTORE_SAFETY_COPY_INVALID' });
    expect(hashFile(p.dbFile)).toEqual(before);                           // nothing overwritten
  }, 60_000);
});

describe('M1: the REPLACED marker cannot be published', () => {
  it('RestoreFailure (link EEXIST) -> verified rollback in process; no stray temporary marker', async () => {
    await prepareBackup();
    let links = 0;
    const e = await run(env(), deps({ io: { ...REAL_IO, linkSync: (a: fs.PathLike, b: fs.PathLike) => { if (++links === 4) throw err('EEXIST'); fs.linkSync(a, b); } } }));
    expectRolledBackInProcess(e, 'RESTORE_ROLLED_BACK');
  }, 60_000);

  it('raw ENOSPC once (REPLACED only) -> verified rollback in process', async () => {
    await prepareBackup();
    let failed = false;
    const e = await run(env(), deps({ io: { ...REAL_IO, openSync: ((f: fs.PathLike, fl: any, m?: any) => {
      if (!failed && /-0003\.marker\.json\.tmp$/.test(String(f))) { failed = true; throw err('ENOSPC'); }
      return fs.openSync(f, fl, m);
    }) as any } }));
    expectRolledBackInProcess(e, 'RESTORE_ROLLED_BACK');
  }, 60_000);

  it('raw ENOSPC on every marker after the replacement -> fatal (adapter closed, never kept running); startup recovery rolls back', async () => {
    await prepareBackup();
    const e = await run(env(), deps({ io: { ...REAL_IO, openSync: ((f: fs.PathLike, fl: any, m?: any) => {
      const mm = /-(\d{4})\.marker\.json\.tmp$/.exec(String(f));
      if (mm && Number(mm[1]) >= 3) throw err('ENOSPC');
      return fs.openSync(f, fl, m);
    }) as any } }));
    expect(e.code).toBe('RESTORE_DISK_SPACE');
    expect(e.fatal).toBe(true);
    expect(current.isOpen).toBe(false);
    expect(restoreFailureIsFatal(e, current.isOpen)).toBe(true);
    expect(listRestoreFiles(p.workDir).markers.map((m) => m.seq)).toEqual([1, 2]); // PREPARED + SAFETY_READY kept
    requestEnded();
    expect(await recoverAtStartup({ dataDir: p.dataDir, dbFile: p.dbFile, log: () => undefined })).toBe('rolled-back');
    const { db } = await openDatabase(p.dbFile, { backupDir: p.backupDir, log: () => undefined });
    expect(cats(db)).toEqual(['LIVE']);
    db.close();
  }, 60_000);

  it('the server rule: a closed active adapter is always fatal; otherwise the failure decides', () => {
    const nonFatal = new RestoreFailure('RESTORE_FAILED');
    const fatal = Object.assign(new RestoreFailure('RESTORE_ROLLBACK_FAILED'), { fatal: true });
    expect(restoreFailureIsFatal(nonFatal, false)).toBe(true);
    expect(restoreFailureIsFatal(new Error('raw'), false)).toBe(true);
    expect(restoreFailureIsFatal(nonFatal, true)).toBe(false);
    expect(restoreFailureIsFatal(fatal, true)).toBe(true);
    expect(restoreFailureIsFatal(new Error('raw'), true)).toBe(false);
  });
});

describe('M2: a completed rollback whose marker cleanup failed', () => {
  async function a7WithFailingMarkerDeletion(failOnNth: number | 'all') {
    await prepareBackup();
    let opens = 0;
    let markerUnlinks = 0;
    const e = await run(env({ openDb: async (f) => { if (++opens === 1) throw new Error('migration failed'); return (await openDatabase(f, { backupDir: p.backupDir, log: () => undefined })).db; } }),
      deps({ io: { ...REAL_IO, unlinkSync: (f: fs.PathLike) => {
        if (/\.marker\.json$/.test(String(f))) { markerUnlinks++; if (failOnNth === 'all' || markerUnlinks === failOnNth) throw err('EIO'); }
        fs.unlinkSync(f);
      } } }));
    expect(e.code).toBe('RESTORE_OPEN_FAILED');
    expect(current.isOpen).toBe(true);
    expect(cats(current)).toEqual(['LIVE']);
    expect(listRestoreFiles(p.workDir).markers.length).toBeGreaterThan(0); // ROLLED_BACK (at least) remains
    // the database is used afterwards (it is no longer byte-identical to the pre-restore copy)
    current.run("INSERT INTO categories (name) VALUES ('AFTER ROLLBACK')");
    current.close();
    requestEnded();
  }

  for (const [label, nth] of [['every deletion fails', 'all'], ['deletion fails part-way (some markers already gone)', 3]] as const) {
    it(`${label} -> the next start recognises the completed rollback (no false contradiction), keeps the data, and is idempotent`, async () => {
      await a7WithFailingMarkerDeletion(nth);
      const o = { dataDir: p.dataDir, dbFile: p.dbFile, log: (l: string) => { logs.push(l); } };
      expect(await recoverAtStartup(o)).toBe('rollback-finalized');
      expect(listRestoreFiles(p.workDir).markers).toEqual([]);
      const { db } = await openDatabase(p.dbFile, { backupDir: p.backupDir, log: () => undefined });
      expect(cats(db)).toEqual(['AFTER ROLLBACK', 'LIVE']);          // nothing reinstalled
      await processStartupPendingAudits(db, o);
      expect(rows(db, ROLLBACK_TYPES)).toBe(1);
      db.close();
      expect(await recoverAtStartup(o)).toBe('none');                 // idempotent
    }, 60_000);
  }
});

describe('M2: exact evidence rules on constructed states', () => {
  const ID = '3f2b8c1e-9a4d-4c2b-8e1f-0a1b2c3d4e5f';
  const OTHER = '11111111-2222-4333-8444-555555555555';
  const SAFETY = 'pre-restore-2026-11-16T10-00-00-000Z.sqlite';
  let live: Facts;
  beforeEach(() => {
    current.close();
    live = hashFile(p.dbFile);
    fs.copyFileSync(p.dbFile, path.join(p.backupDir, SAFETY));
    lock?.release();
    lock = null;
    const base: MarkerState = { restoreId: ID, phase: 'PREPARED', dbName: 'pharmacy.sqlite', incomingName: incomingNameFor('pharmacy.sqlite', ID), safetyName: SAFETY, originalAppId: 0,
      live: null, incoming: null, issuedSequences: null, actorUserId: 1, source: null, preserved: null };
    writeMarker(p.workDir, base);
    const full = { ...base, live, incoming: { size: 1, sha256: 'b'.repeat(64) }, issuedSequences: [] };
    writeMarker(p.workDir, { ...full, phase: 'SAFETY_READY' });
    writeMarker(p.workDir, { ...full, phase: 'RECOVERING', source: 'startup' });
    writeMarker(p.workDir, { ...full, phase: 'ROLLED_BACK', source: 'startup' });
    // the database was used after the rollback
    const d = new Database(p.dbFile); d.prepare("INSERT INTO categories (name) VALUES ('LATER')").run(); d.close();
  });
  const opts = () => ({ dataDir: p.dataDir, dbFile: p.dbFile, log: () => undefined });
  const pend = (id = ID) => writePending(p.workDir, { restoreId: id, event: 'RESTORE_ROLLED_BACK_AT_STARTUP', source: 'startup', rolledBackAt: '2026-11-16T10:00:00.000Z', actorUserId: 1, safetyName: SAFETY, displacedNames: [] });
  const auditRow = (type: string, id = ID) => { const d = new Database(p.dbFile); d.prepare('INSERT INTO audit_logs (action_type, description) VALUES (?, ?)').run(type, `${auditPrefix(id)} x`); d.close(); };
  const stop = async () => expect(recoverAtStartup(opts())).rejects.toMatchObject({ code: 'RESTORE_DB_CONTRADICTION' });
  /** the database-internal proof the A7 flow writes into the reopened database (F1: mandatory for a used database) */
  const a7Row = (id = ID) => auditRow('RESTORE_ROLLED_BACK_AFTER_OPEN_FAILURE', id);
  const evidenceFiles = () => fs.readdirSync(p.workDir).filter((n) => n.startsWith('restore-')).sort();

  it('F1: a valid pending record ALONE (used, readable, intact, unstamped database, no rollback row) -> STOP; markers and pending record kept', async () => {
    pend();
    const before = evidenceFiles();
    expect(before).toContain(`restore-${ID}.audit-pending.json`);
    expect(before.filter((n) => n.endsWith('.marker.json'))).toHaveLength(4);
    const dbBefore = hashFile(p.dbFile);
    await stop();
    expect(evidenceFiles()).toEqual(before);           // nothing deleted
    expect(hashFile(p.dbFile)).toEqual(dbBefore);      // nothing installed or changed
  });
  it('F1: the same state WITH exactly one database-internal A7 rollback row -> finalized; the pending audit is processed afterwards', async () => {
    pend();
    a7Row();
    expect(await recoverAtStartup(opts())).toBe('rollback-finalized');
    expect(listRestoreFiles(p.workDir).markers).toEqual([]);
    expect(await recoverAtStartup(opts())).toBe('pending-only');
  });
  it('F1: a rollback row with the startup event (not the A7 event) does not qualify -> STOP', async () => {
    pend();
    auditRow('RESTORE_ROLLED_BACK_AT_STARTUP');
    await stop();
  });
  it('F1: a valid pending record plus an A7 row of ANOTHER restore does not qualify -> STOP', async () => {
    pend();
    a7Row(OTHER);
    await stop();
  });
  it('exactly one rollback audit row of this restore -> finalized', async () => {
    auditRow('RESTORE_ROLLED_BACK_AFTER_OPEN_FAILURE');
    expect(await recoverAtStartup(opts())).toBe('rollback-finalized');
    expect(await recoverAtStartup(opts())).toBe('none');
  });
  it('no evidence -> STOP', async () => { await stop(); });
  it('a rollback row of ANOTHER restore does not qualify -> STOP', async () => { auditRow('RESTORE_ROLLED_BACK_AT_STARTUP', OTHER); await stop(); });
  it('a pending record of ANOTHER restore does not qualify -> STOP', async () => { pend(OTHER); await stop(); });
  it('an unrelated audit row type with this restore id does not qualify -> STOP', async () => { auditRow('PRODUCT_EDIT'); await stop(); });
  it('a stamped live database does not qualify -> STOP', async () => {
    pend();
    a7Row();
    const d = new Database(p.dbFile); d.pragma(`application_id = ${stampFor(ID)}`); d.close();
    await stop();
  });
  it('duplicate rollback rows -> STOP', async () => { auditRow('RESTORE_ROLLED_BACK_AT_STARTUP'); auditRow('RESTORE_ROLLED_BACK_AFTER_OPEN_FAILURE'); await stop(); });
  it('two A7 rollback rows of this restore (with a valid pending record) -> STOP', async () => { pend(); a7Row(); a7Row(); await stop(); });
  it('a BACKUP_RESTORE row of this restore (contradicts a rollback) -> STOP', async () => { pend(); a7Row(); auditRow('BACKUP_RESTORE'); await stop(); });
  it('a damaged marker file of this restore next to the valid ones -> STOP; nothing deleted', async () => {
    pend();
    a7Row();
    fs.writeFileSync(path.join(p.workDir, markerNameFor(ID, 9)), 'damaged');
    await stop();
    expect(listRestoreFiles(p.workDir).markers).toHaveLength(5);
  });
  it('an invalid pending record of this restore -> STOP (existing rule)', async () => {
    fs.writeFileSync(path.join(p.workDir, `restore-${ID}.audit-pending.json`), 'garbage');
    await expect(recoverAtStartup(opts())).rejects.toMatchObject({ code: 'RESTORE_AUDIT_PENDING_INVALID' });
  });
  it('the database still equals the old live file -> the normal ROLLED_BACK cleanup (unchanged behaviour)', async () => {
    fs.copyFileSync(path.join(p.backupDir, SAFETY), p.dbFile);
    for (const ext of ['-wal', '-shm']) fs.rmSync(`${p.dbFile}${ext}`, { force: true });
    pend();
    expect(hashFile(p.dbFile)).toEqual(live);
    expect(await recoverAtStartup(opts())).toBe('rolled-back');
  });
});
