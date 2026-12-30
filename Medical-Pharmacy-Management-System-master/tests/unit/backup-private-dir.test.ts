/**
 * Phase 9A.2: private backup folders (server/backup/privateDir.ts).
 * The Windows access-list logic is tested on every platform with an injected runner; real Windows access lists,
 * junctions and PowerShell run only on Windows; POSIX mode and owner only on Linux/macOS.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  APPLY_ACL_SCRIPT, READ_ACL_SCRIPT, type AclRunner, aclChildEnv, defaultAclRunner, ensurePrivateDir, isExpectedInheritedFileSddl, isExpectedSddl, powershellPath, verifyPrivateDir,
  ACL_TIMEOUT_MS, MOVE_LEGACY_SCRIPT, MOVE_TIMEOUT_MAX_MS, RESET_FILE_ACL_SCRIPT, createVerifiedPrivateFile, isInheritedOnlyFileSddl, moveLegacyFileWindows, moveTimeoutMs,
  readFileOwnerOk, resetPrivateFile, verifyPrivateFile,
} from '../../server/backup/privateDir';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { BackupError } from '../../server/backup/errors';

const isWin = process.platform === 'win32';
const USER = 'S-1-5-21-1111111111-2222222222-3333333333-1001';
const OTHER = 'S-1-5-21-1111111111-2222222222-3333333333-1002';
const GOOD = `D:PAI(A;OICI;FA;;;${USER})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`;
const report = (o: Record<string, unknown> = {}) => JSON.stringify({ user: USER, tokenOwner: USER, owner: USER, sddl: GOOD, reparse: false, ...o });

let dir: string;
beforeEach(() => { dir = path.join(fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'bt-priv-'))), 'private'); });
afterEach(() => fs.rmSync(path.dirname(dir), { recursive: true, force: true }));

describe('SDDL check (independent of PowerShell)', () => {
  it('accepts exactly: inheritance blocked, full control for the user, SYSTEM and Administrators (in any order, either spelling)', () => {
    expect(isExpectedSddl(GOOD, USER)).toBe(true);
    expect(isExpectedSddl(`D:P(A;CIOI;FA;;;BA)(A;OICI;0x1f01ff;;;S-1-5-18)(A;OICI;FA;;;${USER})`, USER)).toBe(true);
    expect(isExpectedSddl(`D:PAR(A;OICI;FA;;;${USER})(A;OICI;FA;;;S-1-5-18)(A;OICI;FA;;;S-1-5-32-544)`, USER)).toBe(true);
  });

  it('the built-in Administrator (RID 500) written as the alias LA counts as the user only when the user IS that account', () => {
    const ADMIN500 = 'S-1-5-21-1111111111-2222222222-3333333333-500';
    // exactly what Windows reads back after tightening a folder for the built-in Administrator (seen on a CI runner)
    const tightened = 'D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;LA)';
    expect(isExpectedSddl(tightened, ADMIN500)).toBe(true);
    expect(isExpectedSddl(`D:P(A;OICI;FA;;;${ADMIN500})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`, ADMIN500)).toBe(true);
    // for any other user, LA is the wrong account: refused
    expect(isExpectedSddl(tightened, USER)).toBe(false);
    expect(isExpectedSddl(tightened, 'S-1-5-21-1111111111-2222222222-3333333333-5000')).toBe(false);
    expect(isExpectedSddl(tightened, 'S-1-5-32-500')).toBe(false);
    // the alias never relaxes anything else: still exactly three entries, no duplicates, inheritance blocked
    expect(isExpectedSddl(`D:P(A;OICI;FA;;;LA)(A;OICI;FA;;;${ADMIN500})(A;OICI;FA;;;SY)`, ADMIN500)).toBe(false);
    expect(isExpectedSddl('D:AI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;LA)', ADMIN500)).toBe(false);
    expect(isExpectedSddl(`${tightened}(A;OICI;FR;;;WD)`, ADMIN500)).toBe(false);
    // a file inside the private folder: the inherited form of the same entries
    expect(isExpectedInheritedFileSddl('D:AI(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;FA;;;LA)', ADMIN500)).toBe(true);
    expect(isExpectedInheritedFileSddl('D:AI(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;FA;;;LA)', USER)).toBe(false);
  });

  it('rejects anything else', () => {
    const bad = [
      `D:AI(A;OICI;FA;;;${USER})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`, // inheritance not blocked
      `D:(A;OICI;FA;;;${USER})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`,
      `${GOOD}(A;OICI;FA;;;BU)`, // an extra entry (Users)
      `${GOOD}(A;OICI;FR;;;WD)`, // Everyone read
      `D:P(A;OICI;FA;;;${USER})(A;OICI;FA;;;SY)`, // missing Administrators
      `D:P(A;OICI;FA;;;${USER})(A;OICI;FA;;;SY)(A;OICI;FA;;;SY)`, // duplicate
      `D:P(A;OICIID;FA;;;${USER})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`, // inherited entry
      `D:P(A;OICIIO;FA;;;${USER})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`, // inherit-only
      `D:P(A;CI;FA;;;${USER})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`, // not inherited by files
      `D:P(D;OICI;FA;;;${USER})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`, // deny entry
      `D:P(A;OICI;FR;;;${USER})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`, // read only
      `D:P(A;OICI;FA;;;${OTHER})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`, // another account
      `D:P(OA;OICI;FA;1234;;${USER})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`,
      `D:P(A;OICI;FA;x;;${USER})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`,
      `D:PP(A;OICI;FA;;;${USER})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`,
      'D:NO_ACCESS_CONTROL', 'D:P', '', 'garbage', `O:BAD:P(A;OICI;FA;;;${USER})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`,
    ];
    for (const s of bad) expect(isExpectedSddl(s, USER), s).toBe(false);
    expect(isExpectedSddl(GOOD.replace(USER, 'SY'), 'S-1-5-18')).toBe(false); // a SYSTEM process: refused, not merged
  });
});

describe('Windows logic with an injected runner (runs on every platform)', () => {
  const opts = (runner: AclRunner) => ({ platform: 'win32' as const, aclRunner: runner });
  const unverified = async (p: Promise<unknown>) => { await expect(p).rejects.toBeInstanceOf(BackupError); await expect(p).rejects.toMatchObject({ code: 'PERMISSIONS_UNVERIFIED' }); };

  it('verify passes for the expected report; the owner may be the user or the token default owner reported by Windows', async () => {
    fs.mkdirSync(dir);
    await verifyPrivateDir(dir, opts(async () => report()));
    await verifyPrivateDir(dir, opts(async () => report({ owner: 'S-1-5-32-544', tokenOwner: 'S-1-5-32-544' }))); // elevated: owner reported as Administrators
  });

  it('verify fails closed: other owner, Administrators owner without that token owner, reparse point, bad output, runner failure, odd access list', async () => {
    fs.mkdirSync(dir);
    await unverified(verifyPrivateDir(dir, opts(async () => report({ owner: OTHER }))));
    await unverified(verifyPrivateDir(dir, opts(async () => report({ owner: 'S-1-5-32-544' })))); // not assumed for an elevated process
    await unverified(verifyPrivateDir(dir, opts(async () => report({ reparse: true }))));
    await unverified(verifyPrivateDir(dir, opts(async () => report({ sddl: `${GOOD}(A;OICI;FA;;;BU)` }))));
    await unverified(verifyPrivateDir(dir, opts(async () => 'not json')));
    await unverified(verifyPrivateDir(dir, opts(async () => JSON.stringify({ user: USER }))));
    await unverified(verifyPrivateDir(dir, opts(async () => report({ user: 'not-a-sid' }))));
    await unverified(verifyPrivateDir(dir, opts(async () => { throw new Error('PowerShell blocked or timed out'); })));
  });

  it('ensure: verifies first; if wrong, applies the fixed script and verifies again by reading back', async () => {
    const calls: string[] = [];
    let applied = false;
    const runner: AclRunner = async (script, target) => {
      calls.push(`${script}:${target === dir}`);
      if (script === 'apply') { applied = true; return '{"applied":true}'; }
      return applied ? report() : report({ sddl: `D:AI(A;ID;FA;;;BU)` });
    };
    await ensurePrivateDir(dir, opts(runner));
    expect(fs.statSync(dir).isDirectory()).toBe(true);
    expect(calls).toEqual(['read:true', 'apply:true', 'read:true']);
  });

  it('ensure fails closed when applying fails or the read-back is still wrong (the apply result alone is not trusted)', async () => {
    await unverified(ensurePrivateDir(dir, opts(async (s) => { if (s === 'apply') throw new Error('access denied'); return report({ owner: OTHER }); })));
    await unverified(ensurePrivateDir(dir, opts(async (s) => (s === 'apply' ? '{"applied":true}' : report({ owner: OTHER })))));
    await unverified(ensurePrivateDir(dir, opts(async (s) => (s === 'apply' ? 'something else' : report({ sddl: 'D:AI' })))));
  });

  it('the scripts are fixed text using no cmdlets (nothing from the module path); the target comes only from an environment variable', () => {
    for (const s of [READ_ACL_SCRIPT, APPLY_ACL_SCRIPT]) {
      expect(s).toContain('$env:BT_ACL_TARGET');
      expect(s).toContain("$ErrorActionPreference = 'Stop'");
      expect(s).toContain('[System.IO.DirectoryInfo]::new($p)');
      // no Verb-Noun command (New-Object, ConvertTo-Json, Get-Acl, Set-Acl, Invoke-Expression, ...) and no aliases
      expect(s).not.toMatch(/\b[A-Z][a-z]+-[A-Z][A-Za-z]+\b/);
      expect(s).not.toMatch(/\b(iex|icm|gci|gi|ni|sal|ipmo|Import-Module)\b/i);
    }
    expect(APPLY_ACL_SCRIPT).toContain("throw 'reparse point'");
    expect(powershellPath()).toMatch(/[\\/]System32[\\/]WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/i);
    expect(path.win32.isAbsolute(powershellPath())).toBe(true);
  });

  it('the child environment pins PSModulePath to the Windows system modules and drops look-alike variables in any letter case', () => {
    const env = aclChildEnv('C:\\data\\backups\\.work', { Path: 'C:\\x', psmodulepath: 'C:\\Users\\me\\Documents\\Mods', PSMODULEPATH: 'D:\\evil', bt_acl_target: 'C:\\other', KEEP: '1' });
    const keys = Object.keys(env);
    expect(keys.filter((k) => k.toLowerCase() === 'psmodulepath')).toEqual(['PSModulePath']);
    expect(keys.filter((k) => k.toLowerCase() === 'bt_acl_target')).toEqual(['BT_ACL_TARGET']);
    expect(env.PSModulePath).toMatch(/[\\/]System32[\\/]WindowsPowerShell[\\/]v1\.0[\\/]Modules$/i);
    expect(env.BT_ACL_TARGET).toBe('C:\\data\\backups\\.work');
    expect(env.KEEP).toBe('1');
  });
});

describe.skipIf(isWin)('POSIX (Linux/macOS)', () => {
  it('creates the folder with mode 0700 owned by this user; a 0755 folder is tightened', async () => {
    await ensurePrivateDir(dir);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    fs.chmodSync(dir, 0o755);
    await expect(verifyPrivateDir(dir)).rejects.toMatchObject({ code: 'PERMISSIONS_UNVERIFIED' });
    await ensurePrivateDir(dir);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
  });

  it('refuses a folder owned by another user, a symlinked folder and a file', async () => {
    await ensurePrivateDir(dir);
    await expect(verifyPrivateDir(dir, { uid: 12345 })).rejects.toMatchObject({ code: 'PERMISSIONS_UNVERIFIED' });
    const target = path.join(path.dirname(dir), 'target');
    fs.mkdirSync(target, { mode: 0o700 });
    const link = path.join(path.dirname(dir), 'link');
    fs.symlinkSync(target, link);
    await expect(ensurePrivateDir(link)).rejects.toMatchObject({ code: 'PATH_REJECTED' });
    await expect(verifyPrivateDir(link)).rejects.toMatchObject({ code: 'PATH_REJECTED' });
    const file = path.join(path.dirname(dir), 'file');
    fs.writeFileSync(file, 'x');
    await expect(ensurePrivateDir(file)).rejects.toMatchObject({ code: 'PATH_REJECTED' });
  });
});

describe.skipIf(!isWin)('Windows (real access lists through PowerShell)', () => {
  it('a new folder gets exactly owner/SYSTEM/Administrators with inheritance blocked; verified by an independent read', async () => {
    await ensurePrivateDir(dir);
    const r = JSON.parse(await defaultAclRunner('read', dir));
    expect(isExpectedSddl(r.sddl, r.user)).toBe(true);
    expect([r.user, r.tokenOwner]).toContain(r.owner);
    await verifyPrivateDir(dir);
  }, 60_000);

  it('an existing folder with inherited (open) permissions is tightened', async () => {
    fs.mkdirSync(dir);
    await expect(verifyPrivateDir(dir)).rejects.toMatchObject({ code: 'PERMISSIONS_UNVERIFIED' });
    await ensurePrivateDir(dir);
    await verifyPrivateDir(dir);
  }, 60_000);

  it('a path with spaces, quotes, brackets and $ is handled literally', async () => {
    const odd = path.join(path.dirname(dir), "odd [x] $(calc) 'q' name");
    await ensurePrivateDir(odd);
    await verifyPrivateDir(odd);
  }, 60_000);

  it('a junction is refused before PowerShell is used', async () => {
    const target = path.join(path.dirname(dir), 'target');
    fs.mkdirSync(target);
    fs.symlinkSync(target, dir, 'junction');
    await expect(ensurePrivateDir(dir)).rejects.toMatchObject({ code: 'PATH_REJECTED' });
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------------------------
// W1 (C1): individual private files
// ---------------------------------------------------------------------------------------------------------------
const FILE_GOOD = `D:AI(A;ID;FA;;;${USER})(A;ID;FA;;;SY)(A;ID;FA;;;BA)`; // a file inside a private folder
const LEGACY = 'D:AI(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;0x1200a9;;;BU)'; // a file in an ordinary ProgramData folder
const fileReport = (o: Record<string, unknown> = {}) => report({ sddl: FILE_GOOD, ...o });
const SHA = 'c'.repeat(64);
const moveReport = (o: Record<string, unknown> = {}) => JSON.stringify({ shaBefore: SHA, shaAfter: SHA, user: USER, tokenOwner: USER, owner: USER, sddl: FILE_GOOD, ...o });

describe('W1 scripts and helpers with an injected runner (runs on every platform)', () => {
  const opts = (runner: AclRunner) => ({ platform: 'win32' as const, aclRunner: runner });
  const unverified = async (p: Promise<unknown>) => { await expect(p).rejects.toMatchObject({ code: 'PERMISSIONS_UNVERIFIED' }); };
  const rejected = async (p: Promise<unknown>) => { await expect(p).rejects.toMatchObject({ code: 'PATH_REJECTED' }); };
  const newFile = (name = 'f.sqlite', content = 'x') => { fs.mkdirSync(dir, { recursive: true }); const f = path.join(dir, name); fs.writeFileSync(f, content); return f; };

  it('the new scripts are fixed text: no cmdlets, no Add-Type, target/destination only from environment variables', () => {
    for (const s of [RESET_FILE_ACL_SCRIPT, MOVE_LEGACY_SCRIPT]) {
      expect(s).toContain('$env:BT_ACL_TARGET');
      expect(s).toContain("$ErrorActionPreference = 'Stop'");
      expect(s).toContain('[System.IO.FileInfo]::new($p)');
      expect(s).not.toMatch(/\b[A-Z][a-z]+-[A-Z][A-Za-z]+\b/);
      expect(s).not.toMatch(/\b(iex|icm|gci|gi|ni|sal|ipmo|Import-Module|Add-Type)\b/i);
      // refused before anything is changed: missing, reparse point, other owner, protected list, explicit or deny entry
      for (const t of ["throw 'missing'", "throw 'reparse point'", "throw 'owner'", "throw 'protected'", "throw 'explicit entry'", "throw 'deny entry'"]) expect(s).toContain(t);
      expect(s.indexOf("throw 'deny entry'")).toBeLessThan(s.indexOf('SetAccessControl'));
      // re-inherits only: never removes an explicit entry, never changes the owner
      expect(s).not.toMatch(/RemoveAccessRule|SetOwner|SetAccessRuleProtection\(\$true, \$true\)/);
    }
    expect(MOVE_LEGACY_SCRIPT).toContain('$env:BT_ACL_DEST');
    expect(RESET_FILE_ACL_SCRIPT).not.toContain('BT_ACL_DEST');
    // the move: write-blocking handle, then a move that never overwrites, hashes before and after through the same handle
    expect(MOVE_LEGACY_SCRIPT).toContain('[System.IO.FileShare]::Read -bor [System.IO.FileShare]::Delete');
    expect(MOVE_LEGACY_SCRIPT).toContain('[System.IO.File]::Move($p, $d)');
    expect(MOVE_LEGACY_SCRIPT).not.toMatch(/Move\(\$p, \$d, \$true\)|Replace\(\$p|Copy\(/);
    expect(MOVE_LEGACY_SCRIPT).toContain("throw 'destination exists'");
    const order = ["throw 'deny entry'", '[System.IO.FileStream]::new(', '$before = Hex', '[System.IO.File]::Move', 'SetAccessControl', '$after = Hex', '$fs.Dispose()'];
    const pos = order.map((t) => MOVE_LEGACY_SCRIPT.indexOf(t));
    expect(pos.every((p) => p >= 0)).toBe(true);
    expect([...pos].sort((a, b) => a - b)).toEqual(pos);
  });

  it('the child environment carries the destination only for the move and drops look-alikes in any letter case', () => {
    const base = { bt_acl_dest: 'C:\\evil', BT_ACL_DEST: 'D:\\evil', Bt_Acl_Target: 'x', KEEP: '1' };
    const withDest = aclChildEnv('C:\\a', base, 'C:\\b');
    expect(Object.keys(withDest).filter((k) => k.toLowerCase() === 'bt_acl_dest')).toEqual(['BT_ACL_DEST']);
    expect(withDest.BT_ACL_DEST).toBe('C:\\b');
    expect(withDest.BT_ACL_TARGET).toBe('C:\\a');
    const without = aclChildEnv('C:\\a', base);
    expect(Object.keys(without).some((k) => k.toLowerCase() === 'bt_acl_dest')).toBe(false);
    expect(without.KEEP).toBe('1');
  });

  it('the move timeout grows with the file size and is capped', () => {
    const MiB64 = 64 * 1024 * 1024;
    expect(moveTimeoutMs(0)).toBe(ACL_TIMEOUT_MS);
    expect(moveTimeoutMs(1)).toBe(ACL_TIMEOUT_MS + 1000);
    expect(moveTimeoutMs(MiB64)).toBe(ACL_TIMEOUT_MS + 1000);
    expect(moveTimeoutMs(MiB64 + 1)).toBe(ACL_TIMEOUT_MS + 2000);
    expect(moveTimeoutMs(4n * 1024n ** 3n)).toBe(ACL_TIMEOUT_MS + 64_000);
    expect(moveTimeoutMs(10n ** 15n)).toBe(MOVE_TIMEOUT_MAX_MS);
    expect(moveTimeoutMs(-5)).toBe(ACL_TIMEOUT_MS);
  });

  it('access-list shape check for eligibility: inherited allow entries only', () => {
    expect(isInheritedOnlyFileSddl(LEGACY)).toBe(true);
    expect(isInheritedOnlyFileSddl(FILE_GOOD)).toBe(true);
    for (const bad of [
      'D:PAI(A;ID;FA;;;SY)(A;ID;FA;;;BA)', // protected
      `D:AI(A;ID;FA;;;SY)(A;;FR;;;${OTHER})`, // an explicit entry
      'D:AI(A;ID;FA;;;SY)(D;ID;FA;;;BU)', // deny
      'D:AI(OA;ID;FA;1234;;SY)', 'D:AI(A;IDOI;FA;;;SY)', 'D:', 'D:AI', '', 'garbage', 'D:NO_ACCESS_CONTROL',
    ]) expect(isInheritedOnlyFileSddl(bad), bad).toBe(false);
  });

  it('readFileOwnerOk: true only for a plain single-link file owned by this account with an inherited-only list', async () => {
    const f = newFile();
    expect(await readFileOwnerOk(f, opts(async () => report({ sddl: LEGACY })))).toBe(true);
    expect(await readFileOwnerOk(f, opts(async () => report({ sddl: LEGACY, owner: 'S-1-5-32-544', tokenOwner: 'S-1-5-32-544' })))).toBe(true);
    for (const r of [
      report({ sddl: LEGACY, owner: OTHER }), report({ sddl: LEGACY, owner: 'S-1-5-18' }), report({ sddl: LEGACY, reparse: true }),
      report({ sddl: 'D:PAI(A;ID;FA;;;SY)' }), report({ sddl: `${LEGACY}(A;;FR;;;WD)` }), 'not json',
    ]) expect(await readFileOwnerOk(f, opts(async () => r)), r).toBe(false);
    expect(await readFileOwnerOk(f, opts(async () => { throw new Error('blocked'); }))).toBe(false);
    let calls = 0;
    fs.linkSync(f, path.join(dir, 'second'));
    expect(await readFileOwnerOk(f, opts(async () => { calls++; return report({ sddl: LEGACY }); }))).toBe(false);
    expect(calls).toBe(0); // the hard link is refused before PowerShell is used
    expect(await readFileOwnerOk(path.join(dir, 'missing'), opts(async () => report({ sddl: LEGACY })))).toBe(false);
  });

  it('resetPrivateFile: resets, then verifies independently; fails closed on a bad reset or read-back', async () => {
    const f = newFile();
    const calls: string[] = [];
    await resetPrivateFile(f, opts(async (s, t) => { calls.push(`${s}:${t === f}`); return s === 'resetFile' ? '{"reset":true}' : fileReport(); }));
    expect(calls).toEqual(['resetFile:true', 'readFile:true']);
    await unverified(resetPrivateFile(f, opts(async (s) => (s === 'resetFile' ? '{"reset":false}' : fileReport()))));
    await unverified(resetPrivateFile(f, opts(async (s) => { if (s === 'resetFile') throw new Error('refused: explicit entry'); return fileReport(); })));
    await unverified(resetPrivateFile(f, opts(async (s) => (s === 'resetFile' ? '{"reset":true}' : report({ sddl: LEGACY }))))); // still the old entries
    await unverified(resetPrivateFile(f, opts(async (s) => (s === 'resetFile' ? '{"reset":true}' : fileReport({ owner: OTHER })))));
    fs.linkSync(f, path.join(dir, 'second'));
    let n = 0;
    await rejected(resetPrivateFile(f, opts(async () => { n++; return '{"reset":true}'; })));
    expect(n).toBe(0);
  });

  it('createVerifiedPrivateFile: a new empty file, verified before it is returned; never replaces; refused names', async () => {
    fs.mkdirSync(dir);
    const r = await createVerifiedPrivateFile(dir, 'copy.partial', opts(async () => fileReport()));
    const st = fs.statSync(r.path, { bigint: true });
    expect(r).toEqual({ path: path.join(dir, 'copy.partial'), dev: String(st.dev), ino: String(st.ino) });
    expect(st.size).toBe(0n);
    fs.writeFileSync(path.join(dir, 'taken'), 'keep me');
    await rejected(createVerifiedPrivateFile(dir, 'taken', opts(async () => fileReport())));
    expect(fs.readFileSync(path.join(dir, 'taken'), 'utf8')).toBe('keep me');
    for (const bad of ['', '.', '..', 'a/b', 'a\\b', 'c:x', 'nul\0']) await rejected(createVerifiedPrivateFile(dir, bad, opts(async () => fileReport())));
  });

  it('createVerifiedPrivateFile: a file that fails the check is left in place (never deleted) and the error is thrown', async () => {
    fs.mkdirSync(dir);
    await unverified(createVerifiedPrivateFile(dir, 'open.partial', opts(async () => report({ sddl: LEGACY }))));
    expect(fs.existsSync(path.join(dir, 'open.partial'))).toBe(true);
    expect(fs.statSync(path.join(dir, 'open.partial')).size).toBe(0);
  });

  it('moveLegacyFileWindows: passes source, destination and a size-based timeout; accepts only an exact, consistent report', async () => {
    const f = newFile('pre-restore-x.sqlite', 'y'.repeat(1000));
    const dst = path.join(dir, 'moved.sqlite');
    let seen: unknown[] = [];
    expect(await moveLegacyFileWindows(f, dst, opts(async (...a) => { seen = a; return moveReport(); }))).toEqual({ sha256: SHA });
    expect(seen).toEqual(['moveLegacy', f, { dest: dst, timeoutMs: moveTimeoutMs(1000) }]);
    for (const bad of [
      moveReport({ shaAfter: 'd'.repeat(64) }), moveReport({ shaBefore: 'XYZ', shaAfter: 'XYZ' }), moveReport({ owner: OTHER }),
      moveReport({ sddl: LEGACY }), moveReport({ sddl: FILE_GOOD.replace('D:AI', 'D:PAI') }), moveReport({ user: 'nope' }),
      JSON.stringify({ ...JSON.parse(moveReport()), extra: 1 }), '[]', 'not json', '',
    ]) await unverified(moveLegacyFileWindows(f, dst, opts(async () => bad)));
    await unverified(moveLegacyFileWindows(f, dst, opts(async () => { throw new Error('sharing violation'); })));
  });

  it('moveLegacyFileWindows: refused before PowerShell for another platform, relative paths, links and missing files', async () => {
    const f = newFile();
    let n = 0;
    const r: AclRunner = async () => { n++; return moveReport(); };
    await unverified(moveLegacyFileWindows(f, path.join(dir, 'd'), { platform: 'linux', aclRunner: r }));
    await rejected(moveLegacyFileWindows('relative.sqlite', 'C:\\d', opts(r)));
    fs.linkSync(f, path.join(dir, 'second'));
    await rejected(moveLegacyFileWindows(f, path.join(dir, 'd'), opts(r)));
    await rejected(moveLegacyFileWindows(path.join(dir, 'missing'), path.join(dir, 'd'), opts(r)));
    expect(n).toBe(0);
  });
});

describe.skipIf(isWin)('W1 private files: POSIX (Linux/macOS)', () => {
  const uid = typeof process.getuid === 'function' ? process.getuid() : -1;

  it('createVerifiedPrivateFile: mode 0600, empty, owned by this user', async () => {
    await ensurePrivateDir(dir);
    const r = await createVerifiedPrivateFile(dir, 'copy.partial');
    const st = fs.statSync(r.path);
    expect(st.mode & 0o777).toBe(0o600);
    expect(st.size).toBe(0);
    expect(st.uid).toBe(uid);
  });

  it('resetPrivateFile: a 0644 file becomes 0600 and passes verification; other owner, symlink and hard link are refused unchanged', async () => {
    await ensurePrivateDir(dir);
    const f = path.join(dir, 'old.sqlite');
    fs.writeFileSync(f, 'data', { mode: 0o644 });
    fs.chmodSync(f, 0o644);
    await expect(verifyPrivateFile(f)).rejects.toMatchObject({ code: 'PERMISSIONS_UNVERIFIED' });
    await expect(resetPrivateFile(f, { uid: 12345 })).rejects.toMatchObject({ code: 'PERMISSIONS_UNVERIFIED' });
    expect(fs.statSync(f).mode & 0o777).toBe(0o644); // unchanged when the owner is not this user
    await resetPrivateFile(f);
    expect(fs.statSync(f).mode & 0o777).toBe(0o600);
    await verifyPrivateFile(f);
    const link = path.join(dir, 'link.sqlite');
    fs.symlinkSync(f, link);
    await expect(resetPrivateFile(link)).rejects.toMatchObject({ code: 'PATH_REJECTED' });
    const g = path.join(dir, 'g.sqlite');
    fs.writeFileSync(g, 'x', { mode: 0o644 });
    fs.chmodSync(g, 0o644);
    fs.linkSync(g, path.join(dir, 'g2.sqlite'));
    await expect(resetPrivateFile(g)).rejects.toMatchObject({ code: 'PATH_REJECTED' });
    expect(fs.statSync(g).mode & 0o777).toBe(0o644);
  });

  it('readFileOwnerOk: own plain file true; another owner, a hard link, a symlink and a folder false', async () => {
    await ensurePrivateDir(dir);
    const f = path.join(dir, 'a.sqlite');
    fs.writeFileSync(f, 'x');
    expect(await readFileOwnerOk(f)).toBe(true);
    expect(await readFileOwnerOk(f, { uid: 12345 })).toBe(false);
    fs.symlinkSync(f, path.join(dir, 's'));
    expect(await readFileOwnerOk(path.join(dir, 's'))).toBe(false);
    fs.linkSync(f, path.join(dir, 'h'));
    expect(await readFileOwnerOk(f)).toBe(false);
    fs.mkdirSync(path.join(dir, 'sub'));
    expect(await readFileOwnerOk(path.join(dir, 'sub'))).toBe(false);
  });
});

/**
 * Real Windows access lists (P2, P3). These run only on Windows (GitHub Windows runner, an administrator account):
 * icacls changes only files inside this test's own temporary folder.
 */
describe.skipIf(!isWin)('W1 private files: Windows (real access lists through PowerShell)', () => {
  const base = () => path.dirname(dir);
  const sha = (f: string) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
  const readSddl = async (f: string) => JSON.parse(await defaultAclRunner('readFile', f)).sddl as string;
  const icacls = (...args: string[]) => execFileSync('icacls', args, { windowsHide: true, stdio: 'pipe' });
  /** the inherited Users read entry every file in the "open" folder carries (an older copy in ProgramData has it too) */
  const USERS_READ_INHERITED = /\(A;ID;(0x1200a9|FR|FRFX);;;BU\)/;
  const setup = async () => {
    await ensurePrivateDir(dir);
    // An ordinary folder like the one older copies are in. The test account's own temporary folder already grants
    // exactly SYSTEM, Administrators and the account (the same three entries as a private folder), so a file there is
    // indistinguishable from a private one; the inheritable Users read entry (as in ProgramData) makes it distinguishable.
    const open = path.join(base(), 'open');
    fs.mkdirSync(open);
    icacls(open, '/grant', '*S-1-5-32-545:(OI)(CI)(RX)');
    return open;
  };
  /** precondition, asserted rather than assumed: the file is NOT private and carries the inherited Users entry */
  const assertOpenFile = async (f: string) => {
    expect(await readSddl(f)).toMatch(USERS_READ_INHERITED);
    await expect(verifyPrivateFile(f)).rejects.toMatchObject({ code: 'PERMISSIONS_UNVERIFIED' });
  };

  it('P2: a file moved into the private folder keeps its old list (fails verification); the reset re-inherits and passes', async () => {
    const open = await setup();
    const f = path.join(open, 'old.sqlite');
    fs.writeFileSync(f, 'old copy');
    await assertOpenFile(f);
    const before = await readSddl(f);
    const moved = path.join(dir, 'old.sqlite');
    fs.renameSync(f, moved); // same volume: the access list moves with the file
    const afterMove = await readSddl(moved);
    console.log(`P2 evidence: in open folder ${before} | after move ${afterMove}`);
    expect(afterMove).toBe(before); // the move kept the old list unchanged (nothing re-inherited)
    await expect(verifyPrivateFile(moved)).rejects.toMatchObject({ code: 'PERMISSIONS_UNVERIFIED' });
    expect(await readFileOwnerOk(moved)).toBe(true);
    await resetPrivateFile(moved);
    const afterReset = await readSddl(moved);
    console.log(`P2 evidence: after reset ${afterReset}`);
    expect(afterReset).not.toMatch(/;;;BU\)/); // the Users entry is gone: entries now come from the private folder
    await verifyPrivateFile(moved);
    expect(fs.readFileSync(moved, 'utf8')).toBe('old copy');
  }, 120_000);

  it('P2: protected, explicit-entry, deny-entry and SYSTEM-owned files are refused and left unchanged', async () => {
    await setup();
    const cases: [string, string[]][] = [
      // Guests (S-1-5-32-546): not in the test account's token, so the test can still read the file
      ['explicit.sqlite', ['/grant', '*S-1-5-32-546:(R)']],
      ['deny.sqlite', ['/deny', '*S-1-5-32-546:(R)']],
      ['protected.sqlite', ['/inheritance:d']],
      ['system-owned.sqlite', ['/setowner', '*S-1-5-18']],
    ];
    for (const [name, args] of cases) {
      const f = path.join(dir, name);
      fs.writeFileSync(f, name);
      icacls(f, ...args);
      const before = await readSddl(f);
      expect(await readFileOwnerOk(f), name).toBe(false);
      await expect(resetPrivateFile(f), name).rejects.toMatchObject({ code: 'PERMISSIONS_UNVERIFIED' });
      expect(await readSddl(f), name).toBe(before);
      expect(fs.readFileSync(f, 'utf8')).toBe(name);
    }
  }, 180_000);

  it('moveLegacy: moves without replacing, hashes match, the destination is private; an existing destination stops it', async () => {
    const open = await setup();
    const src = path.join(open, 'pre-restore-a.sqlite');
    fs.writeFileSync(src, crypto.randomBytes(3 * 1024 * 1024));
    await assertOpenFile(src); // the move must change the list, not find it already private
    const want = sha(src);
    const dst = path.join(dir, 'pre-restore-a.sqlite');
    expect(await moveLegacyFileWindows(src, dst)).toEqual({ sha256: want });
    expect(fs.existsSync(src)).toBe(false);
    expect(sha(dst)).toBe(want);
    await verifyPrivateFile(dst);
    const src2 = path.join(open, 'pre-restore-b.sqlite');
    fs.writeFileSync(src2, 'second');
    fs.writeFileSync(path.join(dir, 'pre-restore-b.sqlite'), 'already here');
    await expect(moveLegacyFileWindows(src2, path.join(dir, 'pre-restore-b.sqlite'))).rejects.toMatchObject({ code: 'PERMISSIONS_UNVERIFIED' });
    expect(fs.readFileSync(src2, 'utf8')).toBe('second');
    expect(fs.readFileSync(path.join(dir, 'pre-restore-b.sqlite'), 'utf8')).toBe('already here');
  }, 180_000);

  it('P3: a process that already has the file open for writing makes the move fail; nothing moves', async () => {
    const open = await setup();
    const src = path.join(open, 'pre-restore-w.sqlite');
    fs.writeFileSync(src, 'busy');
    const fd = fs.openSync(src, 'r+');
    try {
      await expect(moveLegacyFileWindows(src, path.join(dir, 'pre-restore-w.sqlite'))).rejects.toMatchObject({ code: 'PERMISSIONS_UNVERIFIED' });
    } finally { fs.closeSync(fd); }
    expect(fs.readFileSync(src, 'utf8')).toBe('busy');
    expect(fs.existsSync(path.join(dir, 'pre-restore-w.sqlite'))).toBe(false);
  }, 120_000);

  it('P3: after the move, while the script still holds its handle (second hash), no other process can open the file for writing', async () => {
    // The writer starts only once the destination exists, so it can never conflict with the script's own first open.
    // The guarantee that matters (no data written between the two hashes) is the report check shaBefore === shaAfter,
    // which moveLegacyFileWindows enforces; this test shows the handle is really write-blocking while it is held.
    const open = await setup();
    const src = path.join(open, 'pre-restore-big.sqlite');
    const chunk = crypto.randomBytes(8 * 1024 * 1024);
    const fdw = fs.openSync(src, 'w');
    for (let i = 0; i < 48; i++) fs.writeSync(fdw, chunk); // 384 MiB: the second hash keeps the handle open for a while
    fs.closeSync(fdw);
    const dst = path.join(dir, 'pre-restore-big.sqlite');
    let done = false;
    const moving = moveLegacyFileWindows(src, dst).finally(() => { done = true; });
    let blocked = 0;
    while (!done) {
      if (fs.existsSync(dst)) {
        try { fs.closeSync(fs.openSync(dst, 'r+')); } catch (e: any) { if (['EBUSY', 'EPERM', 'EACCES'].includes(e?.code)) blocked++; }
      }
      await new Promise((r) => setTimeout(r, 2));
    }
    const r = await moving; // resolves only when both hashes (through the held handle) are equal
    expect(r.sha256).toBe(sha(dst));
    expect(blocked).toBeGreaterThan(0); // the held handle refused writers (otherwise the window was not observed)
    fs.closeSync(fs.openSync(dst, 'r+')); // after the script: writable again by this account
    await verifyPrivateFile(dst);
  }, 600_000);
});
