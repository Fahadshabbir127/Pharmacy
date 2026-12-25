/**
 * Phase 9A.4 (A+C): exact restore audit identity and the audit-pending record lifecycle (approved policy: invalid
 * pending without a same-id marker -> keep + warn + continue; with one -> stop; duplicates -> keep + warn; write
 * failure -> keep + continue; retries never create a second row).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DbAdapter } from '../../server/db/adapter';
import { countAuditRows, auditPrefix, writePending, readPending, parsePending, processPendingAudits, type PendingRecord } from '../../server/backup/restoreAuditPending';
import { pendingNameFor, markerNameFor, checksumOf, isRestoreFailure } from '../../server/backup/restoreMarker';

const ID = '3f2b8c1e-9a4d-4c2b-8e1f-0a1b2c3d4e5f';
const OTHER = '11111111-2222-4333-8444-555555555555';
let dir: string;
let db: DbAdapter;
const logs: string[] = [];
const log = (l: string) => { logs.push(l); };
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-pending-'));
  db = DbAdapter.open(path.join(dir, 'db.sqlite'));
  db.exec(`CREATE TABLE audit_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, user_name TEXT, action_type TEXT NOT NULL, description TEXT NOT NULL,
    target_type TEXT, target_id INTEGER, ip_address TEXT, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, tenant_id INTEGER, user_agent TEXT)`);
  logs.length = 0;
});
afterEach(() => { try { db.close(); } catch { /* closed */ } fs.rmSync(dir, { recursive: true, force: true }); });

const rec = (id = ID, over: Partial<PendingRecord> = {}): PendingRecord => ({
  restoreId: id, event: 'RESTORE_ROLLED_BACK_AT_STARTUP', source: 'startup', rolledBackAt: '2026-11-16T10:00:00.000Z', actorUserId: 1,
  safetyName: 'pre-restore-2026-11-16T09-59-00-000Z.sqlite', displacedNames: [`recovery-displaced-${id}-startup-001.sqlite`], ...over,
});
const rows = (id = ID) => countAuditRows(db, id);
const addRow = (type: string, description: string) => db.run('INSERT INTO audit_logs (action_type, description) VALUES (?, ?)', [type, description]);

describe('exact audit identity', () => {
  it('prefix is 48 characters; only restore event types with the exact, case-sensitive prefix at position 1 match', () => {
    expect(auditPrefix(ID)).toHaveLength(48);
    addRow('PRODUCT_EDIT', `${auditPrefix(ID)} typed by a user`);
    addRow('BACKUP_RESTORE', `${auditPrefix(ID).toUpperCase()} upper case`);
    addRow('BACKUP_RESTORE', ` ${auditPrefix(ID)} leading space`);
    addRow('BACKUP_RESTORE', `x${auditPrefix(ID)}`);
    addRow('BACKUP_RESTORE', 'Restored database successfully from encrypted backup file'); // older format
    expect(rows()).toBe(0);
    addRow('BACKUP_RESTORE', `${auditPrefix(ID)} Restored database successfully`);
    expect(rows()).toBe(1);
    expect(rows(OTHER)).toBe(0);
    for (const bad of [ID.toUpperCase(), '%', "x' OR 1=1 --"]) expect(() => countAuditRows(db, bad)).toThrow();
  });
});

describe('pending record format', () => {
  it('round trip; strict validation of every field', () => {
    writePending(dir, rec());
    expect(readPending(dir, ID)).toEqual(rec());
    const text = fs.readFileSync(path.join(dir, pendingNameFor(ID)), 'utf8');
    const o = JSON.parse(text);
    const resign = (x: any) => { const { checksum: _c, ...r } = x; return JSON.stringify({ ...r, checksum: checksumOf(r) }); };
    expect(parsePending(text, OTHER)).toBeNull();                                         // name/payload id mismatch
    expect(parsePending(resign({ ...o, event: 'RESTORE_ROLLED_BACK_AFTER_OPEN_FAILURE' }), ID)).toBeNull(); // event/source pair
    expect(parsePending(resign({ ...o, extra: true }), ID)).toBeNull();
    expect(parsePending(resign({ ...o, actorUserId: 0 }), ID)).toBeNull();
    expect(parsePending(resign({ ...o, rolledBackAt: '2026-11-16 10:00' }), ID)).toBeNull();
    expect(parsePending(resign({ ...o, safetyName: '../x.sqlite' }), ID)).toBeNull();
    expect(parsePending(resign({ ...o, displacedNames: [`recovery-displaced-${OTHER}-startup-001.sqlite`] }), ID)).toBeNull();
    expect(parsePending(resign({ ...o, displacedNames: Array(4).fill(`recovery-displaced-${ID}-startup-001.sqlite`) }), ID)).toBeNull();
    expect(parsePending(JSON.stringify({ ...o, actorUserId: 2 }), ID)).toBeNull();       // checksum broken
    // over 4 KiB and invalid UTF-8 are refused when read
    fs.writeFileSync(path.join(dir, pendingNameFor(OTHER)), Buffer.alloc(5000, 32));
    expect(readPending(dir, OTHER)).toBeNull();
    fs.rmSync(path.join(dir, pendingNameFor(OTHER)));
    fs.writeFileSync(path.join(dir, pendingNameFor(OTHER)), Buffer.from([0x7b, 0xff, 0xfe, 0x7d]));
    expect(readPending(dir, OTHER)).toBeNull();
  });
});

describe('processing (approved policy)', () => {
  it('0 rows -> one insert, record deleted; retry after a lost delete -> no second row', () => {
    writePending(dir, rec());
    expect(processPendingAudits(db, dir, log)).toEqual({ [ID]: 'written' });
    expect(rows()).toBe(1);
    expect(fs.existsSync(path.join(dir, pendingNameFor(ID)))).toBe(false);
    const r = db.get<any>('SELECT action_type, description, user_id FROM audit_logs ORDER BY id DESC LIMIT 1');
    expect(r.action_type).toBe('RESTORE_ROLLED_BACK_AT_STARTUP');
    expect(r.description.startsWith(`${auditPrefix(ID)} `)).toBe(true);
    // the record comes back (simulates "audit inserted, pending delete failed")
    writePending(dir, rec());
    expect(processPendingAudits(db, dir, log)).toEqual({ [ID]: 'already-present' });
    expect(rows()).toBe(1);
    expect(fs.existsSync(path.join(dir, pendingNameFor(ID)))).toBe(false);
  });

  it('more than one matching row -> nothing inserted, record kept, RESTORE_AUDIT_DUPLICATE logged', () => {
    addRow('RESTORE_ROLLED_BACK_AT_STARTUP', `${auditPrefix(ID)} a`);
    addRow('RESTORE_ROLLED_BACK_AT_STARTUP', `${auditPrefix(ID)} b`);
    writePending(dir, rec());
    expect(processPendingAudits(db, dir, log)).toEqual({ [ID]: 'duplicate' });
    expect(rows()).toBe(2);
    expect(fs.existsSync(path.join(dir, pendingNameFor(ID)))).toBe(true);
    expect(logs.join('\n')).toContain('RESTORE_AUDIT_DUPLICATE');
  });

  it('audit write failure -> record kept, no throw (startup continues), never reported as written', () => {
    writePending(dir, rec());
    db.exec('DROP TABLE audit_logs');
    expect(processPendingAudits(db, dir, log)).toEqual({ [ID]: 'failed' });
    expect(fs.existsSync(path.join(dir, pendingNameFor(ID)))).toBe(true);
    expect(logs.join('\n')).toMatch(/audit=failed/);
    expect(logs.join('\n')).not.toMatch(/audit=written/);
  });

  it('invalid record without a same-id marker: kept unchanged, warned, and a valid unrelated record is still processed', () => {
    const bad = path.join(dir, pendingNameFor(OTHER));
    fs.writeFileSync(bad, '{"broken": true}');
    writePending(dir, rec());
    expect(processPendingAudits(db, dir, log)).toEqual({ [OTHER]: 'invalid', [ID]: 'written' });
    expect(fs.readFileSync(bad, 'utf8')).toBe('{"broken": true}');
    expect(logs.join('\n')).toContain(`RESTORE_AUDIT_PENDING_INVALID restoreId=${OTHER}`);
    expect(rows(OTHER)).toBe(0);
  });

  it('invalid record WITH a marker of the same id (even a damaged marker) -> stop; nothing deleted', () => {
    fs.writeFileSync(path.join(dir, pendingNameFor(ID)), 'garbage');
    fs.writeFileSync(path.join(dir, markerNameFor(ID, 1)), 'also damaged');
    try { processPendingAudits(db, dir, log); expect.unreachable(); } catch (e) { expect(isRestoreFailure(e, 'RESTORE_AUDIT_PENDING_INVALID')).toBe(true); }
    expect(fs.readdirSync(dir).filter((n) => n.startsWith('restore-')).sort()).toEqual([markerNameFor(ID, 1), pendingNameFor(ID)].sort());
  });
});
