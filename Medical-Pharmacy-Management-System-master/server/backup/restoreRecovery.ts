/**
 * Phase 9A.4 (A+C): restore recovery at server start, BEFORE initDatabase() and before HTTP listens.
 *
 * Without restore files in .work the only checks are: a stamped live database (an unfinished restore whose markers
 * were lost) stops startup; a missing database together with restore artifacts stops startup; otherwise nothing
 * happens. With restore files the shared BackupLock is taken (no lock -> stop; there is no in-process fallback),
 * leftover temporary names are resolved, and the newest valid marker plus evidence from the database decide:
 *   rollback phases (RECOVERING/PRESERVED/ROLLED_BACK)        -> finish the rollback, delete markers
 *   committed restore proven (integrity, original application_id, exactly one audit row, sequences) -> clean up
 *   FINALIZED without proof, contradictions, foreign or other-tag database, missing/changed safety copy -> STOP
 *   PREPARED with an unstamped database                       -> clean up (nothing was replaced)
 *   SAFETY_READY/REPLACED: missing, damaged, stamped, = incoming, or live main + foreign WAL -> verified rollback
 *                          exactly the old live database      -> clean up (safety copy verified)
 * STOP = RestoreFailure thrown: nothing is deleted or overwritten; the server exits with a fixed code.
 * Audit-pending records are processed after initDatabase() (processStartupPendingAudits).
 */
import fs from 'node:fs';
import path from 'node:path';
import type { DbAdapter } from '../db/adapter';
import { BackupLock } from './lock';
import { backupLayout } from './paths';
import { ensurePrivateDir, type PrivateDirOptions } from './privateDir';
import { hashFile, hasNonEmptyWal, inspectLogical, isReservedAppId, logicalAppId, stampFor } from './restoreStamp';
import {
  deleteMarkers, incomingNameFor, isRestoreFailure, listRestoreFiles, pendingNameFor, plainFile, readValidMarkers, resolveTmpNames,
  RestoreFailure, withRetrySync, syncDirSync, type Facts, type Marker,
} from './restoreMarker';
import { processPendingAudits, readPending } from './restoreAuditPending';
import { dbIsLive, finishRollback, REAL_DEPS, restorePaths, verifySafetyCopy, type RestoreDeps, type RestorePaths } from './restoreSwap';

export interface RecoveryOptions {
  dataDir: string;
  dbFile: string;
  log: (line: string) => void;
  privateDir?: PrivateDirOptions;
}
export type RecoveryOutcome = 'none' | 'pending-only' | 'completed' | 'cleaned' | 'rolled-back' | 'rollback-finalized';

const exists = (p: string) => { try { fs.lstatSync(p); return true; } catch { return false; } };
const same = (a: Facts | null, b: Facts | null) => !!a && !!b && a.size === b.size && a.sha256 === b.sha256;

function restoreArtifactsExist(p: RestorePaths): boolean {
  const dbName = path.basename(p.dbFile);
  const inData = (() => { try { return fs.readdirSync(p.dataDir); } catch { return []; } })();
  const inBackups = (() => { try { return fs.readdirSync(p.backupDir); } catch { return []; } })();
  return inData.some((n) => n.startsWith(`${dbName}.restore-`) || n.startsWith(`${dbName}.rollback-`))
    || inBackups.some((n) => n.startsWith('pre-restore-') || n.startsWith('recovery-displaced-'));
}

function assertNotStamped(dbFile: string): void {
  let v: number | null;
  try { v = logicalAppId(dbFile); } catch { throw new RestoreFailure('RESTORE_LIVE_NOT_QUIESCENT', null, 'database changed while being inspected'); }
  if (v !== null && isReservedAppId(v)) throw new RestoreFailure('RESTORE_DB_STAMPED');
}

interface DbEvidence {
  exists: boolean;
  walNonEmpty: boolean;
  main: Facts | null;
  readable: boolean;
  integrityOk: boolean;
  appId: number | null;
  auditCount: number;
  sequencesOk: boolean;
}

/** evidence about the live database file, read only from private copies (the originals are never opened) */
function inspectDb(dbFile: string, m: Marker): DbEvidence {
  if (!exists(dbFile)) return { exists: false, walNonEmpty: false, main: null, readable: false, integrityOk: false, appId: null, auditCount: 0, sequencesOk: false };
  plainFile(dbFile);
  const walNonEmpty = hasNonEmptyWal(dbFile);
  const main = hashFile(dbFile);
  let r;
  try {
    r = inspectLogical(dbFile, (ro) => {
      const tables = new Set((ro.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((x) => x.name));
      const auditCount = tables.has('audit_logs')
        ? (ro.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action_type = 'BACKUP_RESTORE' AND substr(description, 1, 48) = '[restoreId=' || ? || ']'").get(m.restoreId) as { n: number }).n
        : 0;
      const floors = m.issuedSequences ?? [];
      const sequencesOk = floors.length === 0 || (tables.has('invoice_sequences') && floors.every((f) => {
        const row = ro.prepare('SELECT next_value AS v FROM invoice_sequences WHERE tenant_id = ?').get(f.tenant_id) as { v: number } | undefined;
        return !!row && row.v >= f.next_value;
      }));
      return { auditCount, sequencesOk };
    });
  } catch {
    throw new RestoreFailure('RESTORE_LIVE_NOT_QUIESCENT', m.restoreId, 'database changed while being inspected');
  }
  return { exists: true, walNonEmpty, main, readable: r.readable, integrityOk: r.integrityOk, appId: r.appId, auditCount: r.extra?.auditCount ?? 0, sequencesOk: r.extra?.sequencesOk ?? false };
}

/** remove this restore's own leftovers that are never evidence: the incoming file, temporary copies */
function removeLeftovers(p: RestorePaths, m: Marker): void {
  const dbName = path.basename(p.dbFile);
  const incoming = path.join(p.dataDir, incomingNameFor(dbName, m.restoreId));
  let any = false;
  // the safety copy's temporary name: a crash between link() and unlink() leaves it as a second name of the published
  // copy (same file) -> only that name goes; without a published copy it is an unpublished partial copy -> it goes
  const safetyTmp = path.join(p.backupDir, `${m.safetyName}.tmp`);
  if (exists(safetyTmp)) {
    const st = fs.lstatSync(safetyTmp);
    const finalPath = path.join(p.backupDir, m.safetyName);
    const fst = exists(finalPath) ? fs.lstatSync(finalPath) : null;
    if (st.isSymbolicLink() || !st.isFile()) throw new RestoreFailure('RESTORE_ORPHAN_AMBIGUOUS', m.restoreId, 'safety copy temporary name');
    if (fst ? !(fst.ino === st.ino && fst.dev === st.dev && st.nlink === 2) : st.nlink !== 1) throw new RestoreFailure('RESTORE_ORPHAN_AMBIGUOUS', m.restoreId, 'safety copy temporary name');
    withRetrySync(() => fs.unlinkSync(safetyTmp));
    any = true;
  }
  const victims = [incoming, `${incoming}-wal`, `${incoming}-shm`, `${incoming}-journal`];
  for (const n of fs.readdirSync(p.dataDir)) if (n.startsWith(`${dbName}.rollback-${m.restoreId}-`) && n.endsWith('.tmp')) victims.push(path.join(p.dataDir, n));
  for (const v of victims) {
    if (!exists(v)) continue;
    plainFile(v);
    withRetrySync(() => fs.unlinkSync(v));
    any = true;
  }
  if (any) { syncDirSync(p.dataDir); syncDirSync(p.backupDir); }
}

/**
 * M2: a ROLLED_BACK restore whose markers could not be deleted, after which the (rolled-back) database was used. The
 * completed rollback is accepted ONLY when every piece of evidence agrees: every marker file of this restore is valid
 * (nothing damaged or ambiguous); the live database is readable, passes integrity_check and carries no stamp; it has
 * no BACKUP_RESTORE row for this restore; it has at most one rollback row (approved types, exact restore id); an
 * existing audit-pending record of this restore is valid; and (F1) the database itself contains exactly one
 * RESTORE_ROLLED_BACK_AFTER_OPEN_FAILURE row of this exact restore (written by the A7 flow into the reopened database).
 * A pending record alone never qualifies. Nothing else qualifies.
 */
function completedRollbackProven(p: RestorePaths, m: Marker): boolean {
  const id = m.restoreId;
  const l = listRestoreFiles(p.workDir);
  if (l.markerTmps.some((x) => x.id === id)) return false;
  const files = l.markers.filter((x) => x.id === id);
  if (files.length === 0 || files.length !== readValidMarkers(p.workDir, id).length) return false;
  if (!exists(p.dbFile)) return false;
  let r;
  try {
    r = inspectLogical(p.dbFile, (ro) => {
      const tables = new Set((ro.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((x) => x.name));
      if (!tables.has('audit_logs')) return { rollbackRows: 0, a7Rows: 0, restoreRows: 0 };
      const count = (types: string[]) => (ro.prepare(`SELECT COUNT(*) AS n FROM audit_logs WHERE action_type IN (${types.map(() => '?').join(',')}) AND substr(description, 1, 48) = '[restoreId=' || ? || ']'`).get(...types, id) as { n: number }).n;
      return {
        rollbackRows: count(['RESTORE_ROLLED_BACK_AT_STARTUP', 'RESTORE_ROLLED_BACK_AFTER_OPEN_FAILURE']),
        a7Rows: count(['RESTORE_ROLLED_BACK_AFTER_OPEN_FAILURE']),
        restoreRows: count(['BACKUP_RESTORE']),
      };
    });
  } catch {
    throw new RestoreFailure('RESTORE_LIVE_NOT_QUIESCENT', id, 'database changed while being inspected');
  }
  if (!r.readable || !r.integrityOk || r.appId === null || isReservedAppId(r.appId) || !r.extra) return false;
  if (r.extra.restoreRows !== 0 || r.extra.rollbackRows > 1) return false;
  const pendingFile = fs.existsSync(path.join(p.workDir, pendingNameFor(id)));
  if (pendingFile && readPending(p.workDir, id) === null) return false;
  // F1 (owner decision): a used database qualifies ONLY through database-internal proof -- exactly one rollback row of
  // this exact restore with the event the A7 rollback flow writes into the reopened database. A pending record lives
  // in .work, not in the database, so it never substitutes for that row (it cannot bind the current database to the
  // rolled-back one). Without the row: STOP, evidence kept.
  return r.extra.a7Rows === 1;
}

function decideAndAct(p: RestorePaths, m: Marker, deps: RestoreDeps, log: (line: string) => void): RecoveryOutcome {
  const id = m.restoreId;
  const say = (decision: string) => log(`[RESTORE-RECOVERY] restoreId=${id} phase=${m.phase} decision=${decision}`);
  const rollback = (): RecoveryOutcome => {
    say('rollback');
    finishRollback(p, m, 'startup', deps);
    deleteMarkers(p.workDir, id, deps.io);
    removeLeftovers(p, m);
    log(`[RESTORE-RECOVERY] restoreId=${id} outcome=rolled-back (the previous database is in place; the safety copy is kept)`);
    return 'rolled-back';
  };
  if (m.phase === 'ROLLED_BACK' && !dbIsLive(p.dbFile, m.live)) {
    // M2: the rollback completed earlier; only its marker cleanup was interrupted and the database has been used since
    if (!completedRollbackProven(p, m)) throw new RestoreFailure('RESTORE_DB_CONTRADICTION', id, 'rolled back but database differs');
    say('rollback-already-completed');
    deleteMarkers(p.workDir, id, deps.io);
    removeLeftovers(p, m);
    log(`[RESTORE-RECOVERY] restoreId=${id} outcome=rollback-finalized (nothing reinstalled; remaining markers removed)`);
    return 'rollback-finalized';
  }
  if (m.phase === 'RECOVERING' || m.phase === 'PRESERVED' || m.phase === 'ROLLED_BACK') return rollback();

  const e = inspectDb(p.dbFile, m);
  if (e.readable && e.auditCount > 0) {
    const proof = e.integrityOk && e.auditCount === 1 && e.appId === m.originalAppId && e.sequencesOk && (m.phase === 'REPLACED' || m.phase === 'FINALIZED');
    if (!proof) throw new RestoreFailure('RESTORE_DB_CONTRADICTION', id, 'audit row without complete commit evidence');
    say('completed');
    removeLeftovers(p, m);
    deleteMarkers(p.workDir, id, deps.io);
    return 'completed';
  }
  if (m.phase === 'FINALIZED') throw new RestoreFailure('RESTORE_DB_CONTRADICTION', id, 'finalized without commit evidence');

  if (m.phase === 'PREPARED') {
    if (!e.exists) throw new RestoreFailure('RESTORE_DB_CONTRADICTION', id, 'database missing before replacement');
    if (e.appId !== null && isReservedAppId(e.appId)) throw new RestoreFailure('RESTORE_DB_STAMPED', id);
    say('not-replaced');
    removeLeftovers(p, m);
    deleteMarkers(p.workDir, id, deps.io);
    return 'cleaned';
  }

  // SAFETY_READY or REPLACED
  if (!e.exists || !e.readable || !e.integrityOk) return rollback();
  if (e.appId === stampFor(id)) return rollback();
  if (e.appId !== null && isReservedAppId(e.appId)) throw new RestoreFailure('RESTORE_DB_STAMPED', id, 'another restore');
  if (!e.walNonEmpty && same(e.main, m.live)) {
    verifySafetyCopy(p, m); // strict: a missing or changed safety copy stops startup
    say('not-replaced');
    removeLeftovers(p, m);
    deleteMarkers(p.workDir, id, deps.io);
    return 'cleaned';
  }
  if (!e.walNonEmpty && same(e.main, m.incoming)) return rollback();
  if (e.walNonEmpty && same(e.main, m.live)) return rollback(); // old main + a WAL that may belong to another file
  throw new RestoreFailure('RESTORE_DB_FOREIGN', id);
}

/**
 * Run before initDatabase(). Resolves when startup may continue; throws RestoreFailure (STOP) otherwise.
 * `deps` is for deterministic tests only; the server always uses REAL_DEPS.
 */
export async function recoverAtStartup(o: RecoveryOptions, deps: RestoreDeps = REAL_DEPS): Promise<RecoveryOutcome> {
  const p = restorePaths(o.dataDir, o.dbFile);
  let listing;
  try { listing = listRestoreFiles(p.workDir); } catch { throw new RestoreFailure('RESTORE_LOCK_UNAVAILABLE', null, 'restore folder unreadable'); }
  const anyFiles = listing.markers.length + listing.markerTmps.length + listing.pendings.length + listing.pendingTmps.length + listing.loose.length > 0;
  const dbExists = exists(p.dbFile);
  if (!anyFiles) {
    if (!dbExists) {
      if (restoreArtifactsExist(p)) throw new RestoreFailure('RESTORE_EVIDENCE_WITHOUT_DB');
      return 'none';
    }
    assertNotStamped(p.dbFile);
    return 'none';
  }

  let lock: BackupLock;
  try {
    fs.mkdirSync(p.backupDir, { recursive: true });
    await ensurePrivateDir(p.workDir, o.privateDir ?? {});
    lock = await BackupLock.acquire(backupLayout(o.dataDir, o.dbFile), { ...(o.privateDir ?? {}) });
  } catch {
    throw new RestoreFailure('RESTORE_LOCK_UNAVAILABLE');
  }
  try {
    resolveTmpNames(p.workDir, fs.readdirSync(p.workDir));
    const l = listRestoreFiles(p.workDir);
    const ids = [...new Set(l.markers.map((m) => m.id))];
    if (ids.length > 1) throw new RestoreFailure('RESTORE_MARKERS_AMBIGUOUS');
    if (l.loose.some((n) => !/\.audit-pending\.json$/.test(n))) throw new RestoreFailure('RESTORE_MARKERS_INVALID', ids[0] ?? null, 'unrecognised marker name');
    for (const pend of l.pendings) if (ids.includes(pend.id) && !readPending(p.workDir, pend.id)) throw new RestoreFailure('RESTORE_AUDIT_PENDING_INVALID', pend.id);
    if (ids.length === 0) {
      if (!exists(p.dbFile)) throw new RestoreFailure('RESTORE_EVIDENCE_WITHOUT_DB');
      assertNotStamped(p.dbFile);
      return 'pending-only';
    }
    const id = ids[0];
    const markers = readValidMarkers(p.workDir, id);
    if (!markers.length) throw new RestoreFailure('RESTORE_MARKERS_INVALID', id);
    const m = markers[markers.length - 1];
    if (m.dbName !== path.basename(p.dbFile)) throw new RestoreFailure('RESTORE_MARKERS_INVALID', id, 'other database');
    try {
      return decideAndAct(p, m, deps, o.log);
    } catch (e) {
      if (isRestoreFailure(e)) throw e;
      throw new RestoreFailure((e as any)?.code === 'ENOSPC' || (e as any)?.code === 'EDQUOT' ? 'RESTORE_DISK_SPACE' : 'RESTORE_ROLLBACK_FAILED', id, (e as any)?.code ?? '');
    }
  } finally {
    lock.release();
  }
}

/**
 * After initDatabase(): write the audit rows of finished rollbacks (idempotent, exact restore id). Never stops startup
 * except for an invalid record that belongs to an active marker of the same restore (fail closed).
 */
export async function processStartupPendingAudits(db: DbAdapter, o: RecoveryOptions): Promise<void> {
  const p = restorePaths(o.dataDir, o.dbFile);
  const l = listRestoreFiles(p.workDir);
  if (l.pendings.length + l.loose.length === 0) return;
  let lock: BackupLock;
  try {
    lock = await BackupLock.acquire(backupLayout(o.dataDir, o.dbFile), { ...(o.privateDir ?? {}) });
  } catch {
    o.log('[RESTORE-AUDIT] audit records deferred to the next start (the backup folder could not be locked)');
    return;
  }
  try {
    processPendingAudits(db, p.workDir, o.log);
  } finally {
    lock.release();
  }
}
