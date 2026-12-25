/**
 * Phase 9A.3: the backup worker's lifecycle (crash, hang, timeouts, cancellation, memory, protocol violations) and
 * verifyBackupFile. Every failure must end with: the right code, nothing published, no plaintext or .partial left in
 * .work, and the lock released. Misbehaving workers come from tests/helpers/backup-worker-faulty.ts.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import { Worker } from 'node:worker_threads';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { createBackup, verifyBackupFile, type CreateBackupOptions, type WorkerEntry } from '../../server/backup/engine';
import { BackupLock } from '../../server/backup/lock';
import { backupLayout, type BackupLayout } from '../../server/backup/paths';
import { parseJob, parseWorkerMessage, type WorkerJob } from '../../server/backup/workerProtocol';

const FAST = { N: 2 ** 15, r: 8, p: 1 };
const SECRET = 'Worker-Test-Pass 3';
const TSX_LOADER = pathToFileURL(createRequire(__filename).resolve('tsx')).href;
const FAULTY = path.join(__dirname, '..', 'helpers', 'backup-worker-faulty.ts');
const faulty = (fault: string, extra: Record<string, unknown> = {}): WorkerEntry => ({ file: FAULTY, execArgv: ['--import', TSX_LOADER], workerData: { manual: true, fault, ...extra } });
let root: string;
let layout: BackupLayout;
const workLeft = () => (fs.existsSync(layout.workDir) ? fs.readdirSync(layout.workDir).filter((n) => n !== 'backup.lock' && n !== 'backup.lock-journal') : []);
const opts = (extra: Partial<CreateBackupOptions> = {}): CreateBackupOptions => ({ dataDir: root, dbFile: layout.dbFile, secret: SECRET, kind: 'manual', appVersion: '1.0.0', kdf: FAST, ...extra });

/**
 * The engine arms the idle timer when it creates the worker (engine.ts runWorker), so the idle window also covers the
 * worker's start-up (thread, tsx loader, module loading) until its first message. That start-up differs per machine
 * (about 0.1-0.3 s measured on Linux, 0.5-1.0 s on Windows), so the short timeouts of the timing tests are derived from
 * it instead of being fixed: IDLE = max(300, ceil(3 x STARTUP) + 200), where STARTUP is the slowest of 3 measured
 * starts of the same faulty worker after one warm-up start. The relationships the tests rely on (a block longer than
 * the idle timeout, an overall timeout longer than it, a cancellation before it) are kept as multiples of IDLE.
 */
let IDLE = 300;
/** milliseconds from creating the faulty worker (as runWorker does) to its first message; the probe is then terminated */
function workerStartupMs(): Promise<number> {
  return new Promise((resolve, reject) => {
    const job = {
      type: 'create', jobId: crypto.randomUUID(), dbFile: 'unused', snapshotPath: 'unused', partialFd: 0, secret: 'probe',
      kdf: { N: 1024, r: 8, p: 1 }, chunkSize: 65536, appVersion: 'probe', kind: 'manual', backupId: crypto.randomUUID(),
      createdAt: new Date().toISOString(), maxPlaintextBytes: 1024,
    };
    const t0 = performance.now();
    // 'stuck-in-snapshot' announces 'snapshot' as its first statement and never touches the (unused) file fields
    const w = new Worker(FAULTY, { execArgv: ['--import', TSX_LOADER], workerData: { manual: true, fault: 'stuck-in-snapshot' } });
    let elapsed: number | null = null;
    w.once('message', () => { elapsed = performance.now() - t0; void w.terminate(); });
    w.once('error', reject);
    w.once('exit', () => (elapsed === null ? reject(new Error('probe worker exited before its first message')) : resolve(elapsed)));
    w.postMessage(job);
  });
}
beforeAll(async () => {
  await workerStartupMs(); // warm-up (tsx transform cache, module loading)
  const runs = [await workerStartupMs(), await workerStartupMs(), await workerStartupMs()];
  IDLE = Math.max(300, Math.ceil(3 * Math.max(...runs)) + 200);
}, 90_000);

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'bt-worker-')));
  layout = backupLayout(root, path.join(root, 'pharmacy.sqlite'));
  const db = new Database(layout.dbFile);
  db.pragma('journal_mode = WAL');
  db.exec("CREATE TABLE users (id INTEGER PRIMARY KEY); CREATE TABLE products (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO users VALUES (1);");
  const ins = db.prepare('INSERT INTO products (name) VALUES (?)');
  db.transaction(() => { for (let i = 0; i < 2000; i++) ins.run(`p${i}`); })();
  db.close();
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

/** after any failure: nothing published, nothing left in .work, and the lock can be taken again */
async function assertCleanAfterFailure() {
  expect(workLeft()).toEqual([]);
  expect(fs.existsSync(layout.encryptedDir) ? fs.readdirSync(layout.encryptedDir) : []).toEqual([]);
  const l = await BackupLock.acquire(layout);
  l.release();
}

describe('worker failures are contained and cleaned up', () => {
  // options may be a function: the table is built before beforeAll has measured IDLE
  const cases: Array<[string, Partial<CreateBackupOptions> | (() => Partial<CreateBackupOptions>), string, string?]> = [
    ['crash', {}, 'WORKER_FAILED', 'crash'],
    ['exit-silently', {}, 'WORKER_FAILED', 'exit'],
    ['exit-code', {}, 'WORKER_FAILED', 'exit'],
    ['bad-result', {}, 'WORKER_FAILED', 'protocol'],
    ['wrong-job', {}, 'WORKER_FAILED', 'protocol'],
    ['leak', {}, 'WORKER_FAILED', 'protocol'],
    ['hang', { idleTimeoutMs: 400 }, 'TIMEOUT', 'idle'],
    ['progress-forever', { timeoutMs: 700, idleTimeoutMs: 10_000 }, 'TIMEOUT', 'overall'],
    // hangs after announcing the blocking 'inspect' stage: since M1 (9A.4) the idle timer is paused there, so only the
    // overall timeout stops it
    ['after-snapshot-hang', () => ({ idleTimeoutMs: IDLE, timeoutMs: 4 * IDLE }), 'TIMEOUT', 'overall'],
    ['after-verify-fail', {}, 'VERIFY_FAILED', 'mismatch'],
  ];
  for (const [fault, extra, code, stage] of cases) {
    it(`${fault} -> ${code}${stage ? ` (${stage})` : ''}`, async () => {
      const p = createBackup(opts({ workerEntry: faulty(fault), ...(typeof extra === 'function' ? extra() : extra) }));
      await expect(p).rejects.toMatchObject(stage ? { code, stage } : { code });
      await assertCleanAfterFailure();
    }, 60_000);
  }

  it('a reported error code is passed through (e.g. DISK_SPACE from the worker); unknown codes are a protocol violation', async () => {
    await expect(createBackup(opts({ workerEntry: faulty('fail-code', { code: 'DISK_SPACE', stage: 'encrypt' }) }))).rejects.toMatchObject({ code: 'DISK_SPACE', stage: 'encrypt' });
    await expect(createBackup(opts({ workerEntry: faulty('fail-code', { code: 'NOT_A_CODE' }) }))).rejects.toMatchObject({ code: 'WORKER_FAILED', stage: 'protocol' });
    await expect(createBackup(opts({ workerEntry: faulty('fail-code', { code: 'CORRUPT', stage: 'has spaces and /slashes' }) }))).rejects.toMatchObject({ code: 'WORKER_FAILED', stage: 'protocol' });
    await assertCleanAfterFailure();
  }, 60_000);

  it('memory over the worker heap limit -> WORKER_FAILED (memory)', async () => {
    await expect(createBackup(opts({ workerEntry: faulty('oom'), workerResourceLimits: { maxOldGenerationSizeMb: 32, maxYoungGenerationSizeMb: 8 } }))).rejects.toMatchObject({ code: 'WORKER_FAILED', stage: 'memory' });
    await assertCleanAfterFailure();
  }, 60_000);

  it('a worker script that cannot be loaded -> WORKER_FAILED', async () => {
    await expect(createBackup(opts({ workerEntry: { file: path.join(root, 'missing-worker.cjs'), execArgv: [] } }))).rejects.toMatchObject({ code: 'WORKER_FAILED' });
    await assertCleanAfterFailure();
  }, 60_000);
});

describe('M1: idle timeout paused only in blocking stages (real worker thread, short timeouts)', () => {
  it('a snapshot and an inspection that each block longer than the idle timeout complete; the backup is published', async () => {
    const r = await createBackup(opts({ workerEntry: faulty('slow-blocking', { blockMs: Math.ceil(2.25 * IDLE) }), idleTimeoutMs: IDLE }));
    expect(fs.existsSync(r.path)).toBe(true);
    expect(workLeft()).toEqual([]);
  }, 60_000);

  it('after the blocking stage the idle timeout is active again: silence in a normal stage -> TIMEOUT idle', async () => {
    const stages: string[] = [];
    await expect(createBackup(opts({ workerEntry: faulty('resume-then-hang', { blockMs: Math.ceil(1.75 * IDLE) }), idleTimeoutMs: IDLE, onProgress: (x) => { stages.push(x.stage); } }))).rejects.toMatchObject({ code: 'TIMEOUT', stage: 'idle' });
    // the idle timeout fired in the normal stage after the block, not during start-up or the blocking stage
    expect(stages).toContain('encrypt');
    await assertCleanAfterFailure();
  }, 60_000);

  it('a worker stuck in a blocking stage is still stopped by the overall timeout (idle paused, overall not)', async () => {
    const started = Date.now();
    await expect(createBackup(opts({ workerEntry: faulty('stuck-in-snapshot'), idleTimeoutMs: IDLE, timeoutMs: 4 * IDLE }))).rejects.toMatchObject({ code: 'TIMEOUT', stage: 'overall' });
    expect(Date.now() - started).toBeLessThan(30_000);
    await assertCleanAfterFailure();
  }, 60_000);

  it('cancellation while the worker is blocked in a stage: CANCELLED only after the thread has stopped; clean afterwards', async () => {
    const ac = new AbortController();
    const p = createBackup(opts({ workerEntry: faulty('stuck-in-snapshot'), idleTimeoutMs: IDLE, signal: ac.signal, onProgress: (x) => { if (x.stage === 'snapshot') setTimeout(() => ac.abort(), Math.floor((2 * IDLE) / 3)); } }));
    await expect(p).rejects.toMatchObject({ code: 'CANCELLED' });
    await assertCleanAfterFailure();
  }, 60_000);
});

describe('cancellation', () => {
  it('an already-aborted signal: CANCELLED before anything is created', async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(createBackup(opts({ signal: ac.signal }))).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(fs.existsSync(layout.backupsDir)).toBe(false);
  });

  it('aborting while the snapshot (plaintext) exists: CANCELLED, the worker is stopped, the plaintext and .partial are removed', async () => {
    const ac = new AbortController();
    const p = createBackup(opts({ workerEntry: faulty('after-snapshot-hang'), signal: ac.signal, onProgress: (x) => { if (x.stage === 'inspect') ac.abort(); } }));
    await expect(p).rejects.toMatchObject({ code: 'CANCELLED' });
    await assertCleanAfterFailure();
  }, 60_000);

  it('aborting during a real backup: CANCELLED and clean', async () => {
    const ac = new AbortController();
    const p = createBackup(opts({ signal: ac.signal, onProgress: (x) => { if (x.stage === 'encrypt') ac.abort(); } }));
    await expect(p).rejects.toMatchObject({ code: 'CANCELLED' });
    await assertCleanAfterFailure();
  }, 60_000);
});

describe('verifyBackupFile', () => {
  let backup: string;
  beforeEach(async () => { backup = (await createBackup(opts())).path; }, 60_000);

  it('verifies a good backup and returns its header and manifest (no plaintext written anywhere)', async () => {
    const before = fs.readdirSync(layout.workDir).sort();
    const v = await verifyBackupFile(backup, SECRET);
    expect(v.fileBytes).toBe(fs.statSync(backup).size);
    expect(v.manifest.meta.rowCounts).toEqual({ products: 2000, users: 1 });
    expect(fs.readdirSync(layout.workDir).sort()).toEqual(before);
  }, 60_000);

  it('keeps the reader codes: wrong password, tampering, truncation, not a backup; refuses links and relative paths', async () => {
    await expect(verifyBackupFile(backup, 'not the password 1')).rejects.toMatchObject({ code: 'WRONG_SECRET_OR_HEADER_DAMAGED' });
    const copy = (mutate: (b: Buffer) => Buffer) => { const p = path.join(root, `${crypto.randomUUID()}.btbackup`); fs.writeFileSync(p, mutate(Buffer.from(fs.readFileSync(backup)))); return p; };
    await expect(verifyBackupFile(copy((b) => { b[b.length - 40] ^= 1; return b; }), SECRET)).rejects.toMatchObject({ code: 'CORRUPT' });
    await expect(verifyBackupFile(copy((b) => b.subarray(0, b.length - 1)), SECRET)).rejects.toMatchObject({ code: 'TRUNCATED' });
    await expect(verifyBackupFile(copy((b) => Buffer.concat([b, Buffer.from('x')])), SECRET)).rejects.toMatchObject({ code: 'TRAILING_DATA' });
    await expect(verifyBackupFile(copy(() => Buffer.from('SQLite format 3\0 not a backup')), SECRET)).rejects.toMatchObject({ code: 'NOT_A_BACKUP' });
    await expect(verifyBackupFile(path.join(root, 'missing.btbackup'), SECRET)).rejects.toMatchObject({ code: 'PATH_REJECTED' });
    await expect(verifyBackupFile('relative.btbackup', SECRET)).rejects.toMatchObject({ code: 'PATH_REJECTED' });
    await expect(verifyBackupFile(backup, '')).rejects.toMatchObject({ code: 'EMPTY_SECRET' });
    if (process.platform !== 'win32') {
      const link = path.join(root, 'link.btbackup');
      fs.symlinkSync(backup, link);
      await expect(verifyBackupFile(link, SECRET)).rejects.toMatchObject({ code: 'PATH_REJECTED' });
    }
  }, 60_000);
});

describe('protocol validation', () => {
  const job: WorkerJob = { type: 'verify', jobId: 'j1', file: '/x.btbackup', secret: 's', maxPlaintextBytes: 10 };
  it('jobs: exact shape only', () => {
    expect(parseJob(job)).toEqual(job);
    for (const bad of [null, [], { ...job, extra: 1 }, { ...job, type: 'delete' }, { ...job, maxPlaintextBytes: -1 }, { ...job, file: '' }]) {
      expect(() => parseJob(bad)).toThrow(expect.objectContaining({ code: 'WORKER_FAILED', stage: 'protocol' }));
    }
  });
  it('worker messages: exact shape, matching job, known codes, plain stage labels; never extra fields', () => {
    expect(parseWorkerMessage({ type: 'progress', jobId: 'j1', stage: 'verify', bytesDone: 1, bytesTotal: 2 }, job)).toBeTruthy();
    expect(parseWorkerMessage({ type: 'failed', jobId: 'j1', code: 'CORRUPT', stage: 'record' }, job)).toBeTruthy();
    const bad = [
      { type: 'progress', jobId: 'j2', stage: 'verify', bytesDone: 1, bytesTotal: 2 },
      { type: 'progress', jobId: 'j1', stage: 'publish', bytesDone: 1, bytesTotal: 2 },
      { type: 'failed', jobId: 'j1', code: 'CORRUPT', stage: 'record', message: 'details' },
      { type: 'failed', jobId: 'j1', code: 'Error', stage: 'x' },
      { type: 'done', jobId: 'j1', result: { info: {}, manifest: {}, fileBytes: 1 } },
      { type: 'other', jobId: 'j1' },
    ];
    for (const b of bad) expect(() => parseWorkerMessage(b, job)).toThrow(expect.objectContaining({ code: 'WORKER_FAILED' }));
  });
});
