/**
 * Phase 1 ownership gate: ONE designated Windows account owns the pharmacy data on this computer.
 *
 * The gate runs before the app reads or writes anything in the data folder (configuration, logs, certificate,
 * signing secret, database). evaluateGate only READS: it never creates, changes, moves or deletes a file.
 *
 * V1 (local pilot): registration happens at the first launch. When there is no owner record yet (NOT_REGISTERED, or
 * MIGRATION_REQUIRED for an installation from before the owner record), claimFirstOwner() records the account that
 * started the app as the owner. It only ever ADDS owner.json, atomically and without replacing an existing one, so
 * a second account cannot take over a computer that already has an owner (it gets WRONG_ACCOUNT). It never changes,
 * moves or deletes pharmacy data. The elevated administrator helper (registration by an administrator, recovery,
 * owner.journal.json) is V2.
 *
 *   owner.json          { "v": 1, "owner": "<SID>", "registeredAt": "<ISO time>", "registeredBy": "<SID>", "operation": "<id>" }
 *   owner.journal.json  { "v": 1, "id": "<id>", "op": "register"|"migrate"|"recover"|"rollback", "state": "<STATE>", "updatedAt": "<ISO>" }
 *
 * Gate states (the app opens the data folder only for OK):
 *   OK                          the current account is the registered owner
 *   NOT_REGISTERED              no owner yet and no pharmacy data (V1: claimFirstOwner registers this account)
 *   MIGRATION_REQUIRED          pharmacy data exists but no owner is registered (an installation from before Phase 1;
 *                               V1: claimFirstOwner registers this account, the data is kept as it is)
 *   WRONG_ACCOUNT               another Windows account is the registered owner
 *   RECORD_INVALID              the owner record or the journal cannot be read or is malformed
 *   ADMIN_OPERATION_INCOMPLETE  an administrator operation (registration, migration, recovery) did not finish
 *   PATH_UNSAFE                 the data folder or one of its fixed folders is a link/junction or not a real folder
 *   PATH_UNTRUSTED              the data folder location could not be established reliably
 *   IDENTITY_UNVERIFIED         the current Windows account could not be read reliably
 *   ELEVATED_NOT_ALLOWED        the app was started "as administrator" (normal use must be unelevated)
 *   CERT_KEY_UNREADABLE         (after the gate) the certificate key cannot be decrypted by the owner: administrator recovery
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isOwnerIdentity } from './identity';

export type GateState =
  | 'OK' | 'NOT_REGISTERED' | 'MIGRATION_REQUIRED' | 'WRONG_ACCOUNT' | 'RECORD_INVALID' | 'ADMIN_OPERATION_INCOMPLETE'
  | 'PATH_UNSAFE' | 'PATH_UNTRUSTED' | 'IDENTITY_UNVERIFIED' | 'ELEVATED_NOT_ALLOWED' | 'CERT_KEY_UNREADABLE';

export const OWNER_FILE = 'owner.json';
export const JOURNAL_FILE = 'owner.journal.json';
/** folders the app uses under the data root; each must be a real folder where it exists */
export const FIXED_DIRS = ['config', 'data', 'certs', 'logs', 'backups'] as const;
/** any of these means "this computer already has pharmacy data" (an installation from before the owner record) */
export const EXISTING_DATA_MARKERS = ['config.json', 'config/config.json', 'data/pharmacy.sqlite', 'certs/cert.pem', 'backup-password.enc'];
export const JOURNAL_FINAL_STATES = ['COMMITTED', 'ROLLED_BACK'] as const;
const JOURNAL_OPS = ['register', 'migrate', 'recover', 'rollback'];
const MAX_RECORD_BYTES = 4096;

export interface OwnerRecord { v: 1; owner: string; registeredAt: string; registeredBy: string; operation: string }
export interface JournalRecord { v: 1; id: string; op: string; state: string; updatedAt: string }

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const OP_ID = /^[A-Za-z0-9-]{1,64}$/;
const STATE = /^[A-Z_]{1,40}$/;

export function parseOwnerRecord(text: string): OwnerRecord | null {
  let o: any;
  try { o = JSON.parse(text); } catch { return null; }
  if (!o || typeof o !== 'object' || Array.isArray(o) || o.v !== 1) return null;
  if (!isOwnerIdentity(o.owner) || !isOwnerIdentity(o.registeredBy)) return null;
  if (typeof o.registeredAt !== 'string' || !ISO.test(o.registeredAt)) return null;
  if (typeof o.operation !== 'string' || !OP_ID.test(o.operation)) return null;
  return { v: 1, owner: o.owner, registeredAt: o.registeredAt, registeredBy: o.registeredBy, operation: o.operation };
}

export function parseJournal(text: string): JournalRecord | null {
  let o: any;
  try { o = JSON.parse(text); } catch { return null; }
  if (!o || typeof o !== 'object' || Array.isArray(o) || o.v !== 1) return null;
  if (typeof o.id !== 'string' || !OP_ID.test(o.id) || !JOURNAL_OPS.includes(o.op)) return null;
  if (typeof o.state !== 'string' || !STATE.test(o.state) || typeof o.updatedAt !== 'string' || !ISO.test(o.updatedAt)) return null;
  return { v: 1, id: o.id, op: o.op, state: o.state, updatedAt: o.updatedAt };
}

/** The read-only file access the gate needs (replaceable in tests). */
export interface GateFs {
  lstat(p: string): fs.Stats | null;
  realpath(p: string): string | null;
  readSmallFile(p: string, max: number): string | null;
}

export const nodeGateFs: GateFs = {
  lstat: (p) => { try { return fs.lstatSync(p); } catch { return null; } },
  realpath: (p) => { try { return fs.realpathSync.native(p); } catch { return null; } },
  readSmallFile: (p, max) => {
    try {
      const st = fs.lstatSync(p);
      if (!st.isFile() || st.size > max) return null;
      return fs.readFileSync(p, 'utf8');
    } catch { return null; }
  },
};

const pathFor = (platform: NodeJS.Platform) => (platform === 'win32' ? path.win32 : path.posix);
const norm = (p: string, platform: NodeJS.Platform) => {
  const r = pathFor(platform).resolve(p).replace(/[\\/]+$/, '');
  return platform === 'win32' ? r.toLowerCase() : r;
};

/** A real folder: exists, not a symbolic link or junction (Node reports both as links), and its real path is itself. */
function realFolder(p: string, gfs: GateFs, platform: NodeJS.Platform): boolean {
  const st = gfs.lstat(p);
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return false;
  const real = gfs.realpath(p);
  return !!real && norm(real, platform) === norm(p, platform);
}

/** A regular file that is not a link (for the owner record and journal). */
function regularFileOrMissing(p: string, gfs: GateFs): 'missing' | 'file' | 'unsafe' {
  const st = gfs.lstat(p);
  if (!st) return 'missing';
  if (st.isSymbolicLink() || !st.isFile()) return 'unsafe';
  return 'file';
}

export interface GateInput { root: string; user: string; platform?: NodeJS.Platform; fs?: GateFs }
export interface GateResult { state: GateState; owner?: OwnerRecord }

/** The ownership decision for `user` and the data root `root`. Reads only; never writes. */
export function evaluateGate(input: GateInput): GateResult {
  const platform = input.platform ?? process.platform;
  const gfs = input.fs ?? nodeGateFs;
  const P = pathFor(platform);
  const root = input.root;
  if (!isOwnerIdentity(input.user)) return { state: 'IDENTITY_UNVERIFIED' };
  const rootSt = gfs.lstat(root);
  if (!rootSt) return { state: 'NOT_REGISTERED' }; // nothing installed yet: no data, no record
  if (!realFolder(root, gfs, platform)) return { state: 'PATH_UNSAFE' };
  for (const d of FIXED_DIRS) {
    const p = P.join(root, d);
    if (gfs.lstat(p) && !realFolder(p, gfs, platform)) return { state: 'PATH_UNSAFE' };
  }
  const journalPath = P.join(root, JOURNAL_FILE);
  const j = regularFileOrMissing(journalPath, gfs);
  if (j === 'unsafe') return { state: 'PATH_UNSAFE' };
  if (j === 'file') {
    const text = gfs.readSmallFile(journalPath, MAX_RECORD_BYTES);
    const journal = text === null ? null : parseJournal(text);
    if (!journal) return { state: 'RECORD_INVALID' };
    if (!(JOURNAL_FINAL_STATES as readonly string[]).includes(journal.state)) return { state: 'ADMIN_OPERATION_INCOMPLETE' };
  }
  const ownerPath = P.join(root, OWNER_FILE);
  const o = regularFileOrMissing(ownerPath, gfs);
  if (o === 'unsafe') return { state: 'PATH_UNSAFE' };
  if (o === 'missing') {
    const hasData = EXISTING_DATA_MARKERS.some((m) => !!gfs.lstat(P.join(root, m)));
    return { state: hasData ? 'MIGRATION_REQUIRED' : 'NOT_REGISTERED' };
  }
  const text = gfs.readSmallFile(ownerPath, MAX_RECORD_BYTES);
  const owner = text === null ? null : parseOwnerRecord(text);
  if (!owner) return { state: 'RECORD_INVALID' };
  const same = platform === 'win32' ? owner.owner.toUpperCase() === input.user.toUpperCase() : owner.owner === input.user;
  return same ? { state: 'OK', owner } : { state: 'WRONG_ACCOUNT' };
}

/** States in which the V1 first launch records the current account as the owner. */
export const CLAIMABLE_STATES: readonly GateState[] = ['NOT_REGISTERED', 'MIGRATION_REQUIRED'];

export interface ClaimInput { root: string; user: string; now?: () => Date; platform?: NodeJS.Platform }
export interface ClaimResult { state: GateState; claimed: boolean }

/**
 * V1 first-launch registration: if (and only if) the gate finds no owner record, write owner.json naming `user`.
 * The record is written to a temporary file first and then hard-linked into place, which fails if owner.json
 * already exists: an interrupted write never leaves a partial owner.json, and two accounts starting the app at the
 * same moment cannot both become the owner. Every outcome is decided by evaluateGate afterwards (the caller opens
 * the data folder only for OK).
 */
export function claimFirstOwner(input: ClaimInput): ClaimResult {
  const platform = input.platform ?? process.platform;
  const first = evaluateGate({ root: input.root, user: input.user, platform });
  if (!CLAIMABLE_STATES.includes(first.state)) return { state: first.state, claimed: false };
  fs.mkdirSync(input.root, { recursive: true });
  // the folder just created (or found) must still be a real folder, not a link put there in the meantime
  const again = evaluateGate({ root: input.root, user: input.user, platform });
  if (!CLAIMABLE_STATES.includes(again.state)) return { state: again.state, claimed: false };
  const now = (input.now ?? (() => new Date()))().toISOString();
  const record: OwnerRecord = { v: 1, owner: input.user, registeredAt: now, registeredBy: input.user, operation: 'first-launch-v1' };
  const target = path.join(input.root, OWNER_FILE);
  // leftovers of an interrupted earlier attempt (never the owner record itself)
  for (const n of fs.readdirSync(input.root)) if (/^owner\.json\.tmp-[0-9a-f]{16}$/.test(n)) fs.rmSync(path.join(input.root, n), { force: true });
  const tmp = `${target}.tmp-${crypto.randomBytes(8).toString('hex')}`;
  let claimed = false;
  try {
    const fd = fs.openSync(tmp, 'wx');
    try { fs.writeSync(fd, JSON.stringify(record, null, 2) + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    try { fs.linkSync(tmp, target); claimed = true; } catch (e: any) { if (e?.code !== 'EEXIST') throw e; } // EEXIST: another start won
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return { state: evaluateGate({ root: input.root, user: input.user, platform }).state, claimed };
}

/** Where the data root is: production uses the fixed ProgramData folder; tests may set BRAINTECH_DATA_ROOT. */
export interface RootInput {
  platform: NodeJS.Platform;
  /** CommonApplicationData known folder (Windows identity report) */
  programData: string | null;
  /** the PROGRAMDATA environment variable (Windows) */
  envProgramData: string | undefined;
  /** BRAINTECH_DATA_ROOT, only in test builds */
  testRoot: string | undefined;
  /** the per-user Electron folder, for non-Windows development builds */
  userData: string;
}
export type RootResult = { ok: true; root: string } | { ok: false; state: GateState };

export function resolveDataRoot(i: RootInput): RootResult {
  if (i.testRoot) return { ok: true, root: path.resolve(i.testRoot) };
  if (i.platform === 'win32') {
    if (!i.programData || !path.win32.isAbsolute(i.programData)) return { ok: false, state: 'PATH_UNTRUSTED' };
    // the known folder and the environment must agree: a process started with another account's environment
    // (for example Start-Process -Credential, which inherits the caller's variables) is refused
    if (!i.envProgramData || path.win32.resolve(i.envProgramData).toLowerCase() !== path.win32.resolve(i.programData).toLowerCase()) {
      return { ok: false, state: 'PATH_UNTRUSTED' };
    }
    return { ok: true, root: path.win32.join(i.programData, 'BrainTechPharmacyAI') };
  }
  return { ok: true, root: path.join(i.userData, 'BrainTechPharmacyAI') };
}
