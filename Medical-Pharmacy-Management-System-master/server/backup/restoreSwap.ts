/**
 * Phase 9A.4 (A+C): replacing the live database with a restored one, interruption-safe.
 *
 * performRestore (caller holds the shared BackupLock, e.g. BackupRuntime.exclusive):
 *   preflight (reserved application_id, no pending recovery, live not stamped, free space) -> marker PREPARED ->
 *   A1 incoming file ('wx', fsync, validated, stamped "restore pending", size + SHA-256) ->
 *   A2 read invoice sequences, close the live database (failure: reopen, abort) ->
 *   A3 WAL/SHM/journal check (a non-empty -wal is never deleted: abort) ->
 *   A4 verified safety copy backups/pre-restore-<stamp>.sqlite ('wx' tmp, fsync, SHA-256, no-replace publish) ->
 *   marker SAFETY_READY -> A5 one same-folder rename over the live file -> marker REPLACED ->
 *   A6 open (migrations) + ONE commit transaction (invoice sequences raised, BACKUP_RESTORE audit row with the exact
 *   "[restoreId=<uuid>]" prefix, original application_id restored) -> marker FINALIZED -> markers deleted.
 *   Any failure before A5 puts the old database back in service and cleans up only this run's own files.
 *   A7: failure to open/commit -> finishRollback (preserve the failed set, install the verified safety copy, durable
 *   audit-pending record, ROLLED_BACK) -> reopen the old database -> markers deleted -> audit row.
 *
 * finishRollback (shared by A7 and startup recovery; R1-R5): RECOVERING -> preservation of the current DB/WAL/SHM
 * (C3, with C3a orphan cleanup) -> PRESERVED -> side files removed -> safety copy installed and verified ->
 * audit-pending record (no replace, read back) -> ROLLED_BACK. The caller deletes the markers (R6) and writes the audit
 * row (R7/R8). Only the marker-bound, SHA-256-verified safety copy is ever installed automatically.
 *
 * Every step is synchronous except opening the database, so no other request runs in between. `deps` exists for
 * deterministic tests only (internal factory); the server always uses the frozen REAL_DEPS.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DbAdapter } from '../db/adapter';
import { DbAdapter as Adapter } from '../db/adapter';
import { checkExistingDatabase } from '../db/open';
import { raiseSequences } from '../sales/invoiceNumbers';
import { backupLayout } from './paths';
import { appIdFromHeader, hashFile, hasNonEmptyWal, isReservedAppId, readHeaderAppId, stampFor } from './restoreStamp';
import {
  copyExclusiveSync, deleteMarkers, DISPLACED_NAME, incomingNameFor, isDiskFull, isRestoreFailure, listRestoreFiles,
  plainFile, publishNoReplaceSync, readValidMarkers, REAL_IO, RestoreFailure, rollbackTmpNameFor, syncDirSync,
  withRetrySync, writeExclusiveSync, writeMarker, type Facts, type Marker, type MarkerState, type PreservedFile,
  type RestoreCode, type RestoreIo, type SequenceFloor,
} from './restoreMarker';
import { auditPrefix, processPendingAudits, readPending, writePending } from './restoreAuditPending';
import { pendingNameFor } from './restoreMarker';

export const SPACE_MARGIN_BYTES = 256 * 1024 * 1024;

export interface RestorePaths { dataDir: string; dbFile: string; backupDir: string; workDir: string }
export function restorePaths(dataDir: string, dbFile: string): RestorePaths {
  const l = backupLayout(dataDir, dbFile);
  return { dataDir: l.dataDir, dbFile: l.dbFile, backupDir: l.backupsDir, workDir: l.workDir };
}

export interface RestoreDeps {
  io: RestoreIo;
  /** called at named points; tests use it to inject a failure or to stop the process at an exact step */
  onStep: (step: string) => void;
  freeBytes: (dir: string) => Promise<number>;
  /** make the folder entry of the replaced live file durable (POSIX fsync of the folder; nothing on Windows) */
  syncDir: (dir: string) => void;
}
const realFreeBytes = async (dir: string): Promise<number> => {
  const s = await fs.promises.statfs(dir);
  return Number(s.bavail) * Number(s.bsize);
};
export const REAL_DEPS: RestoreDeps = Object.freeze({ io: REAL_IO, onStep: () => undefined, freeBytes: realFreeBytes, syncDir: syncDirSync });

export interface RestoreEnv {
  paths: RestorePaths;
  getDb: () => DbAdapter;
  setDb: (db: DbAdapter) => void;
  /** open (and migrate) a database file; the server passes its openDatabase wrapper */
  openDb: (file: string) => Promise<DbAdapter>;
  log: (line: string) => void;
}

export interface RestoreRequest {
  buffer: Buffer;
  actorUserId: number | null;
  actorName: string | null;
  ip: string;
  userAgent: string;
}

export interface RestoreResult { restoreId: string; issuedSequences: SequenceFloor[] }

const toFailure = (e: unknown, fallback: RestoreCode, id: string | null): RestoreFailure => {
  if (isRestoreFailure(e)) return e;
  return new RestoreFailure(isDiskFull(e) ? 'RESTORE_DISK_SPACE' : fallback, id, (e as any)?.code ?? (e as any)?.name ?? '');
};
const exists = (p: string) => { try { fs.lstatSync(p); return true; } catch { return false; } };
const sameFacts = (a: Facts, b: Facts) => a.size === b.size && a.sha256 === b.sha256;
const stateOf = (m: Marker): MarkerState => {
  const { seq: _s, writtenAt: _w, ...s } = m;
  return s;
};

/** remove a file that this run created (or that is a known disposable copy); ignore "missing" */
function removeOwn(p: string, io: RestoreIo): void {
  try { withRetrySync(() => io.unlinkSync(p)); } catch (e: any) { if (e?.code !== 'ENOENT') throw e; }
}

// ---------------------------------------------------------------------------------------------------------------
// preservation (C3, C3a)
// ---------------------------------------------------------------------------------------------------------------

/** names referenced by any valid PRESERVED marker of this restore (never deleted) */
function protectedNames(workDir: string, id: string): Set<string> {
  const s = new Set<string>();
  for (const m of readValidMarkers(workDir, id)) for (const f of m.preserved ?? []) s.add(f.name);
  return s;
}

/**
 * C3a: delete the files of earlier, unfinished preservation attempts of THIS restore (no valid PRESERVED marker refers
 * to them; the originals are still in place because nothing is removed before PRESERVED). Exact names only, plain
 * files only; a legitimate final/.partial pair (crash between link and unlink) may share one inode. Anything else
 * that starts with this restore's prefix but cannot be classified stops the recovery. Returns the next attempt number.
 */
export function cleanupOrphansAndNextAttempt(p: RestorePaths, id: string, io: RestoreIo): number {
  const keep = protectedNames(p.workDir, id);
  const prefix = `recovery-displaced-${id}`;
  const names = fs.readdirSync(p.backupDir).filter((n) => n.startsWith(prefix));
  const cands: { name: string; attempt: number; st: fs.Stats }[] = [];
  for (const n of names) {
    const m = DISPLACED_NAME.exec(n);
    if (!m || m[1] !== id) throw new RestoreFailure('RESTORE_ORPHAN_AMBIGUOUS', id, 'unexpected name');
    const st = fs.lstatSync(path.join(p.backupDir, n));
    if (st.isSymbolicLink() || !st.isFile()) throw new RestoreFailure('RESTORE_ORPHAN_AMBIGUOUS', id, 'not a plain file');
    cands.push({ name: n, attempt: Number(m[3]), st });
  }
  const next = (cands.length ? Math.max(...cands.map((c) => c.attempt)) : 0) + 1;
  const orphans = cands.filter((c) => !keep.has(c.name));
  for (const c of orphans) {
    if (c.st.nlink === 1) continue;
    const partner = c.name.endsWith('.partial') ? c.name.slice(0, -'.partial'.length) : `${c.name}.partial`;
    const other = orphans.find((o) => o.name === partner);
    if (c.st.nlink !== 2 || !other || other.st.ino !== c.st.ino || other.st.dev !== c.st.dev) throw new RestoreFailure('RESTORE_ORPHAN_AMBIGUOUS', id, 'unexpected link');
  }
  for (const c of [...orphans].sort((a, b) => Number(b.name.endsWith('.partial')) - Number(a.name.endsWith('.partial')))) {
    withRetrySync(() => io.unlinkSync(path.join(p.backupDir, c.name)));
  }
  if (orphans.length) syncDirSync(p.backupDir);
  if (next > 999) throw new RestoreFailure('RESTORE_PRESERVE_FAILED', id, 'too many attempts');
  return next;
}

/** C3: copy the current DB/WAL/SHM set to recovery-displaced-<id>-<source>-<NNN>.* (verified, no replace) */
export function preserveCurrentSet(p: RestorePaths, id: string, source: 'a7' | 'startup', deps: RestoreDeps): PreservedFile[] {
  const { io, onStep } = deps;
  fs.mkdirSync(p.backupDir, { recursive: true });
  const attempt = cleanupOrphansAndNextAttempt(p, id, io);
  const nnn = String(attempt).padStart(3, '0');
  const roles = ([['main', p.dbFile, ''], ['wal', `${p.dbFile}-wal`, '-wal'], ['shm', `${p.dbFile}-shm`, '-shm']] as const).filter(([, f]) => exists(f));
  for (const [, f] of roles) plainFile(f);
  const s1 = roles.map(([, f]) => hashFile(f));
  const created: string[] = [];
  const out: PreservedFile[] = [];
  try {
    roles.forEach(([role, src, suffix], i) => {
      const final = path.join(p.backupDir, `recovery-displaced-${id}-${source}-${nnn}.sqlite${suffix}`);
      const part = `${final}.partial`;
      created.push(part);
      const f = copyExclusiveSync(src, part, io, () => onStep(`preserve-copy-chunk:${role}`));
      if (!sameFacts(f, s1[i])) throw new RestoreFailure('RESTORE_LIVE_NOT_QUIESCENT', id, 'copy differs');
      onStep(`preserve-copied:${role}`);
      out.push({ role, name: path.basename(final), size: f.size, sha256: f.sha256 });
    });
    const s2 = roles.map(([, f]) => hashFile(f));
    if (!s2.every((f, i) => sameFacts(f, s1[i]))) throw new RestoreFailure('RESTORE_LIVE_NOT_QUIESCENT', id, 'source changed');
    for (const f of out) {
      const final = path.join(p.backupDir, f.name);
      publishNoReplaceSync(`${final}.partial`, final, io);
      created.push(final);
    }
    onStep('preserve-published');
    for (const f of out) if (!sameFacts(hashFile(path.join(p.backupDir, f.name)), f)) throw new RestoreFailure('RESTORE_PRESERVE_FAILED', id, 'verify');
    return out;
  } catch (e) {
    for (const c of created.reverse()) { try { removeOwn(c, io); } catch { /* left for the next attempt's C3a cleanup */ } }
    throw toFailure(e, 'RESTORE_PRESERVE_FAILED', id);
  }
}

function verifyPreserved(p: RestorePaths, m: Marker): void {
  for (const f of m.preserved ?? []) {
    const file = path.join(p.backupDir, f.name);
    try { plainFile(file); } catch { throw new RestoreFailure('RESTORE_PRESERVE_FAILED', m.restoreId, 'preserved file missing'); }
    if (!sameFacts(hashFile(file), f)) throw new RestoreFailure('RESTORE_PRESERVE_FAILED', m.restoreId, 'preserved file changed');
  }
}

/** the marker-bound safety copy exists as a plain file with exactly the recorded size and SHA-256 */
export function verifySafetyCopy(p: RestorePaths, m: Marker): string {
  const file = path.join(p.backupDir, m.safetyName);
  if (!m.live) throw new RestoreFailure('RESTORE_SAFETY_COPY_INVALID', m.restoreId);
  try { plainFile(file); } catch { throw new RestoreFailure('RESTORE_SAFETY_COPY_INVALID', m.restoreId, 'missing'); }
  if (!sameFacts(hashFile(file), m.live)) throw new RestoreFailure('RESTORE_SAFETY_COPY_INVALID', m.restoreId, 'hash');
  return file;
}

/** DB_FILE is exactly the old live database (no WAL with content, same size and SHA-256) */
export function dbIsLive(dbFile: string, live: Facts | null): boolean {
  if (!live || !exists(dbFile) || hasNonEmptyWal(dbFile)) return false;
  return sameFacts(hashFile(dbFile), live);
}

// ---------------------------------------------------------------------------------------------------------------
// R1-R5
// ---------------------------------------------------------------------------------------------------------------

/**
 * Put the verified safety copy back in place and record the rollback durably (R1-R5). Idempotent: it continues from
 * whatever phase the newest marker records. Throws RestoreFailure (nothing deleted) when a step cannot be proven.
 */
export function finishRollback(p: RestorePaths, start: Marker, source: 'a7' | 'startup', deps: RestoreDeps = REAL_DEPS): Marker {
  const { io, onStep } = deps;
  const id = start.restoreId;
  let cur = start;
  if (!['RECOVERING', 'PRESERVED', 'ROLLED_BACK'].includes(cur.phase)) {
    cur = writeMarker(p.workDir, { ...stateOf(cur), phase: 'RECOVERING', source }, io);
    onStep('recovering');
  }
  const src = cur.source ?? source;
  if (cur.phase === 'ROLLED_BACK') {
    if (!dbIsLive(p.dbFile, cur.live)) throw new RestoreFailure('RESTORE_DB_CONTRADICTION', id, 'rolled back but database differs');
  } else {
    if (!dbIsLive(p.dbFile, cur.live)) {
      const safety = verifySafetyCopy(p, cur);
      if (cur.phase === 'PRESERVED') verifyPreserved(p, cur);
      else {
        const preserved = preserveCurrentSet(p, id, src, deps);
        cur = writeMarker(p.workDir, { ...stateOf(cur), phase: 'PRESERVED', preserved }, io);
        verifyPreserved(p, cur);
        onStep('preserved');
      }
      // R3: side files of the displaced database go (they are preserved), then the safety copy is installed
      for (const ext of ['-wal', '-shm']) removeOwn(`${p.dbFile}${ext}`, io);
      syncDirSync(p.dataDir);
      onStep('side-removed');
      for (const n of fs.readdirSync(p.dataDir)) {
        if (n.startsWith(`${path.basename(p.dbFile)}.rollback-${id}-`) && /\.tmp$/.test(n)) { plainFile(path.join(p.dataDir, n)); removeOwn(path.join(p.dataDir, n), io); }
      }
      const tmp = path.join(p.dataDir, rollbackTmpNameFor(path.basename(p.dbFile), id, 1));
      try {
        const f = copyExclusiveSync(safety, tmp, io, () => onStep('rollback-copy-chunk'));
        if (!sameFacts(f, cur.live!)) throw new RestoreFailure('RESTORE_SAFETY_COPY_INVALID', id, 'copy');
        onStep('rollback-copied');
        withRetrySync(() => io.renameSync(tmp, p.dbFile));
      } catch (e) {
        try { removeOwn(tmp, io); } catch { /* removed by the next attempt */ }
        throw toFailure(e, 'RESTORE_ROLLBACK_FAILED', id);
      }
      syncDirSync(p.dataDir);
      onStep('installed');
      if (!dbIsLive(p.dbFile, cur.live)) throw new RestoreFailure('RESTORE_ROLLBACK_FAILED', id, 'verify');
    }
    // R4: durable audit-pending record, read back and validated, before ROLLED_BACK
    if (fs.existsSync(path.join(p.workDir, pendingNameFor(id)))) {
      if (!readPending(p.workDir, id)) throw new RestoreFailure('RESTORE_AUDIT_PENDING_INVALID', id);
    } else {
      writePending(p.workDir, {
        restoreId: id, source: src, event: src === 'a7' ? 'RESTORE_ROLLED_BACK_AFTER_OPEN_FAILURE' : 'RESTORE_ROLLED_BACK_AT_STARTUP',
        rolledBackAt: new Date().toISOString(), actorUserId: cur.actorUserId, safetyName: cur.safetyName,
        displacedNames: (cur.preserved ?? []).map((f) => f.name),
      }, io);
    }
    onStep('pending-written');
    cur = writeMarker(p.workDir, { ...stateOf(cur), phase: 'ROLLED_BACK' }, io);
    onStep('rolled-back');
  }
  if (!readPending(p.workDir, id)) {
    if (fs.existsSync(path.join(p.workDir, pendingNameFor(id)))) throw new RestoreFailure('RESTORE_AUDIT_PENDING_INVALID', id);
    writePending(p.workDir, {
      restoreId: id, source: src, event: src === 'a7' ? 'RESTORE_ROLLED_BACK_AFTER_OPEN_FAILURE' : 'RESTORE_ROLLED_BACK_AT_STARTUP',
      rolledBackAt: new Date().toISOString(), actorUserId: cur.actorUserId, safetyName: cur.safetyName, displacedNames: (cur.preserved ?? []).map((f) => f.name),
    }, io);
  }
  return cur;
}

// ---------------------------------------------------------------------------------------------------------------
// A1-A7
// ---------------------------------------------------------------------------------------------------------------

function validateIncoming(file: string): string | null {
  const problems = checkExistingDatabase(file);
  if (!problems.length) {
    const probe = Adapter.open(file, { readonly: true });
    try {
      const t = probe.tableNames();
      if (!t.includes('users') || !t.includes('products')) problems.push('not-pharmacy');
    } finally {
      probe.close();
    }
  }
  return problems.length ? (problems.includes('not-pharmacy') ? 'not-pharmacy' : 'damaged') : null;
}

const removeSideFiles = (file: string, io: RestoreIo) => { for (const ext of ['-wal', '-shm', '-journal']) removeOwn(`${file}${ext}`, io); };

/** the logical application_id of the open live database */
const liveAppId = (db: DbAdapter): number => db.get<{ v: number }>('SELECT application_id AS v FROM pragma_application_id')!.v;

/**
 * Restore `req.buffer` (an already decrypted SQLite image) over the live database. The caller holds the shared
 * BackupLock. Resolves on success with the new database active; throws RestoreFailure otherwise (fatal=true means the
 * server must exit: the live database could not be put back in service).
 */
export async function performRestore(env: RestoreEnv, req: RestoreRequest, deps: RestoreDeps = REAL_DEPS): Promise<RestoreResult> {
  const { paths: p, log } = env;
  const { io, onStep } = deps;
  const dbName = path.basename(p.dbFile);

  // preflight (nothing written yet)
  const originalAppId = appIdFromHeader(req.buffer.subarray(0, 100));
  if (originalAppId === null) throw new RestoreFailure('RESTORE_DAMAGED');
  if (isReservedAppId(originalAppId)) throw new RestoreFailure('RESTORE_UNSUPPORTED_FILE');
  const listing = listRestoreFiles(p.workDir);
  if (listing.markers.length || listing.markerTmps.length || listing.loose.some((n) => !/audit-pending/.test(n))) throw new RestoreFailure('RESTORE_RECOVERY_REQUIRED');
  if (isReservedAppId(liveAppId(env.getDb()))) throw new RestoreFailure('RESTORE_RECOVERY_REQUIRED', null, 'live database is stamped');
  const sz = (f: string) => { try { return fs.statSync(f).size; } catch { return 0; } };
  const liveBytes = sz(p.dbFile) + sz(`${p.dbFile}-wal`);
  // incoming + preserved copy of the restored set + pre-migration backup of it; safety copy + rollback temp copy
  const needed = 3 * req.buffer.length + 2 * liveBytes + SPACE_MARGIN_BYTES;
  fs.mkdirSync(p.backupDir, { recursive: true });
  let free: number;
  try { free = Math.min(await deps.freeBytes(p.dataDir), await deps.freeBytes(p.backupDir)); } catch { throw new RestoreFailure('RESTORE_DISK_SPACE', null, 'free space unknown'); }
  if (!(free >= needed)) throw new RestoreFailure('RESTORE_DISK_SPACE');

  const restoreId = crypto.randomUUID();
  const stamp = stampFor(restoreId);
  const incoming = path.join(p.dataDir, incomingNameFor(dbName, restoreId));
  const safetyName = `pre-restore-${new Date().toISOString().replace(/[:.]/g, '-')}.sqlite`;
  const safety = path.join(p.backupDir, safetyName);
  let state: MarkerState = {
    restoreId, phase: 'PREPARED', dbName, incomingName: path.basename(incoming), safetyName, originalAppId,
    live: null, incoming: null, issuedSequences: null, actorUserId: req.actorUserId && req.actorUserId > 0 ? req.actorUserId : null, source: null, preserved: null,
  };
  writeMarker(p.workDir, state, io);
  onStep('prepared');

  let liveClosed = false;
  let issued: SequenceFloor[] = [];
  // H1: the replacement boundary. It becomes true in the same statement sequence as the successful rename; from then
  // on the live file IS the restored, stamped database and the pre-replacement handler below must never run.
  let replaced = false;
  let safetyReady: Marker | null = null;
  try {
    // A1: incoming file, validated, stamped
    writeExclusiveSync(incoming, req.buffer, io);
    onStep('incoming-written');
    const bad = validateIncoming(incoming);
    removeSideFiles(incoming, io);
    if (bad) throw new RestoreFailure('RESTORE_DAMAGED', restoreId, bad);
    const w = Adapter.open(incoming, { busyTimeoutMs: 0 });
    try {
      w.exec(`PRAGMA application_id = ${stamp}`);
      w.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      w.close();
    }
    removeSideFiles(incoming, io);
    if (readHeaderAppId(incoming) !== stamp) throw new RestoreFailure('RESTORE_FAILED', restoreId, 'stamp');
    const fd = io.openSync(incoming, 'r+');
    try { io.fsyncSync(fd); } finally { io.closeSync(fd); }
    const incomingFacts = hashFile(incoming);
    onStep('incoming-stamped');

    // A2: invoice numbers already issued here, then close the live database
    const live = env.getDb();
    issued = live.tableNames().includes('invoice_sequences') ? live.all<SequenceFloor>('SELECT tenant_id, next_value FROM invoice_sequences') : [];
    try { live.close(); } catch (e) { liveClosed = true; throw toFailure(e, 'RESTORE_FAILED', restoreId); }
    liveClosed = true;
    onStep('live-closed');
    // A3: a -wal with content after a clean close means committed data could be lost: never delete it
    if (hasNonEmptyWal(p.dbFile) || exists(`${p.dbFile}-journal`)) throw new RestoreFailure('RESTORE_LIVE_NOT_QUIESCENT', restoreId);
    removeOwn(`${p.dbFile}-wal`, io);
    removeOwn(`${p.dbFile}-shm`, io);

    // A4: verified safety copy, published without replacing
    const before = hashFile(p.dbFile);
    const copied = copyExclusiveSync(p.dbFile, `${safety}.tmp`, io, () => onStep('safety-copy-chunk'));
    onStep('safety-copied');
    if (!sameFacts(copied, before) || !sameFacts(hashFile(`${safety}.tmp`), before) || !sameFacts(hashFile(p.dbFile), before)) throw new RestoreFailure('RESTORE_FAILED', restoreId, 'safety copy verify');
    publishNoReplaceSync(`${safety}.tmp`, safety, io);
    onStep('safety-published');
    state = { ...state, phase: 'SAFETY_READY', live: before, incoming: incomingFacts, issuedSequences: issued };
    safetyReady = writeMarker(p.workDir, state, io);
    onStep('safety-ready');

    // A5: one same-folder replacement -- the LAST statement of this block, so that every error caught below happened
    // before the live file was replaced
    withRetrySync(() => io.renameSync(incoming, p.dbFile));
    replaced = true;
  } catch (e) {
    if (replaced) throw new Error('unreachable: the rename is the last statement of the pre-replacement block');
    // nothing was replaced: put the old database back in service; remove only this run's own files
    const f = toFailure(e, 'RESTORE_FAILED', restoreId);
    try {
      removeOwn(incoming, io);
      removeSideFiles(incoming, io);
      removeOwn(`${safety}.tmp`, io);
      if (liveClosed) env.setDb(await env.openDb(p.dbFile));
      deleteMarkers(p.workDir, restoreId, io);
    } catch (cleanupErr: any) {
      log(`[RESTORE] cleanup after a failed restore did not complete (${cleanupErr?.code ?? cleanupErr?.name ?? 'Error'})`);
      if (liveClosed && !safeIsOpen(env)) f.fatal = true;
    }
    throw f;
  }

  // H1/M1: everything between the rename and a durable REPLACED marker. A failure here must never be treated as
  // "nothing was replaced": the restored, stamped file is live, the global adapter is closed, and the durable
  // SAFETY_READY marker plus the stamp let both this process (A7 rollback) and startup recovery undo the restore.
  // Markers and the safety copy are kept; the restored file is never opened as the live database on this path.
  let cur: Marker;
  try {
    deps.syncDir(p.dataDir);
    onStep('replaced');
    cur = writeMarker(p.workDir, { ...state, phase: 'REPLACED' }, io);
    onStep('replaced-marked');
  } catch (e: any) {
    log(`[RESTORE] a step after replacing the database failed (${e?.code ?? e?.name ?? 'Error'}); putting the previous database back`);
    return rollbackAfterFailure(env, safetyReady!, deps, 'RESTORE_ROLLED_BACK');
  }

  // A6: open + one commit transaction
  let local: DbAdapter | null = null;
  try {
    local = await env.openDb(p.dbFile);
    onStep('opened');
    const db = local;
    db.transaction(() => {
      if (issued.length) raiseSequences(db, issued);
      const tenant = state.actorUserId ? db.get<{ tenant_id: number | null }>('SELECT tenant_id FROM users WHERE id = ?', [state.actorUserId])?.tenant_id ?? null : null;
      const continues = issued.length ? `; invoice numbering continues after the numbers already issued (${issued.map((x) => `store ${x.tenant_id}: next ${x.next_value}`).join(', ')})` : '';
      db.run('INSERT INTO audit_logs (user_id, user_name, action_type, description, target_type, ip_address, user_agent, tenant_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [state.actorUserId, req.actorName || 'System', 'BACKUP_RESTORE', `${auditPrefix(restoreId)} Restored database successfully from encrypted backup file${continues}`, 'BACKUP', req.ip, req.userAgent, tenant]);
      db.exec(`PRAGMA application_id = ${originalAppId}`);
      onStep('commit-in-txn');
    });
    onStep('committed');
  } catch (e: any) {
    log(`[RESTORE] the restored database could not be opened or finished (${e?.code ?? e?.name ?? 'Error'}); putting the previous database back`);
    try { local?.close(); } catch { /* already closed */ }
    return rollbackAfterFailure(env, cur, deps, 'RESTORE_OPEN_FAILED');
  }

  // committed: the restore is complete even if the remaining bookkeeping fails (startup recovery finishes it)
  try {
    cur = writeMarker(p.workDir, { ...state, phase: 'FINALIZED' }, io);
    onStep('finalized');
    deleteMarkers(p.workDir, restoreId, io);
    onStep('markers-deleted');
  } catch (e: any) {
    log(`[RESTORE] restore completed; marker cleanup is left to the next start (${e?.code ?? e?.name ?? 'Error'})`);
  }
  env.setDb(local);
  return { restoreId, issuedSequences: issued };
}

function safeIsOpen(env: RestoreEnv): boolean {
  try { return env.getDb().isOpen; } catch { return false; }
}

/**
 * A failure after the live file was replaced: the restored file might be stamped/unfinished, so the server must not
 * keep running unless it is serving the previous database again; otherwise the failure is fatal (the caller answers
 * and exits). One rule for every caller, decided from the restore state AND the active adapter (M1 safety net).
 */
export function restoreFailureIsFatal(err: unknown, activeDbOpen: boolean): boolean {
  if (!activeDbOpen) return true;
  return isRestoreFailure(err) ? err.fatal : false;
}

/**
 * A7 (and H1/M1): the restored database could not be put into service -> verified rollback from the safety copy, old
 * database reopened and made active. `code` is what the caller reports on success of the rollback.
 */
async function rollbackAfterFailure(env: RestoreEnv, cur: Marker, deps: RestoreDeps, code: 'RESTORE_OPEN_FAILED' | 'RESTORE_ROLLED_BACK'): Promise<never> {
  const { paths: p, log } = env;
  try {
    finishRollback(p, cur, 'a7', deps);
  } catch (e) {
    const f = toFailure(e, 'RESTORE_ROLLBACK_FAILED', cur.restoreId);
    f.fatal = true;
    throw f;
  }
  let reopened: DbAdapter;
  try {
    reopened = await env.openDb(p.dbFile);
  } catch {
    const f = new RestoreFailure('RESTORE_ROLLBACK_REOPEN_FAILED', cur.restoreId);
    f.fatal = true;
    throw f;
  }
  // M2: if the marker cleanup fails, the durable ROLLED_BACK marker + the audit-pending record (or the audit row
  // written below) let the next start recognise this completed rollback even after the database has been used.
  try { deleteMarkers(p.workDir, cur.restoreId, deps.io); deps.onStep('markers-deleted'); } catch (e: any) { log(`[RESTORE] rollback finished; marker cleanup is left to the next start (${e?.code ?? 'Error'})`); }
  env.setDb(reopened);
  try { processPendingAudits(reopened, p.workDir, log, { onlyId: cur.restoreId, io: deps.io }); } catch (e: any) { log(`[RESTORE] rollback audit left for the next start (${e?.code ?? 'Error'})`); }
  throw new RestoreFailure(code, cur.restoreId);
}
