/**
 * Phase 9A.2: private backup folders (.work/ and encrypted/).
 * W1 adds helpers for individual private files (safety copies): see the end of this file.
 *
 * Windows: the folder's access list is set to exactly "owner process user, SYSTEM, Administrators: full control",
 * inheritance from the parent blocked, and then READ BACK and checked independently:
 *   - the scripts are fixed text written here, passed with -EncodedCommand; the folder path is passed only in the
 *     BT_ACL_TARGET environment variable and used only as a literal path (never placed in script text)
 *   - powershell.exe is started by absolute path, without a shell, with -NoProfile -NonInteractive and a timeout
 *   - the process identity (user SID and token default-owner SID) and the folder owner come from Windows security
 *     APIs; the owner must be one of those two SIDs (an elevated process is not assumed to own as Administrators)
 *   - anything unexpected (PowerShell blocked, Constrained Language Mode, timeout, odd output, extra entries)
 *     fails closed with PERMISSIONS_UNVERIFIED. There is no icacls fallback.
 * Linux/macOS: mode 0700, owned by the current user, not a symlink.
 * On every platform the folder must be a real directory (not a symlink or junction) at its expected real path.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { BackupError } from './errors';
import { realpathNative, samePath } from './paths';

export const ACL_TIMEOUT_MS = 15_000;
const SID_SYSTEM = 'S-1-5-18';
const SID_ADMINISTRATORS = 'S-1-5-32-544';
const SDDL_ALIASES: Record<string, string> = { SY: SID_SYSTEM, BA: SID_ADMINISTRATORS };
/**
 * Windows writes the local built-in Administrator account (RID 500) as the alias "LA" in an SDDL string, even for an
 * entry that was set with the account's full SID. "LA" counts as the user only when the user's own SID is a RID-500
 * account SID; for any other user it stays an unknown entry and the check fails (fail closed).
 */
const RID_500_SID = /^S-1-5-21-\d+-\d+-\d+-500$/;
const aceSid = (raw: string, userSid: string): string =>
  raw === 'LA' ? (RID_500_SID.test(userSid) ? userSid : 'LA') : (SDDL_ALIASES[raw] ?? raw);
const SID = /^S-1-\d+(-\d+)+$/;

/**
 * The scripts use only the PowerShell language and .NET types: no cmdlets (New-Object, ConvertTo-Json, Get-Acl, ...),
 * so nothing is loaded from the module path; the child's PSModulePath is also restricted to the Windows system modules.
 * The JSON is built by hand; every string value is escaped.
 */
const PS_JSON_STRING = "function J([string]$s) { return '\"' + $s.Replace('\\', '\\\\').Replace('\"', '\\\"') + '\"' }";

/** Fixed script: report identity, owner, access list (SDDL) and folder attributes of $env:BT_ACL_TARGET. */
export const READ_ACL_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  PS_JSON_STRING,
  '$p = $env:BT_ACL_TARGET',
  "if ([string]::IsNullOrEmpty($p)) { throw 'no target' }",
  '$id = [System.Security.Principal.WindowsIdentity]::GetCurrent()',
  '$di = [System.IO.DirectoryInfo]::new($p)',
  "if (-not $di.Exists) { throw 'missing' }",
  '$sec = $di.GetAccessControl([System.Security.AccessControl.AccessControlSections]::Owner -bor [System.Security.AccessControl.AccessControlSections]::Access)',
  '$owner = $sec.GetOwner([System.Security.Principal.SecurityIdentifier]).Value',
  '$sddl = $sec.GetSecurityDescriptorSddlForm([System.Security.AccessControl.AccessControlSections]::Access)',
  "$reparse = if ($di.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { 'true' } else { 'false' }",
  "$out = '{\"user\":' + (J $id.User.Value) + ',\"tokenOwner\":' + (J $id.Owner.Value) + ',\"owner\":' + (J $owner) + ',\"sddl\":' + (J $sddl) + ',\"reparse\":' + $reparse + '}'",
  '[Console]::Out.Write($out)',
].join('\n');

/** Fixed script: replace only the access list of $env:BT_ACL_TARGET (owner untouched). */
export const APPLY_ACL_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$p = $env:BT_ACL_TARGET',
  "if ([string]::IsNullOrEmpty($p)) { throw 'no target' }",
  '$id = [System.Security.Principal.WindowsIdentity]::GetCurrent()',
  '$di = [System.IO.DirectoryInfo]::new($p)',
  "if (-not $di.Exists) { throw 'missing' }",
  "if ($di.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { throw 'reparse point' }",
  '$sec = $di.GetAccessControl([System.Security.AccessControl.AccessControlSections]::Access)',
  "$sddl = 'D:P(A;OICI;FA;;;' + $id.User.Value + ')(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)'",
  '$sec.SetSecurityDescriptorSddlForm($sddl, [System.Security.AccessControl.AccessControlSections]::Access)',
  '$di.SetAccessControl($sec)',
  "[Console]::Out.Write('{\"applied\":true}')",
].join('\n');

/**
 * Fixed script: like READ_ACL_SCRIPT, for a file ($env:BT_ACL_TARGET). Used on each new temporary file in .work
 * before plaintext is written to it: its access list must be exactly the entries inherited from the private folder.
 */
export const READ_FILE_ACL_SCRIPT = READ_ACL_SCRIPT
  .replace('$di = [System.IO.DirectoryInfo]::new($p)', '$di = [System.IO.FileInfo]::new($p)');

/**
 * W1 (safety copies): the checks a file must pass before its access list is changed or it is moved, written once and
 * used by RESET_FILE_ACL_SCRIPT and MOVE_LEGACY_SCRIPT. $f is a FileInfo; $id the process identity. Refused (throws):
 * a missing file, a reparse point, an owner other than the process user or its token default owner, a protected
 * access list, any explicit (not inherited) entry, any deny entry. Nothing is changed by these lines.
 */
const FILE_PRECHECK = [
  "if (-not $f.Exists) { throw 'missing' }",
  "if ($f.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { throw 'reparse point' }",
  '$sid = [System.Security.Principal.SecurityIdentifier]',
  '$sec = $f.GetAccessControl([System.Security.AccessControl.AccessControlSections]::Owner -bor [System.Security.AccessControl.AccessControlSections]::Access)',
  '$owner = $sec.GetOwner($sid).Value',
  "if ($owner -ne $id.User.Value -and $owner -ne $id.Owner.Value) { throw 'owner' }",
  "if ($sec.AreAccessRulesProtected) { throw 'protected' }",
  'foreach ($rule in $sec.GetAccessRules($true, $true, $sid)) {',
  "  if (-not $rule.IsInherited) { throw 'explicit entry' }",
  "  if ($rule.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow) { throw 'deny entry' }",
  '}',
];

/**
 * Re-inherit the access list of the file $g from its CURRENT folder: drop the inherited entries it carries (from the
 * folder it was created in) and save the list unprotected, so Windows computes the entries from the parent again.
 * Only used after FILE_PRECHECK, so there are no explicit entries to lose.
 */
const REINHERIT = [
  '$rs = $g.GetAccessControl([System.Security.AccessControl.AccessControlSections]::Access)',
  '$rs.SetAccessRuleProtection($true, $false)',
  '$rs.SetAccessRuleProtection($false, $false)',
  '$g.SetAccessControl($rs)',
];

/**
 * Fixed script (W1): make the file $env:BT_ACL_TARGET take its access list from the folder it is in now. Refuses
 * (throws, nothing changed) anything FILE_PRECHECK refuses; it never removes an explicit entry or takes ownership.
 */
export const RESET_FILE_ACL_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$p = $env:BT_ACL_TARGET',
  "if ([string]::IsNullOrEmpty($p)) { throw 'no target' }",
  '$id = [System.Security.Principal.WindowsIdentity]::GetCurrent()',
  '$f = [System.IO.FileInfo]::new($p)',
  ...FILE_PRECHECK,
  '$g = $f',
  ...REINHERIT,
  "[Console]::Out.Write('{\"reset\":true}')",
].join('\n');

/**
 * Fixed script (W1): move one older safety copy ($env:BT_ACL_TARGET) to $env:BT_ACL_DEST on the same volume.
 *   - FILE_PRECHECK on the source (nothing changed when it fails)
 *   - the source is opened with FileShare.Read|Delete: a process that already has it open for writing makes the open
 *     fail, and no other process can open it for writing while this script runs (data writes only: renames by the
 *     owner or administrators and new hard links are NOT prevented; the caller detects those)
 *   - SHA-256 through that handle, then [IO.File]::Move without overwriting (an existing destination is an error)
 *   - the moved file re-inherits from its new folder; SHA-256 again through the same handle
 *   - reports both hashes, the identity, the owner and the access list of the destination for an independent check
 */
export const MOVE_LEGACY_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  PS_JSON_STRING,
  '$p = $env:BT_ACL_TARGET',
  '$d = $env:BT_ACL_DEST',
  "if ([string]::IsNullOrEmpty($p) -or [string]::IsNullOrEmpty($d)) { throw 'no target' }",
  '$id = [System.Security.Principal.WindowsIdentity]::GetCurrent()',
  '$f = [System.IO.FileInfo]::new($p)',
  ...FILE_PRECHECK,
  "if ([System.IO.File]::Exists($d) -or [System.IO.Directory]::Exists($d)) { throw 'destination exists' }",
  "function Hex([byte[]]$b) { return [System.BitConverter]::ToString($b).Replace('-', '').ToLowerInvariant() }",
  '$share = [System.IO.FileShare]::Read -bor [System.IO.FileShare]::Delete',
  '$fs = [System.IO.FileStream]::new($p, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, $share)',
  'try {',
  '  $h = [System.Security.Cryptography.SHA256]::Create()',
  '  $before = Hex ($h.ComputeHash($fs))',
  '  [System.IO.File]::Move($p, $d)',
  '  $g = [System.IO.FileInfo]::new($d)',
  "  if ($g.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { throw 'reparse point' }",
  ...REINHERIT.map((l) => `  ${l}`),
  '  $fs.Position = 0',
  '  $after = Hex ($h.ComputeHash($fs))',
  '} finally { $fs.Dispose() }',
  '$ds = $g.GetAccessControl([System.Security.AccessControl.AccessControlSections]::Owner -bor [System.Security.AccessControl.AccessControlSections]::Access)',
  '$downer = $ds.GetOwner($sid).Value',
  '$dsddl = $ds.GetSecurityDescriptorSddlForm([System.Security.AccessControl.AccessControlSections]::Access)',
  "$out = '{\"shaBefore\":' + (J $before) + ',\"shaAfter\":' + (J $after) + ',\"user\":' + (J $id.User.Value) + ',\"tokenOwner\":' + (J $id.Owner.Value) + ',\"owner\":' + (J $downer) + ',\"sddl\":' + (J $dsddl) + '}'",
  '[Console]::Out.Write($out)',
].join('\n');

export type AclScript = 'read' | 'apply' | 'readFile' | 'resetFile' | 'moveLegacy';
/** Extra input for a script: the destination (moveLegacy only) and a longer timeout (large files). */
export interface AclRunOptions { dest?: string; timeoutMs?: number }
/** Runs one of the fixed scripts against a folder or file; returns its standard output. Injectable for tests. */
export type AclRunner = (script: AclScript, target: string, extra?: AclRunOptions) => Promise<string>;

const SCRIPTS: Record<AclScript, string> = {
  read: READ_ACL_SCRIPT, apply: APPLY_ACL_SCRIPT, readFile: READ_FILE_ACL_SCRIPT, resetFile: RESET_FILE_ACL_SCRIPT, moveLegacy: MOVE_LEGACY_SCRIPT,
};

/** Time allowed for moving (and hashing twice) a file of `size` bytes: 15 s + 1 s per started 64 MiB, at most 10 min. */
export const MOVE_TIMEOUT_MAX_MS = 10 * 60_000;
export function moveTimeoutMs(size: number | bigint): number {
  const n = typeof size === 'bigint' ? size : BigInt(Math.max(0, Math.floor(Number(size) || 0)));
  const chunks = (n + BigInt(64 * 1024 * 1024 - 1)) / BigInt(64 * 1024 * 1024);
  const ms = BigInt(ACL_TIMEOUT_MS) + chunks * 1000n;
  return ms > BigInt(MOVE_TIMEOUT_MAX_MS) ? MOVE_TIMEOUT_MAX_MS : Number(ms);
}

const windowsRoot = () => process.env.SystemRoot || process.env.windir || 'C:\\Windows';
export function powershellPath(): string {
  return path.win32.join(windowsRoot(), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

/**
 * The child's environment: inherited, minus any PSModulePath / BT_ACL_TARGET / BT_ACL_DEST (in any letter case), plus
 * our own. BT_ACL_DEST is set only when a destination is given.
 */
export function aclChildEnv(target: string, base: NodeJS.ProcessEnv = process.env, dest?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) if (!['psmodulepath', 'bt_acl_target', 'bt_acl_dest'].includes(k.toLowerCase())) env[k] = v;
  env.PSModulePath = path.win32.join(windowsRoot(), 'System32', 'WindowsPowerShell', 'v1.0', 'Modules');
  env.BT_ACL_TARGET = target;
  if (dest !== undefined) env.BT_ACL_DEST = dest;
  return env;
}

export const defaultAclRunner: AclRunner = (script, target, extra = {}) => new Promise((resolve, reject) => {
  const text = SCRIPTS[script];
  if (typeof text !== 'string') { reject(new BackupError('PERMISSIONS_UNVERIFIED', 'acl')); return; }
  const encoded = Buffer.from(text, 'utf16le').toString('base64');
  execFile(powershellPath(), ['-NoProfile', '-NonInteractive', '-NoLogo', '-EncodedCommand', encoded], {
    env: aclChildEnv(target, process.env, script === 'moveLegacy' ? extra.dest : undefined),
    timeout: script === 'moveLegacy' && extra.timeoutMs ? Math.min(extra.timeoutMs, MOVE_TIMEOUT_MAX_MS) : ACL_TIMEOUT_MS,
    killSignal: 'SIGKILL',
    windowsHide: true,
    shell: false,
    maxBuffer: 64 * 1024,
  }, (err, stdout) => (err ? reject(new BackupError('PERMISSIONS_UNVERIFIED', 'acl')) : resolve(String(stdout))));
});

export interface AclReport { user: string; tokenOwner: string; owner: string; sddl: string; reparse: boolean }

function parseReport(out: string): AclReport {
  let o: any;
  try { o = JSON.parse(out.trim()); } catch { throw new BackupError('PERMISSIONS_UNVERIFIED', 'acl'); }
  const ok = o && typeof o === 'object' && ['user', 'tokenOwner', 'owner'].every((k) => typeof o[k] === 'string' && SID.test(o[k]))
    && typeof o.sddl === 'string' && o.sddl.length < 4096 && typeof o.reparse === 'boolean';
  if (!ok) throw new BackupError('PERMISSIONS_UNVERIFIED', 'acl');
  return { user: o.user, tokenOwner: o.tokenOwner, owner: o.owner, sddl: o.sddl, reparse: o.reparse };
}

/**
 * Independent check of an access-list SDDL: inheritance blocked (P; AI tolerated), exactly three allow entries with
 * full access (FA) inherited by sub-folders and files (OI CI, nothing else), for exactly the given user, SYSTEM and
 * Administrators. Returns true only for that exact shape.
 */
export function isExpectedSddl(sddl: string, userSid: string): boolean {
  const m = /^D:([A-Z]*)((?:\([^()]*\))+)$/.exec(sddl);
  if (!m) return false;
  const dacl: string[] = m[1].match(/P|AI|AR/g) ?? []; // DACL flags: P (protected) required; AI/AR (auto-inherit) tolerated
  if (dacl.join('') !== m[1] || !dacl.includes('P') || new Set(dacl).size !== dacl.length) return false;
  const aces = m[2].slice(1, -1).split(')(');
  if (aces.length !== 3) return false;
  const want = new Set([userSid, SID_SYSTEM, SID_ADMINISTRATORS]);
  if (want.size !== 3) return false;
  const seen = new Set<string>();
  for (const ace of aces) {
    const parts = ace.split(';');
    if (parts.length !== 6) return false;
    const [type, aceFlags, rights, objGuid, inhGuid, rawSid] = parts;
    if (type !== 'A' || objGuid !== '' || inhGuid !== '') return false;
    const fl = (aceFlags.match(/.{2}/g) ?? []).sort().join('');
    if (aceFlags.length !== 4 || fl !== 'CIOI') return false;
    if (rights !== 'FA' && rights.toLowerCase() !== '0x1f01ff') return false;
    const sid = aceSid(rawSid, userSid);
    if (!want.has(sid) || seen.has(sid)) return false;
    seen.add(sid);
  }
  return seen.size === 3;
}

/**
 * Independent check of a FILE's access list inside a private folder: not protected (the entries come from the
 * folder), exactly three inherited (ID) allow entries with full access for exactly the user, SYSTEM and
 * Administrators, and nothing else.
 */
export function isExpectedInheritedFileSddl(sddl: string, userSid: string): boolean {
  const m = /^D:([A-Z]*)((?:\([^()]*\))+)$/.exec(sddl);
  if (!m) return false;
  const dacl: string[] = m[1].match(/AI|AR/g) ?? []; // a protected (P) file DACL would not come from the folder
  if (dacl.join('') !== m[1] || new Set(dacl).size !== dacl.length) return false;
  const aces = m[2].slice(1, -1).split(')(');
  if (aces.length !== 3) return false;
  const want = new Set([userSid, SID_SYSTEM, SID_ADMINISTRATORS]);
  if (want.size !== 3) return false;
  const seen = new Set<string>();
  for (const ace of aces) {
    const parts = ace.split(';');
    if (parts.length !== 6) return false;
    const [type, aceFlags, rights, objGuid, inhGuid, rawSid] = parts;
    if (type !== 'A' || objGuid !== '' || inhGuid !== '' || aceFlags !== 'ID') return false;
    if (rights !== 'FA' && rights.toLowerCase() !== '0x1f01ff') return false;
    const sid = aceSid(rawSid, userSid);
    if (!want.has(sid) || seen.has(sid)) return false;
    seen.add(sid);
  }
  return seen.size === 3;
}

function checkReport(r: AclReport): boolean {
  return !r.reparse && (r.owner === r.user || r.owner === r.tokenOwner) && isExpectedSddl(r.sddl, r.user);
}

export interface PrivateDirOptions {
  platform?: NodeJS.Platform;
  aclRunner?: AclRunner;
  /** POSIX owner to require (defaults to process.getuid()) */
  uid?: number;
}

/** The folder itself: a real directory (no symlink/junction) whose real path is its expected path. */
async function assertRealDirectory(dir: string, platform: NodeJS.Platform): Promise<void> {
  let st;
  try { st = await fs.lstat(dir); } catch { throw new BackupError('PATH_REJECTED', 'private-dir'); }
  if (st.isSymbolicLink() || !st.isDirectory()) throw new BackupError('PATH_REJECTED', 'private-dir');
  let real: string;
  try { real = await realpathNative(dir); } catch { throw new BackupError('PATH_REJECTED', 'private-dir'); }
  if (!samePath(real, dir, platform)) throw new BackupError('PATH_REJECTED', 'private-dir');
}

/** Verify (never change) that `dir` is a protected private folder. Throws PATH_REJECTED or PERMISSIONS_UNVERIFIED. */
export async function verifyPrivateDir(dir: string, opts: PrivateDirOptions = {}): Promise<void> {
  const platform = opts.platform ?? process.platform;
  await assertRealDirectory(dir, platform);
  if (platform === 'win32') {
    const runner = opts.aclRunner ?? defaultAclRunner;
    let report: AclReport;
    try { report = parseReport(await runner('read', dir)); } catch { throw new BackupError('PERMISSIONS_UNVERIFIED', 'acl'); }
    if (!checkReport(report)) throw new BackupError('PERMISSIONS_UNVERIFIED', 'acl');
    return;
  }
  const st = await fs.lstat(dir);
  const uid = opts.uid ?? (typeof process.getuid === 'function' ? process.getuid() : -1);
  if (st.uid !== uid || (st.mode & 0o077) !== 0) throw new BackupError('PERMISSIONS_UNVERIFIED', 'mode');
}

/**
 * Create `dir` if needed (its parent must exist) and make it private, then verify by reading back.
 * An existing folder that cannot be made private (e.g. owned by another account) is refused, never used.
 */
export async function ensurePrivateDir(dir: string, opts: PrivateDirOptions = {}): Promise<void> {
  const platform = opts.platform ?? process.platform;
  try {
    await fs.mkdir(dir, { mode: 0o700 });
  } catch (e: any) {
    if (e?.code !== 'EEXIST') throw new BackupError('WRITE_FAILED', 'private-dir');
  }
  await assertRealDirectory(dir, platform);
  if (platform === 'win32') {
    try { await verifyPrivateDir(dir, opts); return; } catch (e: any) { if (e?.code !== 'PERMISSIONS_UNVERIFIED') throw e; }
    const runner = opts.aclRunner ?? defaultAclRunner;
    try {
      const out = await runner('apply', dir);
      if (out.trim() !== '{"applied":true}') throw new Error('unexpected');
    } catch { throw new BackupError('PERMISSIONS_UNVERIFIED', 'acl'); }
    await verifyPrivateDir(dir, opts); // independent read-back
    return;
  }
  try { await fs.chmod(dir, 0o700); } catch { throw new BackupError('PERMISSIONS_UNVERIFIED', 'mode'); }
  await verifyPrivateDir(dir, opts);
}

/**
 * Verify (never change) that `file` is a private temporary file: a regular file with exactly one name (no symlink,
 * junction or hard link) at its expected real path, owned by this account, readable by nobody else.
 * Windows: owner as for folders, and exactly the access entries inherited from the private folder.
 * POSIX: owned by this user, no group/other permission bits. Throws PATH_REJECTED or PERMISSIONS_UNVERIFIED.
 */
export async function verifyPrivateFile(file: string, opts: PrivateDirOptions = {}): Promise<void> {
  const platform = opts.platform ?? process.platform;
  let st;
  try { st = await fs.lstat(file); } catch { throw new BackupError('PATH_REJECTED', 'private-file'); }
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) throw new BackupError('PATH_REJECTED', 'private-file');
  let real: string;
  try { real = await realpathNative(file); } catch { throw new BackupError('PATH_REJECTED', 'private-file'); }
  if (!samePath(real, file, platform)) throw new BackupError('PATH_REJECTED', 'private-file');
  if (platform === 'win32') {
    const runner = opts.aclRunner ?? defaultAclRunner;
    let r: AclReport;
    try { r = parseReport(await runner('readFile', file)); } catch { throw new BackupError('PERMISSIONS_UNVERIFIED', 'acl-file'); }
    if (r.reparse || !(r.owner === r.user || r.owner === r.tokenOwner) || !isExpectedInheritedFileSddl(r.sddl, r.user)) {
      throw new BackupError('PERMISSIONS_UNVERIFIED', 'acl-file');
    }
    return;
  }
  const uid = opts.uid ?? (typeof process.getuid === 'function' ? process.getuid() : -1);
  if (st.uid !== uid || (st.mode & 0o077) !== 0) throw new BackupError('PERMISSIONS_UNVERIFIED', 'mode-file');
}

// ---------------------------------------------------------------------------------------------------------------
// W1: individual private files (safety copies). No production caller until the safety folder is wired in.
// ---------------------------------------------------------------------------------------------------------------

/** bigint identity of a file, as decimal strings (the Windows file index does not fit a JS number safely) */
export interface FileIdentity { dev: string; ino: string }

/**
 * Independent check of a file's access list SHAPE before it is moved or reset: not protected and only inherited allow
 * entries (no explicit and no deny entry). This is what a file created in an inheriting folder looks like; anything
 * else was changed by hand or by other software and is never touched.
 */
export function isInheritedOnlyFileSddl(sddl: string): boolean {
  const m = /^D:([A-Z]*)((?:\([^()]*\))+)$/.exec(sddl);
  if (!m) return false;
  const dacl: string[] = m[1].match(/AI|AR/g) ?? []; // P (protected) is not allowed
  if (dacl.join('') !== m[1] || new Set(dacl).size !== dacl.length) return false;
  const aces = m[2].slice(1, -1).split(')(');
  if (!aces.length) return false;
  for (const ace of aces) {
    const parts = ace.split(';');
    if (parts.length !== 6) return false;
    const [type, aceFlags, rights, objGuid, inhGuid, rawSid] = parts;
    if (type !== 'A' || aceFlags !== 'ID' || objGuid !== '' || inhGuid !== '' || !rights || !rawSid) return false;
  }
  return true;
}

/** lstat (bigint) of a regular file with exactly one name at its expected real path; PATH_REJECTED otherwise */
async function plainSingleFile(file: string, platform: NodeJS.Platform): Promise<import('node:fs').BigIntStats> {
  let st;
  try { st = await fs.lstat(file, { bigint: true }); } catch { throw new BackupError('PATH_REJECTED', 'private-file'); }
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1n) throw new BackupError('PATH_REJECTED', 'private-file');
  let real: string;
  try { real = await realpathNative(file); } catch { throw new BackupError('PATH_REJECTED', 'private-file'); }
  if (!samePath(real, file, platform)) throw new BackupError('PATH_REJECTED', 'private-file');
  return st;
}

const ownerOk = (r: { owner: string; user: string; tokenOwner: string }) => r.owner === r.user || r.owner === r.tokenOwner;

/**
 * Read-only eligibility check of a file (never changes it): a plain file with one name at its real path, owned by this
 * account, and (Windows) not a reparse point with an inherited-only access list. Any doubt -> false.
 */
export async function readFileOwnerOk(file: string, opts: PrivateDirOptions = {}): Promise<boolean> {
  const platform = opts.platform ?? process.platform;
  let st;
  try { st = await plainSingleFile(file, platform); } catch { return false; }
  if (platform === 'win32') {
    const runner = opts.aclRunner ?? defaultAclRunner;
    let r: AclReport;
    try { r = parseReport(await runner('readFile', file)); } catch { return false; }
    return !r.reparse && ownerOk(r) && isInheritedOnlyFileSddl(r.sddl);
  }
  const uid = opts.uid ?? (typeof process.getuid === 'function' ? process.getuid() : -1);
  return st.uid === BigInt(uid);
}

/**
 * Make an existing file take its access list from the private folder it is in, then verify it independently.
 * Windows: RESET_FILE_ACL_SCRIPT (refuses reparse points, other owners, protected lists, explicit or deny entries).
 * POSIX: owner must be this user; mode 0600, fsynced. Throws PATH_REJECTED or PERMISSIONS_UNVERIFIED.
 */
export async function resetPrivateFile(file: string, opts: PrivateDirOptions = {}): Promise<void> {
  const platform = opts.platform ?? process.platform;
  const st = await plainSingleFile(file, platform);
  if (platform === 'win32') {
    const runner = opts.aclRunner ?? defaultAclRunner;
    try {
      const out = await runner('resetFile', file);
      if (out.trim() !== '{"reset":true}') throw new Error('unexpected');
    } catch { throw new BackupError('PERMISSIONS_UNVERIFIED', 'acl-file'); }
  } else {
    const uid = opts.uid ?? (typeof process.getuid === 'function' ? process.getuid() : -1);
    if (st.uid !== BigInt(uid)) throw new BackupError('PERMISSIONS_UNVERIFIED', 'mode-file');
    let h;
    try {
      await fs.chmod(file, 0o600);
      h = await fs.open(file, 'r');
      await h.sync();
    } catch { throw new BackupError('PERMISSIONS_UNVERIFIED', 'mode-file'); } finally { await h?.close(); }
  }
  await verifyPrivateFile(file, opts);
}

/**
 * Create a NEW empty file `name` directly in `dir` (exclusive, 0600) and verify it is private BEFORE anything is
 * written to it. Returns its path and bigint identity, which writers check again before writing. A file that fails
 * the check is left in place (never deleted here) and the error is thrown.
 */
export async function createVerifiedPrivateFile(dir: string, name: string, opts: PrivateDirOptions = {}): Promise<{ path: string } & FileIdentity> {
  if (typeof name !== 'string' || !name || name === '.' || name === '..' || /[\\/:\0]/.test(name)) throw new BackupError('PATH_REJECTED', 'name');
  const file = path.join(dir, name);
  if (path.dirname(file) !== path.resolve(dir)) throw new BackupError('PATH_REJECTED', 'name');
  let id: FileIdentity;
  let h;
  try {
    h = await fs.open(file, 'wx', 0o600);
  } catch (e: any) {
    throw new BackupError(e?.code === 'EEXIST' ? 'PATH_REJECTED' : 'WRITE_FAILED', e?.code === 'EEXIST' ? 'exists' : 'private-file');
  }
  try {
    const st = await h.stat({ bigint: true });
    id = { dev: String(st.dev), ino: String(st.ino) };
  } finally { await h.close(); }
  await verifyPrivateFile(file, opts);
  const st = await fs.lstat(file, { bigint: true });
  if (String(st.dev) !== id.dev || String(st.ino) !== id.ino || st.size !== 0n) throw new BackupError('PATH_REJECTED', 'private-file');
  return { path: file, ...id };
}

const SHA_HEX = /^[0-9a-f]{64}$/;
const MOVE_KEYS = ['owner', 'sddl', 'shaAfter', 'shaBefore', 'tokenOwner', 'user'].join();

/**
 * Windows only: move one older safety copy with MOVE_LEGACY_SCRIPT and check its report independently (both hashes
 * equal, owner is this account, the destination carries exactly the inherited private entries). Throws
 * PERMISSIONS_UNVERIFIED on any doubt -- the file may then already be at `dst` (the caller's journal decides what
 * happens next; nothing is deleted here). Returns the SHA-256 seen through the write-blocking handle.
 */
export async function moveLegacyFileWindows(src: string, dst: string, opts: PrivateDirOptions = {}): Promise<{ sha256: string }> {
  const platform = opts.platform ?? process.platform;
  if (platform !== 'win32') throw new BackupError('PERMISSIONS_UNVERIFIED', 'move-platform');
  if (!path.win32.isAbsolute(src) || !path.win32.isAbsolute(dst)) throw new BackupError('PATH_REJECTED', 'path');
  const st = await plainSingleFile(src, platform);
  const runner = opts.aclRunner ?? defaultAclRunner;
  let o: any;
  try { o = JSON.parse((await runner('moveLegacy', src, { dest: dst, timeoutMs: moveTimeoutMs(st.size) })).trim()); } catch { throw new BackupError('PERMISSIONS_UNVERIFIED', 'move'); }
  const ok = o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).sort().join() === MOVE_KEYS
    && ['user', 'tokenOwner', 'owner'].every((k) => typeof o[k] === 'string' && SID.test(o[k]))
    && typeof o.sddl === 'string' && o.sddl.length < 4096
    && typeof o.shaBefore === 'string' && SHA_HEX.test(o.shaBefore) && o.shaAfter === o.shaBefore
    && ownerOk(o) && isExpectedInheritedFileSddl(o.sddl, o.user);
  if (!ok) throw new BackupError('PERMISSIONS_UNVERIFIED', 'move');
  return { sha256: o.shaBefore };
}
