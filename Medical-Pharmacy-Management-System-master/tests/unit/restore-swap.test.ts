/**
 * Phase 9A.4 (A+C): performRestore (A1-A7), preservation (C3) with orphan cleanup (C3a), and finishRollback (R1-R5),
 * on isolated temporary databases. Failures are injected only through the internal `deps` parameter (no production
 * hook): onStep throws at a named step, freeBytes reports little space, openDb fails for the restored file.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../../server/db/open';
import type { DbAdapter } from '../../server/db/adapter';
import { BackupLock } from '../../server/backup/lock';
import { backupLayout } from '../../server/backup/paths';
import { ensurePrivateDir } from '../../server/backup/privateDir';
import { performRestore, finishRollback, preserveCurrentSet, restorePaths, dbIsLive, REAL_DEPS, type RestoreDeps, type RestoreEnv, type RestorePaths } from '../../server/backup/restoreSwap';
import { readValidMarkers, listRestoreFiles, writeMarker, isRestoreFailure, incomingNameFor, type Marker } from '../../server/backup/restoreMarker';
import { countAuditRows } from '../../server/backup/restoreAuditPending';
import { hashFile, readHeaderAppId, stampFor, isReservedAppId } from '../../server/backup/restoreStamp';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const TSX = pathToFileURL(createRequire(__filename).resolve('tsx')).href;
const CHILD = path.join(__dirname, '..', 'helpers', 'restore-crash-child.ts');

const isWin = process.platform === 'win32';
let root: string;
let p: RestorePaths;
let lock: BackupLock | null = null;
let current: DbAdapter;
const logs: string[] = [];

/** a migrated pharmacy database with one marker category; returns its bytes after a clean close */
async function makeDb(file: string, category: string, appId = 0): Promise<Buffer> {
  const { db } = await openDatabase(file, { backupDir: path.join(root, 'scratch-backups'), log: () => undefined });
  db.run('INSERT INTO categories (name) VALUES (?)', [category]);
  if (appId) db.exec(`PRAGMA application_id = ${appId}`);
  db.close();
  return fs.readFileSync(file);
}
const categories = (db: DbAdapter) => db.all<{ name: string }>('SELECT name FROM categories ORDER BY name').map((r) => r.name);

beforeEach(async () => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'bt-swap-')));
  const data = path.join(root, 'data');
  fs.mkdirSync(data);
  p = restorePaths(data, path.join(data, 'pharmacy.sqlite'));
  fs.mkdirSync(p.backupDir, { recursive: true });
  await ensurePrivateDir(p.workDir);
  lock = await BackupLock.acquire(backupLayout(p.dataDir, p.dbFile));
  await makeDb(p.dbFile, 'LIVE');
  current = (await openDatabase(p.dbFile, { backupDir: p.backupDir, log: () => undefined })).db;
  current.run("INSERT INTO invoice_sequences (tenant_id, next_value, updated_at) VALUES (1, 1005, 'x') ON CONFLICT(tenant_id) DO UPDATE SET next_value = 1005");
  logs.length = 0;
});
afterEach(() => {
  try { current?.close(); } catch { /* closed */ }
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
const failAt = (step: string, code = 'ENOSPC') => (s: string) => { if (s === step) throw Object.assign(new Error(`injected ${code}`), { code }); };
const backup = async (cat: string, appId = 0) => makeDb(path.join(root, `src-${cat}.sqlite`), cat, appId);
const req = (buffer: Buffer) => ({ buffer, actorUserId: 1, actorName: 'Owner', ip: '127.0.0.1', userAgent: 'test' });
const dataFiles = () => fs.readdirSync(p.dataDir).filter((n) => !/-(wal|shm)$/.test(n)).sort();
const restoreFiles = () => { const l = listRestoreFiles(p.workDir); return [...l.markers, ...l.markerTmps, ...l.pendings, ...l.pendingTmps].map((x) => x.name); };

describe('successful restore (A1-A6)', () => {
  for (const original of [0, 1234, -1]) {
    it(`replaces the data, keeps a verified safety copy, one exact audit row, original application_id ${original}, no leftovers`, async () => {
      current.checkpoint(); // the main file then holds every committed change (as after the restore's clean close)
      const liveFacts = hashFile(p.dbFile);
      const buf = await backup('RESTORED', original);
      const oldDb = current;
      const r = await performRestore(env(), req(buf), deps());
      expect(current).not.toBe(oldDb);
      expect(categories(current)).toEqual(['RESTORED']);
      expect(countAuditRows(current, r.restoreId)).toBe(1);
      expect(current.get<{ v: number }>('SELECT application_id AS v FROM pragma_application_id')!.v).toBe(original);
      expect(current.get<{ n: number }>('SELECT next_value AS n FROM invoice_sequences WHERE tenant_id = 1')!.n).toBeGreaterThanOrEqual(1005);
      expect(current.get<any>("SELECT description FROM audit_logs WHERE action_type = 'BACKUP_RESTORE' ORDER BY id DESC LIMIT 1").description)
        .toMatch(new RegExp(`^\\[restoreId=${r.restoreId}\\] Restored database successfully.*invoice numbering continues after the numbers already issued \\(store 1: next 1005\\)`));
      expect(restoreFiles()).toEqual([]);
      expect(dataFiles()).toEqual(['backups', 'pharmacy.sqlite']);
      const safety = fs.readdirSync(p.backupDir).filter((n) => n.startsWith('pre-restore-'));
      expect(safety).toHaveLength(1);
      expect(hashFile(path.join(p.backupDir, safety[0]))).toEqual(liveFacts);
    }, 60_000);
  }
});

describe('refusals before anything is written', () => {
  it('a backup whose application_id is in the reserved stamp range -> RESTORE_UNSUPPORTED_FILE', async () => {
    const buf = await backup('X', 0xb7000001 | 0);
    await expect(performRestore(env(), req(buf), deps())).rejects.toMatchObject({ code: 'RESTORE_UNSUPPORTED_FILE' });
    expect(current.isOpen).toBe(true);
    expect(restoreFiles()).toEqual([]);
    expect(dataFiles()).toEqual(['backups', 'pharmacy.sqlite']);
  });

  it('not enough free disk space -> RESTORE_DISK_SPACE (507), nothing written', async () => {
    const buf = await backup('X');
    await expect(performRestore(env(), req(buf), deps({ freeBytes: async () => 1024 }))).rejects.toMatchObject({ code: 'RESTORE_DISK_SPACE' });
    expect(current.isOpen).toBe(true);
    expect(restoreFiles()).toEqual([]);
    expect(fs.readdirSync(p.backupDir).filter((n) => n.startsWith('pre-restore-'))).toEqual([]);
  });

  it('a pending recovery (markers present) refuses a new restore', async () => {
    writeMarker(p.workDir, { restoreId: '3f2b8c1e-9a4d-4c2b-8e1f-0a1b2c3d4e5f', phase: 'PREPARED', dbName: 'pharmacy.sqlite', incomingName: incomingNameFor('pharmacy.sqlite', '3f2b8c1e-9a4d-4c2b-8e1f-0a1b2c3d4e5f'),
      safetyName: 'pre-restore-x.sqlite'.replace('x', '2026-11-16T10-00-00-000Z'), originalAppId: 0, live: null, incoming: null, issuedSequences: null, actorUserId: null, source: null, preserved: null });
    await expect(performRestore(env(), req(await backup('X')), deps())).rejects.toMatchObject({ code: 'RESTORE_RECOVERY_REQUIRED' });
  });

  it('a non-pharmacy SQLite file -> RESTORE_DAMAGED (not-pharmacy); the live database is back in service, no leftovers', async () => {
    const f = path.join(root, 'notes.sqlite');
    const { default: Database } = await import('better-sqlite3');
    const d = new Database(f); d.exec('CREATE TABLE notes (x)'); d.close();
    await expect(performRestore(env(), req(fs.readFileSync(f)), deps())).rejects.toMatchObject({ code: 'RESTORE_DAMAGED', detail: 'not-pharmacy' });
    expect(categories(current)).toEqual(['LIVE']);
    expect(restoreFiles()).toEqual([]);
    expect(dataFiles()).toEqual(['backups', 'pharmacy.sqlite']);
  });
});

describe('failures before the replacement: the original database is unchanged and back in service', () => {
  for (const step of ['incoming-written', 'incoming-stamped', 'live-closed', 'safety-copy-chunk', 'safety-copied', 'safety-ready']) {
    it(`disk full at ${step}`, async () => {
      current.checkpoint();
      const before = hashFile(p.dbFile);
      const buf = await backup('RESTORED');
      await expect(performRestore(env(), req(buf), deps({ onStep: failAt(step) }))).rejects.toMatchObject({ code: 'RESTORE_DISK_SPACE' });
      expect(current.isOpen).toBe(true);
      expect(categories(current)).toEqual(['LIVE']);
      current.close();
      expect(hashFile(p.dbFile).sha256).toBe(before.sha256);
      current = (await openDatabase(p.dbFile, { backupDir: p.backupDir, log: () => undefined })).db;
      expect(restoreFiles()).toEqual([]);
      expect(dataFiles()).toEqual(['backups', 'pharmacy.sqlite']);
      expect(fs.readdirSync(p.backupDir).filter((n) => n.endsWith('.tmp'))).toEqual([]);
    }, 60_000);
  }
});

describe('A7: the restored database cannot be opened or committed -> verified rollback', () => {
  async function expectRolledBack(r: Promise<unknown>) {
    const liveBefore = hashFile(p.dbFile);
    await expect(r).rejects.toMatchObject({ code: 'RESTORE_OPEN_FAILED' });
    expect(current.isOpen).toBe(true);
    expect(categories(current)).toEqual(['LIVE']);
    expect(restoreFiles()).toEqual([]); // markers deleted, pending record consumed
    const rows = current.all<any>("SELECT description FROM audit_logs WHERE action_type = 'RESTORE_ROLLED_BACK_AFTER_OPEN_FAILURE'");
    expect(rows).toHaveLength(1);
    const id = /^\[restoreId=([0-9a-f-]{36})\]/.exec(rows[0].description)![1];
    // the failed restored database is preserved (still stamped), never installed
    const displaced = fs.readdirSync(p.backupDir).filter((n) => n.startsWith(`recovery-displaced-${id}-a7-001.sqlite`));
    expect(displaced).toContain(`recovery-displaced-${id}-a7-001.sqlite`);
    expect(isReservedAppId(readHeaderAppId(path.join(p.backupDir, `recovery-displaced-${id}-a7-001.sqlite`))!)).toBe(true);
    expect(fs.readdirSync(p.backupDir).filter((n) => n.startsWith('pre-restore-'))).toHaveLength(1); // safety copy kept
    expect(dataFiles()).toEqual(['backups', 'pharmacy.sqlite']);
    return liveBefore;
  }

  it('open fails (e.g. a migration error)', async () => {
    const buf = await backup('RESTORED');
    let calls = 0;
    await expectRolledBack(performRestore(env({ openDb: async (f) => { if (++calls === 1) throw new Error('migration failed'); return (await openDatabase(f, { backupDir: p.backupDir, log: () => undefined })).db; } }), req(buf), deps()));
  }, 60_000);

  it('the commit transaction fails (nothing of it is kept: no audit row, the stamp stays)', async () => {
    const buf = await backup('RESTORED');
    await expectRolledBack(performRestore(env(), req(buf), deps({ onStep: failAt('commit-in-txn', 'SQLITE_FULL') })));
    expect(current.get<{ n: number }>("SELECT COUNT(*) AS n FROM audit_logs WHERE action_type = 'BACKUP_RESTORE'")!.n).toBe(0);
  }, 60_000);

  it('rollback itself impossible (safety copy changed) -> fatal, nothing deleted', async () => {
    const buf = await backup('RESTORED');
    const err = await performRestore(env(), req(buf), deps({ onStep: (s) => {
      if (s === 'opened') {
        const sc = fs.readdirSync(p.backupDir).find((n) => n.startsWith('pre-restore-'))!;
        fs.appendFileSync(path.join(p.backupDir, sc), 'tamper');
        throw new Error('fail after open');
      }
    } })).catch((e) => e);
    expect(isRestoreFailure(err, 'RESTORE_SAFETY_COPY_INVALID')).toBe(true);
    expect(err.fatal).toBe(true);
    expect(listRestoreFiles(p.workDir).markers.length).toBeGreaterThan(0); // evidence kept for startup recovery
  }, 60_000);
});

describe('preservation (C3) and orphan cleanup (C3a)', () => {
  const ID = '3f2b8c1e-9a4d-4c2b-8e1f-0a1b2c3d4e5f';
  const OTHER = '11111111-2222-4333-8444-555555555555';
  const touch = (n: string, body = 'x') => fs.writeFileSync(path.join(p.backupDir, n), body);

  it('deletes only unverified files of earlier attempts of the SAME restore; unrelated files stay; next attempt number is unique', () => {
    current.close();
    touch(`recovery-displaced-${ID}-startup-001.sqlite.partial`);
    touch(`recovery-displaced-${ID}-a7-002.sqlite`);
    touch(`recovery-displaced-${ID}-a7-002.sqlite-wal.partial`);
    touch(`recovery-displaced-${OTHER}-startup-001.sqlite`);
    touch('pre-restore-2026-11-16T10-00-00-000Z.sqlite');
    touch('pre-migration-v10-to-v11-x.sqlite');
    const out = preserveCurrentSet(p, ID, 'startup', REAL_DEPS);
    expect(out.map((f) => f.name)).toContain(`recovery-displaced-${ID}-startup-003.sqlite`);
    expect(fs.readdirSync(p.backupDir).filter((n) => n !== '.work').sort()).toEqual([
      'pre-migration-v10-to-v11-x.sqlite', 'pre-restore-2026-11-16T10-00-00-000Z.sqlite',
      `recovery-displaced-${OTHER}-startup-001.sqlite`, ...out.map((f) => f.name),
    ].sort());
    for (const f of out) expect(hashFile(path.join(p.backupDir, f.name))).toEqual({ size: f.size, sha256: f.sha256 });
    current = undefined as any;
  });

  it('a file referenced by a valid PRESERVED marker is never deleted', () => {
    current.close();
    const first = preserveCurrentSet(p, ID, 'startup', REAL_DEPS);
    writeMarker(p.workDir, { restoreId: ID, phase: 'PRESERVED', dbName: 'pharmacy.sqlite', incomingName: incomingNameFor('pharmacy.sqlite', ID), safetyName: 'pre-restore-2026-11-16T10-00-00-000Z.sqlite',
      originalAppId: 0, live: { size: 1, sha256: 'a'.repeat(64) }, incoming: { size: 1, sha256: 'b'.repeat(64) }, issuedSequences: [], actorUserId: null, source: 'startup', preserved: first });
    const second = preserveCurrentSet(p, ID, 'startup', REAL_DEPS);
    for (const f of [...first, ...second]) expect(fs.existsSync(path.join(p.backupDir, f.name))).toBe(true);
    current = undefined as any;
  });

  it.skipIf(isWin)('an ambiguous candidate (symlink, malformed name, unexpected hard link) stops and is left in place', () => {
    current.close();
    touch('other-file');
    fs.symlinkSync(path.join(p.backupDir, 'other-file'), path.join(p.backupDir, `recovery-displaced-${ID}-a7-001.sqlite`));
    expect(() => preserveCurrentSet(p, ID, 'a7', REAL_DEPS)).toThrow(/RESTORE_ORPHAN_AMBIGUOUS/);
    fs.rmSync(path.join(p.backupDir, `recovery-displaced-${ID}-a7-001.sqlite`));
    touch(`recovery-displaced-${ID}-a7-01.sqlite`);
    expect(() => preserveCurrentSet(p, ID, 'a7', REAL_DEPS)).toThrow(/RESTORE_ORPHAN_AMBIGUOUS/);
    fs.rmSync(path.join(p.backupDir, `recovery-displaced-${ID}-a7-01.sqlite`));
    touch(`recovery-displaced-${ID}-a7-001.sqlite`);
    fs.linkSync(path.join(p.backupDir, `recovery-displaced-${ID}-a7-001.sqlite`), path.join(p.backupDir, 'elsewhere'));
    expect(() => preserveCurrentSet(p, ID, 'a7', REAL_DEPS)).toThrow(/RESTORE_ORPHAN_AMBIGUOUS/);
    expect(fs.existsSync(path.join(p.backupDir, `recovery-displaced-${ID}-a7-001.sqlite`))).toBe(true);
    current = undefined as any;
  });

  it('a source that changes during copying is detected; only this attempt\'s own copies are removed; originals untouched', () => {
    current.close();
    const before = hashFile(p.dbFile);
    let changed = false;
    expect(() => preserveCurrentSet(p, ID, 'a7', { ...REAL_DEPS, onStep: (s) => { if (s === 'preserve-copied:main' && !changed) { changed = true; fs.appendFileSync(p.dbFile, Buffer.alloc(4096)); } } })).toThrow(/RESTORE_LIVE_NOT_QUIESCENT/);
    expect(fs.readdirSync(p.backupDir).filter((n) => n.startsWith('recovery-displaced-'))).toEqual([]);
    expect(hashFile(p.dbFile).size).toBe(before.size + 4096);
    current = undefined as any;
  });

  it('disk full while copying: own partial removed, originals untouched, RESTORE_DISK_SPACE', () => {
    current.close();
    const before = hashFile(p.dbFile);
    expect(() => preserveCurrentSet(p, ID, 'a7', { ...REAL_DEPS, onStep: failAt('preserve-copy-chunk:main', 'EDQUOT') })).toThrow(/RESTORE_DISK_SPACE/);
    expect(fs.readdirSync(p.backupDir).filter((n) => n.startsWith('recovery-displaced-'))).toEqual([]);
    expect(hashFile(p.dbFile)).toEqual(before);
    current = undefined as any;
  });
});

describe('finishRollback is resumable at every step (R1-R5)', () => {
  /**
   * a restore whose process ENDS right after REPLACED (a real SIGKILL of a child process; an in-process throw at that
   * point is an error and, since the H1/M1 fix, is rolled back by the restore itself), returns the newest marker
   */
  async function interruptedAfterReplace(): Promise<Marker> {
    const buf = await backup('RESTORED');
    const backupFile = path.join(root, 'restore-input.sqlite');
    fs.writeFileSync(backupFile, buf);
    current.close();       // the child process plays the server: it opens the live database and takes the lock itself
    lock?.release();
    lock = null;
    await new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, ['--import', TSX, CHILD, JSON.stringify({ mode: 'restore', dataDir: p.dataDir, dbFile: p.dbFile, backupFile, step: 'replaced-marked' })], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      const t = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`not reached: ${out}`)); }, 60_000);
      child.stdout.on('data', (d) => { out += String(d); if (out.includes('REACHED replaced-marked')) child.kill('SIGKILL'); });
      child.on('exit', () => { clearTimeout(t); if (out.includes('REACHED replaced-marked')) resolve(); else reject(new Error(out)); });
    });
    const id = listRestoreFiles(p.workDir).markers[0].id;
    const ms = readValidMarkers(p.workDir, id);
    return ms[ms.length - 1];
  }

  it('a process killed after REPLACED leaves the restored (stamped) database in place with markers', async () => {
    const m = await interruptedAfterReplace();
    expect(m.phase).toBe('REPLACED');
    expect(readHeaderAppId(p.dbFile)).toBe(stampFor(m.restoreId));
    expect(dbIsLive(p.dbFile, m.live)).toBe(false);
    current = undefined as any;
  }, 60_000);

  for (const step of ['recovering', 'preserve-copy-chunk:main', 'preserve-published', 'preserved', 'side-removed', 'rollback-copy-chunk', 'rollback-copied', 'installed', 'pending-written']) {
    it(`stopped at ${step}, then resumed: the old database is installed, set preserved once, ROLLED_BACK + valid pending record`, async () => {
      const m = await interruptedAfterReplace();
      const restored = hashFile(p.dbFile);
      expect(() => finishRollback(p, m, 'startup', { ...REAL_DEPS, onStep: failAt(step, 'KILLED') })).toThrow();
      const ms = readValidMarkers(p.workDir, m.restoreId);
      const done = finishRollback(p, ms[ms.length - 1], 'startup', REAL_DEPS);
      expect(done.phase).toBe('ROLLED_BACK');
      expect(dbIsLive(p.dbFile, m.live)).toBe(true);
      const kept = fs.readdirSync(p.backupDir).filter((n) => n.startsWith(`recovery-displaced-${m.restoreId}`));
      expect(kept.filter((n) => n.endsWith('.partial'))).toEqual([]);
      const mains = kept.filter((n) => n.endsWith('.sqlite'));
      expect(mains).toHaveLength(1);
      expect(hashFile(path.join(p.backupDir, mains[0]))).toEqual(restored);
      expect(listRestoreFiles(p.workDir).pendings.map((x) => x.id)).toEqual([m.restoreId]);
      current = undefined as any;
    }, 60_000);
  }
});
