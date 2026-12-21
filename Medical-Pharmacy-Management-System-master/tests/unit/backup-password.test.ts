/**
 * Module 9 Group A: the backup password manager (server/backup/backupPassword.ts) and the desktop-app vault protocol.
 * Memory and fake vaults only; nothing is written to disk.
 */
import { describe, it, expect } from 'vitest';
import {
  BackupPasswordError, BackupPasswordManager, isAcceptableBackupPassword, memoryBackupPasswordVault, parentPortBackupPasswordVault,
  type BackupPasswordVault,
} from '../../server/backup/backupPassword';
import { lateSettlementAudit, LATE_SETTLEMENT_AUDIT } from '../../server/backup/backupPasswordAudit';

const GOOD = 'Pharmacy-Backup 2026';
const OTHER = 'Another-Secret 77';

async function code(p: Promise<unknown>): Promise<string> {
  try { await p; } catch (e) { if (e instanceof BackupPasswordError) return e.code; throw e; }
  return 'NO_ERROR';
}

function fakeVault(opts: { initial?: ReturnType<BackupPasswordVault['initial']>; fail?: 'STORAGE_FAILED' | 'STORAGE_UNAVAILABLE' | 'raw' } = {}) {
  const stored: string[] = [];
  const vault: BackupPasswordVault = {
    persistent: true,
    initial: () => opts.initial ?? { state: 'NOT_SET', storageAvailable: true },
    store: async (s) => {
      if (opts.fail === 'raw') throw new Error('disk exploded');
      if (opts.fail) throw new BackupPasswordError(opts.fail);
      stored.push(s);
      return { changedAt: '2026-12-20T10:00:00.000Z' };
    },
  };
  return { vault, stored };
}

describe('password rule', () => {
  it.each([
    ['short1!', false], ['onlyletterslong', false], ['1234567890123', false], [' Leading-space1', false], ['Trailing-space1 ', false],
    ['x'.repeat(120) + '1'.repeat(9), false], [GOOD, true], ['Pässwört-2026', true], ['abcdefghij1', true], ['abcdefghi!', true],
  ])('%j -> %s', (p, ok) => { expect(isAcceptableBackupPassword(p)).toBe(ok); });
  it('non-strings are refused', () => { expect(isAcceptableBackupPassword(undefined)).toBe(false); expect(isAcceptableBackupPassword(12345678901)).toBe(false); });
});

describe('BackupPasswordManager', () => {
  it('starts NOT_SET; current() is null; memory vault is not persistent', () => {
    const m = new BackupPasswordManager(memoryBackupPasswordVault());
    expect(m.status()).toEqual({ state: 'NOT_SET', persistent: false, storageAvailable: true, changedAt: null });
    expect(m.current()).toBeNull();
  });

  it('first set needs acknowledgement, a strong password and a matching confirmation; nothing stored on refusal', async () => {
    const { vault, stored } = fakeVault();
    const m = new BackupPasswordManager(vault);
    expect(await code(m.set({ newPassword: GOOD, confirmPassword: GOOD, acknowledged: false }))).toBe('ACKNOWLEDGEMENT_REQUIRED');
    expect(await code(m.set({ newPassword: GOOD, confirmPassword: GOOD, acknowledged: 'yes' }))).toBe('ACKNOWLEDGEMENT_REQUIRED');
    expect(await code(m.set({ newPassword: 'weak', confirmPassword: 'weak', acknowledged: true }))).toBe('PASSWORD_WEAK');
    expect(await code(m.set({ newPassword: GOOD, confirmPassword: GOOD + 'x', acknowledged: true }))).toBe('PASSWORD_MISMATCH');
    expect(stored).toEqual([]);
    expect(m.current()).toBeNull();
    expect(await m.set({ newPassword: GOOD, confirmPassword: GOOD, acknowledged: true })).toEqual({ changed: false });
    expect(stored).toEqual([GOOD]);
    expect(m.status().state).toBe('SET');
    expect(m.status().changedAt).toBe('2026-12-20T10:00:00.000Z');
    expect(m.current()).toBe(GOOD);
  });

  it('changing requires the correct current password; a wrong one changes nothing', async () => {
    const { vault, stored } = fakeVault({ initial: { state: 'SET', secret: GOOD, storageAvailable: true } });
    const m = new BackupPasswordManager(vault);
    expect(await code(m.set({ newPassword: OTHER, confirmPassword: OTHER, acknowledged: true }))).toBe('CURRENT_PASSWORD_REQUIRED');
    expect(await code(m.set({ newPassword: OTHER, confirmPassword: OTHER, currentPassword: 'Wrong-password 1', acknowledged: true }))).toBe('CURRENT_PASSWORD_WRONG');
    expect(m.current()).toBe(GOOD);
    expect(stored).toEqual([]);
    expect(await m.set({ newPassword: OTHER, confirmPassword: OTHER, currentPassword: GOOD, acknowledged: true })).toEqual({ changed: true });
    expect(m.current()).toBe(OTHER);
  });

  it('a failed save keeps the previous password; unexpected errors become STORAGE_FAILED', async () => {
    for (const fail of ['STORAGE_FAILED', 'raw'] as const) {
      const m = new BackupPasswordManager(fakeVault({ initial: { state: 'SET', secret: GOOD, storageAvailable: true }, fail }).vault);
      expect(await code(m.set({ newPassword: OTHER, confirmPassword: OTHER, currentPassword: GOOD, acknowledged: true }))).toBe('STORAGE_FAILED');
      expect(m.current()).toBe(GOOD);
      expect(m.status().state).toBe('SET');
    }
  });

  it('no secure storage: refused before anything is sent to the vault', async () => {
    const { vault, stored } = fakeVault({ initial: { state: 'NOT_SET', storageAvailable: false } });
    const m = new BackupPasswordManager(vault);
    expect(await code(m.set({ newPassword: GOOD, confirmPassword: GOOD, acknowledged: true }))).toBe('STORAGE_UNAVAILABLE');
    expect(stored).toEqual([]);
  });

  it('UNREADABLE: no backup password until set again (no current password needed, acknowledgement still required)', async () => {
    const m = new BackupPasswordManager(fakeVault({ initial: { state: 'UNREADABLE', storageAvailable: true } }).vault);
    expect(m.current()).toBeNull();
    expect(m.status().state).toBe('UNREADABLE');
    expect(await code(m.set({ newPassword: GOOD, confirmPassword: GOOD, acknowledged: false }))).toBe('ACKNOWLEDGEMENT_REQUIRED');
    await m.set({ newPassword: GOOD, confirmPassword: GOOD, acknowledged: true });
    expect(m.current()).toBe(GOOD);
  });

  it('a second save while one is running is refused (BUSY)', async () => {
    let release!: () => void;
    const vault: BackupPasswordVault = { persistent: true, initial: () => ({ state: 'NOT_SET', storageAvailable: true }), store: () => new Promise((r) => { release = () => r({ changedAt: null }); }) };
    const m = new BackupPasswordManager(vault);
    const first = m.set({ newPassword: GOOD, confirmPassword: GOOD, acknowledged: true });
    expect(await code(m.set({ newPassword: OTHER, confirmPassword: OTHER, acknowledged: true }))).toBe('BUSY');
    release();
    await first;
    expect(m.current()).toBe(GOOD);
  });

  it('error messages never contain the password', async () => {
    const m = new BackupPasswordManager(fakeVault({ initial: { state: 'SET', secret: GOOD, storageAvailable: true } }).vault);
    try { await m.set({ newPassword: OTHER, confirmPassword: OTHER, currentPassword: 'Wrong-password 1', acknowledged: true }); } catch (e: any) {
      expect(e.message).not.toContain(GOOD);
      expect(e.message).not.toContain(OTHER);
      expect(e.message).not.toContain('Wrong-password 1');
    }
  });
});

describe('desktop-app vault (parentPort protocol)', () => {
  function fakePort() {
    const sent: any[] = [];
    let handler: ((e: any) => void) | null = null;
    return {
      sent,
      reply: (m: any) => handler?.({ data: m }),
      port: { postMessage: (m: unknown) => { sent.push(m); }, on: (_: 'message', fn: (e: any) => void) => { handler = fn; } },
    };
  }

  it('reads the startup state; malformed or missing startup data fails closed (NOT_SET, no storage)', () => {
    const p = fakePort();
    const at = '2026-12-01T09:00:00.000Z';
    expect(parentPortBackupPasswordVault(p.port, { state: 'SET', secret: GOOD, storageAvailable: true, changedAt: at }).initial()).toEqual({ state: 'SET', secret: GOOD, storageAvailable: true, changedAt: at });
    expect(parentPortBackupPasswordVault(p.port, { state: 'SET', secret: GOOD, storageAvailable: true }).initial()).toEqual({ state: 'SET', secret: GOOD, storageAvailable: true, changedAt: null });
    expect(parentPortBackupPasswordVault(p.port, { state: 'SET', secret: GOOD, storageAvailable: true, changedAt: 'yesterday' }).initial().changedAt).toBeNull();
    expect(parentPortBackupPasswordVault(p.port, { state: 'UNREADABLE', storageAvailable: true }).initial()).toEqual({ state: 'UNREADABLE', secret: undefined, storageAvailable: true, changedAt: null });
    expect(parentPortBackupPasswordVault(p.port, undefined).initial()).toEqual({ state: 'NOT_SET', secret: undefined, storageAvailable: false, changedAt: null });
    expect(parentPortBackupPasswordVault(p.port, { state: 'SET', secret: '' }).initial()).toEqual({ state: 'NOT_SET', secret: undefined, storageAvailable: false, changedAt: null });
  });

  it('store: sends one request and resolves on the matching reply; a failure reply rejects with its code', async () => {
    const p = fakePort();
    const v = parentPortBackupPasswordVault(p.port, { state: 'NOT_SET', storageAvailable: true });
    const ok = v.store(GOOD);
    expect(p.sent).toHaveLength(1);
    expect(p.sent[0]).toMatchObject({ type: 'backup-password:store', secret: GOOD });
    p.reply({ type: 'backup-password:stored', id: 'someone-else', ok: true }); // ignored
    p.reply({ type: 'backup-password:stored', id: p.sent[0].id, ok: true, changedAt: '2026-12-20T10:00:00.000Z' });
    expect(await ok).toEqual({ changedAt: '2026-12-20T10:00:00.000Z' });
    const bad = v.store(OTHER);
    p.reply({ type: 'backup-password:stored', id: p.sent[1].id, ok: false, code: 'STORAGE_UNAVAILABLE' });
    expect(await code(bad)).toBe('STORAGE_UNAVAILABLE');
  });

  it('store: no reply within the timeout -> STORAGE_UNCONFIRMED (maybe stored); a late answer is passed on once', async () => {
    const p = fakePort();
    const v = parentPortBackupPasswordVault(p.port, { state: 'NOT_SET', storageAvailable: true }, 50);
    const lateAnswers: unknown[] = [];
    expect(await code(v.store(GOOD, (r) => lateAnswers.push(r)))).toBe('STORAGE_UNCONFIRMED');
    p.reply({ type: 'backup-password:stored', id: p.sent[0].id, ok: true, changedAt: '2026-12-20T10:00:00.000Z' });
    p.reply({ type: 'backup-password:stored', id: p.sent[0].id, ok: true }); // a duplicate is ignored
    expect(lateAnswers).toEqual([{ ok: true, changedAt: '2026-12-20T10:00:00.000Z' }]);
  });

  it('M-1: store passes the sequence number to the desktop app with the request', async () => {
    const p = fakePort();
    const v = parentPortBackupPasswordVault(p.port, { state: 'NOT_SET', storageAvailable: true });
    const a = v.store(GOOD, undefined, 4);
    expect(p.sent[0]).toMatchObject({ type: 'backup-password:store', secret: GOOD, seq: 4 });
    p.reply({ type: 'backup-password:stored', id: p.sent[0].id, ok: true, changedAt: '2026-12-20T10:00:00.000Z' });
    await a;
  });

  it('store: a message that cannot be sent is definitely not stored (STORAGE_FAILED)', async () => {
    const v = parentPortBackupPasswordVault({ postMessage: () => { throw new Error('closed'); }, on: () => undefined }, { state: 'NOT_SET', storageAvailable: true }, 50);
    expect(await code(v.store(GOOD))).toBe('STORAGE_FAILED');
  });
});

describe('DATA-001: a save that cannot be confirmed never leaves an ambiguous password in use', () => {
  /** a vault whose saves never answer in time; the test delivers the late answer */
  function unconfirmedVault(initial: ReturnType<BackupPasswordVault['initial']>) {
    const lates: Array<(r: any) => void> = [];
    const vault: BackupPasswordVault = {
      persistent: true,
      initial: () => initial,
      store: async (_s, onLate) => { if (onLate) lates.push(onLate); throw new BackupPasswordError('STORAGE_UNCONFIRMED'); },
    };
    return { vault, lates };
  }
  const SET_GOOD = { state: 'SET' as const, secret: GOOD, storageAvailable: true, changedAt: '2026-12-01T09:00:00.000Z' };

  it('no confirmation -> UNCERTAIN: no password is used for backups', async () => {
    const { vault } = unconfirmedVault(SET_GOOD);
    const m = new BackupPasswordManager(vault);
    expect(await code(m.set({ newPassword: OTHER, confirmPassword: OTHER, currentPassword: GOOD, acknowledged: true }))).toBe('STORAGE_UNCONFIRMED');
    expect(m.status().state).toBe('UNCERTAIN');
    expect(m.current()).toBeNull();
  });

  it('a late "stored" answer makes the NEW password current, with its time', async () => {
    const { vault, lates } = unconfirmedVault(SET_GOOD);
    const logs: string[] = [];
    const m = new BackupPasswordManager(vault, (l) => logs.push(l));
    await code(m.set({ newPassword: OTHER, confirmPassword: OTHER, currentPassword: GOOD, acknowledged: true }));
    lates[0]({ ok: true, changedAt: '2026-12-20T11:00:00.000Z' });
    expect(m.status()).toMatchObject({ state: 'SET', changedAt: '2026-12-20T11:00:00.000Z' });
    expect(m.current()).toBe(OTHER);
    expect(logs.join('\n')).not.toContain(OTHER);
  });

  it('a late "failed" answer restores the PREVIOUS password and time', async () => {
    const { vault, lates } = unconfirmedVault(SET_GOOD);
    const m = new BackupPasswordManager(vault);
    await code(m.set({ newPassword: OTHER, confirmPassword: OTHER, currentPassword: GOOD, acknowledged: true }));
    lates[0]({ ok: false });
    expect(m.status()).toMatchObject({ state: 'SET', changedAt: '2026-12-01T09:00:00.000Z' });
    expect(m.current()).toBe(GOOD);
  });

  it('from NOT_SET, a late failure returns to NOT_SET', async () => {
    const { vault, lates } = unconfirmedVault({ state: 'NOT_SET', storageAvailable: true });
    const m = new BackupPasswordManager(vault);
    await code(m.set({ newPassword: GOOD, confirmPassword: GOOD, acknowledged: true }));
    expect(m.status().state).toBe('UNCERTAIN');
    lates[0]({ ok: false });
    expect(m.status().state).toBe('NOT_SET');
    expect(m.current()).toBeNull();
  });

  it('UNCERTAIN: setting again needs no current password (it is unknown) but still the acknowledgement; a stale late answer is ignored', async () => {
    const answers: Array<'unconfirmed' | 'ok'> = ['unconfirmed', 'ok'];
    const lates: Array<(r: any) => void> = [];
    const vault: BackupPasswordVault = {
      persistent: true,
      initial: () => SET_GOOD,
      store: async (_s, onLate) => {
        if (answers.shift() === 'unconfirmed') { if (onLate) lates.push(onLate); throw new BackupPasswordError('STORAGE_UNCONFIRMED'); }
        return { changedAt: '2026-12-20T12:00:00.000Z' };
      },
    };
    const m = new BackupPasswordManager(vault);
    await code(m.set({ newPassword: OTHER, confirmPassword: OTHER, currentPassword: GOOD, acknowledged: true }));
    expect(m.status().state).toBe('UNCERTAIN');
    expect(await code(m.set({ newPassword: 'Third-Secret 333', confirmPassword: 'Third-Secret 333', acknowledged: false }))).toBe('ACKNOWLEDGEMENT_REQUIRED');
    await m.set({ newPassword: 'Third-Secret 333', confirmPassword: 'Third-Secret 333', acknowledged: true });
    expect(m.current()).toBe('Third-Secret 333');
    // a late "failed" answer to the first, superseded save must not change anything (M-1: a late "stored" answer
    // after a newer save took effect makes the state UNCERTAIN instead; see the ORDER_CONFLICT test)
    lates[0]({ ok: false });
    expect(m.current()).toBe('Third-Secret 333');
    expect(m.status().changedAt).toBe('2026-12-20T12:00:00.000Z');
  });

  it('a definite failure while UNCERTAIN keeps UNCERTAIN (still unknown which password is stored)', async () => {
    const answers: Array<'unconfirmed' | 'fail'> = ['unconfirmed', 'fail'];
    const vault: BackupPasswordVault = {
      persistent: true,
      initial: () => SET_GOOD,
      store: async () => { throw new BackupPasswordError(answers.shift() === 'unconfirmed' ? 'STORAGE_UNCONFIRMED' : 'STORAGE_FAILED'); },
    };
    const m = new BackupPasswordManager(vault);
    await code(m.set({ newPassword: OTHER, confirmPassword: OTHER, currentPassword: GOOD, acknowledged: true }));
    expect(await code(m.set({ newPassword: OTHER, confirmPassword: OTHER, acknowledged: true }))).toBe('STORAGE_FAILED');
    expect(m.status().state).toBe('UNCERTAIN');
    expect(m.current()).toBeNull();
  });
});

describe('DATA-001: late settlement is audited, without secrets', () => {
  const SET_GOOD = { state: 'SET' as const, secret: GOOD, storageAvailable: true, changedAt: '2026-12-01T09:00:00.000Z' };
  /** a vault whose first save never answers in time (the test delivers the late answer); later saves succeed */
  function vaultWithLate() {
    const lates: Array<(r: any) => void> = [];
    let calls = 0;
    const vault: BackupPasswordVault = {
      persistent: true,
      initial: () => SET_GOOD,
      store: async (_s, onLate) => {
        if (calls++ === 0) { if (onLate) lates.push(onLate); throw new BackupPasswordError('STORAGE_UNCONFIRMED'); }
        return { changedAt: '2026-12-20T12:00:00.000Z' };
      },
    };
    return { vault, lates };
  }
  /** what the server writes for a settlement: the fixed audit entry plus who started the save */
  function harness() {
    const audits: Array<{ action: string; description: string; context: unknown }> = [];
    const logs: string[] = [];
    const { vault, lates } = vaultWithLate();
    const m = new BackupPasswordManager(vault, (l) => logs.push(l), (outcome, context) => {
      const a = lateSettlementAudit(outcome);
      audits.push({ action: a.action, description: a.description, context });
    });
    return { m, lates, audits, logs };
  }
  const CTX = { userId: 7, fullName: 'Owner' };

  it('a late "stored" answer writes BACKUP_PASSWORD_LATE_CONFIRMED once, with the context of the save', async () => {
    const { m, lates, audits } = harness();
    await code(m.set({ newPassword: OTHER, confirmPassword: OTHER, currentPassword: GOOD, acknowledged: true }, CTX));
    expect(audits).toEqual([]);
    lates[0]({ ok: true, changedAt: '2026-12-20T11:00:00.000Z' });
    expect(audits).toEqual([{ ...LATE_SETTLEMENT_AUDIT.STORED, context: CTX }]);
    expect(m.current()).toBe(OTHER);
  });

  it('a late "failed" answer writes BACKUP_PASSWORD_LATE_FAILED once, with the context of the save', async () => {
    const { m, lates, audits } = harness();
    await code(m.set({ newPassword: OTHER, confirmPassword: OTHER, currentPassword: GOOD, acknowledged: true }, CTX));
    lates[0]({ ok: false });
    expect(audits).toEqual([{ ...LATE_SETTLEMENT_AUDIT.FAILED, context: CTX }]);
    expect(m.current()).toBe(GOOD);
  });

  it('M-1: a late "failed" answer for a superseded save is neither applied nor audited (generation guard)', async () => {
    const { m, lates, audits } = harness();
    await code(m.set({ newPassword: OTHER, confirmPassword: OTHER, currentPassword: GOOD, acknowledged: true }, CTX));
    await m.set({ newPassword: 'Third-Secret 333', confirmPassword: 'Third-Secret 333', acknowledged: true }, { userId: 8 });
    lates[0]({ ok: false });
    expect(audits).toEqual([]);
    expect(m.current()).toBe('Third-Secret 333');
  });

  it('M-1: a late "stored" answer for an older save AFTER a newer save took effect -> UNCERTAIN, audited as ORDER_CONFLICT', async () => {
    const { m, lates, audits, logs } = harness();
    await code(m.set({ newPassword: OTHER, confirmPassword: OTHER, currentPassword: GOOD, acknowledged: true }, CTX));
    await m.set({ newPassword: 'Third-Secret 333', confirmPassword: 'Third-Secret 333', acknowledged: true }, { userId: 8 });
    expect(m.current()).toBe('Third-Secret 333');
    lates[0]({ ok: true, changedAt: '2026-12-20T11:00:00.000Z' });
    // the file may now hold the older password: neither is used
    expect(m.status().state).toBe('UNCERTAIN');
    expect(m.current()).toBeNull();
    expect(audits).toEqual([{ ...LATE_SETTLEMENT_AUDIT.ORDER_CONFLICT, context: CTX }]);
    expect(logs.join('\n')).toContain('older backup password save was confirmed after a newer one');
    for (const secret of [GOOD, OTHER, 'Third-Secret 333']) expect(JSON.stringify({ audits, logs })).not.toContain(secret);
    // setting again settles it (no current password needed: it is unknown)
    await m.set({ newPassword: 'Fourth-Secret 44', confirmPassword: 'Fourth-Secret 44', acknowledged: true });
    expect(m.current()).toBe('Fourth-Secret 44');
  });

  it('M-1: an older answer that arrives while the newer save is still running is ignored; the newer save then takes effect', async () => {
    const lates: Array<(r: any) => void> = [];
    let release!: () => void;
    let calls = 0;
    const vault: BackupPasswordVault = {
      persistent: true,
      initial: () => SET_GOOD,
      store: (_s, onLate) => {
        if (calls++ === 0) { if (onLate) lates.push(onLate); return Promise.reject(new BackupPasswordError('STORAGE_UNCONFIRMED')); }
        return new Promise((r) => { release = () => r({ changedAt: '2026-12-20T12:00:00.000Z' }); });
      },
    };
    const audits: string[] = [];
    const m = new BackupPasswordManager(vault, () => undefined, (o) => { audits.push(o); });
    await code(m.set({ newPassword: OTHER, confirmPassword: OTHER, currentPassword: GOOD, acknowledged: true }));
    const second = m.set({ newPassword: 'Third-Secret 333', confirmPassword: 'Third-Secret 333', acknowledged: true });
    lates[0]({ ok: true, changedAt: '2026-12-20T11:00:00.000Z' }); // the desktop app wrote the older save first, as it must
    expect(m.status().state).toBe('UNCERTAIN');
    release();
    await second;
    expect(m.status()).toMatchObject({ state: 'SET', changedAt: '2026-12-20T12:00:00.000Z' });
    expect(m.current()).toBe('Third-Secret 333');
    expect(audits).toEqual([]);
  });

  it('M-1: every save is sent with an increasing sequence number', async () => {
    const seqs: Array<number | undefined> = [];
    const vault: BackupPasswordVault = {
      persistent: true,
      initial: () => ({ state: 'NOT_SET', storageAvailable: true }),
      store: async (_s, _l, seq) => { seqs.push(seq); if (seqs.length === 2) throw new BackupPasswordError('STORAGE_FAILED'); return { changedAt: null }; },
    };
    const m = new BackupPasswordManager(vault);
    await m.set({ newPassword: GOOD, confirmPassword: GOOD, acknowledged: true });
    expect(await code(m.set({ newPassword: OTHER, confirmPassword: OTHER, currentPassword: GOOD, acknowledged: true }))).toBe('STORAGE_FAILED');
    await m.set({ newPassword: OTHER, confirmPassword: OTHER, currentPassword: GOOD, acknowledged: true });
    expect(seqs).toEqual([1, 2, 3]);
  });

  it('M-1: the ORDER_CONFLICT audit text is fixed and contains no secret', () => {
    expect(lateSettlementAudit('ORDER_CONFLICT')).toEqual(LATE_SETTLEMENT_AUDIT.ORDER_CONFLICT);
    expect(LATE_SETTLEMENT_AUDIT.ORDER_CONFLICT.action).toBe('BACKUP_PASSWORD_ORDER_CONFLICT');
  });

  it('a failing audit writer never changes the settled state', async () => {
    const { vault, lates } = vaultWithLate();
    const m = new BackupPasswordManager(vault, () => undefined, () => { throw new Error('audit store down'); });
    await code(m.set({ newPassword: OTHER, confirmPassword: OTHER, currentPassword: GOOD, acknowledged: true }));
    lates[0]({ ok: true, changedAt: null });
    expect(m.status().state).toBe('SET');
    expect(m.current()).toBe(OTHER);
  });

  it('no password appears in any audit entry, audit text or log line', async () => {
    for (const ok of [true, false]) {
      const { m, lates, audits, logs } = harness();
      await code(m.set({ newPassword: OTHER, confirmPassword: OTHER, currentPassword: GOOD, acknowledged: true }, CTX));
      lates[0](ok ? { ok: true, changedAt: null } : { ok: false });
      const everything = JSON.stringify({ audits, logs, fixed: LATE_SETTLEMENT_AUDIT });
      for (const secret of [GOOD, OTHER]) expect(everything).not.toContain(secret);
      expect(audits).toHaveLength(1);
    }
  });
});
