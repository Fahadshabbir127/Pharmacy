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
  REAL_IO, isRestoreFailure, type MarkerState,
} from '../../server/backup/restoreMarker';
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
