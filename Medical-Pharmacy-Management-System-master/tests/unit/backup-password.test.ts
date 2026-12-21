/**
 * Module 9 Group A: the backup password manager (server/backup/backupPassword.ts) and the desktop-app vault protocol.
 * Memory and fake vaults only; nothing is written to disk.
 */
import { describe, it, expect } from 'vitest';
import {
  BackupPasswordError, BackupPasswordManager, isAcceptableBackupPassword, memoryBackupPasswordVault, parentPortBackupPasswordVault,
  type BackupPasswordVault,
} from '../../server/backup/backupPassword';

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
    expect(m.status()).toEqual({ state: 'NOT_SET', persistent: false, storageAvailable: true });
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
    const vault: BackupPasswordVault = { persistent: true, initial: () => ({ state: 'NOT_SET', storageAvailable: true }), store: () => new Promise<void>((r) => { release = r; }) };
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
    expect(parentPortBackupPasswordVault(p.port, { state: 'SET', secret: GOOD, storageAvailable: true }).initial()).toEqual({ state: 'SET', secret: GOOD, storageAvailable: true });
    expect(parentPortBackupPasswordVault(p.port, { state: 'UNREADABLE', storageAvailable: true }).initial()).toEqual({ state: 'UNREADABLE', secret: undefined, storageAvailable: true });
    expect(parentPortBackupPasswordVault(p.port, undefined).initial()).toEqual({ state: 'NOT_SET', secret: undefined, storageAvailable: false });
    expect(parentPortBackupPasswordVault(p.port, { state: 'SET', secret: '' }).initial()).toEqual({ state: 'NOT_SET', secret: undefined, storageAvailable: false });
  });

  it('store: sends one request and resolves on the matching reply; a failure reply rejects with its code', async () => {
    const p = fakePort();
    const v = parentPortBackupPasswordVault(p.port, { state: 'NOT_SET', storageAvailable: true });
    const ok = v.store(GOOD);
    expect(p.sent).toHaveLength(1);
    expect(p.sent[0]).toMatchObject({ type: 'backup-password:store', secret: GOOD });
    p.reply({ type: 'backup-password:stored', id: 'someone-else', ok: true }); // ignored
    p.reply({ type: 'backup-password:stored', id: p.sent[0].id, ok: true });
    await ok;
    const bad = v.store(OTHER);
    p.reply({ type: 'backup-password:stored', id: p.sent[1].id, ok: false, code: 'STORAGE_UNAVAILABLE' });
    expect(await code(bad)).toBe('STORAGE_UNAVAILABLE');
  });

  it('store: no reply within the timeout -> STORAGE_FAILED', async () => {
    const p = fakePort();
    const v = parentPortBackupPasswordVault(p.port, { state: 'NOT_SET', storageAvailable: true }, 50);
    expect(await code(v.store(GOOD))).toBe('STORAGE_FAILED');
  });
});
