/**
 * Phase 1 ownership: the start-up gate (electron/ownership.ts) and the identity report (electron/identity.ts).
 * The gate reads only: every case also checks that nothing in the data folder was created or changed.
 */
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluateGate, parseOwnerRecord, parseJournal, resolveDataRoot, claimFirstOwner, OWNER_FILE, JOURNAL_FILE, GateFs } from '../../electron/ownership';
import { parseIdentityReport, currentIdentity, IdentityError, isOwnerIdentity, IDENTITY_SCRIPT, OWNER_SID } from '../../electron/identity';

const SID_A = 'S-1-5-21-1111111111-2222222222-3333333333-1001';
const SID_B = 'S-1-5-21-1111111111-2222222222-3333333333-1002';
// the gate compares identity strings; a fixed POSIX-style identity keeps these cases the same on every platform
// (on Windows os.userInfo().uid is -1, which is not a valid identity)
const ME = 'uid:1000';
const roots: string[] = [];
const tmp = () => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'bpx-gate-'))); roots.push(d); return d; };
afterEach(() => { for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true }); });

const record = (owner: string, extra: Record<string, unknown> = {}) => JSON.stringify({ v: 1, owner, registeredAt: '2026-12-26T10:00:00.000Z', registeredBy: owner, operation: 'op-1', ...extra });
const journal = (state: string) => JSON.stringify({ v: 1, id: 'op-1', op: 'register', state, updatedAt: '2026-12-26T10:00:00Z' });

/** every file and folder under `dir` with its size and modification time (to prove the gate wrote nothing) */
function tree(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      const st = fs.lstatSync(p);
      out.push(`${path.relative(dir, p)}|${e.isDirectory() ? 'd' : st.size}|${st.mtimeMs}`);
      if (e.isDirectory() && !e.isSymbolicLink()) walk(p);
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out.sort();
}
function gate(root: string, user = ME) {
  const before = tree(root);
  const r = evaluateGate({ root, user });
  expect(tree(root), 'the gate must not write anything').toEqual(before);
  return r.state;
}

describe('ownership gate', () => {
  it('OK only for the registered owner', () => {
    const root = tmp();
    fs.writeFileSync(path.join(root, OWNER_FILE), record(ME));
    expect(gate(root)).toBe('OK');
    expect(gate(root, 'uid:4242')).toBe('WRONG_ACCOUNT');
  });

  it('NOT_REGISTERED when there is no data folder or an empty one', () => {
    const root = tmp();
    expect(gate(path.join(root, 'missing'))).toBe('NOT_REGISTERED');
    expect(fs.existsSync(path.join(root, 'missing'))).toBe(false);
    expect(gate(root)).toBe('NOT_REGISTERED');
  });

  it('MIGRATION_REQUIRED when pharmacy data exists without an owner record (any marker)', () => {
    for (const marker of ['config.json', 'data/pharmacy.sqlite', 'certs/cert.pem', 'backup-password.enc', 'config/config.json']) {
      const root = tmp();
      fs.mkdirSync(path.dirname(path.join(root, marker)), { recursive: true });
      fs.writeFileSync(path.join(root, marker), 'x');
      expect(gate(root), marker).toBe('MIGRATION_REQUIRED');
    }
  });

  it('RECORD_INVALID for a damaged or malformed owner record', () => {
    for (const text of ['{', '[]', '{"v":2}', record('bob'), record(ME, { registeredAt: 'yesterday' }), record(ME, { operation: '../x' }), 'x'.repeat(5000)]) {
      const root = tmp();
      fs.writeFileSync(path.join(root, OWNER_FILE), text);
      expect(gate(root), text.slice(0, 30)).toBe('RECORD_INVALID');
    }
  });

  it('an unfinished administrator operation blocks; a finished one does not', () => {
    for (const [state, expected] of [['ACL_APPLIED', 'ADMIN_OPERATION_INCOMPLETE'], ['START', 'ADMIN_OPERATION_INCOMPLETE'], ['COMMITTED', 'OK'], ['ROLLED_BACK', 'OK']] as const) {
      const root = tmp();
      fs.writeFileSync(path.join(root, OWNER_FILE), record(ME));
      fs.writeFileSync(path.join(root, JOURNAL_FILE), journal(state));
      expect(gate(root), state).toBe(expected);
    }
    const root = tmp();
    fs.writeFileSync(path.join(root, JOURNAL_FILE), '{"v":1,"op":"steal"}');
    expect(gate(root)).toBe('RECORD_INVALID');
  });

  it('PATH_UNSAFE for a linked data root, fixed folder, owner record or journal', () => {
    const real = tmp();
    fs.writeFileSync(path.join(real, OWNER_FILE), record(ME));
    const base = tmp();
    fs.symlinkSync(real, path.join(base, 'root'), 'dir');
    expect(gate(path.join(base, 'root'))).toBe('PATH_UNSAFE');

    for (const d of ['data', 'certs', 'logs', 'backups', 'config']) {
      const root = tmp();
      fs.writeFileSync(path.join(root, OWNER_FILE), record(ME));
      fs.symlinkSync(tmp(), path.join(root, d), 'dir');
      expect(gate(root), d).toBe('PATH_UNSAFE');
    }
    const root = tmp();
    const elsewhere = path.join(tmp(), 'owner.json');
    fs.writeFileSync(elsewhere, record(ME));
    fs.symlinkSync(elsewhere, path.join(root, OWNER_FILE));
    expect(gate(root)).toBe('PATH_UNSAFE');
    const root2 = tmp();
    fs.writeFileSync(path.join(root2, OWNER_FILE), record(ME));
    fs.mkdirSync(path.join(root2, JOURNAL_FILE));
    expect(gate(root2)).toBe('PATH_UNSAFE');
  });

  it('a fixed folder that is a file is unsafe; a missing one is fine', () => {
    const root = tmp();
    fs.writeFileSync(path.join(root, OWNER_FILE), record(ME));
    expect(gate(root)).toBe('OK');
    fs.writeFileSync(path.join(root, 'data'), 'not a folder');
    expect(gate(root)).toBe('PATH_UNSAFE');
  });

  it('an invalid current identity is IDENTITY_UNVERIFIED', () => {
    const root = tmp();
    expect(evaluateGate({ root, user: 'Administrator' }).state).toBe('IDENTITY_UNVERIFIED');
  });

  it('Windows: SIDs compare case-insensitively; a real-path mismatch is unsafe', () => {
    const files: Record<string, string> = { 'C:\\PD\\BT\\owner.json': record(SID_A) };
    const dir = { isSymbolicLink: () => false, isDirectory: () => true, isFile: () => false } as fs.Stats;
    const file = { isSymbolicLink: () => false, isDirectory: () => false, isFile: () => true } as fs.Stats;
    const make = (realOf: (p: string) => string): GateFs => ({
      lstat: (p) => (p === 'C:\\PD\\BT' ? dir : files[p] ? file : null),
      realpath: realOf,
      readSmallFile: (p) => files[p] ?? null,
    });
    const g = (user: string, realOf: (p: string) => string = (p) => p.toUpperCase()) => evaluateGate({ root: 'C:\\PD\\BT', user, platform: 'win32', fs: make(realOf) }).state;
    expect(g(SID_A.toLowerCase().replace('s-', 'S-'))).toBe('OK');
    expect(g(SID_B)).toBe('WRONG_ACCOUNT');
    expect(g(SID_A, () => 'D:\\Elsewhere')).toBe('PATH_UNSAFE');
  });
});

describe('owner record and journal formats', () => {
  it('parse only exact, valid records', () => {
    expect(parseOwnerRecord(record(SID_A))?.owner).toBe(SID_A);
    expect(parseOwnerRecord(record('S-1-5-18'))).toBeNull(); // SYSTEM is never an owner
    expect(parseOwnerRecord(record('S-1-5-32-544'))).toBeNull(); // nor a group
    expect(parseJournal(journal('COMMITTED'))?.state).toBe('COMMITTED');
    expect(parseJournal(JSON.stringify({ v: 1, id: 'x', op: 'register', state: 'lower', updatedAt: '2026-12-26T10:00:00Z' }))).toBeNull();
  });
  it('owner identities: account SIDs and POSIX test ids only', () => {
    for (const ok of [SID_A, 'S-1-12-1-1-2-3-4', 'uid:0', 'uid:1000']) expect(isOwnerIdentity(ok), ok).toBe(true);
    for (const bad of ['S-1-5-18', 'S-1-5-32-544', 'S-1-1-0', 'S-1-5-21-1-2-3', 'DOMAIN\\user', 'uid:-1', '', 42]) expect(isOwnerIdentity(bad), String(bad)).toBe(false);
  });
});

describe('data root location', () => {
  const base = { platform: 'win32' as NodeJS.Platform, programData: 'C:\\ProgramData', envProgramData: 'C:\\ProgramData', testRoot: undefined, userData: '/u' };
  it('Windows: the known folder, only when the environment agrees', () => {
    expect(resolveDataRoot(base)).toEqual({ ok: true, root: 'C:\\ProgramData\\BrainTechPharmacyAI' });
    expect(resolveDataRoot({ ...base, envProgramData: 'c:\\programdata\\' })).toEqual({ ok: true, root: 'C:\\ProgramData\\BrainTechPharmacyAI' });
    expect(resolveDataRoot({ ...base, envProgramData: 'C:\\Users\\other\\AppData' })).toEqual({ ok: false, state: 'PATH_UNTRUSTED' });
    expect(resolveDataRoot({ ...base, envProgramData: undefined })).toEqual({ ok: false, state: 'PATH_UNTRUSTED' });
    expect(resolveDataRoot({ ...base, programData: null })).toEqual({ ok: false, state: 'PATH_UNTRUSTED' });
  });
  it('a test root wins (test builds only pass it); other platforms use the per-user folder', () => {
    expect(resolveDataRoot({ ...base, testRoot: '/tmp/x' }).ok).toBe(true);
    expect(resolveDataRoot({ ...base, platform: 'linux' })).toEqual({ ok: true, root: path.join('/u', 'BrainTechPharmacyAI') });
  });
});

describe('identity report', () => {
  const ok = { user: SID_A, tokenOwner: 'S-1-5-32-544', elevated: false, programData: 'C:\\ProgramData' };
  it('accepts exactly the expected report', () => {
    expect(parseIdentityReport(JSON.stringify(ok))).toEqual({ platform: 'win32', ...ok });
  });
  it('refuses anything else (fail closed)', () => {
    for (const bad of ['', 'not json', JSON.stringify({ ...ok, user: 'S-1-5-18' }), JSON.stringify({ ...ok, elevated: 'no' }),
      JSON.stringify({ ...ok, programData: 'relative' }), JSON.stringify({ ...ok, tokenOwner: 'x' })]) {
      expect(() => parseIdentityReport(bad), bad.slice(0, 40)).toThrow(IdentityError);
    }
  });
  it('Windows uses the fixed script runner; a runner failure is IDENTITY_UNVERIFIED', async () => {
    await expect(currentIdentity({ platform: 'win32', runner: async () => JSON.stringify(ok) })).resolves.toMatchObject({ user: SID_A });
    await expect(currentIdentity({ platform: 'win32', runner: async () => { throw new Error('blocked'); } })).rejects.toThrow(IdentityError);
  });
  it.skipIf(process.platform === 'win32')('POSIX (tests): the numeric user id', async () => {
    await expect(currentIdentity({ platform: 'linux' })).resolves.toMatchObject({ platform: 'posix', user: `uid:${os.userInfo().uid}`, elevated: false });
  });
  it.runIf(process.platform === 'win32')('Windows: the real fixed script reports this account and the ProgramData known folder', async () => {
    const id = await currentIdentity();
    expect(id.platform).toBe('win32');
    expect(id.user).toMatch(OWNER_SID);
    expect(typeof id.elevated).toBe('boolean');
    expect(path.win32.resolve(id.programData!).toLowerCase()).toBe(path.win32.resolve(process.env.PROGRAMDATA!).toLowerCase());
  }, 30_000);
  it('the script uses no cmdlets and no parameters', () => {
    expect(IDENTITY_SCRIPT).not.toMatch(/\b(New-Object|ConvertTo-Json|Get-[A-Z]\w+|Invoke-\w+)\b/);
    expect(IDENTITY_SCRIPT).not.toMatch(/\$args|\$env:/);
  });
});

describe('V1 first-launch owner registration (claimFirstOwner)', () => {
  const now = () => new Date('2026-12-27T08:00:00.000Z');
  it('fresh install (no data folder): creates it and records this account; the gate is then OK', () => {
    const root = path.join(tmp(), 'BrainTechPharmacyAI');
    expect(claimFirstOwner({ root, user: ME, now })).toEqual({ state: 'OK', claimed: true });
    expect(parseOwnerRecord(fs.readFileSync(path.join(root, OWNER_FILE), 'utf8'))).toEqual({ v: 1, owner: ME, registeredAt: '2026-12-27T08:00:00.000Z', registeredBy: ME, operation: 'first-launch-v1' });
    expect(fs.readdirSync(root)).toEqual([OWNER_FILE]); // no temporary file left
    expect(evaluateGate({ root, user: ME }).state).toBe('OK');
  });
  it('existing data without an owner record: records this account and changes nothing else', () => {
    const root = tmp();
    fs.mkdirSync(path.join(root, 'data'));
    fs.writeFileSync(path.join(root, 'data', 'pharmacy.sqlite'), 'db');
    fs.writeFileSync(path.join(root, 'config.json'), '{}');
    const before = tree(root);
    expect(claimFirstOwner({ root, user: ME, now })).toEqual({ state: 'OK', claimed: true });
    expect(tree(root).filter((l) => !l.startsWith(OWNER_FILE + '|'))).toEqual(before);
  });
  it('an existing owner is never replaced: another account gets WRONG_ACCOUNT and the record is unchanged', () => {
    const root = tmp();
    expect(claimFirstOwner({ root, user: ME, now }).claimed).toBe(true);
    const rec = fs.readFileSync(path.join(root, OWNER_FILE), 'utf8');
    expect(claimFirstOwner({ root, user: 'uid:4242', now })).toEqual({ state: 'WRONG_ACCOUNT', claimed: false });
    expect(claimFirstOwner({ root, user: ME, now })).toEqual({ state: 'OK', claimed: false });
    expect(fs.readFileSync(path.join(root, OWNER_FILE), 'utf8')).toBe(rec);
  });
  it('blocked states are never "fixed" by a claim (damaged record, unfinished admin operation, links, bad identity)', () => {
    const bad = tmp();
    fs.writeFileSync(path.join(bad, OWNER_FILE), '{ damaged');
    expect(claimFirstOwner({ root: bad, user: ME })).toEqual({ state: 'RECORD_INVALID', claimed: false });
    expect(fs.readFileSync(path.join(bad, OWNER_FILE), 'utf8')).toBe('{ damaged');
    const busy = tmp();
    fs.writeFileSync(path.join(busy, JOURNAL_FILE), journal('ACL_APPLIED'));
    expect(claimFirstOwner({ root: busy, user: ME })).toEqual({ state: 'ADMIN_OPERATION_INCOMPLETE', claimed: false });
    expect(fs.existsSync(path.join(busy, OWNER_FILE))).toBe(false);
    const base = tmp();
    fs.symlinkSync(tmp(), path.join(base, 'root'), 'dir');
    expect(claimFirstOwner({ root: path.join(base, 'root'), user: ME })).toEqual({ state: 'PATH_UNSAFE', claimed: false });
    expect(claimFirstOwner({ root: path.join(tmp(), 'x'), user: 'Administrator' })).toEqual({ state: 'IDENTITY_UNVERIFIED', claimed: false });
  });
  it('an interrupted earlier attempt (only a temporary file left) is cleaned up and the claim completes', () => {
    const root = tmp();
    fs.writeFileSync(path.join(root, 'owner.json.tmp-0123456789abcdef'), '{"v":1,"owner":"uid:4242"');
    expect(claimFirstOwner({ root, user: ME, now })).toEqual({ state: 'OK', claimed: true });
    expect(fs.readdirSync(root)).toEqual([OWNER_FILE]);
  });
  it('two starts at the same moment: exactly one owner, the other start sees the result', () => {
    const root = tmp();
    // the other start wins between our check and our write: our link fails with EEXIST and the record is not replaced
    const realLink = fs.linkSync;
    let raced = false;
    (fs as any).linkSync = (a: fs.PathLike, b: fs.PathLike) => {
      if (!raced) { raced = true; fs.writeFileSync(b, record('uid:4242')); }
      return realLink(a, b);
    };
    try { expect(claimFirstOwner({ root, user: ME, now })).toEqual({ state: 'WRONG_ACCOUNT', claimed: false }); } finally { (fs as any).linkSync = realLink; }
    expect(parseOwnerRecord(fs.readFileSync(path.join(root, OWNER_FILE), 'utf8'))?.owner).toBe('uid:4242');
    expect(fs.readdirSync(root)).toEqual([OWNER_FILE]);
  });
});
