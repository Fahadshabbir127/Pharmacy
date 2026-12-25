/**
 * Phase 9B M1a: the backup-history service (server/backup/history.ts). Temporary databases and folders only; the
 * backup engine is not used (the engine's result is accepted by shape, so constructed facts stand in for it).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { DbAdapter } from '../../server/db/adapter';
import { migrate } from '../../server/db/migrate';
import { MIGRATIONS } from '../../server/db/migrations';
import { BACKUP_ERROR_CODES } from '../../server/backup/errors';
import {
  HISTORY_KINDS, HistoryError, discoveredAttemptId, lastVerified, list, markDeleted, parseBackupName, recordCheck,
  recordFailure, recordInterrupted, recordVerified, reconcile, upgradeVerified, type HistoryFs, type VerifiedBackupFacts,
} from '../../server/backup/history';

let dir: string;
let enc: string;
let db: DbAdapter;

beforeEach(async () => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bh-svc-')));
  enc = path.join(dir, 'backups', 'encrypted');
  fs.mkdirSync(enc, { recursive: true });
  db = DbAdapter.open(path.join(dir, 'pharmacy.sqlite'));
  await migrate(db, MIGRATIONS, { backupDir: path.join(dir, 'backups') });
});
afterEach(() => {
  try { db.close(); } catch { /* closed */ }
  fs.rmSync(dir, { recursive: true, force: true });
});

const START = '2026-12-01T10:00:00.000Z';
let seq = 0;
const nameOf = (kind = 'manual', stamp = '20261201T100500Z') => `${kind}-${stamp}-${(++seq).toString(16).padStart(8, '0')}.btbackup`;
const put = (name: string, bytes = 2048) => { fs.writeFileSync(path.join(enc, name), Buffer.alloc(bytes, 1)); return name; };
const facts = (o: Partial<VerifiedBackupFacts> = {}): VerifiedBackupFacts => ({
  name: nameOf(), backupId: crypto.randomUUID(), createdAt: '2026-12-01T10:04:59.123Z', kind: 'manual', appVersion: '1.0.0',
  fileBytes: 2048, plaintextBytes: 4096, plaintextSha256: crypto.randomBytes(32).toString('hex'), schemaVersion: 12,
  kdf: { N: 2 ** 17, r: 8, p: 1 }, durationMs: 1500, cleanupPending: 0, ...o,
});
const ctx = (o: Record<string, unknown> = {}) => ({ attemptId: crypto.randomUUID(), startedAt: START, actorUserId: 1, ...o });
const rows = () => db.all<any>('SELECT * FROM backup_history ORDER BY id');
const rowOf = (name: string) => db.get<any>('SELECT * FROM backup_history WHERE file_name = ?', [name]);
const count = () => db.get<{ n: number }>('SELECT COUNT(*) n FROM backup_history')!.n;

describe('kinds and names', () => {
  it('the application allows exactly the four approved kinds', () => {
    expect([...HISTORY_KINDS]).toEqual(['manual', 'scheduled', 'onclose', 'prerestore']);
  });
  it('parseBackupName: valid names only; the time comes from the name', () => {
    expect(parseBackupName('manual-20261201T100500Z-0a1b2c3d.btbackup')).toEqual({ kind: 'manual', publishedAt: '2026-12-01T10:05:00.000Z' });
    for (const bad of ['manual-20261301T100500Z-0a1b2c3d.btbackup', 'manual-20261201T100500Z-0a1b2c3d.btbackup.partial', 'pre-restore-2026-12-01T10-00-00-000Z.sqlite',
      '../manual-20261201T100500Z-0a1b2c3d.btbackup', 'Manual-20261201T100500Z-0a1b2c3d.btbackup', 'manual-20261231T246000Z-0a1b2c3d.btbackup', 42, null]) {
      expect(parseBackupName(bad), String(bad)).toBeNull();
    }
  });
  it('discoveredAttemptId is deterministic, UUID-shaped (v8) and differs per name', () => {
    const a = discoveredAttemptId('manual-20261201T100500Z-0a1b2c3d.btbackup');
    expect(a).toBe(discoveredAttemptId('manual-20261201T100500Z-0a1b2c3d.btbackup'));
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(a).not.toBe(discoveredAttemptId('manual-20261201T100500Z-0a1b2c3e.btbackup'));
    expect(() => discoveredAttemptId('x.sqlite')).toThrow(TypeError);
  });
});

describe('recordVerified', () => {
  it('inserts one VERIFIED row from complete facts; a repeat is unchanged; extra fields such as a path are not stored', () => {
    const f = { ...facts(), path: '/secret/place/x.btbackup', rowCounts: { users: 1 } } as VerifiedBackupFacts;
    const c = ctx();
    expect(recordVerified(db, f, c)).toBe('inserted');
    expect(recordVerified(db, f, c)).toBe('unchanged');
    expect(count()).toBe(1);
    const r = rowOf(f.name);
    expect(r).toMatchObject({ status: 'VERIFIED', origin: 'ENGINE', kind: 'manual', attempt_id: c.attemptId, backup_id: f.backupId,
      file_bytes: 2048, plaintext_bytes: 4096, plaintext_sha256: f.plaintextSha256, schema_version: 12, app_version: '1.0.0',
      kdf_n: 131072, kdf_r: 8, kdf_p: 1, duration_ms: 1500, cleanup_pending: 0, actor_user_id: 1, started_at: START, error_code: null });
    expect(r.verified_at).toMatch(/Z$/);
    expect(JSON.stringify(rows())).not.toContain('/secret/place');
  });

  it('the same file with different facts is a conflict and changes nothing', () => {
    const f = facts();
    recordVerified(db, f, ctx());
    const before = rows();
    expect(() => recordVerified(db, { ...f, plaintextSha256: 'b'.repeat(64) }, ctx())).toThrow(HistoryError);
    expect(() => recordVerified(db, { ...f, backupId: crypto.randomUUID() }, ctx())).toThrow(/different facts/);
    expect(rows()).toEqual(before);
  });

  it('the same attempt id for another file is a conflict', () => {
    const c = ctx();
    recordVerified(db, facts(), c);
    expect(() => recordVerified(db, facts(), c)).toThrow(HistoryError);
    expect(count()).toBe(1);
  });

  it('a file found on disk first (UNVERIFIED) is upgraded and keeps its stable attempt id', () => {
    const f = facts();
    put(f.name, 2048);
    expect(reconcile(db, enc).discovered).toBe(1);
    expect(recordVerified(db, f, ctx())).toBe('upgraded');
    const r = rowOf(f.name);
    expect(r).toMatchObject({ status: 'VERIFIED', origin: 'DISK_SCAN', attempt_id: discoveredAttemptId(f.name), backup_id: f.backupId, duration_ms: 1500 });
    expect(count()).toBe(1);
  });

  it('refuses to upgrade a found file of another size or a deleted one (never revived)', () => {
    const a = facts();
    put(a.name, 999);
    reconcile(db, enc);
    expect(() => recordVerified(db, a, ctx())).toThrow(HistoryError);
    const b = facts();
    put(b.name, 2048);
    reconcile(db, enc);
    markDeleted(db, b.name, 'MANUAL');
    expect(() => recordVerified(db, b, ctx())).toThrow(HistoryError);
    expect(rowOf(b.name)).toMatchObject({ status: 'UNVERIFIED', deleted_reason: 'MANUAL' });
  });

  const invalid: Array<[string, Partial<VerifiedBackupFacts>]> = [
    ['a name with a path', { name: `/tmp/${nameOf()}` }],
    ['a plain sqlite name', { name: 'pre-restore-2026-12-01T10-00-00-000Z.sqlite' }],
    ['a kind that is not allowed', { kind: 'premigration', name: nameOf('premigration') }],
    ['name prefix and kind that disagree', { kind: 'scheduled' }],
    ['an upper-case backup id', { backupId: crypto.randomUUID().toUpperCase() }],
    ['a non-v4 backup id', { backupId: '00000000-0000-0000-0000-000000000000' }],
    ['a creation time after the publish time in the name', { createdAt: '2026-12-01T10:06:00.000Z' }],
    ['an invalid creation time', { createdAt: '2026-02-30T10:00:00.000Z' }],
    ['an upper-case hash', { plaintextSha256: 'A'.repeat(64) }],
    ['a zero file size', { fileBytes: 0 }],
    ['a fractional plaintext size', { plaintextBytes: 1.5 }],
    ['a negative schema version', { schemaVersion: -1 }],
    ['out-of-bounds key derivation', { kdf: { N: 1024, r: 8, p: 1 } }],
    ['too much scrypt memory', { kdf: { N: 2 ** 20, r: 8, p: 1 } }],
    ['an app version with a space', { appVersion: '1.0 beta' }],
    ['a negative duration', { durationMs: -1 }],
  ];
  for (const [what, o] of invalid) {
    it(`refuses ${what} with a TypeError and writes nothing`, () => {
      expect(() => recordVerified(db, facts(o), ctx())).toThrow(TypeError);
      expect(count()).toBe(0);
    });
  }
  it('refuses an invalid attempt id, start time or actor', () => {
    expect(() => recordVerified(db, facts(), ctx({ attemptId: 'x' }))).toThrow(TypeError);
    expect(() => recordVerified(db, facts(), ctx({ startedAt: '2026-12-01 10:00' }))).toThrow(TypeError);
    expect(() => recordVerified(db, facts(), ctx({ actorUserId: 0 }))).toThrow(TypeError);
    expect(count()).toBe(0);
  });
});

describe('recordFailure and recordInterrupted', () => {
  it('stores every backup error code; CANCELLED becomes status CANCELLED; nothing but code and stage', () => {
    for (const code of BACKUP_ERROR_CODES) {
      expect(recordFailure(db, { attemptId: crypto.randomUUID(), kind: 'scheduled', code, stage: 'snapshot', startedAt: START })).toBe('inserted');
    }
    const all = rows();
    expect(all).toHaveLength(BACKUP_ERROR_CODES.length);
    for (const r of all) {
      expect(r.status).toBe(r.error_code === 'CANCELLED' ? 'CANCELLED' : 'FAILED');
      expect(r).toMatchObject({ origin: 'ENGINE', file_name: null, backup_id: null, verified_at: null, error_stage: 'snapshot' });
    }
  });
  it('an unknown code is stored as UNKNOWN; an unsafe stage label is dropped; no message text is ever stored', () => {
    recordFailure(db, { attemptId: crypto.randomUUID(), kind: 'manual', code: 'ENOENT: no such file C:\\data\\x', stage: 'stage with spaces /path', startedAt: START });
    const r = rows()[0];
    expect(r).toMatchObject({ error_code: 'UNKNOWN', error_stage: null });
    expect(JSON.stringify(r)).not.toMatch(/ENOENT|data|path/);
  });
  it('a repeated failure is unchanged; different facts for the same attempt are a conflict', () => {
    const f = { attemptId: crypto.randomUUID(), kind: 'manual', code: 'DISK_SPACE', stage: 'prepare', startedAt: START };
    expect(recordFailure(db, f)).toBe('inserted');
    expect(recordFailure(db, f)).toBe('unchanged');
    expect(() => recordFailure(db, { ...f, code: 'CORRUPT' })).toThrow(HistoryError);
    expect(count()).toBe(1);
  });
  it('refuses a kind outside the approved list', () => {
    expect(() => recordFailure(db, { attemptId: crypto.randomUUID(), kind: 'premigration', code: 'CORRUPT', startedAt: START })).toThrow(TypeError);
    expect(count()).toBe(0);
  });
  it('recordInterrupted: one row per journal; idempotent; conflict on different facts', () => {
    const j = { attemptId: crypto.randomUUID(), kind: 'onclose', startedAt: START, detectedAt: '2026-12-02T08:00:00.000Z' };
    expect(recordInterrupted(db, j)).toBe('inserted');
    expect(recordInterrupted(db, j)).toBe('unchanged');
    expect(() => recordInterrupted(db, { ...j, kind: 'manual' })).toThrow(HistoryError);
    expect(rows()).toEqual([expect.objectContaining({ status: 'INTERRUPTED', origin: 'ATTEMPT_JOURNAL', kind: 'onclose', started_at: START, finished_at: '2026-12-02T08:00:00.000Z', file_name: null })]);
  });
});

describe('upgradeVerified (UNVERIFIED -> VERIFIED after a full check, M3)', () => {
  const found = (bytes = 2048) => { const f = facts(); put(f.name, bytes); reconcile(db, enc); return f; };
  it('upgrades with complete matching facts; a repeat is unchanged', () => {
    const f = found();
    const { durationMs: _d, cleanupPending: _c, ...v } = f;
    expect(upgradeVerified(db, f.name, v)).toBe('upgraded');
    expect(upgradeVerified(db, f.name, v)).toBe('unchanged');
    expect(rowOf(f.name)).toMatchObject({ status: 'VERIFIED', origin: 'DISK_SCAN', duration_ms: null, backup_id: f.backupId });
  });
  it('refuses: other file, other size, other kind, deleted row, unknown file', () => {
    const f = found();
    expect(() => upgradeVerified(db, nameOf(), f)).toThrow(TypeError);
    expect(() => upgradeVerified(db, f.name, { ...f, fileBytes: 4096 })).toThrow(HistoryError);
    const g = facts({ kind: 'scheduled', name: nameOf('scheduled') });
    put(g.name);
    reconcile(db, enc);
    markDeleted(db, g.name, 'RETENTION');
    expect(() => upgradeVerified(db, g.name, g)).toThrow(HistoryError);
    const h = facts();
    expect(() => upgradeVerified(db, h.name, h)).toThrow(/No backup history row/);
    expect(rowOf(f.name).status).toBe('UNVERIFIED');
    expect(rowOf(g.name)).toMatchObject({ status: 'UNVERIFIED', deleted_reason: 'RETENTION' });
  });
  it('a VERIFIED row with different facts is a conflict', () => {
    const f = facts();
    recordVerified(db, f, ctx());
    expect(() => upgradeVerified(db, f.name, { ...f, plaintextSha256: 'c'.repeat(64) })).toThrow(HistoryError);
  });
});

describe('recordCheck and markDeleted', () => {
  it('recordCheck changes only the check columns', () => {
    const f = facts();
    recordVerified(db, f, ctx());
    const before = rowOf(f.name);
    recordCheck(db, f.name, 'CORRUPT', '2026-12-03T09:00:00.000Z');
    expect(rowOf(f.name)).toEqual({ ...before, last_check_at: '2026-12-03T09:00:00.000Z', last_check_code: 'CORRUPT' });
    recordCheck(db, f.name, null, '2026-12-04T09:00:00.000Z');
    expect(rowOf(f.name)).toMatchObject({ status: 'VERIFIED', last_check_code: null });
    expect(() => recordCheck(db, f.name, 'corrupt')).toThrow(TypeError);
    expect(() => recordCheck(db, nameOf(), null)).toThrow(HistoryError);
  });
  it('markDeleted sets the deletion once and never changes it again', () => {
    const f = facts();
    recordVerified(db, f, ctx());
    expect(markDeleted(db, f.name, 'RETENTION', '2026-12-05T00:00:00.000Z')).toBe('marked');
    expect(markDeleted(db, f.name, 'MANUAL')).toBe('unchanged');
    expect(rowOf(f.name)).toMatchObject({ deleted_reason: 'RETENTION', deleted_at: '2026-12-05T00:00:00.000Z', status: 'VERIFIED' });
    expect(() => markDeleted(db, f.name, 'GONE' as never)).toThrow(TypeError);
    expect(() => markDeleted(db, nameOf(), 'MANUAL')).toThrow(HistoryError);
  });
});

describe('reconcile', () => {
  it('adds found backup files as UNVERIFIED (attempt id and time from the name, size from the file); never VERIFIED', () => {
    const a = put(nameOf('manual', '20261130T235959Z'), 1234);
    const b = put(nameOf('prerestore'), 99);
    expect(reconcile(db, enc)).toEqual({ discovered: 2, markedMissing: 0, ignored: 0, folderUnavailable: false });
    expect(rowOf(a)).toMatchObject({ status: 'UNVERIFIED', origin: 'DISK_SCAN', kind: 'manual', attempt_id: discoveredAttemptId(a),
      finished_at: '2026-11-30T23:59:59.000Z', file_bytes: 1234, started_at: null, verified_at: null, backup_id: null, plaintext_sha256: null });
    expect(rowOf(b)).toMatchObject({ kind: 'prerestore', file_bytes: 99 });
    expect(rows().every((r) => r.status === 'UNVERIFIED')).toBe(true);
  });

  it('is idempotent: a second run changes nothing', () => {
    put(nameOf());
    const f = facts();
    recordVerified(db, f, ctx());
    expect(reconcile(db, enc)).toEqual({ discovered: 1, markedMissing: 1, ignored: 0, folderUnavailable: false }); // f's file was never on disk
    const before = rows();
    expect(reconcile(db, enc)).toEqual({ discovered: 0, markedMissing: 0, ignored: 0, folderUnavailable: false });
    expect(reconcile(db, enc)).toEqual({ discovered: 0, markedMissing: 0, ignored: 0, folderUnavailable: false });
    expect(rows()).toEqual(before);
  });

  it('marks a row whose file is gone (ENOENT) as deleted with reason MISSING; other lstat errors change nothing', () => {
    const gone = facts();
    recordVerified(db, gone, ctx());
    const locked = facts();
    recordVerified(db, locked, ctx());
    const fsx: HistoryFs = {
      readdirSync: (d) => fs.readdirSync(d),
      lstatSync: (f) => {
        if (f.endsWith(locked.name)) throw Object.assign(new Error('denied'), { code: 'EACCES' });
        return fs.lstatSync(f);
      },
    };
    expect(reconcile(db, enc, fsx)).toEqual({ discovered: 0, markedMissing: 1, ignored: 0, folderUnavailable: false });
    expect(rowOf(gone.name)).toMatchObject({ deleted_reason: 'MISSING', status: 'VERIFIED' });
    expect(rowOf(locked.name)).toMatchObject({ deleted_reason: null, deleted_at: null });
  });

  it('a missing, unreadable or linked folder changes nothing', () => {
    const f = facts();
    recordVerified(db, f, ctx());
    const before = rows();
    expect(reconcile(db, path.join(dir, 'nope'))).toMatchObject({ folderUnavailable: true, markedMissing: 0 });
    const failing: HistoryFs = { readdirSync: () => { throw Object.assign(new Error('x'), { code: 'EACCES' }); }, lstatSync: (p) => fs.lstatSync(p) };
    expect(reconcile(db, enc, failing)).toMatchObject({ folderUnavailable: true, markedMissing: 0 });
    if (process.platform !== 'win32') {
      const link = path.join(dir, 'linked');
      fs.symlinkSync(enc, link);
      expect(reconcile(db, link)).toMatchObject({ folderUnavailable: true });
    }
    expect(rows()).toEqual(before);
  });

  it('ignores links, folders, partial files, plain sqlite copies, unknown kinds, malformed and empty files', () => {
    put('manual-20261201T100500Z-0a1b2c3d.btbackup.partial');
    put('pre-restore-2026-12-01T10-00-00-000Z.sqlite');
    put('pre-migration-v11-to-v12-2026-12-01T10-00-00-000Z.sqlite');
    put(nameOf('premigration'));
    put('MANUAL-20261201T100500Z-0a1b2c3d.btbackup');
    put(nameOf(), 0);
    fs.mkdirSync(path.join(enc, nameOf()));
    let expected = 7;
    if (process.platform !== 'win32') { fs.symlinkSync(path.join(dir, 'pharmacy.sqlite'), path.join(enc, nameOf())); expected++; }
    expect(reconcile(db, enc)).toEqual({ discovered: 0, markedMissing: 0, ignored: expected, folderUnavailable: false });
    expect(count()).toBe(0);
  });

  it('a file whose row was deleted is not revived when it reappears', () => {
    const name = put(nameOf());
    reconcile(db, enc);
    fs.rmSync(path.join(enc, name));
    expect(reconcile(db, enc).markedMissing).toBe(1);
    put(name);
    expect(reconcile(db, enc)).toEqual({ discovered: 0, markedMissing: 0, ignored: 1, folderUnavailable: false });
    expect(rowOf(name)).toMatchObject({ status: 'UNVERIFIED', deleted_reason: 'MISSING' });
  });

  it('after a restore brought back an older history, the files come back as UNVERIFIED with the same attempt ids, never VERIFIED', () => {
    const older = db.serialize(); // the history before any backup (as a restored database would have it)
    const a = facts(); put(a.name); recordVerified(db, a, ctx());
    const b = facts({ kind: 'scheduled', name: nameOf('scheduled') }); put(b.name); recordVerified(db, b, ctx());
    db.close();
    fs.writeFileSync(path.join(dir, 'restored.sqlite'), older);
    db = DbAdapter.open(path.join(dir, 'restored.sqlite'));
    expect(count()).toBe(0);
    expect(reconcile(db, enc)).toMatchObject({ discovered: 2 });
    expect(rows().map((r) => [r.file_name, r.status, r.attempt_id])).toEqual(expect.arrayContaining([
      [a.name, 'UNVERIFIED', discoveredAttemptId(a.name)], [b.name, 'UNVERIFIED', discoveredAttemptId(b.name)]]));
    expect(lastVerified(db, enc)).toBeNull();
  });
});

describe('lastVerified', () => {
  it('only the newest VERIFIED, non-deleted row whose file exists; plain sqlite copies never count', () => {
    put('pre-migration-v11-to-v12-2026-12-09T10-00-00-000Z.sqlite');
    put('pre-restore-2026-12-09T10-00-00-000Z.sqlite');
    expect(lastVerified(db, enc)).toBeNull();

    recordFailure(db, { attemptId: crypto.randomUUID(), kind: 'manual', code: 'CORRUPT', startedAt: START });
    recordInterrupted(db, { attemptId: crypto.randomUUID(), kind: 'manual', startedAt: START });
    put(nameOf()); reconcile(db, enc); // UNVERIFIED
    expect(lastVerified(db, enc)).toBeNull();

    const old = facts(); put(old.name); recordVerified(db, old, ctx());
    const first = lastVerified(db, enc);
    expect(first).toMatchObject({ kind: 'manual' });
    expect(Object.keys(first!).sort()).toEqual(['finishedAt', 'kind']);

    const newer = facts({ kind: 'scheduled', name: nameOf('scheduled') }); recordVerified(db, newer, ctx()); // file not on disk
    expect(lastVerified(db, enc)).toEqual(first);
    put(newer.name);
    expect(lastVerified(db, enc)).toMatchObject({ kind: 'scheduled' });
    markDeleted(db, newer.name, 'RETENTION');
    expect(lastVerified(db, enc)).toEqual(first);
    fs.rmSync(path.join(enc, old.name));
    expect(lastVerified(db, enc)).toBeNull();
  });
});

describe('list', () => {
  it('newest first, limited (1..500), and never exposes a path, the plaintext hash or the backup id', () => {
    const f = facts();
    recordVerified(db, f, ctx());
    recordFailure(db, { attemptId: crypto.randomUUID(), kind: 'manual', code: 'TIMEOUT', stage: 'idle', startedAt: START });
    const out = list(db);
    expect(out).toHaveLength(2);
    expect(out[0].finishedAt >= out[1].finishedAt).toBe(true);
    const keys = ['attemptId', 'kind', 'status', 'origin', 'startedAt', 'finishedAt', 'fileName', 'fileBytes', 'schemaVersion', 'appVersion',
      'errorCode', 'errorStage', 'cleanupPending', 'lastCheckAt', 'lastCheckCode', 'deletedAt', 'deletedReason'];
    for (const r of out) expect(Object.keys(r).sort()).toEqual([...keys].sort());
    const text = JSON.stringify(out);
    expect(text).not.toContain(f.plaintextSha256);
    expect(text).not.toContain(f.backupId);
    expect(text).not.toContain(dir);
    expect(list(db, { limit: 1 })).toHaveLength(1);
    expect(list(db, { limit: 0 })).toHaveLength(1);
    expect(list(db, { limit: 10_000 })).toHaveLength(2);
  });
});

describe('isolation from the engine, runtime and restore modules', () => {
  it('history.ts imports none of them', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', '..', 'server', 'backup', 'history.ts'), 'utf8');
    const imports = [...src.matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]);
    expect(imports.sort()).toEqual(['../db/adapter', './errors', './kdf', './paths', 'node:crypto', 'node:fs', 'node:path']);
  });
});
