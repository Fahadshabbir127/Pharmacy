/**
 * Phase 9A.4 (A+C): restore audit identity and the durable audit-pending record of a rollback.
 *
 * Exact audit identity (no LIKE): restore-generated rows START with "[restoreId=<uuid>] " (48 characters before the
 * space) and use one of three action types. Matching:
 *   action_type IN (...) AND substr(description, 1, 48) = '[restoreId=' || ? || ']'
 * (binary comparison: case-sensitive; the uuid is validated before any SQL and bound as a parameter).
 *
 * .work/restore-<uuid>.audit-pending.json records a finished rollback whose audit row is not written yet. It is
 * published without replacing (tmp + link), read back and validated, and deleted only after the audit row exists
 * exactly once. Invalid pending files are never deleted and never count as an audit.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { DbAdapter } from '../db/adapter';
import { isRestoreId } from './restoreStamp';
import {
  checksumOf, DISPLACED_NAME, listRestoreFiles, pendingNameFor, plainFile, readSmallFile, RestoreFailure, REAL_IO,
  SAFETY_NAME, syncDirSync, withRetrySync, writeSmallFileNoReplace, type RestoreIo,
} from './restoreMarker';

export const AUDIT_TYPES = ['BACKUP_RESTORE', 'RESTORE_ROLLED_BACK_AT_STARTUP', 'RESTORE_ROLLED_BACK_AFTER_OPEN_FAILURE'] as const;
export type RollbackEvent = 'RESTORE_ROLLED_BACK_AT_STARTUP' | 'RESTORE_ROLLED_BACK_AFTER_OPEN_FAILURE';
export const auditPrefix = (id: string): string => {
  if (!isRestoreId(id)) throw new TypeError('invalid restore id');
  return `[restoreId=${id}]`;
};

/** number of restore-generated audit rows for exactly this restore id (all three types) */
export function countAuditRows(db: DbAdapter, id: string, types: readonly string[] = AUDIT_TYPES): number {
  if (!isRestoreId(id)) throw new TypeError('invalid restore id');
  const marks = types.map(() => '?').join(',');
  return db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM audit_logs WHERE action_type IN (${marks}) AND substr(description, 1, 48) = '[restoreId=' || ? || ']'`, [...types, id])!.n;
}

export interface PendingRecord {
  restoreId: string;
  event: RollbackEvent;
  source: 'a7' | 'startup';
  rolledBackAt: string;
  actorUserId: number | null;
  safetyName: string;
  displacedNames: string[];
}
export const PENDING_MAX_BYTES = 4096;
const KEYS = ['format', 'version', 'restoreId', 'event', 'source', 'rolledBackAt', 'actorUserId', 'safetyName', 'displacedNames', 'checksum'].sort();
const PAIR: Record<string, RollbackEvent> = { startup: 'RESTORE_ROLLED_BACK_AT_STARTUP', a7: 'RESTORE_ROLLED_BACK_AFTER_OPEN_FAILURE' };

export function parsePending(text: string, nameId: string): PendingRecord | null {
  let o: any;
  try { o = JSON.parse(text); } catch { return null; }
  if (!o || typeof o !== 'object' || Array.isArray(o) || Object.keys(o).sort().join() !== KEYS.join()) return null;
  const { checksum, ...rest } = o;
  if (typeof checksum !== 'string' || !/^[0-9a-f]{64}$/.test(checksum) || checksumOf(rest) !== checksum) return null;
  if (o.format !== 'braintech-restore-audit-pending' || o.version !== 1) return null;
  if (o.restoreId !== nameId || !isRestoreId(o.restoreId)) return null;
  if (PAIR[o.source] === undefined || PAIR[o.source] !== o.event) return null;
  if (typeof o.rolledBackAt !== 'string' || o.rolledBackAt.length > 30 || !o.rolledBackAt.endsWith('Z') || Number.isNaN(Date.parse(o.rolledBackAt))) return null;
  if (o.actorUserId !== null && !(Number.isSafeInteger(o.actorUserId) && o.actorUserId > 0)) return null;
  if (typeof o.safetyName !== 'string' || !SAFETY_NAME.test(o.safetyName)) return null;
  if (!Array.isArray(o.displacedNames) || o.displacedNames.length > 3
    || !o.displacedNames.every((n: unknown) => typeof n === 'string' && DISPLACED_NAME.test(n) && !n.endsWith('.partial') && DISPLACED_NAME.exec(n)![1] === o.restoreId)) return null;
  const { format: _f, version: _v, ...rec } = rest;
  return rec as PendingRecord;
}

/** read and validate one pending file; null when invalid (never throws for content problems) */
export function readPending(workDir: string, id: string): PendingRecord | null {
  try { return parsePending(readSmallFile(path.join(workDir, pendingNameFor(id)), PENDING_MAX_BYTES), id); } catch { return null; }
}

/** write the pending record (no replace), read it back and validate it */
export function writePending(workDir: string, rec: PendingRecord, io: RestoreIo = REAL_IO): PendingRecord {
  const body = { format: 'braintech-restore-audit-pending', version: 1, ...rec };
  const content = JSON.stringify({ ...body, checksum: checksumOf(body) });
  if (Buffer.byteLength(content) > PENDING_MAX_BYTES) throw new RestoreFailure('RESTORE_AUDIT_PENDING_INVALID', rec.restoreId, 'record too large');
  const back = parsePending(writeSmallFileNoReplace(workDir, pendingNameFor(rec.restoreId), content, PENDING_MAX_BYTES, io), rec.restoreId);
  if (!back) throw new RestoreFailure('RESTORE_AUDIT_PENDING_INVALID', rec.restoreId, 'did not read back');
  return back;
}

export type PendingOutcome = 'written' | 'already-present' | 'duplicate' | 'failed' | 'invalid';

/**
 * Process every pending file in .work against the open database: exactly one matching audit row afterwards -> delete
 * the file; duplicates -> keep + RESTORE_AUDIT_DUPLICATE; invalid -> keep + RESTORE_AUDIT_PENDING_INVALID (stop only
 * when an active marker of the SAME id exists); write failure -> keep, continue. Files are handled independently.
 */
export function processPendingAudits(db: DbAdapter, workDir: string, log: (line: string) => void, opts: { onlyId?: string; io?: RestoreIo } = {}): Record<string, PendingOutcome> {
  const io = opts.io ?? REAL_IO;
  const listing = listRestoreFiles(workDir);
  const markerIds = new Set([...listing.markers, ...listing.markerTmps].map((m) => m.id));
  const result: Record<string, PendingOutcome> = {};
  for (const loose of listing.loose.filter((n) => /\.audit-pending\.json$/.test(n))) {
    log('[RESTORE-AUDIT] RESTORE_AUDIT_PENDING_INVALID (unrecognised pending file name; kept unchanged)');
    result[loose] = 'invalid';
  }
  for (const p of listing.pendings) {
    if (opts.onlyId && p.id !== opts.onlyId) continue;
    const rec = readPending(workDir, p.id);
    if (!rec) {
      if (markerIds.has(p.id)) throw new RestoreFailure('RESTORE_AUDIT_PENDING_INVALID', p.id);
      log(`[RESTORE-AUDIT] RESTORE_AUDIT_PENDING_INVALID restoreId=${p.id} (kept unchanged; not counted as an audit)`);
      result[p.id] = 'invalid';
      continue;
    }
    let outcome: PendingOutcome;
    try {
      outcome = db.transaction(() => {
        const n = countAuditRows(db, rec.restoreId);
        if (n > 1) return 'duplicate' as const;
        if (n === 1) return 'already-present' as const;
        const text = `${auditPrefix(rec.restoreId)} The restore was not completed; the previous database was put back (${rec.source === 'a7' ? 'the restored database could not be opened' : 'recovered at startup'}).`;
        db.run('INSERT INTO audit_logs (user_id, user_name, action_type, description, target_type, ip_address, user_agent, tenant_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          [rec.actorUserId, 'System', rec.event, text, 'BACKUP', '', '', null]);
        return 'written' as const;
      });
    } catch (e: any) {
      log(`[RESTORE-AUDIT] audit=failed restoreId=${rec.restoreId} (${e?.code ?? e?.name ?? 'Error'}); pending record kept for the next start`);
      result[p.id] = 'failed';
      continue;
    }
    if (outcome === 'duplicate') {
      log(`[RESTORE-AUDIT] RESTORE_AUDIT_DUPLICATE restoreId=${rec.restoreId} (pending record kept)`);
      result[p.id] = 'duplicate';
      continue;
    }
    try {
      const f = path.join(workDir, p.name);
      plainFile(f);
      withRetrySync(() => io.unlinkSync(f));
      syncDirSync(workDir);
      log(`[RESTORE-AUDIT] audit=${outcome === 'written' ? 'written' : 'already present'} restoreId=${rec.restoreId}`);
    } catch (e: any) {
      log(`[RESTORE-AUDIT] audit=${outcome === 'written' ? 'written' : 'already present'} restoreId=${rec.restoreId}; pending record could not be removed yet (${e?.code ?? 'Error'})`);
    }
    result[p.id] = outcome;
  }
  return result;
}

/** true when the folder holds any pending record (strict or malformed name) */
export const hasPendingFiles = (workDir: string): boolean => {
  const l = listRestoreFiles(workDir);
  return l.pendings.length + l.pendingTmps.length > 0 || l.loose.some((n) => /audit-pending/.test(n));
};
export const pendingExists = (workDir: string, id: string): boolean => fs.existsSync(path.join(workDir, pendingNameFor(id)));
