/**
 * Phase 1 ownership: who is running this process.
 *
 * Windows: a fixed PowerShell script (the same rules as server/backup/privateDir.ts: no cmdlets, an absolute
 * powershell.exe path, -EncodedCommand, a restricted module path, a timeout) reports, from the process token:
 *   - user        the account SID (the owner identity; never a user or display name)
 *   - tokenOwner  the token's default owner SID
 *   - elevated    whether the process runs with an elevated (Administrators-enabled) token
 *   - programData the CommonApplicationData known folder (SHGetFolderPath; not the PROGRAMDATA variable)
 * Anything unexpected (PowerShell blocked, Constrained Language Mode, timeout, odd output) is IDENTITY_UNVERIFIED.
 * POSIX (tests and development only): the numeric user id, as "uid:<n>". This module never imports 'electron', so the
 * end-to-end test helpers can use it to seed an owner record.
 */
import os from 'node:os';
import { execFile } from 'node:child_process';
import { ACL_TIMEOUT_MS, aclChildEnv, powershellPath } from '../server/backup/privateDir';

export interface Identity {
  platform: 'win32' | 'posix';
  /** the owner identity: a Windows account SID, or "uid:<n>" on POSIX */
  user: string;
  tokenOwner: string;
  elevated: boolean;
  /** Windows: the CommonApplicationData known folder; null elsewhere */
  programData: string | null;
}

export class IdentityError extends Error {
  readonly code = 'IDENTITY_UNVERIFIED';
  constructor() { super('IDENTITY_UNVERIFIED'); }
}

const PS_JSON_STRING = "function J([string]$s) { return '\"' + $s.Replace('\\', '\\\\').Replace('\"', '\\\"') + '\"' }";

/** Fixed script: identity, elevation and the ProgramData known folder of this process. */
export const IDENTITY_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  PS_JSON_STRING,
  '$id = [System.Security.Principal.WindowsIdentity]::GetCurrent()',
  '$pr = [System.Security.Principal.WindowsPrincipal]::new($id)',
  "$el = if ($pr.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)) { 'true' } else { 'false' }",
  '$pd = [System.Environment]::GetFolderPath([System.Environment+SpecialFolder]::CommonApplicationData)',
  "$out = '{\"user\":' + (J $id.User.Value) + ',\"tokenOwner\":' + (J $id.Owner.Value) + ',\"elevated\":' + $el + ',\"programData\":' + (J $pd) + '}'",
  '[Console]::Out.Write($out)',
].join('\n');

/** Account SIDs accepted as an owner: local, domain and Microsoft accounts (S-1-5-21-...) and Entra ID accounts (S-1-12-1-...). */
export const OWNER_SID = /^S-1-(?:5-21|12-1)(?:-\d{1,10}){4}$/;
const ANY_SID = /^S-1-\d+(?:-\d+)+$/;
const POSIX_ID = /^uid:\d{1,10}$/;

export function isOwnerIdentity(v: unknown): v is string {
  return typeof v === 'string' && (OWNER_SID.test(v) || POSIX_ID.test(v));
}

export function parseIdentityReport(out: string): Identity {
  let o: any;
  try { o = JSON.parse(String(out).trim()); } catch { throw new IdentityError(); }
  const ok = o && typeof o === 'object' && typeof o.user === 'string' && OWNER_SID.test(o.user)
    && typeof o.tokenOwner === 'string' && ANY_SID.test(o.tokenOwner) && typeof o.elevated === 'boolean'
    && typeof o.programData === 'string' && /^[A-Za-z]:\\/.test(o.programData) && o.programData.length < 260;
  if (!ok) throw new IdentityError();
  return { platform: 'win32', user: o.user, tokenOwner: o.tokenOwner, elevated: o.elevated, programData: o.programData };
}

export type IdentityRunner = () => Promise<string>;

export const defaultIdentityRunner: IdentityRunner = () => new Promise((resolve, reject) => {
  const encoded = Buffer.from(IDENTITY_SCRIPT, 'utf16le').toString('base64');
  execFile(powershellPath(), ['-NoProfile', '-NonInteractive', '-NoLogo', '-EncodedCommand', encoded], {
    env: aclChildEnv('-'),
    timeout: ACL_TIMEOUT_MS,
    killSignal: 'SIGKILL',
    windowsHide: true,
    shell: false,
    maxBuffer: 16 * 1024,
  }, (err, stdout) => (err ? reject(new IdentityError()) : resolve(String(stdout))));
});

export async function currentIdentity(opts: { platform?: NodeJS.Platform; runner?: IdentityRunner } = {}): Promise<Identity> {
  const platform = opts.platform ?? process.platform;
  if (platform === 'win32') {
    let out: string;
    try { out = await (opts.runner ?? defaultIdentityRunner)(); } catch { throw new IdentityError(); }
    return parseIdentityReport(out);
  }
  const uid = os.userInfo().uid;
  if (!Number.isInteger(uid) || uid < 0) throw new IdentityError();
  return { platform: 'posix', user: `uid:${uid}`, tokenOwner: `uid:${uid}`, elevated: false, programData: null };
}
