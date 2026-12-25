/**
 * Phase 9A.4 (A+C) crash matrix: a real child process runs the restore / rollback / audit code and is KILLED
 * (SIGKILL; TerminateProcess on Windows) at an exact step; then startup recovery runs as on the next start and the
 * result is checked: integrity, which data is live, application_id, markers, pending records, audit rows, leftovers.
 * No production hook is used: the stop points come from the internal `deps` parameter inside the test child only.
 * (Real power loss is not simulated: a kill keeps the OS page cache; see docs for the manual Windows checks.)
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { openDatabase } from '../../server/db/open';
import { ensurePrivateDir } from '../../server/backup/privateDir';
import { recoverAtStartup, processStartupPendingAudits } from '../../server/backup/restoreRecovery';
import { restorePaths, type RestorePaths } from '../../server/backup/restoreSwap';
import { listRestoreFiles } from '../../server/backup/restoreMarker';
import { isReservedAppId } from '../../server/backup/restoreStamp';

const TSX = pathToFileURL(createRequire(__filename).resolve('tsx')).href;
const CHILD = path.join(__dirname, '..', 'helpers', 'restore-crash-child.ts');
let root: string;
let p: RestorePaths;
let backupFile: string;
const logs: string[] = [];
const opts = () => ({ dataDir: p.dataDir, dbFile: p.dbFile, log: (l: string) => { logs.push(l); } });

async function makeDb(file: string, category: string): Promise<void> {
  const { db } = await openDatabase(file, { backupDir: path.join(root, 'scratch'), log: () => undefined });
  db.run('INSERT INTO categories (name) VALUES (?)', [category]);
  db.close();
}

beforeEach(async () => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'bt-crash-')));
  const data = path.join(root, 'data');
  fs.mkdirSync(data);
  p = restorePaths(data, path.join(data, 'pharmacy.sqlite'));
  fs.mkdirSync(p.backupDir, { recursive: true });
  await ensurePrivateDir(p.workDir);
  await makeDb(p.dbFile, 'LIVE');
  backupFile = path.join(root, 'backup.sqlite');
  await makeDb(backupFile, 'RESTORED');
  logs.length = 0;
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

/** run the child until it reports `step`, then kill it; resolves with what it printed */
function runAndKill(mode: string, step: string, extra: Record<string, unknown> = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', TSX, CHILD, JSON.stringify({ mode, dataDir: p.dataDir, dbFile: p.dbFile, backupFile, step, ...extra })], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`step ${step} not reached: ${out} ${err}`)); }, 60_000);
    child.stdout.on('data', (d) => {
      out += String(d);
      if (out.includes(`REACHED ${step}`)) child.kill('SIGKILL');
    });
    child.stderr.on('data', (d) => { err += String(d); });
    child.on('exit', () => {
      clearTimeout(timer);
      if (out.includes(`REACHED ${step}`)) resolve(out);
      else reject(new Error(`child ended without reaching ${step}: ${out} ${err}`));
    });
  });
}

const restoreIdNow = (): string | null => {
  const l = listRestoreFiles(p.workDir);
  return l.markers[0]?.id ?? l.pendings[0]?.id ?? null;
};

/** recovery as on the next start, then the checks every crash point must satisfy */
async function recoverAndCheck(expectData: 'LIVE' | 'RESTORED', expectOutcome?: string) {
  const outcome = await recoverAtStartup(opts());
  if (expectOutcome) expect(outcome).toBe(expectOutcome);
  const { db } = await openDatabase(p.dbFile, { backupDir: p.backupDir, log: () => undefined });
  try {
    await processStartupPendingAudits(db, opts());
    expect(db.integrityCheck()).toEqual([]);
    expect(db.all<{ name: string }>('SELECT name FROM categories ORDER BY name').map((r) => r.name)).toEqual([expectData]);
    expect(isReservedAppId(db.get<{ v: number }>('SELECT application_id AS v FROM pragma_application_id')!.v)).toBe(false);
    const restoreRows = db.get<{ n: number }>("SELECT COUNT(*) AS n FROM audit_logs WHERE action_type = 'BACKUP_RESTORE'")!.n;
    const rollbackRows = db.get<{ n: number }>("SELECT COUNT(*) AS n FROM audit_logs WHERE action_type IN ('RESTORE_ROLLED_BACK_AT_STARTUP', 'RESTORE_ROLLED_BACK_AFTER_OPEN_FAILURE')")!.n;
    if (expectData === 'RESTORED') expect([restoreRows, rollbackRows]).toEqual([1, 0]);
    else expect(restoreRows).toBe(0);
    return { outcome, rollbackRows };
  } finally {
    db.close();
    // no restore files, no temporary leftovers, the live database is the only data file
    const l = listRestoreFiles(p.workDir);
    expect([...l.markers, ...l.markerTmps, ...l.pendings, ...l.pendingTmps, ...l.loose]).toEqual([]);
    expect(fs.readdirSync(p.dataDir).filter((n) => !/-(wal|shm)$/.test(n)).sort()).toEqual(['backups', 'pharmacy.sqlite']);
    expect(fs.readdirSync(p.backupDir).filter((n) => /\.(tmp|partial)$/.test(n))).toEqual([]);
    // a second start changes nothing
    expect(await recoverAtStartup(opts())).toBe('none');
  }
}

describe('kill during a restore (A1-A6)', () => {
  const cases: [string, 'LIVE' | 'RESTORED', string][] = [
    ['link:1', 'LIVE', 'cleaned'],               // PREPARED marker linked, temporary name not removed
    ['prepared', 'LIVE', 'cleaned'],
    ['incoming-written', 'LIVE', 'cleaned'],
    ['incoming-stamped', 'LIVE', 'cleaned'],
    ['live-closed', 'LIVE', 'cleaned'],
    ['safety-copy-chunk', 'LIVE', 'cleaned'],    // partial safety copy (.tmp)
    ['safety-copied', 'LIVE', 'cleaned'],
    ['link:2', 'LIVE', 'cleaned'],               // safety copy linked, .tmp not removed
    ['safety-published', 'LIVE', 'cleaned'],
    ['link:3', 'LIVE', 'cleaned'],               // SAFETY_READY marker linked
    ['safety-ready', 'LIVE', 'cleaned'],
    ['replaced', 'LIVE', 'rolled-back'],         // renamed, REPLACED not yet written
    ['replaced-marked', 'LIVE', 'rolled-back'],
    ['opened', 'LIVE', 'rolled-back'],           // migrations done, commit not started
    ['txn-open', 'LIVE', 'rolled-back'],         // uncommitted write transaction in the restored database
    ['commit-in-txn', 'LIVE', 'rolled-back'],    // inside the commit transaction
    ['committed', 'RESTORED', 'completed'],      // committed, FINALIZED not written
    ['finalized', 'RESTORED', 'completed'],
    ['markers-deleted', 'RESTORED', 'none'],
  ];
  for (const [step, data, outcome] of cases) {
    it(`killed at ${step} -> ${outcome}, ${data} data`, async () => {
      await runAndKill('restore', step);
      const { rollbackRows } = await recoverAndCheck(data, outcome);
      if (outcome === 'rolled-back') expect(rollbackRows).toBe(1);
    }, 120_000);
  }
});

describe('kill during the A7 rollback (restored database cannot be opened)', () => {
  for (const step of ['recovering', 'preserve-copy-chunk:main', 'preserve-published', 'preserved', 'side-removed', 'rollback-copy-chunk', 'installed', 'pending-written', 'rolled-back', 'markers-deleted']) {
    it(`killed at ${step} -> the previous database, exactly one rollback audit row`, async () => {
      await runAndKill('restore', step, { failOpen: true });
      const id = restoreIdNow();
      const { rollbackRows } = await recoverAndCheck('LIVE');
      expect(rollbackRows).toBe(1);
      if (id) expect(fs.readdirSync(p.backupDir).filter((n) => n.startsWith(`recovery-displaced-${id}`) && n.endsWith('.sqlite'))).toHaveLength(1);
    }, 120_000);
  }
});

describe('kill during startup recovery, then start again', () => {
  for (const step of ['recovering', 'preserve-copy-chunk:main', 'preserve-copied:main', 'preserve-published', 'link:2', 'preserved', 'side-removed', 'rollback-copy-chunk', 'rollback-copied', 'installed', 'pending-written', 'rolled-back']) {
    it(`restore killed after REPLACED, recovery killed at ${step} -> recovery completes on the next start`, async () => {
      await runAndKill('restore', 'replaced-marked');
      const id = restoreIdNow()!;
      await runAndKill('recover', step);
      const { rollbackRows } = await recoverAndCheck('LIVE');
      expect(rollbackRows).toBe(1);
      // C3a: at most one preserved main file of this restore remains, never a .partial
      expect(fs.readdirSync(p.backupDir).filter((n) => n.startsWith(`recovery-displaced-${id}`) && n.endsWith('.sqlite'))).toHaveLength(1);
    }, 120_000);
  }
});

describe('kill around the audit row', () => {
  it('audit row committed, process killed before the pending record is deleted -> no second row', async () => {
    await runAndKill('restore', 'replaced-marked');
    expect(await recoverAtStartup(opts())).toBe('rolled-back');
    expect(listRestoreFiles(p.workDir).pendings).toHaveLength(1);
    await runAndKill('audit', 'pending-unlink');
    expect(listRestoreFiles(p.workDir).pendings).toHaveLength(1); // still there
    const { rollbackRows } = await recoverAndCheck('LIVE', 'pending-only');
    expect(rollbackRows).toBe(1);
  }, 120_000);
});

describe('the restored database itself is never selected after a failed open', () => {
  it('after an A7 rollback the preserved restored database still carries the stamp; copying it back stops startup', async () => {
    await runAndKill('restore', 'markers-deleted', { failOpen: true });
    await recoverAndCheck('LIVE');
    const displaced = fs.readdirSync(p.backupDir).find((n) => /^recovery-displaced-.*-a7-001\.sqlite$/.test(n))!;
    const d = new Database(path.join(p.backupDir, displaced), { readonly: true });
    expect(isReservedAppId(d.pragma('application_id', { simple: true }) as number)).toBe(true);
    d.close();
    fs.copyFileSync(path.join(p.backupDir, displaced), p.dbFile); // someone puts it back by hand
    await expect(recoverAtStartup(opts())).rejects.toMatchObject({ code: 'RESTORE_DB_STAMPED' });
  }, 120_000);
});
