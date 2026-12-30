/**
 * W1 (Design B): the private folder for unencrypted safety copies, <dataDir>/backups/safety/.
 *
 * C2 provides only read-only and preparation helpers; nothing in the application calls them yet:
 *   ensureSafetyDir    create backups/safety if needed and make/verify it private (ensurePrivateDir). Failures are
 *                      thrown unchanged (PATH_REJECTED, PERMISSIONS_UNVERIFIED, WRITE_FAILED); callers map them to
 *                      their own fail-closed codes (D1: a migration copy is never written to an unverified folder).
 *   classifySafetyName pure classification of a file name found in backups/ or backups/safety/
 *   locateSafetyFile   read-only lookup of a safety copy (or a restore's temporary name) in safety/ first, then in
 *                      the older location backups/; it reports what it found and never changes anything
 * Later stages (not here): the verified migration copy (C3), restore and recovery (C4), moving older copies (C5).
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { BackupError } from './errors';
import { PRE_MIGRATION_NAME, PRE_MIGRATION_PARTIAL_NAME, realpathNative, samePath, type BackupLayout } from './paths';
import { ensurePrivateDir, type PrivateDirOptions } from './privateDir';
import { DISPLACED_NAME, SAFETY_NAME } from './restoreMarker';
import { DISPLACED_PARTIAL_NAME, OWNERSHIP_RECORD_NAME, RESTORE_TMP_NAME } from './restoreOwnership';

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
/** W1 (C5): journal of one move of an older copy, kept in safety/ (never in .work/, where unknown files block restores) */
export const RELOCATION_JOURNAL_NAME = new RegExp(`^\\.relocating-(${UUID})\\.json$`);

export type SafetyNameClass =
  | 'pre-migration' //             pre-migration-v<a>-to-v<b>-<time>.sqlite
  | 'pre-migration-partial' //     ... .sqlite.partial (being written, or left by a crash)
  | 'pre-restore' //               pre-restore-<time>.sqlite (published safety copy of a restore)
  | 'restore-tmp' //               pre-restore-<time>.sqlite.<nonce>.tmp (this version's random temporary name)
  | 'legacy-restore-tmp' //        pre-restore-<time>.sqlite.tmp (older versions' temporary name)
  | 'displaced' //                 recovery-displaced-<id>-<src>-<NNN>.sqlite[-wal|-shm] (published)
  | 'displaced-partial' //         ... .<nonce>.partial (this version's random temporary name)
  | 'legacy-displaced-partial' //  ... .partial (older versions' temporary name)
  | 'sqlite-side' //               -journal / -wal / -shm next to a .partial or .tmp name (written by SQLite itself)
  | 'ownership-record' //          .restore-own-<id>[-p<NNN>].json
  | 'ownership-record-tmp' //      its temporary name (.json.tmp)
  | 'relocation-journal' //        .relocating-<uuid>.json
  | 'relocation-journal-tmp' //    its temporary name (.json.tmp)
  | 'unknown';

/** classes an older version may have left in backups/ that C5 may move (subject to its full eligibility checks) */
export const MOVABLE_LEGACY_CLASSES: ReadonlySet<SafetyNameClass> = new Set([
  'pre-migration', 'pre-migration-partial', 'pre-restore', 'legacy-restore-tmp', 'displaced', 'legacy-displaced-partial',
]);

/** classes whose location locateSafetyFile may resolve (copies and the temporary names restore recovery inspects) */
const LOCATABLE: ReadonlySet<SafetyNameClass> = new Set([
  'pre-restore', 'restore-tmp', 'legacy-restore-tmp', 'displaced', 'displaced-partial', 'legacy-displaced-partial',
]);

/** Pure: which kind of file a name is. Exact patterns only (letter case matters); anything else is 'unknown'. */
export function classifySafetyName(name: string): SafetyNameClass {
  if (typeof name !== 'string' || !name || name.length > 200 || /[\\/:\0]/.test(name)) return 'unknown';
  if (PRE_MIGRATION_NAME.test(name)) return 'pre-migration';
  if (PRE_MIGRATION_PARTIAL_NAME.test(name)) return 'pre-migration-partial';
  if (SAFETY_NAME.test(name)) return 'pre-restore';
  if (RESTORE_TMP_NAME.test(name)) return 'restore-tmp';
  if (name.endsWith('.tmp') && SAFETY_NAME.test(name.slice(0, -'.tmp'.length))) return 'legacy-restore-tmp';
  if (DISPLACED_PARTIAL_NAME.test(name)) return 'displaced-partial';
  if (DISPLACED_NAME.test(name)) return name.endsWith('.partial') ? 'legacy-displaced-partial' : 'displaced';
  const side = /^(.*)-(journal|wal|shm)$/.exec(name);
  if (side) {
    const base = classifySafetyName(side[1]);
    if (['pre-migration-partial', 'restore-tmp', 'legacy-restore-tmp', 'displaced-partial', 'legacy-displaced-partial'].includes(base)) return 'sqlite-side';
  }
  if (OWNERSHIP_RECORD_NAME.test(name)) return 'ownership-record';
  if (name.endsWith('.tmp') && OWNERSHIP_RECORD_NAME.test(name.slice(0, -'.tmp'.length))) return 'ownership-record-tmp';
  if (RELOCATION_JOURNAL_NAME.test(name)) return 'relocation-journal';
  if (name.endsWith('.tmp') && RELOCATION_JOURNAL_NAME.test(name.slice(0, -'.tmp'.length))) return 'relocation-journal-tmp';
  return 'unknown';
}

/**
 * Create backups/ (if needed) and backups/safety/, and make the latter private and verify it by reading it back
 * (ensurePrivateDir: Windows access list of exactly user/SYSTEM/Administrators, inheritance blocked; POSIX 0700 and
 * owned by this user; never a link or junction). Errors are thrown unchanged; nothing is ever deleted.
 */
export async function ensureSafetyDir(layout: BackupLayout, pd: PrivateDirOptions = {}): Promise<void> {
  try { await fs.mkdir(layout.backupsDir, { recursive: true }); } catch { throw new BackupError('WRITE_FAILED', 'backups-dir'); }
  await ensurePrivateDir(layout.safetyDir, pd);
}

/** bigint identity and size of a located file (decimal strings / bigint, as lstat reports them) */
export interface LocatedFile { path: string; dev: string; ino: string; size: bigint }

export type LocateResult =
  | { state: 'none' } //                                               in neither folder
  | ({ state: 'found'; where: 'safety' | 'legacy' } & LocatedFile) //  exactly one plain file with one name
  | ({ state: 'same-file'; legacyPath: string } & LocatedFile) //      both names are the same file (an interrupted move)
  | { state: 'ambiguous'; reason: 'both' | 'not-plain' | 'links' | 'folder' | 'unreadable' };

const isMissing = (e: any) => e?.code === 'ENOENT' || e?.code === 'ENOTDIR';

/** a folder that does not exist is fine (nothing in it); one that exists must be a real folder at its real path */
async function folderState(dir: string, platform: NodeJS.Platform): Promise<'absent' | 'ok' | 'bad'> {
  let st;
  try { st = await fs.lstat(dir); } catch (e) { return isMissing(e) ? 'absent' : 'bad'; }
  if (st.isSymbolicLink() || !st.isDirectory()) return 'bad';
  try { return samePath(await realpathNative(dir), dir, platform) ? 'ok' : 'bad'; } catch { return 'bad'; }
}

type Candidate = { kind: 'absent' } | { kind: 'bad'; reason: 'not-plain' | 'unreadable' } | { kind: 'file'; path: string; st: import('node:fs').BigIntStats };

async function candidate(file: string): Promise<Candidate> {
  let st;
  try { st = await fs.lstat(file, { bigint: true }); } catch (e) { return isMissing(e) ? { kind: 'absent' } : { kind: 'bad', reason: 'unreadable' }; }
  if (st.isSymbolicLink() || !st.isFile()) return { kind: 'bad', reason: 'not-plain' };
  return { kind: 'file', path: file, st };
}

const facts = (c: { path: string; st: import('node:fs').BigIntStats }): LocatedFile => ({ path: c.path, dev: String(c.st.dev), ino: String(c.st.ino), size: c.st.size });

/**
 * Read-only: where is `name`? Looks in safety/ first, then in backups/ (older versions). Exactly one plain file with
 * one name -> found; both names of one file (same bigint dev/ino, two links) -> same-file; anything else that exists
 * (two different files, a link, a folder, an extra hard link, an unreadable entry, a linked folder) -> ambiguous.
 * Only names of copies and of restore temporary files are accepted (PATH_REJECTED otherwise). Nothing is changed.
 */
export async function locateSafetyFile(layout: BackupLayout, name: string, platform: NodeJS.Platform = process.platform): Promise<LocateResult> {
  if (!LOCATABLE.has(classifySafetyName(name))) throw new BackupError('PATH_REJECTED', 'name');
  const folders = await Promise.all([folderState(layout.safetyDir, platform), folderState(layout.backupsDir, platform)]);
  if (folders.includes('bad')) return { state: 'ambiguous', reason: 'folder' };
  const [s, l] = await Promise.all([
    folders[0] === 'ok' ? candidate(path.join(layout.safetyDir, name)) : Promise.resolve<Candidate>({ kind: 'absent' }),
    folders[1] === 'ok' ? candidate(path.join(layout.backupsDir, name)) : Promise.resolve<Candidate>({ kind: 'absent' }),
  ]);
  for (const c of [s, l]) if (c.kind === 'bad') return { state: 'ambiguous', reason: c.reason };
  if (s.kind === 'file' && l.kind === 'file') {
    const same = s.st.dev === l.st.dev && s.st.ino === l.st.ino && s.st.nlink === 2n && l.st.nlink === 2n;
    return same ? { state: 'same-file', legacyPath: l.path, ...facts(s) } : { state: 'ambiguous', reason: 'both' };
  }
  const one = s.kind === 'file' ? { where: 'safety' as const, c: s } : l.kind === 'file' ? { where: 'legacy' as const, c: l } : null;
  if (!one) return { state: 'none' };
  if (one.c.st.nlink !== 1n) return { state: 'ambiguous', reason: 'links' };
  return { state: 'found', where: one.where, ...facts(one.c) };
}
