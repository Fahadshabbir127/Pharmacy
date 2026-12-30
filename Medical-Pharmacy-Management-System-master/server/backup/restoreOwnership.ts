/**
 * W1: ownership records for the temporary files of a restore (proof that a file was created by this restore).
 *
 * A file name + size 0 + one link does not prove who created a file. Before a restore creates a temporary file in the
 * private safety folder, it writes a durable ownership record there with a fresh 128-bit random value (nonce); the
 * temporary file's name contains that nonce:
 *   safety/.restore-own-<restoreId>.json          kind 'tmp':       <pre-restore-...sqlite>.<nonce>.tmp
 *   safety/.restore-own-<restoreId>-p<NNN>.json   kind 'displaced': <recovery-displaced-<id>-<src>-<NNN>.sqlite[-wal|-shm]>.<nonce>.partial
 * Recovery may remove a temporary file only when its exact name is listed in a valid record of the same restore;
 * anything else is kept and recovery stops (the callers decide; this module only writes, reads and validates).
 *
 * Records are written without replacing (exclusive temporary file, fsync, link, unlink, folder sync on POSIX), read
 * back and validated strictly (exact keys, checksum). This module never deletes a record.
 * Limit: another process running as the same Windows account can read a record and forge a name; that cannot be
 * prevented (the same account can change the database itself).
 */
import crypto from 'node:crypto';
import path from 'node:path';
import { isRestoreId } from './restoreStamp';
import {
  checksumOf, DISPLACED_NAME, plainFile, readSmallFile, REAL_IO, RestoreFailure, SAFETY_NAME, writeSmallFileNoReplace, type RestoreIo,
} from './restoreMarker';

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const NONCE = /^[0-9a-f]{32}$/;
export const OWNERSHIP_MAX_BYTES = 4096;

/** the restore's temporary safety copy: <pre-restore-...sqlite>.<nonce>.tmp */
export const RESTORE_TMP_NAME = /^(pre-restore-[0-9TZ-]{1,40}\.sqlite)\.([0-9a-f]{32})\.tmp$/;
/** a displaced copy being written: <recovery-displaced-<id>-<src>-<NNN>.sqlite[-wal|-shm]>.<nonce>.partial */
export const DISPLACED_PARTIAL_NAME = new RegExp(`^(recovery-displaced-(${UUID})-(a7|startup)-(\\d{3})\\.sqlite(?:-wal|-shm)?)\\.([0-9a-f]{32})\\.partial$`);
/** .restore-own-<restoreId>.json (kind 'tmp') or .restore-own-<restoreId>-p<NNN>.json (kind 'displaced') */
export const OWNERSHIP_RECORD_NAME = new RegExp(`^\\.restore-own-(${UUID})(?:-p(\\d{3}))?\\.json$`);

export type OwnershipKind = 'tmp' | 'displaced';
export interface OwnershipRecord {
  v: 1;
  kind: OwnershipKind;
  restoreId: string;
  nonce: string;
  names: string[];
  createdAt: string;
  checksum: string;
}

const KEYS = ['checksum', 'createdAt', 'kind', 'names', 'nonce', 'restoreId', 'v'].join();

/** a fresh 128-bit random value as 32 lowercase hex characters */
export const newNonce = (): string => crypto.randomBytes(16).toString('hex');

export function restoreTmpName(safetyName: string, nonce: string): string {
  if (typeof safetyName !== 'string' || !SAFETY_NAME.test(safetyName) || typeof nonce !== 'string' || !NONCE.test(nonce)) throw new TypeError('invalid name');
  return `${safetyName}.${nonce}.tmp`;
}

export function displacedPartialName(finalName: string, nonce: string): string {
  const m = typeof finalName === 'string' ? DISPLACED_NAME.exec(finalName) : null;
  if (!m || finalName.endsWith('.partial') || typeof nonce !== 'string' || !NONCE.test(nonce)) throw new TypeError('invalid name');
  return `${finalName}.${nonce}.partial`;
}

export function ownershipRecordName(restoreId: string, attempt?: number): string {
  if (!isRestoreId(restoreId)) throw new TypeError('invalid restore id');
  if (attempt === undefined) return `.restore-own-${restoreId}.json`;
  if (!Number.isInteger(attempt) || attempt < 1 || attempt > 999) throw new TypeError('invalid attempt');
  return `.restore-own-${restoreId}-p${String(attempt).padStart(3, '0')}.json`;
}

/** the record file name a record must have (kind 'displaced': the attempt number of its names) */
function expectedFileName(r: Pick<OwnershipRecord, 'kind' | 'restoreId' | 'names'>): string | null {
  if (r.kind === 'tmp') return ownershipRecordName(r.restoreId);
  const m = DISPLACED_PARTIAL_NAME.exec(r.names[0] ?? '');
  return m ? ownershipRecordName(r.restoreId, Number(m[4])) : null;
}

/** true when the names fit the kind, the restore and the nonce (displaced: 1-3 distinct names of one attempt) */
function namesValid(kind: OwnershipKind, restoreId: string, nonce: string, names: unknown): names is string[] {
  if (!Array.isArray(names) || names.length < 1 || names.length > 3 || !names.every((n) => typeof n === 'string')) return false;
  if (new Set(names).size !== names.length) return false;
  if (kind === 'tmp') {
    const m = names.length === 1 ? RESTORE_TMP_NAME.exec(names[0]) : null;
    return !!m && m[2] === nonce;
  }
  let attempt: string | null = null;
  let source: string | null = null;
  for (const n of names) {
    const m = DISPLACED_PARTIAL_NAME.exec(n);
    if (!m || m[2] !== restoreId || m[5] !== nonce) return false;
    if (attempt !== null && (m[4] !== attempt || m[3] !== source)) return false;
    attempt = m[4];
    source = m[3];
  }
  return true;
}

/** Build a complete record (with its checksum). Throws TypeError for invalid input; nothing is written. */
export function buildOwnershipRecord(input: { kind: OwnershipKind; restoreId: string; nonce: string; names: string[]; createdAt?: Date }): OwnershipRecord {
  const { kind, restoreId, nonce, names } = input;
  if (kind !== 'tmp' && kind !== 'displaced') throw new TypeError('invalid kind');
  if (!isRestoreId(restoreId) || typeof nonce !== 'string' || !NONCE.test(nonce)) throw new TypeError('invalid record');
  if (!namesValid(kind, restoreId, nonce, names)) throw new TypeError('invalid names');
  const at = input.createdAt ?? new Date();
  if (Number.isNaN(at.getTime())) throw new TypeError('invalid date');
  const rest = { v: 1 as const, kind, restoreId, nonce, names: [...names], createdAt: at.toISOString() };
  return { ...rest, checksum: checksumOf(rest) };
}

/** strict validation; null for anything that is not exactly a valid record stored under `fileName` */
export function parseOwnershipRecord(text: string, fileName: string): OwnershipRecord | null {
  let o: any;
  try { o = JSON.parse(text); } catch { return null; }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
  if (Object.keys(o).sort().join() !== KEYS) return null;
  const { checksum, ...rest } = o;
  if (typeof checksum !== 'string' || !/^[0-9a-f]{64}$/.test(checksum) || checksumOf(rest) !== checksum) return null;
  if (o.v !== 1 || (o.kind !== 'tmp' && o.kind !== 'displaced')) return null;
  if (!isRestoreId(o.restoreId) || typeof o.nonce !== 'string' || !NONCE.test(o.nonce)) return null;
  if (typeof o.createdAt !== 'string' || o.createdAt.length > 30 || Number.isNaN(Date.parse(o.createdAt))) return null;
  if (!namesValid(o.kind, o.restoreId, o.nonce, o.names)) return null;
  const m = OWNERSHIP_RECORD_NAME.exec(fileName);
  if (!m || m[1] !== o.restoreId || expectedFileName(o) !== fileName) return null;
  return o as OwnershipRecord;
}

/**
 * Write a record durably without replacing an existing one (RESTORE_PUBLISH_CONFLICT), read it back and validate it.
 * Returns the record as read back; throws RestoreFailure('RESTORE_FAILED') if the read-back is not exactly valid.
 */
export function writeOwnershipRecord(dir: string, record: OwnershipRecord, io: RestoreIo = REAL_IO): OwnershipRecord {
  const name = expectedFileName(record);
  if (!name) throw new TypeError('invalid record');
  const text = JSON.stringify(record);
  if (Buffer.byteLength(text, 'utf8') > OWNERSHIP_MAX_BYTES || parseOwnershipRecord(text, name) === null) throw new TypeError('invalid record');
  const back = writeSmallFileNoReplace(dir, name, text, OWNERSHIP_MAX_BYTES, io);
  const parsed = parseOwnershipRecord(back, name);
  if (!parsed || parsed.checksum !== record.checksum) throw new RestoreFailure('RESTORE_FAILED', record.restoreId, 'ownership record read-back');
  return parsed;
}

/** Read a record by its file name in `dir`: null when missing, not a plain single-link file, too large or invalid. */
export function readOwnershipRecord(dir: string, fileName: string): OwnershipRecord | null {
  if (!OWNERSHIP_RECORD_NAME.test(fileName)) return null;
  const file = path.join(dir, fileName);
  try {
    plainFile(file);
    return parseOwnershipRecord(readSmallFile(file, OWNERSHIP_MAX_BYTES), fileName);
  } catch {
    return null;
  }
}
