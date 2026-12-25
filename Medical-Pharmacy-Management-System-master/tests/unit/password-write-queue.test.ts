/**
 * Module 9 M-1: the main process writes backup-password saves one at a time, in order (electron/passwordWriteQueue.ts).
 * Fake store functions only; nothing is written to disk and no Electron API is used.
 */
import { describe, it, expect } from 'vitest';
import { createPasswordWriteHandler, newWriteChain, writesSettledWithin, type StoreResult } from '../../electron/passwordWriteQueue';

const req = (id: string, seq: unknown, secret = `secret-${id}`) => ({ type: 'backup-password:store', id, seq, secret });

/** a store whose calls finish only when the test releases them; `disk` is the "file" (last completed write wins) */
function controlledStore() {
  const calls: Array<{ secret: unknown; finish: (r?: StoreResult) => void }> = [];
  const disk: { value: unknown } = { value: null };
  const store = (secret: unknown) => new Promise<StoreResult>((resolve) => {
    calls.push({ secret, finish: (r = { ok: true, changedAt: '2026-12-20T10:00:00.000Z' }) => { if (r.ok) disk.value = secret; resolve(r); } });
  });
  return { store, calls, disk };
}
const flush = () => new Promise((r) => setTimeout(r, 0));

describe('M-1: backup-password write queue', () => {
  it('ignores messages that are not store requests', () => {
    const h = createPasswordWriteHandler(async () => ({ ok: true, changedAt: 'x' }), newWriteChain());
    expect(h({ type: 'listening', port: 1 })).toBeNull();
    expect(h({ type: 'backup-password:store' })).toBeNull();
    expect(h(null)).toBeNull();
  });

  it('a second save is not started until the first has finished, even when the first is slow', async () => {
    const s = controlledStore();
    const h = createPasswordWriteHandler(s.store, newWriteChain());
    const replies: string[] = [];
    void h(req('a', 1))!.then((r) => replies.push(r.id));
    void h(req('b', 2))!.then((r) => replies.push(r.id));
    await flush();
    expect(s.calls.map((c) => c.secret)).toEqual(['secret-a']); // b waits
    s.calls[0].finish();
    await flush();
    expect(s.calls.map((c) => c.secret)).toEqual(['secret-a', 'secret-b']);
    s.calls[1].finish();
    await flush();
    expect(replies).toEqual(['a', 'b']);
    expect(s.disk.value).toBe('secret-b'); // the newer password is the one stored
  });

  it('a request with an older or repeated sequence number is refused and never written', async () => {
    const s = controlledStore();
    const h = createPasswordWriteHandler(s.store, newWriteChain());
    const first = h(req('new', 5))!;
    const older = h(req('old', 3))!;
    const same = h(req('dup', 5))!;
    await flush();
    s.calls[0].finish();
    expect(await first).toEqual({ type: 'backup-password:stored', id: 'new', ok: true, changedAt: '2026-12-20T10:00:00.000Z' });
    expect(await older).toEqual({ type: 'backup-password:stored', id: 'old', ok: false, code: 'STORAGE_FAILED' });
    expect(await same).toEqual({ type: 'backup-password:stored', id: 'dup', ok: false, code: 'STORAGE_FAILED' });
    expect(s.calls).toHaveLength(1);
    expect(s.disk.value).toBe('secret-new');
  });

  it('a missing or invalid sequence number is refused (fail closed)', async () => {
    const s = controlledStore();
    const h = createPasswordWriteHandler(s.store, newWriteChain());
    for (const seq of [undefined, '1', 1.5, Number.NaN, -1, 0]) {
      expect(await h(req(`x${String(seq)}`, seq))!).toMatchObject({ ok: false, code: 'STORAGE_FAILED' });
    }
    expect(s.calls).toHaveLength(0);
  });

  it('a store that throws or fails gives a failure reply and does not block later saves', async () => {
    let n = 0;
    const h = createPasswordWriteHandler(async () => {
      n++;
      if (n === 1) throw new Error('boom');
      if (n === 2) return { ok: false, code: 'STORAGE_UNAVAILABLE' };
      return { ok: true, changedAt: '2026-12-20T10:00:00.000Z' };
    }, newWriteChain());
    expect(await h(req('a', 1))!).toEqual({ type: 'backup-password:stored', id: 'a', ok: false, code: 'STORAGE_FAILED' });
    expect(await h(req('b', 2))!).toEqual({ type: 'backup-password:stored', id: 'b', ok: false, code: 'STORAGE_UNAVAILABLE' });
    expect(await h(req('c', 3))!).toMatchObject({ id: 'c', ok: true });
  });

  it('the queue is shared across backend restarts: a new backend\'s save waits for the old backend\'s save', async () => {
    const s = controlledStore();
    const chain = newWriteChain();
    const oldBackend = createPasswordWriteHandler(s.store, chain);
    const newBackend = createPasswordWriteHandler(s.store, chain); // its own sequence numbers start again at 1
    const a = oldBackend(req('old', 7))!;
    const b = newBackend(req('new', 1))!;
    await flush();
    expect(s.calls).toHaveLength(1);
    s.calls[0].finish();
    await a;
    await flush();
    s.calls[1].finish();
    expect(await b).toMatchObject({ id: 'new', ok: true });
    expect(s.disk.value).toBe('secret-new');
  });

  it('writesSettledWithin: true once queued writes finish, false when they take too long', async () => {
    const chain = newWriteChain();
    expect(await writesSettledWithin(chain, 50)).toBe(true);
    const s = controlledStore();
    const h = createPasswordWriteHandler(s.store, chain);
    void h(req('slow', 1));
    expect(await writesSettledWithin(chain, 20)).toBe(false);
    await flush();
    s.calls[0].finish();
    expect(await writesSettledWithin(chain, 50)).toBe(true);
  });

  it('no reply ever contains the password', async () => {
    const s = controlledStore();
    const h = createPasswordWriteHandler(s.store, newWriteChain());
    const p1 = h(req('a', 1, 'Pharmacy-Backup 2026'))!;
    const p2 = h(req('b', 1, 'Another-Secret 77'))!; // refused
    await flush();
    s.calls[0].finish();
    const all = JSON.stringify([await p1, await p2]);
    expect(all).not.toContain('Pharmacy-Backup 2026');
    expect(all).not.toContain('Another-Secret 77');
  });
});
