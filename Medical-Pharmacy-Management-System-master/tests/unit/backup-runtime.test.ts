/**
 * Phase 9A.4: the backup runtime (server/backup/runtime.ts): startup sweep, one backup at a time, restore under the
 * shared backup lock (fail closed), backup-aware shutdown, and the server's shutdown order (fake timers).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { fork, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { BackupRuntime, gracefulShutdown, HTTP_CLOSE_GRACE_MS, SERVER_SHUTDOWN_DEADLINE_MS, type ShutdownOutcome } from '../../server/backup/runtime';
import { BackupLock } from '../../server/backup/lock';
import { backupLayout, type BackupLayout } from '../../server/backup/paths';
import { ensurePrivateDir } from '../../server/backup/privateDir';
import type { WorkerEntry } from '../../server/backup/engine';

const FAST = { N: 2 ** 15, r: 8, p: 1 };
const SECRET = 'Runtime-Pass 7';
const TSX_LOADER = pathToFileURL(createRequire(__filename).resolve('tsx')).href;
const HELPERS = path.join(__dirname, '..', 'helpers');
const faulty = (fault: string, extra: Record<string, unknown> = {}): WorkerEntry => ({ file: path.join(HELPERS, 'backup-worker-faulty.ts'), execArgv: ['--import', TSX_LOADER], workerData: { manual: true, fault, ...extra } });
let root: string;
let layout: BackupLayout;
let logs: string[];
const children = new Set<ChildProcess>();
const workLeft = () => (fs.existsSync(layout.workDir) ? fs.readdirSync(layout.workDir).filter((n) => !n.startsWith('backup.lock')) : []);
const runtime = (extra: Partial<ConstructorParameters<typeof BackupRuntime>[0]> = {}) => new BackupRuntime({ dataDir: root, dbFile: layout.dbFile, appVersion: '1.0.0', log: (l) => logs.push(l), ...extra });
const lockFree = async () => { const l = await BackupLock.acquire(layout); l.release(); };

/**
 * Backups and restores a test starts and may never reach `await` for (an assertion fails first). Each one is settled
 * before the temporary root is removed, so cleanup never races a running ACL check or worker, and a rejection becomes
 * an explicit afterEach error instead of an unhandled one. Every tracked operation is expected to succeed.
 */
const outstanding: Array<{ name: string; settled: Promise<unknown> }> = [];
/** releases of held restore functions, so a restore left waiting by a failed assertion can still finish */
const releasers: Array<() => void> = [];
const OUTSTANDING_LIMIT_MS = 30_000; // below the 90 s hook timeout; the tracked operations end within seconds once released
function track<T>(name: string, p: Promise<T>): Promise<T> {
  outstanding.push({ name, settled: p.then(() => null, (e: unknown) => e ?? new Error('rejected without a reason')) });
  return p;
}
/** a restore function that announces when it runs (the lock is held then) and returns only when released */
function heldRestore() {
  let markStarted!: () => void;
  let release!: () => void;
  const started = new Promise<void>((r) => { markStarted = r; });
  const released = new Promise<void>((r) => { release = r; });
  releasers.push(release);
  return { started, release, fn: () => { markStarted(); return released; } };
}
/** wait until `barrier` resolves; fail at once (with the operation's own error, if any) if `op` ends first */
async function reached(barrier: Promise<void>, op: Promise<unknown>, what: string): Promise<void> {
  const ended = op.then(() => 'ended' as const);
  ended.catch(() => undefined); // the operation's error is reported by the race below or by its tracker
  if ((await Promise.race([barrier.then(() => 'reached' as const), ended])) !== 'reached') throw new Error(`${what}: the operation ended before the barrier`);
}

beforeEach(() => {
  logs = [];
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'bt-runtime-')));
  layout = backupLayout(root, path.join(root, 'pharmacy.sqlite'));
  const db = new Database(layout.dbFile);
  db.pragma('journal_mode = WAL');
  db.exec("CREATE TABLE users (id INTEGER PRIMARY KEY); INSERT INTO users VALUES (1); CREATE TABLE products (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO products (name) VALUES ('a'), ('b');");
  db.close();
});
afterEach(async () => {
  for (const release of releasers.splice(0)) release();
  await Promise.all([...children].map((c) => new Promise<void>((resolve) => {
    if (c.exitCode !== null || c.signalCode !== null) { resolve(); return; }
    c.once('exit', () => resolve());
    try { c.kill('SIGKILL'); } catch { /* gone */ }
  })));
  children.clear();
  const ops = outstanding.splice(0);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const results = await Promise.race([
    Promise.all(ops.map((o) => o.settled)),
    new Promise<null>((r) => { timer = setTimeout(() => r(null), OUTSTANDING_LIMIT_MS); }),
  ]);
  clearTimeout(timer);
  if (results === null) {
    // never delete a folder an operation may still be using: the test-owned temporary root is left in place
    throw new Error(`test operation(s) still running after ${OUTSTANDING_LIMIT_MS} ms (${ops.map((o) => o.name).join(', ')}); temporary root not removed`);
  }
  fs.rmSync(root, { recursive: true, force: true });
  const failed = ops.map((o, i) => ({ name: o.name, e: results[i] })).filter((x) => x.e !== null);
  if (failed.length) {
    throw new Error(`tracked test operation(s) failed: ${failed.map((x) => `${x.name}=${(x.e as { code?: string })?.code ?? String(x.e)}`).join(', ')}`);
  }
});

describe('startup sweep', () => {
  it('does nothing (and creates nothing) when there is no .work folder yet', async () => {
    expect(await runtime().startupSweep()).toEqual({ removed: 0, skipped: 0, failed: 0 });
    expect(fs.existsSync(layout.backupsDir)).toBe(false);
    expect(logs).toEqual([]);
  });

  it('removes leftovers of an interrupted backup and logs counts only (no paths)', async () => {
    fs.mkdirSync(layout.backupsDir);
    await ensurePrivateDir(layout.workDir);
    for (const n of [`${crypto.randomUUID()}.snapshot.tmp`, `${crypto.randomUUID()}.btbackup.partial`]) fs.writeFileSync(path.join(layout.workDir, n), 'leftover');
    expect(await runtime().startupSweep()).toMatchObject({ removed: 2, failed: 0 });
    expect(workLeft()).toEqual([]);
    expect(logs.join('\n')).toMatch(/removed 2 leftover/);
    expect(logs.join('\n')).not.toContain(root);
  });

  it.skipIf(process.platform === 'win32')('never throws: an unsafe .work (symlink) is reported by code only', async () => {
    fs.mkdirSync(layout.backupsDir);
    fs.mkdirSync(path.join(root, 'elsewhere'), { mode: 0o700 });
    fs.symlinkSync(path.join(root, 'elsewhere'), layout.workDir);
    expect(await runtime().startupSweep()).toEqual({ error: 'PATH_REJECTED' });
    expect(logs).toEqual(['[BACKUP] startup cleanup skipped (PATH_REJECTED)']);
  });
});

describe('backups', () => {
  it('runs one backup; a second one at the same time is refused (BACKUP_IN_PROGRESS)', async () => {
    const rt = runtime({ workerEntry: faulty('slow-blocking', { blockMs: 400 }) });
    const first = track('first backup', rt.runBackup({ secret: SECRET, kind: 'manual', kdf: FAST }));
    await expect(rt.runBackup({ secret: SECRET, kind: 'manual', kdf: FAST })).rejects.toMatchObject({ code: 'BACKUP_IN_PROGRESS' });
    const r = await first;
    expect(fs.existsSync(r.path)).toBe(true);
    expect(rt.busy).toBe(false);
    await lockFree();
  }, 60_000);

  it("the caller's signal cancels the backup", async () => {
    const ac = new AbortController();
    const p = runtime({ workerEntry: faulty('after-snapshot-hang') }).runBackup({ secret: SECRET, kind: 'manual', kdf: FAST, signal: ac.signal, onProgress: (x) => { if (x.stage === 'inspect') ac.abort(); } });
    await expect(p).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(workLeft()).toEqual([]);
    await lockFree();
  }, 60_000);
});

describe('restore coordination (shared lock, fail closed)', () => {
  it('runs the restore function while holding the shared lock; the lock is free afterwards, also after an error', async () => {
    const rt = runtime();
    const seen = await rt.exclusive(async () => {
      await expect(BackupLock.acquire(layout)).rejects.toMatchObject({ code: 'BACKUP_IN_PROGRESS' }); // held now
      return 'restored';
    });
    expect(seen).toBe('restored');
    await lockFree();
    await expect(rt.exclusive(async () => { throw new Error('restore step failed'); })).rejects.toThrow('restore step failed');
    await lockFree();
  });

  it('a running backup blocks a restore: the restore function is never called', async () => {
    const rt = runtime({ workerEntry: faulty('slow-blocking', { blockMs: 800 }) });
    // Barrier: createBackup acquires the shared lock (engine.ts BackupLock.acquire) before it starts the worker, and keeps
    // it until its final cleanup; the engine itself reports only 'prepare' (before the lock) and 'publish'. So the
    // worker's 'snapshot' progress proves the lock is held. No fixed wait: on Windows the ACL checks before the lock take
    // several PowerShell runs.
    let lockHeld!: () => void;
    const held = new Promise<void>((r) => { lockHeld = r; });
    const backup = track('backup', rt.runBackup({ secret: SECRET, kind: 'manual', kdf: FAST, onProgress: (p) => { if (p.stage === 'snapshot') lockHeld(); } }));
    await reached(held, backup, 'backup lock barrier');
    const fn = vi.fn(async () => 'x');
    await expect(rt.exclusive(fn)).rejects.toMatchObject({ code: 'BACKUP_IN_PROGRESS' });
    expect(fn).not.toHaveBeenCalled();
    await backup;
  }, 60_000);

  it('a running restore blocks a backup and a second restore', async () => {
    const rt = runtime();
    const h = heldRestore();
    const restore = track('restore', rt.exclusive(h.fn));
    await reached(h.started, restore, 'restore started'); // fn runs only once exclusive() holds the lock
    await expect(rt.runBackup({ secret: SECRET, kind: 'manual', kdf: FAST })).rejects.toMatchObject({ code: 'BACKUP_IN_PROGRESS' });
    await expect(rt.exclusive(async () => 'second')).rejects.toMatchObject({ code: 'BACKUP_IN_PROGRESS' });
    h.release();
    await restore;
    await lockFree();
  }, 60_000);

  it('the lock held by another process (another server on the same data): the restore is refused, not run', async () => {
    fs.mkdirSync(layout.backupsDir);
    await ensurePrivateDir(layout.workDir);
    const child = fork(path.join(HELPERS, 'backup-lock-holder.ts'), [JSON.stringify({ dataDir: root, dbFile: layout.dbFile, mode: 'hold' })], { execArgv: ['--import', TSX_LOADER], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    children.add(child);
    await new Promise<void>((resolve) => child.on('message', (m: any) => { if (m?.type === 'locked') resolve(); }));
    const fn = vi.fn(async () => 'x');
    await expect(runtime().exclusive(fn)).rejects.toMatchObject({ code: 'BACKUP_IN_PROGRESS' });
    expect(fn).not.toHaveBeenCalled();
  }, 60_000);

  it.skipIf(process.platform === 'win32')('a lock that cannot be verified (unsafe .work): refused, fail closed; no in-process fallback', async () => {
    fs.mkdirSync(layout.backupsDir);
    fs.mkdirSync(path.join(root, 'elsewhere'), { mode: 0o700 });
    fs.symlinkSync(path.join(root, 'elsewhere'), layout.workDir);
    const fn = vi.fn(async () => 'x');
    await expect(runtime().exclusive(fn)).rejects.toMatchObject({ code: 'PATH_REJECTED' });
    expect(fn).not.toHaveBeenCalled();
  });

  it('access rights that cannot be verified (Windows rules, injected): refused, fail closed', async () => {
    const fn = vi.fn(async () => 'x');
    await expect(runtime({ privateDir: { platform: 'win32', aclRunner: async () => { throw new Error('PowerShell blocked'); } } }).exclusive(fn)).rejects.toMatchObject({ code: 'PERMISSIONS_UNVERIFIED' });
    expect(fn).not.toHaveBeenCalled();
  });
});

describe('BackupRuntime.shutdown', () => {
  it('idle: returns at once; new work is refused afterwards', async () => {
    const rt = runtime();
    expect(await rt.shutdown(1000)).toBe('idle');
    await expect(rt.runBackup({ secret: SECRET, kind: 'manual', kdf: FAST })).rejects.toMatchObject({ code: 'CANCELLED' });
    await expect(rt.exclusive(async () => 'x')).rejects.toMatchObject({ code: 'BACKUP_IN_PROGRESS' });
  });

  it('cancels a running backup and waits for worker exit, cleanup and lock release', async () => {
    const rt = runtime({ workerEntry: faulty('after-snapshot-hang') });
    const p = track('cancelled backup', rt.runBackup({ secret: SECRET, kind: 'manual', kdf: FAST }).catch((e) => e));
    await new Promise((r) => setTimeout(r, 600)); // plaintext snapshot written, worker hanging
    expect(await rt.shutdown(20_000)).toBe('completed');
    expect(await p).toMatchObject({ code: 'CANCELLED' });
    expect(workLeft()).toEqual([]);
    await lockFree();
  }, 60_000);

  it('waits for a running restore to finish (bounded): deadline when it does not', async () => {
    const rt = runtime();
    const h = heldRestore();
    const restore = track('restore', rt.exclusive(h.fn));
    await reached(h.started, restore, 'restore started'); // the restore is running (lock held), not still preparing
    expect(await rt.shutdown(200)).toBe('deadline');
    h.release();
    await restore;
  });
});

describe('gracefulShutdown order and deadline (fake timers)', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  const steps = (o: { http?: () => Promise<void>; backups?: () => Promise<ShutdownOutcome>; closeDb?: () => void } = {}) => {
    const events: string[] = [];
    const s = {
      closeHttp: o.http ?? (async () => { events.push('http-closed'); }),
      stopBackups: o.backups ?? (async () => 'idle' as const),
      closeDatabase: () => { events.push('db-closed'); o.closeDb?.(); },
      exit: (c: number) => { events.push(`exit:${c}`); },
      log: (l: string) => events.push(l),
    };
    return { s, events };
  };

  it('the approved limits: 5 s for HTTP (unchanged) and 30 s for the whole shutdown', () => {
    expect(HTTP_CLOSE_GRACE_MS).toBe(5_000);
    expect(SERVER_SHUTDOWN_DEADLINE_MS).toBe(30_000);
  });

  it('normal shutdown: HTTP closed, no backup work, then the database, then exit', async () => {
    const { s, events } = steps();
    await gracefulShutdown(s);
    expect(events).toEqual(['http-closed', 'db-closed', 'exit:0']);
  });

  it('a connection that never closes delays shutdown by 5 s at most (as before)', async () => {
    const { s, events } = steps({ http: () => new Promise<void>(() => undefined) });
    const done = gracefulShutdown(s);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(events).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(events).toEqual(['db-closed', 'exit:0']);
  });

  it('active backup: the database is closed only after the backup work has stopped and cleaned up', async () => {
    let stopped!: () => void;
    const { s, events } = steps({ backups: () => new Promise<ShutdownOutcome>((r) => { stopped = () => { events.push('backup-cleaned'); r('completed'); }; }) });
    const done = gracefulShutdown(s);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(events).toEqual(['http-closed']); // still waiting for the backup, no forced exit
    stopped();
    await done;
    expect(events).toEqual(['http-closed', 'backup-cleaned', '[SHUTDOWN] backup work stopped and cleaned up', 'db-closed', 'exit:0']);
  });

  it('deadline: backup work still running at 30 s -> forced exit once (database closed first), never an unbounded wait', async () => {
    const { s, events } = steps({ backups: () => new Promise<ShutdownOutcome>(() => undefined) });
    void gracefulShutdown(s);
    await vi.advanceTimersByTimeAsync(SERVER_SHUTDOWN_DEADLINE_MS - 1);
    expect(events).toEqual(['http-closed']);
    await vi.advanceTimersByTimeAsync(1);
    expect(events).toEqual(['http-closed', '[SHUTDOWN] deadline reached; forcing exit (backup leftovers are cleaned up at the next start)', 'db-closed', 'exit:0']);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(events.filter((e) => e.startsWith('exit'))).toHaveLength(1);
  });

  it('a database that fails to close still exits', async () => {
    const { s, events } = steps({ closeDb: () => { throw new Error('busy'); } });
    await gracefulShutdown(s);
    expect(events).toEqual(['http-closed', 'db-closed', '[SHUTDOWN] database close failed', 'exit:0']);
  });
});
