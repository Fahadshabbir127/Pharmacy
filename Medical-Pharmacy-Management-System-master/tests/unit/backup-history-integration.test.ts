/**
 * Phase 9B M1b: backup history wired into the engine and the runtime (server/backup/engine.ts hooks,
 * server/backup/historyRecorder.ts, BackupRuntime history option and reconcileHistory()).
 *
 * D1: recording and reconciliation run under the same backup lock, so a reconciliation never sees a freshly published
 *     file before its VERIFIED engine row exists (the engine attempt's id, start time, actor and cleanup count are kept).
 * D2: a history write that fails (clock moved backwards, database closed, ...) never fails a published backup; it is
 *     logged with a code and stage only, and the next reconciliation brings the file back as UNVERIFIED.
 * Temporary folders and databases only.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { DbAdapter } from '../../server/db/adapter';
import { migrate } from '../../server/db/migrate';
import { MIGRATIONS } from '../../server/db/migrations';
import { BackupRuntime } from '../../server/backup/runtime';
import { createBackup, type CreateBackupResult, type WorkerEntry } from '../../server/backup/engine';
import { BackupLock } from '../../server/backup/lock';
import { backupLayout, type BackupLayout } from '../../server/backup/paths';
import { ensurePrivateDir } from '../../server/backup/privateDir';
import { discoveredAttemptId, lastVerified, reconcile, HISTORY_KINDS } from '../../server/backup/history';
import { historyErrorCode, recordFailed, recordPublished } from '../../server/backup/historyRecorder';
import { BackupError } from '../../server/backup/errors';

const FAST = { N: 2 ** 15, r: 8, p: 1 };
const SECRET = 'History-Pass 9';
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const TSX_LOADER = pathToFileURL(createRequire(__filename).resolve('tsx')).href;
const HELPERS = path.join(__dirname, '..', 'helpers');
const faulty = (fault: string, extra: Record<string, unknown> = {}): WorkerEntry => ({ file: path.join(HELPERS, 'backup-worker-faulty.ts'), execArgv: ['--import', TSX_LOADER], workerData: { manual: true, fault, ...extra } });

let root: string;
let layout: BackupLayout;
let db: DbAdapter;
let logs: string[];
const extraDbs: DbAdapter[] = [];

const runtime = (extra: Partial<ConstructorParameters<typeof BackupRuntime>[0]> = {}) =>
  new BackupRuntime({ dataDir: root, dbFile: layout.dbFile, appVersion: '1.0.0', log: (l) => logs.push(l), history: { getDb: () => db }, ...extra });
const rows = (d: DbAdapter = db) => d.all<any>('SELECT * FROM backup_history ORDER BY id');
const rowOf = (name: string, d: DbAdapter = db) => d.get<any>('SELECT * FROM backup_history WHERE file_name = ?', [name]);
const lockFree = async () => { const l = await BackupLock.acquire(layout); l.release(); };
async function freshDb(file: string): Promise<DbAdapter> {
  const d = DbAdapter.open(file);
  await migrate(d, MIGRATIONS, { backupDir: layout.backupsDir });
  extraDbs.push(d);
  return d;
}
/** a published-looking engine result (for the recorder's own tests; no file needed) */
const fakeResult = (kind: string, o: Partial<CreateBackupResult> = {}): CreateBackupResult => ({
  name: `${kind}-20261201T100500Z-${crypto.randomBytes(4).toString('hex')}.btbackup`, path: '/not/used', backupId: crypto.randomUUID(),
  createdAt: '2026-12-01T10:04:59.123Z', kind: kind as CreateBackupResult['kind'], fileBytes: 2048, plaintextBytes: 4096,
  plaintextSha256: crypto.randomBytes(32).toString('hex'), dataRecords: 3, schemaVersion: 12, rowCounts: {}, kdf: FAST, durationMs: 1200, cleanupPending: 0, ...o,
});
const ctx = () => ({ attemptId: crypto.randomUUID(), startedAt: '2026-12-01T10:04:58.000Z', actorUserId: 5 });

beforeEach(async () => {
  logs = [];
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'bt-hist-int-')));
  layout = backupLayout(root, path.join(root, 'pharmacy.sqlite'));
  db = DbAdapter.open(layout.dbFile);
  await migrate(db, MIGRATIONS, { backupDir: layout.backupsDir });
  db.run("CREATE TABLE IF NOT EXISTS m1b_probe (id INTEGER PRIMARY KEY, v TEXT)");
  db.run("INSERT INTO m1b_probe (v) VALUES ('a'), ('b')");
});
afterEach(async () => {
  vi.useRealTimers();
  for (const d of extraDbs.splice(0)) { try { d.close(); } catch { /* closed */ } }
  try { db.close(); } catch { /* closed */ }
  fs.rmSync(root, { recursive: true, force: true });
});

describe('successful recording (runtime -> engine -> history)', () => {
  it('a published backup gets a VERIFIED/ENGINE row with the attempt id, start time, actor, cleanup count and app version', async () => {
    const r = await runtime().runBackup({ secret: SECRET, kind: 'manual', kdf: FAST, actorUserId: 7 });
    expect(r.history).toBe('inserted');
    expect(r.attemptId).toMatch(UUID_V4);
    expect(fs.existsSync(r.path)).toBe(true);
    const row = rowOf(r.name);
    expect(row).toMatchObject({
      attempt_id: r.attemptId, started_at: r.startedAt, actor_user_id: 7, status: 'VERIFIED', origin: 'ENGINE', kind: 'manual',
      backup_id: r.backupId, file_bytes: r.fileBytes, plaintext_sha256: r.plaintextSha256, cleanup_pending: r.cleanupPending,
      app_version: '1.0.0', kdf_n: FAST.N, error_code: null, deleted_at: null,
    });
    expect(row.started_at <= row.finished_at).toBe(true);
    expect(rows()).toHaveLength(1);
    expect(lastVerified(db, layout.encryptedDir)).toEqual({ finishedAt: row.finished_at, kind: 'manual' });
    expect(logs.filter((l) => l.includes('BACKUP-HISTORY'))).toEqual([]);
    await lockFree();
  }, 60_000);

  it('without the history option nothing is written and the result says disabled (unchanged 9A.4 behaviour)', async () => {
    const r = await runtime({ history: undefined }).runBackup({ secret: SECRET, kind: 'manual', kdf: FAST });
    expect(r.history).toBe('disabled');
    expect(rows()).toEqual([]);
  }, 60_000);

  it('the row is not inside its own backup (the snapshot is taken before the row is written)', async () => {
    const r = await runtime().runBackup({ secret: SECRET, kind: 'manual', kdf: FAST });
    expect(r.rowCounts.backup_history).toBe(0);
    expect(rows()).toHaveLength(1);
  }, 60_000);
});

describe('all four history kinds', () => {
  it('manual, scheduled and prerestore through the real engine: one VERIFIED row each, with the right kind', async () => {
    const rt = runtime();
    const out: Record<string, string> = {};
    for (const kind of ['manual', 'scheduled', 'prerestore'] as const) {
      const r = await rt.runBackup({ secret: SECRET, kind, kdf: FAST });
      expect(r.name.startsWith(`${kind}-`)).toBe(true);
      expect(r.history).toBe('inserted');
      out[kind] = r.attemptId;
    }
    expect(rows().map((x) => [x.kind, x.status, x.origin, x.attempt_id])).toEqual([
      ['manual', 'VERIFIED', 'ENGINE', out.manual], ['scheduled', 'VERIFIED', 'ENGINE', out.scheduled], ['prerestore', 'VERIFIED', 'ENGINE', out.prerestore],
    ]);
  }, 120_000);

  it('onclose: the engine does not create it yet (M5): refused before the lock, nothing recorded, no file', async () => {
    await expect(runtime().runBackup({ secret: SECRET, kind: 'onclose' as never, kdf: FAST })).rejects.toBeInstanceOf(TypeError);
    expect(rows()).toEqual([]);
    expect(fs.existsSync(layout.encryptedDir) ? fs.readdirSync(layout.encryptedDir) : []).toEqual([]);
  });

  it('the recorder records every history kind (onclose included) with the given attempt context', () => {
    for (const kind of HISTORY_KINDS) {
      const c = ctx();
      const r = fakeResult(kind);
      expect(recordPublished(db, r, '1.0.0', c, (l) => logs.push(l)), kind).toBe('inserted');
      expect(rowOf(r.name)).toMatchObject({ kind, attempt_id: c.attemptId, started_at: c.startedAt, actor_user_id: 5, status: 'VERIFIED' });
    }
    expect(rows()).toHaveLength(4);
    expect(logs).toEqual([]);
  });
});

describe('D1: recording and reconciliation under the same backup lock', () => {
  it('the engine calls onPublished after publishing, while it still holds the lock', async () => {
    const seen: Array<{ exists: boolean; lock: Promise<unknown> }> = [];
    const r = await createBackup({
      dataDir: root, dbFile: layout.dbFile, appVersion: '1.0.0', secret: SECRET, kind: 'manual', kdf: FAST,
      onPublished: (res) => { seen.push({ exists: fs.existsSync(res.path), lock: BackupLock.acquire(layout).then((l) => { l.release(); return 'acquired'; }, (e) => e.code) }); },
    });
    expect(seen).toHaveLength(1);
    expect(seen[0].exists).toBe(true);
    expect(await seen[0].lock).toBe('BACKUP_IN_PROGRESS');
    expect(fs.existsSync(r.path)).toBe(true);
    await lockFree();
  }, 60_000);

  it('a reconciliation requested while a backup runs is refused (lock busy) and changes nothing; the engine row keeps its attempt id', async () => {
    const rt = runtime({ workerEntry: faulty('slow-blocking', { blockMs: 400 }) });
    let reconcileDuring: Promise<unknown> | null = null;
    const p = rt.runBackup({ secret: SECRET, kind: 'manual', kdf: FAST, onProgress: (x) => { if (x.stage === 'snapshot' && !reconcileDuring) reconcileDuring = rt.reconcileHistory(); } });
    const r = await p;
    expect(await reconcileDuring).toEqual({ error: 'BACKUP_IN_PROGRESS' });
    expect(logs).toContain('[BACKUP-HISTORY] reconciliation skipped (BACKUP_IN_PROGRESS)');
    const row = rowOf(r.name);
    expect(row).toMatchObject({ attempt_id: r.attemptId, origin: 'ENGINE', status: 'VERIFIED', started_at: r.startedAt });
    expect(row.attempt_id).not.toBe(discoveredAttemptId(r.name));
    // afterwards the reconciliation finds nothing to add
    expect(await rt.reconcileHistory()).toEqual({ discovered: 0, markedMissing: 0, ignored: 0, folderUnavailable: false });
    expect(rowOf(r.name)).toEqual(row);
    await lockFree();
  }, 60_000);

  it('another process holding the lock: the reconciliation is skipped (no wait, no change, never throws)', async () => {
    const r = await runtime().runBackup({ secret: SECRET, kind: 'manual', kdf: FAST });
    fs.unlinkSync(r.path); // would be marked MISSING by a reconciliation that ran
    const held = await BackupLock.acquire(layout);
    try {
      expect(await runtime().reconcileHistory()).toEqual({ error: 'BACKUP_IN_PROGRESS' });
      expect(rowOf(r.name).deleted_at).toBeNull();
    } finally { held.release(); }
    expect(await runtime().reconcileHistory()).toMatchObject({ markedMissing: 1 });
    expect(rowOf(r.name).deleted_reason).toBe('MISSING');
  }, 60_000);

  it('a reconciliation during a restore (exclusive) is refused; the restore is not disturbed', async () => {
    const rt = runtime();
    let during: unknown;
    await rt.exclusive(async () => { during = await rt.reconcileHistory(); });
    expect(during).toEqual({ skipped: 'no-folder' }); // nothing to reconcile yet: no lock needed
    await rt.runBackup({ secret: SECRET, kind: 'manual', kdf: FAST });
    await rt.exclusive(async () => { during = await rt.reconcileHistory(); });
    expect(during).toEqual({ error: 'BACKUP_IN_PROGRESS' });
    await lockFree();
  }, 60_000);

  it('attempt ids stay consistent over several backups and reconciliations', async () => {
    const rt = runtime();
    const a = await rt.runBackup({ secret: SECRET, kind: 'manual', kdf: FAST, actorUserId: 2 });
    await rt.reconcileHistory();
    const b = await rt.runBackup({ secret: SECRET, kind: 'scheduled', kdf: FAST });
    await rt.reconcileHistory();
    await rt.reconcileHistory();
    expect(a.attemptId).not.toBe(b.attemptId);
    expect(rows().map((x) => [x.file_name, x.attempt_id, x.origin, x.actor_user_id])).toEqual([[a.name, a.attemptId, 'ENGINE', 2], [b.name, b.attemptId, 'ENGINE', null]]);
    for (const x of rows()) expect(x.attempt_id).toMatch(UUID_V4);
  }, 90_000);
});

describe('D2: history write failures never fail a published backup', () => {
  it('the clock moves backwards between header and publish: backup succeeds, history not recorded (code only), recovered as UNVERIFIED', async () => {
    const r = await runtime().runBackup({
      secret: SECRET, kind: 'manual', kdf: FAST,
      // after the header's creation time is fixed (in the worker's encrypt stage), move this thread's clock back a day
      onProgress: (x) => { if (x.stage === 'encrypt') { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(Date.now() - 86_400_000)); } },
    });
    vi.useRealTimers();
    expect(fs.existsSync(r.path)).toBe(true);
    expect(r.history).toBe('not-recorded');
    expect(rows()).toEqual([]);
    const lines = logs.filter((l) => l.includes('BACKUP-HISTORY'));
    expect(lines).toEqual(['[BACKUP-HISTORY] the backup was created and verified, but its history entry was not saved (stage=record-verified code=INVALID_FACTS); it is added back as unverified at the next reconciliation']);
    for (const l of lines) { expect(l).not.toContain(r.name); expect(l).not.toContain(root); expect(l).not.toContain(r.backupId); }
    expect(await runtime().reconcileHistory()).toMatchObject({ discovered: 1 });
    expect(rowOf(r.name)).toMatchObject({ status: 'UNVERIFIED', origin: 'DISK_SCAN', attempt_id: discoveredAttemptId(r.name) });
    expect(lastVerified(db, layout.encryptedDir)).toBeNull(); // unverified files never count as verified
    await lockFree();
  }, 60_000);

  it('the database cannot be written (closed): backup succeeds; after it is available again the reconciliation recovers the file', async () => {
    const closed = await freshDb(path.join(root, 'closed.sqlite'));
    closed.close();
    const r = await runtime({ history: { getDb: () => closed } }).runBackup({ secret: SECRET, kind: 'scheduled', kdf: FAST });
    expect(fs.existsSync(r.path)).toBe(true);
    expect(r.history).toBe('not-recorded');
    expect(logs.join('\n')).toMatch(/stage=record-verified code=(UNEXPECTED|SQLITE_[A-Z_]+)\)/);
    expect(logs.join('\n')).not.toContain(root);
    expect(await runtime().reconcileHistory()).toMatchObject({ discovered: 1, markedMissing: 0 });
    expect(rowOf(r.name)).toMatchObject({ status: 'UNVERIFIED', kind: 'scheduled', file_bytes: r.fileBytes });
    await lockFree();
  }, 60_000);

  it('getDb itself throws (M-1): the backup still succeeds, reports not-recorded (not disabled) and logs a safe code only', async () => {
    const r = await runtime({ history: { getDb: () => { throw new Error(`secret path ${root}`); } } }).runBackup({ secret: SECRET, kind: 'manual', kdf: FAST });
    expect(fs.existsSync(r.path)).toBe(true);
    expect(r.history).toBe('not-recorded');
    const lines = logs.filter((l) => l.includes('BACKUP-HISTORY'));
    expect(lines).toEqual(['[BACKUP-HISTORY] the backup was created and verified, but its history entry was not saved (stage=record-verified code=UNEXPECTED); it is added back as unverified at the next reconciliation']);
    const all = logs.join('\n');
    for (const secret of [root, layout.dbFile, r.name, r.backupId, r.path, 'secret path', SECRET]) expect(all).not.toContain(secret);
    expect(rows()).toEqual([]);
    expect(await runtime().reconcileHistory()).toMatchObject({ discovered: 1 }); // recovered as UNVERIFIED later
    await lockFree();
  }, 60_000);

  it('getDb throws for a failed attempt (M-1): the original backup error is kept and a safe code is logged', async () => {
    await expect(runtime({ history: { getDb: () => { throw Object.assign(new Error(`disk I/O ${root}`), { code: 'SQLITE_IOERR' }); } }, workerEntry: faulty('fail-code', { code: 'DISK_SPACE', stage: 'encrypt' }) })
      .runBackup({ secret: SECRET, kind: 'manual', kdf: FAST })).rejects.toMatchObject({ code: 'DISK_SPACE', stage: 'encrypt' });
    expect(logs.filter((l) => l.includes('BACKUP-HISTORY'))).toEqual(['[BACKUP-HISTORY] a failed backup attempt could not be recorded (stage=record-failure code=SQLITE_IOERR)']);
    expect(logs.join('\n')).not.toContain(root);
    expect(logs.join('\n')).not.toContain('disk I/O');
    expect(rows()).toEqual([]);
    await lockFree();
  }, 60_000);

  it('a hook that throws never turns a published backup into a failure (engine level)', async () => {
    const r = await createBackup({ dataDir: root, dbFile: layout.dbFile, appVersion: '1.0.0', secret: SECRET, kind: 'manual', kdf: FAST, onPublished: () => { throw new Error('x'); } });
    expect(fs.existsSync(r.path)).toBe(true);
    await lockFree();
  }, 60_000);

  it('historyErrorCode: fixed codes only, never message text', () => {
    expect(historyErrorCode(new TypeError('backup history: invalid creation time'))).toBe('INVALID_FACTS');
    expect(historyErrorCode(Object.assign(new Error('disk I/O at /secret/path'), { code: 'SQLITE_IOERR' }))).toBe('SQLITE_IOERR');
    expect(historyErrorCode(Object.assign(new Error('x'), { code: '/etc/passwd' }))).toBe('UNEXPECTED');
    expect(historyErrorCode(new TypeError('The database connection is not open'))).toBe('UNEXPECTED');
  });

  it('a conflicting row (same file, different facts) is reported as HISTORY_CONFLICT, the backup stays valid', () => {
    const r = fakeResult('manual');
    expect(recordPublished(db, r, '1.0.0', ctx(), (l) => logs.push(l))).toBe('inserted');
    expect(recordPublished(db, { ...r, backupId: crypto.randomUUID() }, '1.0.0', ctx(), (l) => logs.push(l))).toBe('not-recorded');
    expect(logs).toEqual([expect.stringContaining('code=HISTORY_CONFLICT')]);
  });
});

describe('failed and cancelled attempts', () => {
  it('a worker failure after the lock: FAILED row with code and stage, recorded after cleanup and while the lock was held', async () => {
    let lockState: Promise<unknown> | null = null;
    let workAtFailure: string[] = [];
    const getDb = () => {
      workAtFailure = fs.readdirSync(layout.workDir).filter((n) => !n.startsWith('backup.lock'));
      lockState = BackupLock.acquire(layout).then((l) => { l.release(); return 'acquired'; }, (e) => e.code);
      return db;
    };
    await expect(runtime({ history: { getDb }, workerEntry: faulty('fail-code', { code: 'DISK_SPACE', stage: 'encrypt' }) })
      .runBackup({ secret: SECRET, kind: 'scheduled', kdf: FAST, actorUserId: 3 })).rejects.toMatchObject({ code: 'DISK_SPACE' });
    expect(await lockState).toBe('BACKUP_IN_PROGRESS');
    expect(workAtFailure).toEqual([]); // the snapshot and .partial were already removed
    expect(rows()).toEqual([expect.objectContaining({ status: 'FAILED', origin: 'ENGINE', kind: 'scheduled', error_code: 'DISK_SPACE', error_stage: 'encrypt', actor_user_id: 3, file_name: null, backup_id: null })]);
    expect(rows()[0].attempt_id).toMatch(UUID_V4);
    await lockFree();
  }, 60_000);

  it('a cancelled backup: CANCELLED row', async () => {
    const ac = new AbortController();
    const p = runtime({ workerEntry: faulty('after-snapshot-hang') }).runBackup({ secret: SECRET, kind: 'manual', kdf: FAST, signal: ac.signal, onProgress: (x) => { if (x.stage === 'inspect') ac.abort(); } });
    await expect(p).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(rows()).toEqual([expect.objectContaining({ status: 'CANCELLED', error_code: 'CANCELLED', file_name: null })]);
    await lockFree();
  }, 60_000);

  it('refusals before the lock (already running here, lock held elsewhere) are not attempts: nothing recorded', async () => {
    fs.mkdirSync(layout.backupsDir, { recursive: true });
    await ensurePrivateDir(layout.workDir);
    const held = await BackupLock.acquire(layout);
    try {
      await expect(runtime().runBackup({ secret: SECRET, kind: 'manual', kdf: FAST })).rejects.toMatchObject({ code: 'BACKUP_IN_PROGRESS' });
    } finally { held.release(); }
    expect(rows()).toEqual([]);
  });

  it('recordFailed never throws; an unknown error becomes UNKNOWN without message text', () => {
    const c = ctx();
    expect(recordFailed(db, 'manual', new Error(`boom ${root}`), c, (l) => logs.push(l))).toBe('inserted');
    expect(rows()[0]).toMatchObject({ error_code: 'UNKNOWN', error_stage: null, attempt_id: c.attemptId });
    expect(recordFailed(db, 'bogus kind', new BackupError('DISK_SPACE', 'x'), ctx(), (l) => logs.push(l))).toBe('not-recorded');
    expect(logs).toEqual(['[BACKUP-HISTORY] a failed backup attempt could not be recorded (stage=record-failure code=INVALID_FACTS)']);
  });
});

describe('plain .sqlite safety copies stay separate', () => {
  it('pre-migration / pre-restore .sqlite copies are never recorded and never count as the last verified backup', async () => {
    fs.mkdirSync(layout.encryptedDir, { recursive: true });
    fs.writeFileSync(path.join(layout.backupsDir, 'pre-restore-2026-12-01T10-00-00-000Z.sqlite'), Buffer.alloc(4096, 1));
    fs.writeFileSync(path.join(layout.encryptedDir, 'pre-restore-2026-12-01T10-00-00-000Z.sqlite'), Buffer.alloc(4096, 1));
    const r = await runtime().runBackup({ secret: SECRET, kind: 'prerestore', kdf: FAST });
    const rec = await runtime().reconcileHistory();
    expect(rec).toMatchObject({ discovered: 0, ignored: 1 });
    expect(rows().map((x) => x.file_name)).toEqual([r.name]);
    expect(rows().every((x) => x.file_name.endsWith('.btbackup'))).toBe(true);
    expect(lastVerified(db, layout.encryptedDir)?.kind).toBe('prerestore');
  }, 60_000);
});

describe('backup / restore regression with history enabled', () => {
  it('the history always goes to the current database: a restore that replaces it, then a reconciliation, rebuilds the newer files as UNVERIFIED', async () => {
    let current = db;
    const rt = runtime({ history: { getDb: () => current } });
    const a = await rt.runBackup({ secret: SECRET, kind: 'manual', kdf: FAST });
    const older = await freshDb(path.join(root, 'restored.sqlite'));
    await rt.exclusive(async () => { current = older; }); // what performRestore's setDb does
    const b = await rt.runBackup({ secret: SECRET, kind: 'manual', kdf: FAST });
    expect(rowOf(b.name, older)).toMatchObject({ status: 'VERIFIED', attempt_id: b.attemptId });
    expect(rowOf(b.name, db)).toBeUndefined();
    expect(await rt.reconcileHistory()).toMatchObject({ discovered: 1 });
    expect(rowOf(a.name, older)).toMatchObject({ status: 'UNVERIFIED', attempt_id: discoveredAttemptId(a.name) });
    expect(rows(db)).toHaveLength(1); // the replaced database is not written any more
  }, 90_000);

  it('a backup and a restore still exclude each other (9A.4), and the restore function sees no history write', async () => {
    const rt = runtime({ workerEntry: faulty('slow-blocking', { blockMs: 400 }) });
    let started!: () => void;
    const s = new Promise<void>((r) => { started = r; });
    const p = rt.runBackup({ secret: SECRET, kind: 'manual', kdf: FAST, onProgress: (x) => { if (x.stage === 'snapshot') started(); } });
    await s;
    let ran = false;
    await expect(rt.exclusive(async () => { ran = true; })).rejects.toMatchObject({ code: 'BACKUP_IN_PROGRESS' });
    expect(ran).toBe(false);
    const r = await p;
    let countInside = -1;
    await rt.exclusive(async () => { countInside = rows().length; });
    expect(countInside).toBe(1);
    expect(rowOf(r.name).status).toBe('VERIFIED');
    await lockFree();
  }, 60_000);

  it('reconcile() directly on the folder agrees with the runtime (no new rows after engine backups)', async () => {
    const r = await runtime().runBackup({ secret: SECRET, kind: 'manual', kdf: FAST });
    expect(reconcile(db, layout.encryptedDir)).toEqual({ discovered: 0, markedMissing: 0, ignored: 0, folderUnavailable: false });
    expect(rowOf(r.name).origin).toBe('ENGINE');
  }, 60_000);
});
