/**
 * Phase 9B M-3A: history functions for attempt-journal recovery (server/backup/history.ts): recordRecoveredPublished,
 * recordInterrupted with an actor, and reconcile with reserved names. Temporary databases and folders only.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { DbAdapter } from '../../server/db/adapter';
import { migrate } from '../../server/db/migrate';
import { MIGRATIONS } from '../../server/db/migrations';
import {
  HistoryError, discoveredAttemptId, recordInterrupted, recordRecoveredPublished, reconcile, upgradeVerified,
  type RecoveredPublished,
} from '../../server/backup/history';

let dir: string;
let enc: string;
let db: DbAdapter;

beforeEach(async () => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bh-rec-')));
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
const nameOf = (kind = 'manual') => `${kind}-20261201T100500Z-${(++seq).toString(16).padStart(8, '0')}.btbackup`;
const put = (name: string, bytes = 2048) => { fs.writeFileSync(path.join(enc, name), Buffer.alloc(bytes, 1)); return name; };
const rowOf = (name: string) => db.get<any>('SELECT * FROM backup_history WHERE file_name = ?', [name]);
const count = () => db.get<{ n: number }>('SELECT COUNT(*) n FROM backup_history')!.n;
const recovered = (o: Record<string, unknown> = {}): RecoveredPublished => ({ attemptId: crypto.randomUUID(), kind: 'manual', startedAt: START, actorUserId: 1, fileName: nameOf(), fileBytes: 2048, ...o }) as RecoveredPublished;

describe('recordRecoveredPublished', () => {
  it('inserts UNVERIFIED with origin ATTEMPT_JOURNAL and the JOURNAL attempt id; time from the file name', () => {
    const r = recovered();
    expect(recordRecoveredPublished(db, r)).toBe('inserted');
    expect(rowOf(r.fileName)).toMatchObject({
      attempt_id: r.attemptId, status: 'UNVERIFIED', origin: 'ATTEMPT_JOURNAL', kind: 'manual', started_at: START,
      finished_at: '2026-12-01T10:05:00.000Z', file_bytes: 2048, actor_user_id: 1, backup_id: null, verified_at: null,
      last_check_code: null, last_check_at: null,
    });
  });

  it('stores the backup id only when given (header authenticated) and an allowed check code with its time', () => {
    const a = recovered({ backupId: crypto.randomUUID() });
    recordRecoveredPublished(db, a);
    expect(rowOf(a.fileName).backup_id).toBe(a.backupId);
    const b = recovered({ checkCode: 'ACCEPTED_BY_NAME' });
    recordRecoveredPublished(db, b);
    expect(rowOf(b.fileName)).toMatchObject({ backup_id: null, last_check_code: 'ACCEPTED_BY_NAME' });
    expect(rowOf(b.fileName).last_check_at).toMatch(/Z$/);
    const c = recovered({ checkCode: 'UNREADABLE_WITH_PASSWORD' });
    recordRecoveredPublished(db, c);
    expect(rowOf(c.fileName).last_check_code).toBe('UNREADABLE_WITH_PASSWORD');
  });

  it('is idempotent: the same attempt and file again is unchanged and writes nothing', () => {
    const r = recovered({ backupId: crypto.randomUUID() });
    expect(recordRecoveredPublished(db, r)).toBe('inserted');
    expect(recordRecoveredPublished(db, r)).toBe('unchanged');
    expect(recordRecoveredPublished(db, { ...r, backupId: undefined })).toBe('unchanged');
    expect(count()).toBe(1);
  });

  it('conflicts are refused and change nothing (other attempt, other file, other backup id, existing row by name)', () => {
    const r = recovered({ backupId: crypto.randomUUID() });
    recordRecoveredPublished(db, r);
    expect(() => recordRecoveredPublished(db, { ...r, fileName: nameOf() })).toThrow(HistoryError);
    expect(() => recordRecoveredPublished(db, { ...r, attemptId: crypto.randomUUID() })).toThrow(HistoryError);
    expect(() => recordRecoveredPublished(db, { ...r, backupId: crypto.randomUUID() })).toThrow(HistoryError);
    expect(() => recordRecoveredPublished(db, recovered({ backupId: r.backupId }))).toThrow(HistoryError);
    // a file already recorded by a disk scan keeps its row; recovery does not take it over
    const scanned = put(nameOf());
    reconcile(db, enc);
    expect(() => recordRecoveredPublished(db, recovered({ fileName: scanned }))).toThrow(HistoryError);
    // an interrupted row for the same attempt is never turned into UNVERIFIED
    const i = recovered();
    recordInterrupted(db, { attemptId: i.attemptId, kind: 'manual', startedAt: START });
    expect(() => recordRecoveredPublished(db, i)).toThrow(HistoryError);
    expect(count()).toBe(3);
  });

  it('invalid input is a TypeError and writes nothing', () => {
    for (const bad of [
      { attemptId: 'x' }, { kind: 'weird' }, { startedAt: 'yesterday' }, { fileName: '../x.btbackup' },
      { fileName: 'scheduled-20261201T100500Z-0000abcd.btbackup' }, { fileBytes: 0 }, { backupId: 'nope' },
      { checkCode: 'WRONG_PASSWORD' }, { actorUserId: -1 },
    ]) expect(() => recordRecoveredPublished(db, recovered(bad) as any), JSON.stringify(bad)).toThrow(TypeError);
    expect(count()).toBe(0);
  });

  it('a later full password check can make the recovered row VERIFIED, keeping its attempt id and origin', () => {
    const r = recovered();
    recordRecoveredPublished(db, r);
    const facts = {
      name: r.fileName, backupId: crypto.randomUUID(), createdAt: '2026-12-01T10:04:59.123Z', kind: 'manual', appVersion: '1.0.0',
      fileBytes: 2048, plaintextBytes: 4096, plaintextSha256: crypto.randomBytes(32).toString('hex'), schemaVersion: 12, kdf: { N: 2 ** 17, r: 8, p: 1 },
    };
    expect(upgradeVerified(db, r.fileName, facts)).toBe('upgraded');
    expect(rowOf(r.fileName)).toMatchObject({ status: 'VERIFIED', origin: 'ATTEMPT_JOURNAL', attempt_id: r.attemptId, backup_id: facts.backupId });
  });
});

describe('recordInterrupted keeps the actor', () => {
  it('stores the journal actor; without one it stays null as before', () => {
    const a = crypto.randomUUID();
    recordInterrupted(db, { attemptId: a, kind: 'manual', startedAt: START, actorUserId: 5 });
    expect(db.get<any>('SELECT * FROM backup_history WHERE attempt_id = ?', [a])).toMatchObject({ status: 'INTERRUPTED', origin: 'ATTEMPT_JOURNAL', actor_user_id: 5 });
    const b = crypto.randomUUID();
    recordInterrupted(db, { attemptId: b, kind: 'manual', startedAt: START });
    expect(db.get<any>('SELECT actor_user_id FROM backup_history WHERE attempt_id = ?', [b]).actor_user_id).toBeNull();
    expect(() => recordInterrupted(db, { attemptId: crypto.randomUUID(), kind: 'manual', startedAt: START, actorUserId: 0 })).toThrow(TypeError);
  });
});

describe('reconcile with reserved names', () => {
  it('a reserved file gets no derived row; later recovery records it with the journal attempt id', () => {
    const reservedName = put(nameOf());
    const other = put(nameOf());
    const r1 = reconcile(db, enc, undefined, { reservedNames: [reservedName] });
    expect(r1.discovered).toBe(1);
    expect(rowOf(reservedName)).toBeUndefined();
    expect(rowOf(other).attempt_id).toBe(discoveredAttemptId(other));
    const journalId = crypto.randomUUID();
    expect(recordRecoveredPublished(db, recovered({ attemptId: journalId, fileName: reservedName }))).toBe('inserted');
    reconcile(db, enc); // without reservation now: the recovered row exists, nothing changes
    expect(rowOf(reservedName)).toMatchObject({ attempt_id: journalId, origin: 'ATTEMPT_JOURNAL' });
  });

  it('without reserved names the behaviour is unchanged; invalid entries are refused', () => {
    const n = put(nameOf());
    expect(reconcile(db, enc).discovered).toBe(1);
    expect(rowOf(n).origin).toBe('DISK_SCAN');
    expect(() => reconcile(db, enc, undefined, { reservedNames: [42 as any] })).toThrow(TypeError);
  });
});
