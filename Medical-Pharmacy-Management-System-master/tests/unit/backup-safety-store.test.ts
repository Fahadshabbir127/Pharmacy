/**
 * W1 (C2): the private safety-copy folder helpers (server/backup/safetyStore.ts): name classification, the folder
 * preparation (ensureSafetyDir) and the read-only two-folder lookup (locateSafetyFile). Temporary folders only.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { backupLayout, type BackupLayout } from '../../server/backup/paths';
import { classifySafetyName, ensureSafetyDir, locateSafetyFile, MOVABLE_LEGACY_CLASSES, RELOCATION_JOURNAL_NAME } from '../../server/backup/safetyStore';
import type { AclRunner } from '../../server/backup/privateDir';
import { ownershipRecordName, restoreTmpName, displacedPartialName } from '../../server/backup/restoreOwnership';

const isWin = process.platform === 'win32';
const ID = '3f2b8c1e-9a4d-4c2b-8e1f-0a1b2c3d4e5f';
const NONCE = '0123456789abcdef0123456789abcdef';
const SAFETY = 'pre-restore-2026-11-16T10-00-00-000Z.sqlite';
const DISP = `recovery-displaced-${ID}-startup-002.sqlite`;
const PREMIG = 'pre-migration-v12-to-v13-2026-11-16T10-00-00-000Z.sqlite';
const USER = 'S-1-5-21-1111111111-2222222222-3333333333-1001';
const OTHER = 'S-1-5-21-1111111111-2222222222-3333333333-1002';
const GOOD = `D:PAI(A;OICI;FA;;;${USER})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`;
const report = (o: Record<string, unknown> = {}) => JSON.stringify({ user: USER, tokenOwner: USER, owner: USER, sddl: GOOD, reparse: false, ...o });

let root: string;
let layout: BackupLayout;
beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'bt-safety-')));
  layout = backupLayout(path.join(root, 'data'), path.join(root, 'data', 'pharmacy.sqlite'));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

/** names, kinds, sizes and inodes of everything under the data folder (to prove a call changed nothing) */
function snapshot(dir = layout.dataDir): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    let names: string[];
    try { names = fs.readdirSync(d); } catch { return; }
    for (const n of names.sort()) {
      const p = path.join(d, n);
      const st = fs.lstatSync(p, { bigint: true });
      out.push(`${path.relative(dir, p)}|${st.isDirectory() ? 'd' : st.isSymbolicLink() ? 'l' : 'f'}|${st.size}|${st.ino}|${st.nlink}|${st.mode}|${st.mtimeNs}`);
      if (st.isDirectory()) walk(p);
    }
  };
  walk(dir);
  return out;
}
const put = (dir: string, name: string, content = 'x') => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, name), content); return path.join(dir, name); };

describe('layout', () => {
  it('the safety folder is backups/safety next to encrypted/ and .work/', () => {
    expect(layout.safetyDir).toBe(path.join(root, 'data', 'backups', 'safety'));
  });
});

describe('classifySafetyName (pure, exact patterns only)', () => {
  it('classifies every known name', () => {
    const cases: [string, string][] = [
      [PREMIG, 'pre-migration'],
      ['pre-migration-v12-to-v13-2026-11-16T10-00-00-000Z-01.sqlite', 'pre-migration'],
      [`${PREMIG}.partial`, 'pre-migration-partial'],
      [`${PREMIG}.partial-journal`, 'sqlite-side'],
      [SAFETY, 'pre-restore'],
      [restoreTmpName(SAFETY, NONCE), 'restore-tmp'],
      [`${SAFETY}.tmp`, 'legacy-restore-tmp'],
      [`${restoreTmpName(SAFETY, NONCE)}-journal`, 'sqlite-side'],
      [DISP, 'displaced'],
      [`${DISP}-wal`, 'displaced'],
      [`${DISP}-shm`, 'displaced'],
      [displacedPartialName(DISP, NONCE), 'displaced-partial'],
      [displacedPartialName(`${DISP}-wal`, NONCE), 'displaced-partial'],
      [`${DISP}.partial`, 'legacy-displaced-partial'],
      [`${DISP}-wal.partial`, 'legacy-displaced-partial'],
      [ownershipRecordName(ID), 'ownership-record'],
      [ownershipRecordName(ID, 2), 'ownership-record'],
      [`${ownershipRecordName(ID)}.tmp`, 'ownership-record-tmp'],
      [`.relocating-${ID}.json`, 'relocation-journal'],
      [`.relocating-${ID}.json.tmp`, 'relocation-journal-tmp'],
    ];
    for (const [n, c] of cases) expect(classifySafetyName(n), n).toBe(c);
  });

  it('everything else is unknown: other letter case, extra parts, traversal, separators, other files', () => {
    for (const n of [
      '', 'pharmacy.sqlite', 'PRE-RESTORE-2026-11-16T10-00-00-000Z.sqlite', `${SAFETY}.bak`, `${SAFETY}.tmp.tmp`, `../${SAFETY}`, `x/${SAFETY}`,
      `${SAFETY}\\x`, 'pre-migration-v1-to-v2.sqlite', `${PREMIG}.partial.partial`, `${DISP}-journal`, `${SAFETY}-journal`, `${PREMIG}-wal`,
      `.relocating-${ID.toUpperCase()}.json`, '.relocating-x.json', '.restore-own-x.json', 'manual-20261115T123456Z-0123abcd.btbackup', 'backup.lock',
      `${restoreTmpName(SAFETY, NONCE).replace('.tmp', '.TMP')}`, 'a'.repeat(201),
    ]) expect(classifySafetyName(n), n).toBe('unknown');
    expect(RELOCATION_JOURNAL_NAME.test(`.relocating-${ID}.json`)).toBe(true);
  });

  it('only copies left by older versions (and their temporary names) can be moved; this version\'s names and records never', () => {
    expect([...MOVABLE_LEGACY_CLASSES].sort()).toEqual(['displaced', 'legacy-displaced-partial', 'legacy-restore-tmp', 'pre-migration', 'pre-migration-partial', 'pre-restore']);
  });
});

describe('ensureSafetyDir', () => {
  const opts = (runner: AclRunner) => ({ platform: 'win32' as const, aclRunner: runner });

  it('Windows logic (injected runner): creates backups/ and safety/, applies the access list and reads it back on the safety folder only', async () => {
    const calls: string[] = [];
    let applied = false;
    await ensureSafetyDir(layout, opts(async (s, t) => {
      calls.push(`${s}:${t === layout.safetyDir}`);
      if (s === 'apply') { applied = true; return '{"applied":true}'; }
      return applied ? report() : report({ sddl: 'D:AI(A;ID;FA;;;BU)' });
    }));
    expect(calls).toEqual(['read:true', 'apply:true', 'read:true']);
    expect(fs.statSync(layout.safetyDir).isDirectory()).toBe(true);
  });

  it('Windows logic: fails closed (PERMISSIONS_UNVERIFIED) when the folder cannot be made private; nothing is deleted', async () => {
    put(layout.safetyDir, 'pre-restore-keep.sqlite', 'keep');
    await expect(ensureSafetyDir(layout, opts(async (s) => (s === 'apply' ? '{"applied":true}' : report({ owner: OTHER }))))).rejects.toMatchObject({ code: 'PERMISSIONS_UNVERIFIED' });
    await expect(ensureSafetyDir(layout, opts(async () => { throw new Error('PowerShell blocked'); }))).rejects.toMatchObject({ code: 'PERMISSIONS_UNVERIFIED' });
    expect(fs.readFileSync(path.join(layout.safetyDir, 'pre-restore-keep.sqlite'), 'utf8')).toBe('keep');
  });

  it('a file or a link in place of the safety folder is refused (PATH_REJECTED) and left alone', async () => {
    put(layout.backupsDir, 'safety', 'not a folder');
    await expect(ensureSafetyDir(layout, opts(async () => report()))).rejects.toMatchObject({ code: 'PATH_REJECTED' });
    expect(fs.readFileSync(layout.safetyDir, 'utf8')).toBe('not a folder');
  });

  it.skipIf(isWin)('POSIX: creates the folder with mode 0700 (idempotent); a symlinked folder and another owner are refused', async () => {
    await ensureSafetyDir(layout);
    expect(fs.statSync(layout.safetyDir).mode & 0o777).toBe(0o700);
    fs.chmodSync(layout.safetyDir, 0o755);
    await ensureSafetyDir(layout);
    expect(fs.statSync(layout.safetyDir).mode & 0o777).toBe(0o700);
    await expect(ensureSafetyDir(layout, { uid: 12345 })).rejects.toMatchObject({ code: 'PERMISSIONS_UNVERIFIED' });
    fs.rmdirSync(layout.safetyDir);
    const elsewhere = path.join(root, 'elsewhere');
    fs.mkdirSync(elsewhere, { mode: 0o700 });
    fs.symlinkSync(elsewhere, layout.safetyDir);
    await expect(ensureSafetyDir(layout)).rejects.toMatchObject({ code: 'PATH_REJECTED' });
    expect(fs.lstatSync(layout.safetyDir).isSymbolicLink()).toBe(true);
  });
});

describe('locateSafetyFile (read-only, safety/ first, then backups/)', () => {
  it('none, found in safety/, found in the older location', async () => {
    expect(await locateSafetyFile(layout, SAFETY)).toEqual({ state: 'none' });
    fs.mkdirSync(layout.backupsDir, { recursive: true });
    expect(await locateSafetyFile(layout, SAFETY)).toEqual({ state: 'none' });
    const legacy = put(layout.backupsDir, SAFETY, 'older');
    const st = fs.statSync(legacy, { bigint: true });
    expect(await locateSafetyFile(layout, SAFETY)).toEqual({ state: 'found', where: 'legacy', path: legacy, dev: String(st.dev), ino: String(st.ino), size: 5n });
    fs.unlinkSync(legacy);
    const nw = put(layout.safetyDir, SAFETY, 'new copy');
    expect(await locateSafetyFile(layout, SAFETY)).toMatchObject({ state: 'found', where: 'safety', path: nw, size: 8n });
  });

  it('both names of one file (an interrupted move) -> same-file, reported at the safety path', async () => {
    const s = put(layout.safetyDir, DISP, 'displaced');
    fs.mkdirSync(layout.backupsDir, { recursive: true });
    fs.linkSync(s, path.join(layout.backupsDir, DISP));
    expect(await locateSafetyFile(layout, DISP)).toMatchObject({ state: 'same-file', path: s, legacyPath: path.join(layout.backupsDir, DISP) });
  });

  it('two different files, an extra hard link, a folder of that name -> ambiguous (nothing changed)', async () => {
    put(layout.safetyDir, SAFETY, 'a');
    put(layout.backupsDir, SAFETY, 'b');
    let before = snapshot();
    expect(await locateSafetyFile(layout, SAFETY)).toEqual({ state: 'ambiguous', reason: 'both' });
    expect(snapshot()).toEqual(before);

    const t = restoreTmpName(SAFETY, NONCE);
    const f = put(layout.safetyDir, t, '');
    fs.linkSync(f, path.join(root, 'elsewhere-link'));
    before = snapshot();
    expect(await locateSafetyFile(layout, t)).toEqual({ state: 'ambiguous', reason: 'links' });
    expect(snapshot()).toEqual(before);

    fs.mkdirSync(path.join(layout.backupsDir, `${SAFETY}.tmp`));
    expect(await locateSafetyFile(layout, `${SAFETY}.tmp`)).toEqual({ state: 'ambiguous', reason: 'not-plain' });
  });

  it.skipIf(isWin)('POSIX: a symlink at the name, or a symlinked safety folder -> ambiguous (nothing changed)', async () => {
    const target = put(path.join(root, 'outside'), 'target.sqlite', 'outside');
    fs.mkdirSync(layout.safetyDir, { recursive: true });
    fs.symlinkSync(target, path.join(layout.safetyDir, SAFETY));
    expect(await locateSafetyFile(layout, SAFETY)).toEqual({ state: 'ambiguous', reason: 'not-plain' });
    fs.unlinkSync(path.join(layout.safetyDir, SAFETY));
    fs.rmdirSync(layout.safetyDir);
    fs.symlinkSync(path.join(root, 'outside'), layout.safetyDir);
    const before = snapshot();
    expect(await locateSafetyFile(layout, SAFETY)).toEqual({ state: 'ambiguous', reason: 'folder' });
    expect(snapshot()).toEqual(before);
    expect(fs.readFileSync(target, 'utf8')).toBe('outside');
  });

  it('accepts only names of copies and restore temporary files (PATH_REJECTED otherwise)', async () => {
    for (const ok of [SAFETY, `${SAFETY}.tmp`, restoreTmpName(SAFETY, NONCE), DISP, `${DISP}-wal`, `${DISP}.partial`, displacedPartialName(DISP, NONCE)]) {
      await expect(locateSafetyFile(layout, ok), ok).resolves.toEqual({ state: 'none' });
    }
    for (const bad of [PREMIG, `${PREMIG}.partial`, ownershipRecordName(ID), `.relocating-${ID}.json`, '../pharmacy.sqlite', 'pharmacy.sqlite', '', `x/${SAFETY}`]) {
      await expect(locateSafetyFile(layout, bad), bad).rejects.toMatchObject({ code: 'PATH_REJECTED' });
    }
  });

  it('a lookup never creates either folder', async () => {
    await locateSafetyFile(layout, SAFETY);
    expect(fs.existsSync(layout.backupsDir)).toBe(false);
    expect(fs.existsSync(layout.safetyDir)).toBe(false);
  });
});
