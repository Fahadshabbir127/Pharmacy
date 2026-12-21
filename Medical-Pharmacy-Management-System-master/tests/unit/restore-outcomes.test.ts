/**
 * Module 9 DATA-002: restore outcomes by request id (server/backup/restoreOutcomes.ts). Pure, in memory.
 */
import { describe, it, expect } from 'vitest';
import crypto from 'node:crypto';
import { RestoreOutcomeRegistry, RESTORE_REQUEST_ID, MAX_RESTORE_RECORDS, dataStateForFailure } from '../../server/backup/restoreOutcomes';

const id = () => crypto.randomUUID();

describe('request ids', () => {
  it('only UUID v4 ids are accepted; an id can be used once', () => {
    const reg = new RestoreOutcomeRegistry();
    for (const bad of [undefined, '', 'abc', '00000000-0000-0000-0000-000000000000', crypto.randomUUID().toUpperCase(), `${crypto.randomUUID()} `, 42]) {
      expect(reg.begin(bad as any), String(bad)).toEqual({ ok: false, reason: 'INVALID_ID' });
    }
    const a = id();
    expect(RESTORE_REQUEST_ID.test(a)).toBe(true);
    expect(reg.begin(a)).toEqual({ ok: true });
    expect(reg.begin(a)).toEqual({ ok: false, reason: 'DUPLICATE_ID' });
    expect(reg.get(a)).toMatchObject({ state: 'RECEIVED', code: null, dataState: null, finishedAt: null });
  });
});

describe('lifecycle', () => {
  it('RECEIVED -> RUNNING -> one final outcome that never changes again', () => {
    const reg = new RestoreOutcomeRegistry();
    const a = id();
    reg.begin(a);
    reg.running(a);
    expect(reg.get(a)!.state).toBe('RUNNING');
    reg.finish(a, 'RESTORED_HISTORY_PENDING', 'HISTORY_RECONCILE_PENDING', 'RESTORED');
    const done = reg.get(a)!;
    expect(done).toMatchObject({ state: 'RESTORED_HISTORY_PENDING', code: 'HISTORY_RECONCILE_PENDING', dataState: 'RESTORED' });
    expect(Date.parse(done.finishedAt!)).toBeGreaterThan(0);
    reg.finish(a, 'SUCCEEDED', null, 'RESTORED');
    reg.settleFromResponse(a, 500, 'RESTORE_FAILED');
    reg.running(a);
    expect(reg.get(a)).toEqual(done);
  });

  it('fallback from the answer: never held the lock -> data unchanged; was running -> unknown', () => {
    const reg = new RestoreOutcomeRegistry();
    const [a, b, c, d] = [id(), id(), id(), id()];
    for (const x of [a, b, c, d]) reg.begin(x);
    reg.settleFromResponse(a, 409, 'BACKUP_IN_PROGRESS');
    reg.settleFromResponse(b, 400, 'RESTORE_UNREADABLE_WITH_PASSWORD');
    reg.running(c);
    reg.settleFromResponse(c, 500, 'RESTORE_FAILED');
    reg.settleFromResponse(d, 400, 'bad code with spaces');
    expect(reg.get(a)).toMatchObject({ state: 'REFUSED', code: 'BACKUP_IN_PROGRESS', dataState: 'UNCHANGED' });
    expect(reg.get(b)).toMatchObject({ state: 'FAILED', code: 'RESTORE_UNREADABLE_WITH_PASSWORD', dataState: 'UNCHANGED' });
    expect(reg.get(c)).toMatchObject({ state: 'FAILED', code: 'RESTORE_FAILED', dataState: 'UNKNOWN' });
    expect(reg.get(d)).toMatchObject({ state: 'FAILED', code: 'RESTORE_FAILED', dataState: 'UNCHANGED' }); // unsafe text never stored
  });

  it('a success answer never bypasses the explicit outcome', () => {
    const reg = new RestoreOutcomeRegistry();
    const a = id();
    reg.begin(a);
    reg.settleFromResponse(a, 200, undefined);
    expect(reg.get(a)).toMatchObject({ state: 'FAILED', code: 'NO_OUTCOME', dataState: 'UNKNOWN' });
  });
});

describe('independent outcomes for concurrent requests', () => {
  it('two requests in flight keep their own outcomes; asking for one never returns the other', () => {
    const reg = new RestoreOutcomeRegistry();
    const a = id();
    const b = id();
    reg.begin(a);
    reg.begin(b);
    reg.running(a);
    reg.finish(b, 'REFUSED', 'BACKUP_IN_PROGRESS', 'UNCHANGED');
    expect(reg.get(a)!.state).toBe('RUNNING');
    reg.finish(a, 'SUCCEEDED', null, 'RESTORED');
    expect(reg.get(a)).toMatchObject({ state: 'SUCCEEDED', dataState: 'RESTORED' });
    expect(reg.get(b)).toMatchObject({ state: 'REFUSED', dataState: 'UNCHANGED' });
    expect(reg.get(id())).toBeNull();
  });

  it('records hold only times, states and codes; get() returns copies', () => {
    const reg = new RestoreOutcomeRegistry();
    const a = id();
    reg.begin(a);
    const r = reg.get(a)!;
    expect(Object.keys(r).sort()).toEqual(['code', 'dataState', 'finishedAt', 'receivedAt', 'state']);
    (r as any).state = 'SUCCEEDED';
    expect(reg.get(a)!.state).toBe('RECEIVED');
  });
});

describe('bounded retention', () => {
  it(`at most ${MAX_RESTORE_RECORDS} by default; when full, the oldest FINISHED record is dropped`, () => {
    const reg = new RestoreOutcomeRegistry(3);
    const [a, b, c, d] = [id(), id(), id(), id()];
    reg.begin(a); reg.finish(a, 'SUCCEEDED', null, 'RESTORED');
    reg.begin(b); // active
    reg.begin(c); reg.finish(c, 'REFUSED', 'BACKUP_IN_PROGRESS', 'UNCHANGED');
    expect(reg.begin(d)).toEqual({ ok: true });
    expect(reg.size).toBe(3);
    expect(reg.get(a)).toBeNull(); // oldest finished dropped
    expect(reg.get(b)!.state).toBe('RECEIVED'); // active kept although older
    expect(reg.get(c)).not.toBeNull();
    expect(new RestoreOutcomeRegistry().begin(id())).toEqual({ ok: true });
    expect(MAX_RESTORE_RECORDS).toBe(20);
  });

  it('when every record is still active, a new request is refused instead of dropping one', () => {
    const reg = new RestoreOutcomeRegistry(2);
    const [a, b] = [id(), id()];
    reg.begin(a); reg.begin(b); reg.running(b);
    expect(reg.begin(id())).toEqual({ ok: false, reason: 'TOO_MANY' });
    expect(reg.size).toBe(2);
    reg.finish(a, 'FAILED', 'RESTORE_DAMAGED', 'UNCHANGED');
    expect(reg.begin(id())).toEqual({ ok: true });
    expect(reg.get(a)).toBeNull();
    expect(reg.get(b)!.state).toBe('RUNNING');
  });

  it('a long series stays bounded; recent() is newest first and limited', () => {
    const reg = new RestoreOutcomeRegistry();
    const ids: string[] = [];
    for (let i = 0; i < 100; i++) { const x = id(); ids.push(x); reg.begin(x); reg.finish(x, 'SUCCEEDED', null, 'RESTORED'); }
    expect(reg.size).toBe(MAX_RESTORE_RECORDS);
    expect(reg.get(ids[0])).toBeNull();
    expect(reg.get(ids[99])).not.toBeNull();
    const recent = reg.recent(5);
    expect(recent).toHaveLength(5);
    expect(recent[0]).toEqual(reg.get(ids[99]));
  });
});

describe('what a failure code says about the data in use', () => {
  it.each([
    ['RESTORE_ROLLED_BACK', false, 'ROLLED_BACK'],
    ['RESTORE_OPEN_FAILED', false, 'ROLLED_BACK'],
    ['RESTORE_DAMAGED', false, 'UNCHANGED'],
    ['RESTORE_UNSUPPORTED_FILE', false, 'UNCHANGED'],
    ['RESTORE_DISK_SPACE', false, 'UNCHANGED'],
    ['RESTORE_RECOVERY_REQUIRED', false, 'UNCHANGED'],
    ['RESTORE_FAILED', false, 'UNKNOWN'],
    ['RESTORE_ROLLED_BACK', true, 'UNKNOWN'],
    ['RESTORE_DISK_SPACE', true, 'UNKNOWN'],
  ] as const)('%s (fatal=%s) -> %s', (code, fatal, expected) => {
    expect(dataStateForFailure(code, fatal)).toBe(expected);
  });
});
