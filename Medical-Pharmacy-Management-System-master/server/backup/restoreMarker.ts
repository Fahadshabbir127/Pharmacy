/**
 * Phase 9A.4 (A+C): restore markers (write-ahead, append-only), file names, and the synchronous file helpers shared
 * by the restore modules.
 *
 * A marker is backups/.work/restore-<restoreId>-<NNNN>.marker.json. Every marker carries the FULL current state of one
 * restore (the newest valid one wins). Markers are never overwritten: each is written to <name>.tmp with exclusive
 * creation (0600), fsynced, closed, published with link() (fails with EEXIST instead of replacing), the temporary
 * name is removed, the folder synced (POSIX; Windows cannot sync folders), then read back and validated.
 * The next sequence number is 1 + the highest number among ALL marker names of that restore (valid, invalid, .tmp).
 * Markers contain names (no paths), sizes, SHA-256 values and ids only; no passwords or keys.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isRestoreId } from './restoreStamp';

// ---------- names ----------
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
export const MARKER_NAME = new RegExp(`^restore-(${UUID})-(\\d{4})\\.marker\\.json$`);
export const MARKER_TMP_NAME = new RegExp(`^restore-(${UUID})-(\\d{4})\\.marker\\.json\\.tmp$`);
export const PENDING_NAME = new RegExp(`^restore-(${UUID})\\.audit-pending\\.json$`);
export const PENDING_TMP_NAME = new RegExp(`^restore-(${UUID})\\.audit-pending\\.json\\.tmp$`);
/** anything that looks like a restore marker/pending file (evidence, even when malformed) */
export const RESTORE_FILE_LOOSE = /^restore-.*\.json(\.tmp)?$/;
export const DISPLACED_NAME = new RegExp(`^recovery-displaced-(${UUID})-(a7|startup)-(\\d{3})\\.sqlite(-wal|-shm)?(\\.partial)?$`);
export const SAFETY_NAME = /^pre-restore-[0-9TZ-]{1,40}\.sqlite$/;
export const incomingNameFor = (dbName: string, id: string) => `${dbName}.restore-${id}.incoming`;
export const rollbackTmpNameFor = (dbName: string, id: string, n: number) => `${dbName}.rollback-${id}-${String(n).padStart(3, '0')}.tmp`;
export const markerNameFor = (id: string, seq: number) => `restore-${id}-${String(seq).padStart(4, '0')}.marker.json`;
export const pendingNameFor = (id: string) => `restore-${id}.audit-pending.json`;

// ---------- errors ----------
export type RestoreCode =
  | 'RESTORE_DISK_SPACE' | 'RESTORE_UNSUPPORTED_FILE' | 'RESTORE_DAMAGED' | 'RESTORE_FAILED' | 'RESTORE_OPEN_FAILED'
  | 'RESTORE_RECOVERY_REQUIRED' | 'RESTORE_MARKERS_AMBIGUOUS' | 'RESTORE_MARKERS_INVALID' | 'RESTORE_DB_STAMPED'
  | 'RESTORE_DB_FOREIGN' | 'RESTORE_DB_CONTRADICTION' | 'RESTORE_SAFETY_COPY_INVALID' | 'RESTORE_EVIDENCE_WITHOUT_DB'
  | 'RESTORE_LOCK_UNAVAILABLE' | 'RESTORE_LIVE_NOT_QUIESCENT' | 'RESTORE_PRESERVE_FAILED' | 'RESTORE_ORPHAN_AMBIGUOUS'
  | 'RESTORE_AUDIT_PENDING_INVALID' | 'RESTORE_PUBLISH_CONFLICT' | 'RESTORE_ROLLBACK_FAILED' | 'RESTORE_ROLLBACK_REOPEN_FAILED'
  /** the live file had already been replaced when a later step failed; the verified safety copy was put back */
  | 'RESTORE_ROLLED_BACK';

/** A restore/recovery failure with a fixed code; messages never contain paths, secrets or SQLite text. */
export class RestoreFailure extends Error {
  /** true when the server must not keep running (the live database could not be put back in service) */
  fatal = false;
  constructor(readonly code: RestoreCode, readonly restoreId: string | null = null, readonly detail = '') {
    super(`${code}${detail ? ` (${detail})` : ''}`);
    this.name = 'RestoreFailure';
  }
}
export const isRestoreFailure = (e: unknown, code?: RestoreCode): e is RestoreFailure => e instanceof RestoreFailure && (code === undefined || e.code === code);
export const isDiskFull = (e: any): boolean => e?.code === 'ENOSPC' || e?.code === 'EDQUOT' || e?.code === 'SQLITE_FULL' || e?.code === 'RESTORE_DISK_SPACE';

// ---------- synchronous file helpers ----------
/** the fs functions the restore modules use (injectable for deterministic tests only; production uses node:fs) */
export interface RestoreIo {
  openSync: typeof fs.openSync; writeSync: (fd: number, b: Buffer, off: number, len: number) => number; readSync: (fd: number, b: Buffer, off: number, len: number, pos: number) => number;
  fsyncSync: typeof fs.fsyncSync; closeSync: typeof fs.closeSync; linkSync: typeof fs.linkSync; unlinkSync: typeof fs.unlinkSync;
  renameSync: typeof fs.renameSync;
}
export const REAL_IO: RestoreIo = Object.freeze({
  openSync: fs.openSync, writeSync: (fd: number, b: Buffer, off: number, len: number) => fs.writeSync(fd, b, off, len),
  readSync: (fd: number, b: Buffer, off: number, len: number, pos: number) => fs.readSync(fd, b, off, len, pos),
  fsyncSync: fs.fsyncSync, closeSync: fs.closeSync, linkSync: fs.linkSync, unlinkSync: fs.unlinkSync, renameSync: fs.renameSync,
});

const RETRY_MS = [50, 100, 200, 400, 800, 1600, 1600, 1600, 1600];
const TRANSIENT = new Set(['EPERM', 'EBUSY', 'EACCES']);
const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
/** retry a synchronous fs operation on Windows-style transient errors (EPERM/EBUSY/EACCES), then rethrow */
export function withRetrySync<T>(op: () => T): T {
  for (let i = 0; ; i++) {
    try { return op(); } catch (e: any) {
      if (!TRANSIENT.has(e?.code) || i >= RETRY_MS.length) throw e;
      sleepSync(RETRY_MS[i]);
    }
  }
}

/** POSIX: make new/removed names in a folder durable. Windows cannot sync folders (NTFS journals metadata). */
export function syncDirSync(dir: string): void {
  if (process.platform === 'win32') return;
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

/** lstat facts of a plain file; throws when it is missing, a link, not a regular file, or has more than one name */
export function plainFile(p: string, allowLinks = 1): fs.Stats {
  const st = fs.lstatSync(p);
  if (st.isSymbolicLink() || !st.isFile() || st.nlink > allowLinks) throw new RestoreFailure('RESTORE_ORPHAN_AMBIGUOUS', null, 'not a plain file');
  return st;
}

/** read a plain file of at most maxBytes as strict UTF-8 */
export function readSmallFile(p: string, maxBytes: number): string {
  plainFile(p);
  const fd = fs.openSync(p, 'r');
  try {
    const buf = Buffer.alloc(maxBytes + 1);
    let n = 0;
    for (;;) {
      const r = fs.readSync(fd, buf, n, buf.length - n, n);
      if (r === 0) break;
      n += r;
      if (n > maxBytes) throw new Error('file too large');
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
}

/** write `data` to a new file (exclusive, 0600), fsync and close it */
export function writeExclusiveSync(file: string, data: Buffer, io: RestoreIo = REAL_IO): void {
  const fd = io.openSync(file, 'wx', 0o600);
  try {
    let off = 0;
    while (off < data.length) off += io.writeSync(fd, data, off, data.length - off);
    io.fsyncSync(fd);
  } finally {
    io.closeSync(fd);
  }
}

/** copy src to a NEW file dst (exclusive, 0600) in chunks, fsync, close; returns the facts of the bytes written */
export function copyExclusiveSync(src: string, dst: string, io: RestoreIo = REAL_IO, onChunk?: () => void): { size: number; sha256: string } {
  const h = crypto.createHash('sha256');
  const inFd = fs.openSync(src, 'r');
  try {
    const outFd = io.openSync(dst, 'wx', 0o600);
    try {
      const buf = Buffer.allocUnsafe(1024 * 1024);
      let pos = 0;
      for (;;) {
        const n = io.readSync(inFd, buf, 0, buf.length, pos);
        if (n === 0) break;
        let off = 0;
        while (off < n) off += io.writeSync(outFd, buf, off, n - off);
        h.update(buf.subarray(0, n));
        pos += n;
        onChunk?.();
      }
      io.fsyncSync(outFd);
      return { size: pos, sha256: h.digest('hex') };
    } finally {
      io.closeSync(outFd);
    }
  } finally {
    fs.closeSync(inFd);
  }
}

/**
 * W1: copy src into an EXISTING file that was created empty and verified private beforehand (createVerifiedPrivateFile).
 * Before anything is written, the open file must still be that file: same bigint dev/ino, one name, a regular file,
 * size 0. Otherwise RESTORE_ORPHAN_AMBIGUOUS and nothing is written. Chunks, SHA-256, fsync, close.
 */
export function copyIntoPreparedSync(
  src: string, prepared: string, expect: { dev: string; ino: string }, io: RestoreIo = REAL_IO, onChunk?: () => void,
): { size: number; sha256: string } {
  const h = crypto.createHash('sha256');
  const inFd = fs.openSync(src, 'r');
  try {
    let outFd: number;
    try { outFd = io.openSync(prepared, 'r+'); } catch { throw new RestoreFailure('RESTORE_ORPHAN_AMBIGUOUS', null, 'prepared file missing'); }
    try {
      const st = fs.fstatSync(outFd, { bigint: true });
      if (!st.isFile() || st.nlink !== 1n || st.size !== 0n || String(st.dev) !== expect.dev || String(st.ino) !== expect.ino) {
        throw new RestoreFailure('RESTORE_ORPHAN_AMBIGUOUS', null, 'prepared file changed');
      }
      const buf = Buffer.allocUnsafe(1024 * 1024);
      let pos = 0;
      for (;;) {
        const n = io.readSync(inFd, buf, 0, buf.length, pos);
        if (n === 0) break;
        let off = 0;
        while (off < n) off += io.writeSync(outFd, buf, off, n - off);
        h.update(buf.subarray(0, n));
        pos += n;
        onChunk?.();
      }
      io.fsyncSync(outFd);
      return { size: pos, sha256: h.digest('hex') };
    } finally {
      io.closeSync(outFd);
    }
  } finally {
    fs.closeSync(inFd);
  }
}

/** publish tmp as final WITHOUT replacing anything (link + unlink), then sync the folder */
export function publishNoReplaceSync(tmp: string, final: string, io: RestoreIo = REAL_IO): void {
  try { io.linkSync(tmp, final); } catch (e: any) {
    if (e?.code === 'EEXIST') throw new RestoreFailure('RESTORE_PUBLISH_CONFLICT');
    throw e;
  }
  withRetrySync(() => io.unlinkSync(tmp));
  syncDirSync(path.dirname(final));
}

/** write a small new file through tmp + no-replace publication; returns the final content read back */
export function writeSmallFileNoReplace(dir: string, name: string, content: string, maxBytes: number, io: RestoreIo = REAL_IO): string {
  const final = path.join(dir, name);
  const tmp = `${final}.tmp`;
  writeExclusiveSync(tmp, Buffer.from(content, 'utf8'), io);
  try {
    publishNoReplaceSync(tmp, final, io);
  } catch (e) {
    // link() failed: the temporary file was created exclusively by this call and never published -> remove it.
    // (If link() succeeded and only the unlink failed, the tmp is a second name of the published file and stays for
    // resolveTmpNames.)
    try {
      const t = fs.lstatSync(tmp);
      let published = false;
      try { const f = fs.lstatSync(final); published = f.ino === t.ino && f.dev === t.dev; } catch { /* no final name */ }
      if (!published && t.nlink === 1) withRetrySync(() => io.unlinkSync(tmp));
    } catch { /* resolveTmpNames removes it later */ }
    throw e;
  }
  return readSmallFile(final, maxBytes);
}

/**
 * Resolve leftover temporary names in .work: tmp + final with the SAME inode (crash after link, before unlink) ->
 * remove the tmp name; tmp without a final name (never published) -> remove it. Only exact-pattern plain files.
 */
export function resolveTmpNames(workDir: string, names: string[]): void {
  let changed = false;
  for (const n of names) {
    if (!MARKER_TMP_NAME.test(n) && !PENDING_TMP_NAME.test(n)) continue;
    const tmp = path.join(workDir, n);
    const final = tmp.slice(0, -'.tmp'.length);
    const st = fs.lstatSync(tmp);
    if (st.isSymbolicLink() || !st.isFile()) throw new RestoreFailure('RESTORE_MARKERS_INVALID', null, 'temporary name is not a file');
    let fst: fs.Stats | null = null;
    try { fst = fs.lstatSync(final); } catch { /* not published */ }
    if (fst) {
      if (fst.ino !== st.ino || fst.dev !== st.dev || st.nlink !== 2) throw new RestoreFailure('RESTORE_MARKERS_INVALID', null, 'temporary name differs from published file');
    } else if (st.nlink !== 1) {
      throw new RestoreFailure('RESTORE_MARKERS_INVALID', null, 'unexpected link');
    }
    withRetrySync(() => fs.unlinkSync(tmp));
    changed = true;
  }
  if (changed) syncDirSync(workDir);
}

// ---------- canonical JSON + checksum ----------
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(',')}}`;
}
export const checksumOf = (withoutChecksum: Record<string, unknown>): string => crypto.createHash('sha256').update(canonicalJson(withoutChecksum)).digest('hex');

// ---------- marker format ----------
export type RestorePhase = 'PREPARED' | 'SAFETY_READY' | 'REPLACED' | 'FINALIZED' | 'RECOVERING' | 'PRESERVED' | 'ROLLED_BACK';
const PHASES: readonly RestorePhase[] = ['PREPARED', 'SAFETY_READY', 'REPLACED', 'FINALIZED', 'RECOVERING', 'PRESERVED', 'ROLLED_BACK'];
export interface Facts { size: number; sha256: string }
export interface PreservedFile { role: 'main' | 'wal' | 'shm'; name: string; size: number; sha256: string }
export interface SequenceFloor { tenant_id: number; next_value: number }

export interface MarkerState {
  restoreId: string;
  phase: RestorePhase;
  dbName: string;
  incomingName: string;
  safetyName: string;
  originalAppId: number;
  live: Facts | null;
  incoming: Facts | null;
  issuedSequences: SequenceFloor[] | null;
  actorUserId: number | null;
  source: 'a7' | 'startup' | null;
  preserved: PreservedFile[] | null;
}
export interface Marker extends MarkerState { seq: number; writtenAt: string }

export const MARKER_MAX_BYTES = 64 * 1024;
const MARKER_KEYS = ['format', 'version', 'restoreId', 'seq', 'phase', 'writtenAt', 'dbName', 'incomingName', 'safetyName', 'originalAppId', 'live', 'incoming', 'issuedSequences', 'actorUserId', 'source', 'preserved', 'checksum'].sort();
const SHA = /^[0-9a-f]{64}$/;
const DB_NAME = /^[A-Za-z0-9._-]{1,120}$/;
const isInt32 = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= -2147483648 && (v as number) <= 2147483647;
const isFacts = (v: any): v is Facts => v !== null && typeof v === 'object' && Object.keys(v).sort().join() === 'sha256,size' && Number.isSafeInteger(v.size) && v.size >= 0 && SHA.test(v.sha256);
const isPreserved = (v: any, id: string): v is PreservedFile => v !== null && typeof v === 'object' && Object.keys(v).sort().join() === 'name,role,sha256,size'
  && ['main', 'wal', 'shm'].includes(v.role) && typeof v.name === 'string' && DISPLACED_NAME.test(v.name) && !v.name.endsWith('.partial')
  && DISPLACED_NAME.exec(v.name)![1] === id && Number.isSafeInteger(v.size) && v.size >= 0 && SHA.test(v.sha256);

/** strict validation; returns null for anything that is not exactly a valid marker of (id, seq) */
export function parseMarker(text: string, nameId: string, nameSeq: number): Marker | null {
  let o: any;
  try { o = JSON.parse(text); } catch { return null; }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
  if (Object.keys(o).sort().join() !== MARKER_KEYS.join()) return null;
  const { checksum, ...rest } = o;
  if (typeof checksum !== 'string' || !SHA.test(checksum) || checksumOf(rest) !== checksum) return null;
  if (o.format !== 'braintech-restore-marker' || o.version !== 1) return null;
  if (o.restoreId !== nameId || !isRestoreId(o.restoreId) || o.seq !== nameSeq) return null;
  if (!PHASES.includes(o.phase)) return null;
  if (typeof o.writtenAt !== 'string' || o.writtenAt.length > 30 || Number.isNaN(Date.parse(o.writtenAt))) return null;
  if (typeof o.dbName !== 'string' || !DB_NAME.test(o.dbName)) return null;
  if (o.incomingName !== incomingNameFor(o.dbName, o.restoreId)) return null;
  if (typeof o.safetyName !== 'string' || !SAFETY_NAME.test(o.safetyName)) return null;
  if (!isInt32(o.originalAppId)) return null;
  if (o.live !== null && !isFacts(o.live)) return null;
  if (o.incoming !== null && !isFacts(o.incoming)) return null;
  if (o.issuedSequences !== null && !(Array.isArray(o.issuedSequences) && o.issuedSequences.length <= 1000
    && o.issuedSequences.every((s: any) => s && Object.keys(s).sort().join() === 'next_value,tenant_id' && Number.isSafeInteger(s.tenant_id) && Number.isSafeInteger(s.next_value)))) return null;
  if (o.actorUserId !== null && !(Number.isSafeInteger(o.actorUserId) && o.actorUserId > 0)) return null;
  if (o.source !== null && o.source !== 'a7' && o.source !== 'startup') return null;
  if (o.preserved !== null && !(Array.isArray(o.preserved) && o.preserved.length <= 3 && o.preserved.every((p: any) => isPreserved(p, o.restoreId)))) return null;
  // phase-dependent completeness
  const needs = (o.phase !== 'PREPARED');
  if (needs && (o.live === null || o.incoming === null || o.issuedSequences === null)) return null;
  if ((o.phase === 'PRESERVED') && o.preserved === null) return null;
  if (['RECOVERING', 'PRESERVED', 'ROLLED_BACK'].includes(o.phase) && o.source === null) return null;
  return rest as Marker;
}

export interface RestoreFileListing {
  markers: { name: string; id: string; seq: number }[];
  markerTmps: { name: string; id: string; seq: number }[];
  pendings: { name: string; id: string }[];
  pendingTmps: { name: string; id: string }[];
  /** restore-*.json(.tmp) names that match no strict pattern */
  loose: string[];
}

export function listRestoreFiles(workDir: string): RestoreFileListing {
  const out: RestoreFileListing = { markers: [], markerTmps: [], pendings: [], pendingTmps: [], loose: [] };
  let names: string[];
  try { names = fs.readdirSync(workDir); } catch (e: any) { if (e?.code === 'ENOENT') return out; throw e; }
  for (const n of names.sort()) {
    let m: RegExpExecArray | null;
    if ((m = MARKER_NAME.exec(n))) out.markers.push({ name: n, id: m[1], seq: Number(m[2]) });
    else if ((m = MARKER_TMP_NAME.exec(n))) out.markerTmps.push({ name: n, id: m[1], seq: Number(m[2]) });
    else if ((m = PENDING_NAME.exec(n))) out.pendings.push({ name: n, id: m[1] });
    else if ((m = PENDING_TMP_NAME.exec(n))) out.pendingTmps.push({ name: n, id: m[1] });
    else if (RESTORE_FILE_LOOSE.test(n)) out.loose.push(n);
  }
  return out;
}

/** all VALID markers of one restore, ascending by sequence */
export function readValidMarkers(workDir: string, id: string): Marker[] {
  const out: Marker[] = [];
  for (const m of listRestoreFiles(workDir).markers.filter((x) => x.id === id)) {
    let text: string;
    try { text = readSmallFile(path.join(workDir, m.name), MARKER_MAX_BYTES); } catch { continue; }
    const parsed = parseMarker(text, m.id, m.seq);
    if (parsed) out.push(parsed);
  }
  return out.sort((a, b) => a.seq - b.seq);
}

/** write the next marker of a restore (never replaces; the sequence never repeats or goes backwards) */
export function writeMarker(workDir: string, state: MarkerState, io: RestoreIo = REAL_IO): Marker {
  const l = listRestoreFiles(workDir);
  const seqs = [...l.markers, ...l.markerTmps].filter((m) => m.id === state.restoreId).map((m) => m.seq);
  const seq = (seqs.length ? Math.max(...seqs) : 0) + 1;
  if (seq > 9999) throw new RestoreFailure('RESTORE_MARKERS_INVALID', state.restoreId, 'sequence exhausted');
  const body = { format: 'braintech-restore-marker', version: 1, ...state, seq, writtenAt: new Date().toISOString() };
  const content = JSON.stringify({ ...body, checksum: checksumOf(body) });
  if (Buffer.byteLength(content) > MARKER_MAX_BYTES) throw new RestoreFailure('RESTORE_MARKERS_INVALID', state.restoreId, 'marker too large');
  const name = markerNameFor(state.restoreId, seq);
  const back = writeSmallFileNoReplace(workDir, name, content, MARKER_MAX_BYTES, io);
  const parsed = parseMarker(back, state.restoreId, seq);
  if (!parsed) throw new RestoreFailure('RESTORE_MARKERS_INVALID', state.restoreId, 'marker did not read back');
  return parsed;
}

/** delete all marker files of a restore in ascending sequence order (the newest, e.g. ROLLED_BACK, last) */
export function deleteMarkers(workDir: string, id: string, io: RestoreIo = REAL_IO): void {
  const all = listRestoreFiles(workDir).markers.filter((m) => m.id === id).sort((a, b) => a.seq - b.seq);
  for (const m of all) {
    const p = path.join(workDir, m.name);
    plainFile(p);
    withRetrySync(() => io.unlinkSync(p));
  }
  if (all.length) syncDirSync(workDir);
}
