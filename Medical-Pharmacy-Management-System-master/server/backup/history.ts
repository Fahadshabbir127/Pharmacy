/**
 * Phase 9B M1a: encrypted-backup history (table `backup_history`, migration 0012).
 *
 * - Only `.btbackup` files are recorded. Plain `.sqlite` safety copies (pre-migration, pre-restore) never are, and
 *   `lastVerified` cannot see them.
 * - Rows are written when an attempt has ENDED (a backup's own snapshot therefore never contains its row) and are
 *   never deleted; see 0012 for the three permitted kinds of update.
 * - VERIFIED is recorded only from complete verification facts: the engine's result (its read-back verification has
 *   finished before it resolves) or, in M3, a full password check. A file found on disk is only UNVERIFIED.
 * - Because the history lives in the database, a restore brings back an older history. `reconcile` re-adds backup
 *   files found on disk as UNVERIFIED (stable attempt id derived from the file name) and marks rows whose file is gone
 *   as MISSING. Deleted rows are never revived.
 * - Nothing that leaves this module contains a path, the plaintext SHA-256 or the backup id.
 *
 * Callers must hold the backup lock (or otherwise ensure no backup is being published) while calling `reconcile`;
 * `recordVerified` also tolerates the race by upgrading an UNVERIFIED row of the same file.
 *
 * This module deliberately has no dependency on the backup engine, the runtime or the restore modules: the engine's
 * result is accepted by shape (`VerifiedBackupFacts`).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DbAdapter } from '../db/adapter';
import { isBackupErrorCode, type BackupErrorCode } from './errors';
import { assertKdfParams } from './kdf';
import { assertSafeName, BACKUP_NAME } from './paths';

export const HISTORY_KINDS = Object.freeze(['manual', 'scheduled', 'onclose', 'prerestore'] as const);
export type HistoryKind = (typeof HISTORY_KINDS)[number];
export type HistoryStatus = 'VERIFIED' | 'FAILED' | 'CANCELLED' | 'INTERRUPTED' | 'UNVERIFIED';
export type HistoryOrigin = 'ENGINE' | 'ATTEMPT_JOURNAL' | 'DISK_SCAN';
export type DeletedReason = 'RETENTION' | 'MANUAL' | 'MISSING';

/** Facts of a fully verified backup file (header + manifest + size). */
export interface VerificationFacts {
  name: string;
  backupId: string;
  createdAt: string;
  kind: string;
  appVersion: string;
  fileBytes: number;
  plaintextBytes: number;
  plaintextSha256: string;
  schemaVersion: number;
  kdf: { N: number; r: number; p: number };
}
/** The engine's createBackup result has this shape (plus fields that are ignored, e.g. its path). */
export interface VerifiedBackupFacts extends VerificationFacts {
  durationMs: number;
  cleanupPending: number;
}

/** The only shape of a history row that leaves this module. */
export interface HistoryRecord {
  attemptId: string;
  kind: string;
  status: HistoryStatus;
  origin: HistoryOrigin;
  startedAt: string | null;
  finishedAt: string;
  fileName: string | null;
  fileBytes: number | null;
  schemaVersion: number | null;
  appVersion: string | null;
  errorCode: string | null;
  errorStage: string | null;
  cleanupPending: number;
  lastCheckAt: string | null;
  lastCheckCode: string | null;
  deletedAt: string | null;
  deletedReason: DeletedReason | null;
}

export class HistoryError extends Error {
  constructor(readonly code: 'HISTORY_CONFLICT' | 'HISTORY_NOT_FOUND') {
    super(code === 'HISTORY_CONFLICT' ? 'The backup history already holds different facts for this backup.' : 'No backup history row exists for this backup.');
    this.name = 'HistoryError';
  }
}

/** File-system calls used by reconcile/lastVerified (replaceable in tests). */
export interface HistoryFs {
  readdirSync(dir: string): string[];
  lstatSync(file: string): { isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean; size: number };
}
const REAL_FS: HistoryFs = { readdirSync: (d) => fs.readdirSync(d), lstatSync: (f) => fs.lstatSync(f) };

// ---------------------------------------------------------------------------------------------------------------
// validation (everything is checked before any SQL runs; invalid input is a TypeError and nothing is written)

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const SHA256 = /^[0-9a-f]{64}$/;
const APP_VERSION = /^[0-9A-Za-z.+_-]{1,64}$/;
const STAGE = /^[A-Za-z0-9:_-]{1,64}$/;
const CHECK_CODE = /^[A-Z_]{1,40}$/;
const NAME_PARTS = /^([a-z][a-z0-9]{0,15})-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z-[0-9a-f]{8}\.btbackup$/;
const MAX_LIMIT = 500;

function fail(what: string): never {
  throw new TypeError(`backup history: invalid ${what}`);
}
export const isHistoryKind = (v: unknown): v is HistoryKind => typeof v === 'string' && (HISTORY_KINDS as readonly string[]).includes(v);

/** normalised UTC timestamp with milliseconds (the only form stored) */
function ts(v: unknown, what: string): string {
  if (typeof v !== 'string' || !ISO.test(v)) fail(what);
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) fail(what);
  const out = d.toISOString();
  // reject impossible dates that Date silently rolls over (e.g. Feb 30)
  if (out.slice(0, 19) !== v.slice(0, 19)) fail(what);
  return out;
}
const nowIso = () => new Date().toISOString();
const posInt = (v: unknown, what: string): number => (Number.isSafeInteger(v) && (v as number) > 0 ? (v as number) : fail(what));
const nonNegInt = (v: unknown, what: string): number => (Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : fail(what));
function attemptId(v: unknown): string {
  if (typeof v !== 'string' || !UUID_V4.test(v)) fail('attempt id');
  return v;
}
function kindOf(v: unknown): HistoryKind {
  if (!isHistoryKind(v)) fail('kind');
  return v;
}
function actor(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  return posInt(v, 'actor user id');
}

/** the parts of a valid backup file name, or null (no throw) */
export function parseBackupName(name: unknown): { kind: string; publishedAt: string } | null {
  if (typeof name !== 'string' || !BACKUP_NAME.test(name)) return null;
  try { assertSafeName(name, BACKUP_NAME); } catch { return null; }
  const m = NAME_PARTS.exec(name);
  if (!m) return null;
  const iso = `${m[2]}-${m[3]}-${m[4]}T${m[5]}:${m[6]}:${m[7]}.000Z`;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime()) || d.toISOString() !== iso) return null;
  return { kind: m[1], publishedAt: iso };
}

interface CleanFacts {
  name: string; backupId: string; kind: HistoryKind; appVersion: string; fileBytes: number; plaintextBytes: number;
  plaintextSha256: string; schemaVersion: number; kdf: { N: number; r: number; p: number };
}
function cleanFacts(f: VerificationFacts): CleanFacts {
  if (!f || typeof f !== 'object') fail('facts');
  const parsed = parseBackupName(f.name);
  if (!parsed) fail('file name');
  const kind = kindOf(f.kind);
  if (parsed.kind !== kind) fail('kind (the file name and the backup header disagree)');
  if (typeof f.backupId !== 'string' || !UUID_V4.test(f.backupId)) fail('backup id');
  const createdAt = ts(f.createdAt, 'creation time');
  // the name is generated when the file is published, after the header's creation time (compared to the second)
  if (parsed.publishedAt < `${createdAt.slice(0, 19)}.000Z`) fail('creation time (later than the file name)');
  if (typeof f.appVersion !== 'string' || !APP_VERSION.test(f.appVersion)) fail('app version');
  if (typeof f.plaintextSha256 !== 'string' || !SHA256.test(f.plaintextSha256)) fail('plaintext hash');
  try { assertKdfParams(f.kdf); } catch { fail('key-derivation parameters'); }
  return {
    name: f.name, backupId: f.backupId, kind, appVersion: f.appVersion,
    fileBytes: posInt(f.fileBytes, 'file size'), plaintextBytes: posInt(f.plaintextBytes, 'plaintext size'),
    plaintextSha256: f.plaintextSha256, schemaVersion: nonNegInt(f.schemaVersion, 'schema version'),
    kdf: { N: f.kdf.N, r: f.kdf.r, p: f.kdf.p },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// rows

interface Row {
  id: number; attempt_id: string; backup_id: string | null; kind: string; status: HistoryStatus; origin: HistoryOrigin;
  started_at: string | null; finished_at: string; file_name: string | null; file_bytes: number | null;
  plaintext_bytes: number | null; plaintext_sha256: string | null; schema_version: number | null; app_version: string | null;
  kdf_n: number | null; kdf_r: number | null; kdf_p: number | null; duration_ms: number | null; cleanup_pending: number;
  error_code: string | null; error_stage: string | null; actor_user_id: number | null; verified_at: string | null;
  last_check_at: string | null; last_check_code: string | null; deleted_at: string | null; deleted_reason: DeletedReason | null;
}
const byFile = (db: DbAdapter, name: string) => db.get<Row>('SELECT * FROM backup_history WHERE file_name = ?', [name]);
const byAttempt = (db: DbAdapter, id: string) => db.get<Row>('SELECT * FROM backup_history WHERE attempt_id = ?', [id]);

/** true when the stored verification facts are exactly these */
const sameVerification = (r: Row, f: CleanFacts) =>
  r.backup_id === f.backupId && r.plaintext_sha256 === f.plaintextSha256 && r.file_bytes === f.fileBytes
  && r.plaintext_bytes === f.plaintextBytes && r.schema_version === f.schemaVersion && r.kind === f.kind;

function toRecord(r: Row): HistoryRecord {
  return {
    attemptId: r.attempt_id, kind: r.kind, status: r.status, origin: r.origin, startedAt: r.started_at, finishedAt: r.finished_at,
    fileName: r.file_name, fileBytes: r.file_bytes, schemaVersion: r.schema_version, appVersion: r.app_version,
    errorCode: r.error_code, errorStage: r.error_stage, cleanupPending: r.cleanup_pending, lastCheckAt: r.last_check_at,
    lastCheckCode: r.last_check_code, deletedAt: r.deleted_at, deletedReason: r.deleted_reason,
  };
}

/** UNVERIFIED -> VERIFIED with complete facts (the only status change the table allows) */
function upgradeRow(db: DbAdapter, r: Row, f: CleanFacts, extra: { durationMs: number | null }, at: string): void {
  db.run(`UPDATE backup_history SET status = 'VERIFIED', backup_id = ?, file_bytes = ?, plaintext_bytes = ?, plaintext_sha256 = ?,
            schema_version = ?, app_version = ?, kdf_n = ?, kdf_r = ?, kdf_p = ?, duration_ms = ?, verified_at = ?
          WHERE id = ? AND status = 'UNVERIFIED' AND deleted_at IS NULL`,
  [f.backupId, f.fileBytes, f.plaintextBytes, f.plaintextSha256, f.schemaVersion, f.appVersion, f.kdf.N, f.kdf.r, f.kdf.p,
    r.duration_ms ?? extra.durationMs, at, r.id]);
}

// ---------------------------------------------------------------------------------------------------------------
// recording

/**
 * Record a backup that the engine created AND verified (call only after createBackup has resolved).
 * inserted: new row. upgraded: an UNVERIFIED row of the same file (found on disk meanwhile) became VERIFIED and keeps
 * its attempt id. unchanged: the same facts were already recorded. Anything else: HistoryError HISTORY_CONFLICT.
 */
export function recordVerified(db: DbAdapter, facts: VerifiedBackupFacts, ctx: { attemptId: string; startedAt: string; actorUserId?: number | null }): 'inserted' | 'upgraded' | 'unchanged' {
  const f = cleanFacts(facts);
  const durationMs = nonNegInt(facts.durationMs, 'duration');
  const cleanupPending = nonNegInt(facts.cleanupPending, 'cleanup count');
  const id = attemptId(ctx?.attemptId);
  const startedAt = ts(ctx.startedAt, 'start time');
  const who = actor(ctx.actorUserId);
  const at = nowIso();
  return db.transaction(() => {
    const existing = byFile(db, f.name);
    if (existing) {
      if (existing.status === 'VERIFIED') {
        if (sameVerification(existing, f)) return 'unchanged';
        throw new HistoryError('HISTORY_CONFLICT');
      }
      if (existing.status === 'UNVERIFIED' && existing.deleted_at === null && existing.kind === f.kind
        && (existing.file_bytes === null || existing.file_bytes === f.fileBytes) && !byAttempt(db, id)) {
        upgradeRow(db, existing, f, { durationMs }, at);
        return 'upgraded';
      }
      throw new HistoryError('HISTORY_CONFLICT');
    }
    if (byAttempt(db, id)) throw new HistoryError('HISTORY_CONFLICT');
    db.run(`INSERT INTO backup_history (attempt_id, backup_id, kind, status, origin, started_at, finished_at, file_name, file_bytes,
              plaintext_bytes, plaintext_sha256, schema_version, app_version, kdf_n, kdf_r, kdf_p, duration_ms, cleanup_pending,
              actor_user_id, verified_at)
            VALUES (?, ?, ?, 'VERIFIED', 'ENGINE', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, f.backupId, f.kind, startedAt, at, f.name, f.fileBytes, f.plaintextBytes, f.plaintextSha256, f.schemaVersion,
      f.appVersion, f.kdf.N, f.kdf.r, f.kdf.p, durationMs, cleanupPending, who, at]);
    return 'inserted';
  });
}

/**
 * Record a failed or cancelled attempt. Only the code and a plain stage label are stored, never message text; a code
 * that is not a known backup error code is stored as UNKNOWN, an unsafe stage label is dropped.
 */
export function recordFailure(db: DbAdapter, f: { attemptId: string; kind: string; code: BackupErrorCode | string; stage?: string | null; startedAt: string; actorUserId?: number | null }): 'inserted' | 'unchanged' {
  if (!f || typeof f !== 'object') fail('failure');
  const id = attemptId(f.attemptId);
  const kind = kindOf(f.kind);
  const code = isBackupErrorCode(f.code) ? f.code : 'UNKNOWN';
  const stage = typeof f.stage === 'string' && STAGE.test(f.stage) ? f.stage : null;
  const status: HistoryStatus = code === 'CANCELLED' ? 'CANCELLED' : 'FAILED';
  const startedAt = ts(f.startedAt, 'start time');
  const who = actor(f.actorUserId);
  return db.transaction(() => {
    const existing = byAttempt(db, id);
    if (existing) {
      if (existing.status === status && existing.kind === kind && existing.error_code === code && existing.error_stage === stage && existing.started_at === startedAt) return 'unchanged';
      throw new HistoryError('HISTORY_CONFLICT');
    }
    db.run(`INSERT INTO backup_history (attempt_id, kind, status, origin, started_at, finished_at, error_code, error_stage, actor_user_id)
            VALUES (?, ?, ?, 'ENGINE', ?, ?, ?, ?, ?)`, [id, kind, status, startedAt, nowIso(), code, stage, who]);
    return 'inserted';
  });
}

/**
 * Record an attempt that started but never finished, from its attempt journal (the journal itself is M3; this only
 * fixes the row shape). Not to be derived from startup-sweep counts: those count files, not attempts.
 */
export function recordInterrupted(db: DbAdapter, j: { attemptId: string; kind: string; startedAt: string; detectedAt?: string; actorUserId?: number | null }): 'inserted' | 'unchanged' {
  if (!j || typeof j !== 'object') fail('journal');
  const id = attemptId(j.attemptId);
  const kind = kindOf(j.kind);
  const startedAt = ts(j.startedAt, 'start time');
  const detectedAt = j.detectedAt === undefined ? nowIso() : ts(j.detectedAt, 'detection time');
  const who = actor(j.actorUserId); // Phase 9B M-3A: the journal's actor is kept (optional; null as before)
  return db.transaction(() => {
    const existing = byAttempt(db, id);
    if (existing) {
      if (existing.status === 'INTERRUPTED' && existing.kind === kind && existing.started_at === startedAt) return 'unchanged';
      throw new HistoryError('HISTORY_CONFLICT');
    }
    db.run(`INSERT INTO backup_history (attempt_id, kind, status, origin, started_at, finished_at, actor_user_id) VALUES (?, ?, 'INTERRUPTED', 'ATTEMPT_JOURNAL', ?, ?, ?)`,
      [id, kind, startedAt, detectedAt, who]);
    return 'inserted';
  });
}

/** check codes a recovered row may carry when it is inserted (M-3A; written by startup recovery and admin actions later) */
export const RECOVERY_CHECK_CODES = Object.freeze(['UNREADABLE_WITH_PASSWORD', 'ACCEPTED_BY_NAME'] as const);
export type RecoveryCheckCode = (typeof RECOVERY_CHECK_CODES)[number];

export interface RecoveredPublished {
  /** the attempt id from the attempt journal (kept: never replaced by a file-name-derived id) */
  attemptId: string;
  kind: string;
  startedAt: string;
  actorUserId?: number | null;
  /** the published backup file (a name, never a path) */
  fileName: string;
  fileBytes: number;
  /** only when the file's header was authenticated with a password; otherwise omitted (never read unauthenticated) */
  backupId?: string;
  /** optional check result stored with the row */
  checkCode?: RecoveryCheckCode;
  detectedAt?: string;
}

/**
 * Phase 9B M-3A: record a backup that was published just before a crash, found through its attempt journal.
 * UNVERIFIED with origin ATTEMPT_JOURNAL and the JOURNAL's attempt id (migration 0013). Never VERIFIED: that needs a
 * full password check (upgradeVerified). The file name must be a valid backup name of the same kind; finished_at is
 * the time in the name. inserted: new row. unchanged: the same attempt and file are already recorded this way.
 * Anything else (another row for this attempt or this file, or a different backup id) is HISTORY_CONFLICT and nothing
 * is written: the caller keeps the attempt unresolved.
 */
export function recordRecoveredPublished(db: DbAdapter, r: RecoveredPublished): 'inserted' | 'unchanged' {
  if (!r || typeof r !== 'object') fail('recovered backup');
  const id = attemptId(r.attemptId);
  const kind = kindOf(r.kind);
  const startedAt = ts(r.startedAt, 'start time');
  const who = actor(r.actorUserId);
  const parsed = parseBackupName(r.fileName);
  if (!parsed) fail('file name');
  if (parsed.kind !== kind) fail('kind (the file name and the journal disagree)');
  const fileBytes = posInt(r.fileBytes, 'file size');
  let backupId: string | null = null;
  if (r.backupId !== undefined) {
    if (typeof r.backupId !== 'string' || !UUID_V4.test(r.backupId)) fail('backup id');
    backupId = r.backupId;
  }
  let checkCode: RecoveryCheckCode | null = null;
  if (r.checkCode !== undefined) {
    if (!(RECOVERY_CHECK_CODES as readonly string[]).includes(r.checkCode)) fail('check code');
    checkCode = r.checkCode;
  }
  const detectedAt = r.detectedAt === undefined ? nowIso() : ts(r.detectedAt, 'detection time');
  return db.transaction(() => {
    const a = byAttempt(db, id);
    const f = byFile(db, r.fileName);
    if (a || f) {
      if (a && f && a.id === f.id && a.status === 'UNVERIFIED' && a.origin === 'ATTEMPT_JOURNAL' && a.kind === kind
        && a.started_at === startedAt && a.file_bytes === fileBytes && (backupId === null || a.backup_id === backupId)) return 'unchanged';
      throw new HistoryError('HISTORY_CONFLICT');
    }
    if (backupId !== null && db.get('SELECT 1 AS x FROM backup_history WHERE backup_id = ?', [backupId])) throw new HistoryError('HISTORY_CONFLICT');
    db.run(`INSERT INTO backup_history (attempt_id, backup_id, kind, status, origin, started_at, finished_at, file_name, file_bytes,
              actor_user_id, last_check_at, last_check_code)
            VALUES (?, ?, ?, 'UNVERIFIED', 'ATTEMPT_JOURNAL', ?, ?, ?, ?, ?, ?, ?)`,
    [id, backupId, kind, startedAt, parsed.publishedAt, r.fileName, fileBytes, who, checkCode ? detectedAt : null, checkCode]);
    return 'inserted';
  });
}

/**
 * UNVERIFIED -> VERIFIED after a complete password check of that file (M3). The facts must describe this file
 * (same name, kind, size if known). A deleted row is never revived. Same facts already VERIFIED: unchanged.
 */
export function upgradeVerified(db: DbAdapter, fileName: string, facts: VerificationFacts): 'upgraded' | 'unchanged' {
  const f = cleanFacts(facts);
  if (fileName !== f.name) fail('file name (does not match the verified facts)');
  const at = nowIso();
  return db.transaction(() => {
    const r = byFile(db, fileName);
    if (!r) throw new HistoryError('HISTORY_NOT_FOUND');
    if (r.status === 'VERIFIED') {
      if (sameVerification(r, f)) return 'unchanged';
      throw new HistoryError('HISTORY_CONFLICT');
    }
    if (r.status !== 'UNVERIFIED' || r.deleted_at !== null || r.kind !== f.kind || (r.file_bytes !== null && r.file_bytes !== f.fileBytes)) {
      throw new HistoryError('HISTORY_CONFLICT');
    }
    upgradeRow(db, r, f, { durationMs: null }, at);
    return 'upgraded';
  });
}

/** Store the result of a later check of a file (null = passed). Changes nothing else. */
export function recordCheck(db: DbAdapter, fileName: string, code: string | null, at: string = nowIso()): void {
  if (!parseBackupName(fileName)) fail('file name');
  if (code !== null && (typeof code !== 'string' || !CHECK_CODE.test(code))) fail('check code');
  const when = ts(at, 'check time');
  db.transaction(() => {
    if (!byFile(db, fileName)) throw new HistoryError('HISTORY_NOT_FOUND');
    db.run('UPDATE backup_history SET last_check_at = ?, last_check_code = ? WHERE file_name = ?', [when, code, fileName]);
  });
}

/** Mark a row deleted once (retention, by hand, or its file is gone). An already deleted row is left as it is. */
export function markDeleted(db: DbAdapter, fileName: string, reason: DeletedReason, at: string = nowIso()): 'marked' | 'unchanged' {
  if (!parseBackupName(fileName)) fail('file name');
  if (reason !== 'RETENTION' && reason !== 'MANUAL' && reason !== 'MISSING') fail('deletion reason');
  const when = ts(at, 'deletion time');
  return db.transaction(() => {
    const r = byFile(db, fileName);
    if (!r) throw new HistoryError('HISTORY_NOT_FOUND');
    if (r.deleted_at !== null) return 'unchanged';
    db.run('UPDATE backup_history SET deleted_at = ?, deleted_reason = ? WHERE id = ? AND deleted_at IS NULL', [when, reason, r.id]);
    return 'marked';
  });
}

// ---------------------------------------------------------------------------------------------------------------
// reconciliation with the encrypted-backup folder

/** Deterministic attempt id for a file found on disk: SHA-256 of a fixed prefix and the name, shaped as a UUID (v8). */
export function discoveredAttemptId(fileName: string): string {
  if (!parseBackupName(fileName)) fail('file name');
  const h = crypto.createHash('sha256').update(`btbackup-discovered\0${fileName}`).digest('hex').split('');
  h[12] = '8';
  h[16] = '89ab'[parseInt(h[16], 16) & 3];
  const s = h.join('');
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20, 32)}`;
}

export interface ReconcileResult { discovered: number; markedMissing: number; ignored: number; folderUnavailable: boolean }

/**
 * Compare the history with `backups/encrypted/` (direct, plain files only; nothing is opened, read or changed on disk):
 * - a valid backup file of an allowed kind without a row -> UNVERIFIED row (attempt id from the name, time from the
 *   name, size from the file); never VERIFIED;
 * - a non-deleted row whose file is gone (lstat ENOENT, nothing else) -> marked deleted with reason MISSING;
 * - links, folders, `.partial`, `.sqlite`, unknown kinds, malformed names and files of deleted rows -> ignored.
 * If the folder is missing, not a real folder or unreadable, nothing is changed. Running it again changes nothing.
 * `reservedNames` (Phase 9B M-3A): files named by an unresolved attempt journal are ignored (never given a derived id).
 */
export function reconcile(db: DbAdapter, encryptedDir: string, fsx: HistoryFs = REAL_FS, opts: { reservedNames?: Iterable<string> } = {}): ReconcileResult {
  if (typeof encryptedDir !== 'string' || !path.isAbsolute(encryptedDir)) fail('folder');
  // Phase 9B M-3A: names of files that an unresolved attempt journal claims; they never get a derived attempt id
  const reserved = new Set<string>();
  for (const n of opts.reservedNames ?? []) { if (typeof n !== 'string') fail('reserved name'); reserved.add(n); }
  const out: ReconcileResult = { discovered: 0, markedMissing: 0, ignored: 0, folderUnavailable: false };
  let names: string[];
  try {
    const st = fsx.lstatSync(encryptedDir);
    if (!st.isDirectory() || st.isSymbolicLink()) return { ...out, folderUnavailable: true };
    names = fsx.readdirSync(encryptedDir);
  } catch {
    return { ...out, folderUnavailable: true };
  }

  const found = new Map<string, { kind: string; publishedAt: string; size: number }>();
  const seen = new Set<string>();
  for (const n of names) {
    seen.add(n);
    const p = parseBackupName(n);
    if (!p || !isHistoryKind(p.kind) || reserved.has(n)) { out.ignored++; continue; }
    let st;
    try { st = fsx.lstatSync(path.join(encryptedDir, n)); } catch { out.ignored++; continue; }
    if (!st.isFile() || st.isSymbolicLink() || !(st.size > 0)) { out.ignored++; continue; }
    found.set(n, { kind: p.kind, publishedAt: p.publishedAt, size: st.size });
  }

  // rows whose file is not listed: confirm the absence (ENOENT only) before the transaction
  const rows = db.all<{ file_name: string }>('SELECT file_name FROM backup_history WHERE file_name IS NOT NULL AND deleted_at IS NULL');
  const missing: string[] = [];
  for (const { file_name } of rows) {
    if (seen.has(file_name)) continue;
    try { fsx.lstatSync(path.join(encryptedDir, file_name)); } catch (e: any) { if (e?.code === 'ENOENT') missing.push(file_name); }
  }

  const at = nowIso();
  db.transaction(() => {
    for (const [name, f] of found) {
      const r = byFile(db, name);
      if (r) { if (r.deleted_at !== null) out.ignored++; continue; }
      const id = discoveredAttemptId(name);
      if (byAttempt(db, id)) { out.ignored++; continue; }
      db.run(`INSERT INTO backup_history (attempt_id, kind, status, origin, finished_at, file_name, file_bytes)
              VALUES (?, ?, 'UNVERIFIED', 'DISK_SCAN', ?, ?, ?)`, [id, f.kind, f.publishedAt, name, f.size]);
      out.discovered++;
    }
    for (const name of missing) {
      const r = db.run("UPDATE backup_history SET deleted_at = ?, deleted_reason = 'MISSING' WHERE file_name = ? AND deleted_at IS NULL", [at, name]);
      out.markedMissing += r.changes;
    }
  });
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// reading

/**
 * The newest VERIFIED, non-deleted backup whose file currently exists as a plain file. Existence is not proof of the
 * file's current integrity: a re-check with the password (M3) is the only proof. Plain `.sqlite` copies never count.
 */
export function lastVerified(db: DbAdapter, encryptedDir: string, fsx: HistoryFs = REAL_FS): { finishedAt: string; kind: string } | null {
  if (typeof encryptedDir !== 'string' || !path.isAbsolute(encryptedDir)) fail('folder');
  const rows = db.all<{ file_name: string; finished_at: string; kind: string }>(
    "SELECT file_name, finished_at, kind FROM backup_history WHERE status = 'VERIFIED' AND deleted_at IS NULL AND file_name IS NOT NULL ORDER BY finished_at DESC, id DESC");
  for (const r of rows) {
    if (!parseBackupName(r.file_name)) continue;
    try {
      const st = fsx.lstatSync(path.join(encryptedDir, r.file_name));
      if (st.isFile() && !st.isSymbolicLink()) return { finishedAt: r.finished_at, kind: r.kind };
    } catch { /* missing or unreadable: not counted */ }
  }
  return null;
}

/** History rows, newest first (limit 1..500, default 100), without paths, plaintext hashes or backup ids. */
export function list(db: DbAdapter, opts: { limit?: number } = {}): HistoryRecord[] {
  const raw = opts.limit ?? 100;
  const limit = Number.isSafeInteger(raw) ? Math.min(MAX_LIMIT, Math.max(1, raw)) : 100;
  return db.all<Row>('SELECT * FROM backup_history ORDER BY finished_at DESC, id DESC LIMIT ?', [limit]).map(toRecord);
}
