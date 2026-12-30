/**
 * Phase 9A.4 (A+C, C2/C4): restore marker format, strict validation, no-replace publication, crash between link and
 * unlink, sequence numbers, ascending deletion, and the backup sweep never touching restore files.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  writeMarker, readValidMarkers, parseMarker, listRestoreFiles, deleteMarkers, resolveTmpNames, publishNoReplaceSync,
  writeExclusiveSync, plainFile, checksumOf, markerNameFor, incomingNameFor, MARKER_NAME, PENDING_NAME, DISPLACED_NAME,
  REAL_IO, isRestoreFailure, copyIntoPreparedSync, type MarkerState,
} from '../../server/backup/restoreMarker';
import crypto from 'node:crypto';
import { BackupLock, sweepWorkDir } from '../../server/backup/lock';
import { backupLayout } from '../../server/backup/paths';
import { ensurePrivateDir } from '../../server/backup/privateDir';

const isWin = process.platform === 'win32';
const ID = '3f2b8c1e-9a4d-4c2b-8e1f-0a1b2c3d4e5f';
const OTHER = '11111111-2222-4333-8444-555555555555';
let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-marker-')); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const facts = { size: 4096, sha256: 'a'.repeat(64) };
const state = (over: Partial<MarkerState> = {}): MarkerState => ({
  restoreId: ID, phase: 'SAFETY_READY', dbName: 'pharmacy.sqlite', incomingName: incomingNameFor('pharmacy.sqlite', ID), safetyName: 'pre-restore-2026-11-16T10-00-00-000Z.sqlite',
  originalAppId: 0, live: facts, incoming: { size: 8192, sha256: 'b'.repeat(64) }, issuedSequences: [{ tenant_id: 1, next_value: 1005 }], actorUserId: 1, source: null, preserved: null, ...over,
});

describe('names', () => {
  it('only exact lower-case uuid v4 names match', () => {
    expect(MARKER_NAME.test(markerNameFor(ID, 1))).toBe(true);
    expect(MARKER_NAME.test(markerNameFor(ID, 1).toUpperCase())).toBe(false);
    expect(MARKER_NAME.test(`restore-${ID}-1.marker.json`)).toBe(false);
    expect(MARKER_NAME.test('restore-3f2b8c1e-9a4d-1c2b-8e1f-0a1b2c3d4e5f-0001.marker.json')).toBe(false); // uuid v1
    expect(PENDING_NAME.test(`restore-${ID}.audit-pending.json`)).toBe(true);
    expect(DISPLACED_NAME.test(`recovery-displaced-${ID}-a7-001.sqlite-wal.partial`)).toBe(true);
    expect(DISPLACED_NAME.test(`recovery-displaced-${ID}-x-001.sqlite`)).toBe(false);
  });
});

describe('write, read back, validate', () => {
  it('markers are published without replacing; sequence increases and counts invalid and .tmp names too', () => {
    const m1 = writeMarker(dir, state({ phase: 'PREPARED', live: null, incoming: null, issuedSequences: null }));
    expect(m1.seq).toBe(1);
    const m2 = writeMarker(dir, state());
    expect(m2.seq).toBe(2);
    fs.writeFileSync(path.join(dir, `${markerNameFor(ID, 5)}.tmp`), 'partial'); // leftover temporary name
    fs.writeFileSync(path.join(dir, markerNameFor(ID, 7)), 'damaged');          // invalid marker
    expect(writeMarker(dir, state({ phase: 'REPLACED' })).seq).toBe(8);
    expect(readValidMarkers(dir, ID).map((m) => [m.seq, m.phase])).toEqual([[1, 'PREPARED'], [2, 'SAFETY_READY'], [8, 'REPLACED']]);
    if (!isWin) expect(fs.statSync(path.join(dir, markerNameFor(ID, 1))).mode & 0o777).toBe(0o600);
    // content: no absolute paths
    expect(fs.readFileSync(path.join(dir, markerNameFor(ID, 2)), 'utf8')).not.toContain(dir);
  });

  it('strict validation: checksum, unknown keys, id/sequence mismatch with the name, phase completeness, foreign preserved names', () => {
    const m = writeMarker(dir, state());
    const text = fs.readFileSync(path.join(dir, markerNameFor(ID, m.seq)), 'utf8');
    expect(parseMarker(text, ID, 1)).not.toBeNull();
    const o = JSON.parse(text);
    const resign = (x: any) => { const { checksum: _c, ...rest } = x; return JSON.stringify({ ...rest, checksum: checksumOf(rest) }); };
    expect(parseMarker(text, OTHER, 1)).toBeNull();                                  // name id differs from content id
    expect(parseMarker(text, ID, 2)).toBeNull();                                     // name sequence differs
    expect(parseMarker(JSON.stringify({ ...o, phase: 'FINALIZED' }), ID, 1)).toBeNull(); // checksum broken
    expect(parseMarker(resign({ ...o, extra: 1 }), ID, 1)).toBeNull();
    expect(parseMarker(resign({ ...o, phase: 'NOPE' }), ID, 1)).toBeNull();
    expect(parseMarker(resign({ ...o, live: null }), ID, 1)).toBeNull();             // SAFETY_READY needs live facts
    expect(parseMarker(resign({ ...o, phase: 'PRESERVED', source: 'startup', preserved: [{ role: 'main', name: `recovery-displaced-${OTHER}-startup-001.sqlite`, size: 1, sha256: 'c'.repeat(64) }] }), ID, 1)).toBeNull();
    expect(parseMarker(resign({ ...o, incomingName: '../x' }), ID, 1)).toBeNull();
    expect(parseMarker(resign({ ...o, originalAppId: 2 ** 31 }), ID, 1)).toBeNull();
    expect(parseMarker('{not json', ID, 1)).toBeNull();
    expect(parseMarker(resign({ ...o, phase: 'PRESERVED', source: 'startup', preserved: [{ role: 'main', name: `recovery-displaced-${ID}-startup-001.sqlite`, size: 1, sha256: 'c'.repeat(64) }] }), ID, 1)).not.toBeNull();
  });

  it('publication never replaces an existing name (EEXIST -> RESTORE_PUBLISH_CONFLICT), the existing file is unchanged', () => {
    const final = path.join(dir, 'f.json');
    fs.writeFileSync(final, 'original');
    writeExclusiveSync(`${final}.tmp`, Buffer.from('new'));
    try { publishNoReplaceSync(`${final}.tmp`, final); expect.unreachable(); } catch (e) { expect(isRestoreFailure(e, 'RESTORE_PUBLISH_CONFLICT')).toBe(true); }
    expect(fs.readFileSync(final, 'utf8')).toBe('original');
    expect(() => writeExclusiveSync(final, Buffer.from('x'))).toThrow(/EEXIST/);
  });

  it('crash after link, before unlink: the temporary name is removed, the published marker stays valid', () => {
    const m = writeMarker(dir, state());
    const final = path.join(dir, markerNameFor(ID, m.seq));
    fs.linkSync(final, `${final}.tmp`); // the state a crash between link() and unlink() leaves
    expect(() => plainFile(final)).toThrow(); // two names: refused until resolved
    resolveTmpNames(dir, fs.readdirSync(dir));
    expect(fs.existsSync(`${final}.tmp`)).toBe(false);
    expect(fs.statSync(final).nlink).toBe(1);
    expect(readValidMarkers(dir, ID)).toHaveLength(1);
  });

  it('a temporary name without a published file is removed; one whose final name is a different file is refused', () => {
    fs.writeFileSync(path.join(dir, `${markerNameFor(ID, 3)}.tmp`), 'half');
    resolveTmpNames(dir, fs.readdirSync(dir));
    expect(fs.readdirSync(dir)).toEqual([]);
    fs.writeFileSync(path.join(dir, markerNameFor(ID, 4)), 'a');
    fs.writeFileSync(path.join(dir, `${markerNameFor(ID, 4)}.tmp`), 'b');
    expect(() => resolveTmpNames(dir, fs.readdirSync(dir))).toThrow();
    expect(fs.readdirSync(dir).sort()).toEqual([markerNameFor(ID, 4), `${markerNameFor(ID, 4)}.tmp`]);
  });

  it.skipIf(isWin)('symlinks and hard-linked files are refused as markers', () => {
    const m = writeMarker(dir, state());
    const final = path.join(dir, markerNameFor(ID, m.seq));
    fs.symlinkSync(final, path.join(dir, markerNameFor(ID, 9)));
    expect(() => plainFile(path.join(dir, markerNameFor(ID, 9)))).toThrow();
    fs.linkSync(final, path.join(dir, 'other-name'));
    expect(readValidMarkers(dir, ID)).toEqual([]); // the original now has two names
  });

  it('deletion is ascending by sequence (the newest, e.g. ROLLED_BACK, last) and leaves other restores alone', () => {
    writeMarker(dir, state({ phase: 'PREPARED', live: null, incoming: null, issuedSequences: null }));
    writeMarker(dir, state());
    writeMarker(dir, state({ phase: 'RECOVERING', source: 'startup' }));
    writeMarker(dir, state({ restoreId: OTHER, incomingName: incomingNameFor('pharmacy.sqlite', OTHER) }));
    const order: string[] = [];
    deleteMarkers(dir, ID, { ...REAL_IO, unlinkSync: (p: fs.PathLike) => { order.push(path.basename(String(p))); fs.unlinkSync(p); } });
    expect(order).toEqual([markerNameFor(ID, 1), markerNameFor(ID, 2), markerNameFor(ID, 3)]);
    expect(listRestoreFiles(dir).markers.map((m) => m.id)).toEqual([OTHER]);
  });

  it.skipIf(isWin)('the backup sweep of .work never removes restore markers or pending records', async () => {
    const data = path.join(dir, 'data');
    fs.mkdirSync(data);
    const layout = backupLayout(data, path.join(data, 'pharmacy.sqlite'));
    fs.mkdirSync(layout.backupsDir, { recursive: true });
    await ensurePrivateDir(layout.workDir);
    writeMarker(layout.workDir, state());
    fs.writeFileSync(path.join(layout.workDir, `restore-${ID}.audit-pending.json`), '{}');
    const lock = await BackupLock.acquire(layout);
    try { await sweepWorkDir(lock); } finally { lock.release(); }
    expect(fs.readdirSync(layout.workDir).filter((n) => n.startsWith('restore-')).sort()).toEqual([`restore-${ID}-0001.marker.json`, `restore-${ID}.audit-pending.json`]);
  });
});

describe('W1: copyIntoPreparedSync (write only into the file that was created and verified beforehand)', () => {
  const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');
  const prepare = (name: string) => {
    const file = path.join(dir, name);
    fs.closeSync(fs.openSync(file, 'wx', 0o600));
    const st = fs.statSync(file, { bigint: true });
    return { file, id: { dev: String(st.dev), ino: String(st.ino) } };
  };
  const source = (bytes: number) => {
    const src = path.join(dir, 'source.sqlite');
    const data = crypto.randomBytes(bytes);
    fs.writeFileSync(src, data);
    return { src, data };
  };

  it('copies into the prepared empty file (several chunks) and returns the size and SHA-256 of the bytes written', () => {
    const { src, data } = source(2 * 1024 * 1024 + 123);
    const { file, id } = prepare('copy.tmp');
    let chunks = 0;
    const r = copyIntoPreparedSync(src, file, id, REAL_IO, () => { chunks++; });
    expect(r).toEqual({ size: data.length, sha256: sha(data) });
    expect(fs.readFileSync(file).equals(data)).toBe(true);
    expect(chunks).toBe(3);
  });

  it('refuses a prepared file that is no longer empty; nothing is written', () => {
    const { src } = source(4096);
    const { file, id } = prepare('copy.tmp');
    fs.writeFileSync(file, 'someone wrote here');
    expect(() => copyIntoPreparedSync(src, file, id)).toThrow(expect.objectContaining({ code: 'RESTORE_ORPHAN_AMBIGUOUS' }));
    expect(fs.readFileSync(file, 'utf8')).toBe('someone wrote here');
  });

  it('refuses a different file at the expected name (another identity); nothing is written', () => {
    const { src } = source(4096);
    const { file, id } = prepare('copy.tmp');
    expect(() => copyIntoPreparedSync(src, file, { ...id, ino: String(BigInt(id.ino) + 1n) })).toThrow(expect.objectContaining({ code: 'RESTORE_ORPHAN_AMBIGUOUS' }));
    expect(() => copyIntoPreparedSync(src, file, { ...id, dev: String(BigInt(id.dev) + 1n) })).toThrow(expect.objectContaining({ code: 'RESTORE_ORPHAN_AMBIGUOUS' }));
    expect(fs.statSync(file).size).toBe(0);
  });

  it('refuses a prepared file with a second name (hard link) and a missing prepared file', () => {
    const { src } = source(4096);
    const { file, id } = prepare('copy.tmp');
    fs.linkSync(file, path.join(dir, 'second-name'));
    expect(() => copyIntoPreparedSync(src, file, id)).toThrow(expect.objectContaining({ code: 'RESTORE_ORPHAN_AMBIGUOUS' }));
    expect(fs.statSync(file).size).toBe(0);
    expect(() => copyIntoPreparedSync(src, path.join(dir, 'missing.tmp'), id)).toThrow(expect.objectContaining({ code: 'RESTORE_ORPHAN_AMBIGUOUS' }));
    expect(fs.existsSync(path.join(dir, 'missing.tmp'))).toBe(false); // never created by the copy
  });
});
