/**
 * TEST HELPER ONLY (Phase 9A.4 A+C crash matrix). Runs the real restore / recovery / audit code in a child process
 * and, when the named step is reached, tells the parent ("REACHED <step>" on fd 1, written synchronously) and blocks
 * forever, so the parent can kill the process at exactly that point. The stop points are supplied through the
 * internal `deps` parameter of the modules; nothing here exists in, or can be activated from, the production server.
 *
 * argv[2] = JSON { mode: 'restore' | 'recover' | 'audit', dataDir, dbFile, backupFile?, step, failOpen? }
 *   step 'link:N' = stop right after the N-th link() (published name exists, temporary name not yet removed)
 *   failOpen      = the first open of the restored database fails (drives the A7 rollback path)
 *   step 'txn-open' (restore mode) = open the restored database, write inside an open transaction, then stop
 */
import fs from 'node:fs';
import { openDatabase } from '../../server/db/open';
import { DbAdapter } from '../../server/db/adapter';
import { BackupLock } from '../../server/backup/lock';
import { backupLayout } from '../../server/backup/paths';
import { ensurePrivateDir } from '../../server/backup/privateDir';
import { performRestore, restorePaths, REAL_DEPS, type RestoreDeps } from '../../server/backup/restoreSwap';
import { recoverAtStartup } from '../../server/backup/restoreRecovery';
import { processPendingAudits } from '../../server/backup/restoreAuditPending';
import { REAL_IO } from '../../server/backup/restoreMarker';

const a = JSON.parse(process.argv[2]) as { mode: 'restore' | 'recover' | 'audit'; dataDir: string; dbFile: string; backupFile?: string; step: string; failOpen?: boolean };
const reached = (s: string): never => {
  fs.writeSync(1, `REACHED ${s}\n`);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); // block until killed
  throw new Error('unreachable');
};
let links = 0;
const deps: RestoreDeps = {
  ...REAL_DEPS,
  freeBytes: async () => 1e15,
  onStep: (s) => { if (s === a.step) reached(s); },
  io: {
    ...REAL_IO,
    linkSync: (from: fs.PathLike, to: fs.PathLike) => { fs.linkSync(from, to); links++; if (a.step === `link:${links}`) reached(a.step); },
    unlinkSync: (f: fs.PathLike) => { if (a.mode === 'audit' && a.step === 'pending-unlink' && String(f).endsWith('.audit-pending.json')) reached(a.step); fs.unlinkSync(f); },
  },
};
const open = async (f: string) => (await openDatabase(f, { backupDir: restorePaths(a.dataDir, a.dbFile).backupDir, log: () => undefined })).db;

(async () => {
  if (a.mode === 'recover') {
    await recoverAtStartup({ dataDir: a.dataDir, dbFile: a.dbFile, log: () => undefined }, deps);
  } else if (a.mode === 'audit') {
    const db = await open(a.dbFile);
    processPendingAudits(db, restorePaths(a.dataDir, a.dbFile).workDir, () => undefined, { io: deps.io });
  } else {
    // as the server does (BackupRuntime.exclusive): backups folder, verified private .work, then the shared lock
    const layout = backupLayout(a.dataDir, a.dbFile);
    fs.mkdirSync(layout.backupsDir, { recursive: true });
    await ensurePrivateDir(layout.workDir);
    const lock = await BackupLock.acquire(layout);
    let current: DbAdapter = await open(a.dbFile);
    let opens = 0;
    await performRestore({
      paths: restorePaths(a.dataDir, a.dbFile), getDb: () => current, setDb: (d) => { current = d; }, log: () => undefined,
      openDb: async (f) => {
        opens++;
        if (a.step === 'txn-open' && opens === 1) {
          const db = DbAdapter.open(f);
          db.exec('BEGIN IMMEDIATE');
          db.run('INSERT INTO categories (name) VALUES (?)', ['UNCOMMITTED']);
          db.exec(`PRAGMA application_id = 0`);
          reached('txn-open');
        }
        if (a.failOpen && opens === 1) throw new Error('injected open failure');
        return open(f);
      },
    }, { buffer: fs.readFileSync(a.backupFile!), actorUserId: 1, actorName: 'Owner', ip: '127.0.0.1', userAgent: 'crash-test' }, deps).catch(() => undefined);
    lock.release();
  }
  fs.writeSync(1, 'DONE\n');
  process.exit(0);
})().catch((e) => { fs.writeSync(1, `ERROR ${e?.code ?? e?.name} ${e?.stage ?? ''}\n`); process.exit(3); });
