/**
 * Module 9 M-1: the backup-password writes of the main process, strictly one at a time and in order.
 *
 * Without this, two save requests could be handled at the same time: if the first stalled (e.g. in the encryption
 * call) and the second finished first, the first would then replace the newer file on disk while the backend believed
 * the newer password was in effect.
 *
 * - one queue for the whole app (`chain`, shared across backend restarts): a write that is still running when the
 *   backend restarts finishes before any write of the new backend starts;
 * - each request carries a sequence number from its backend (increasing per backend process); a request whose number
 *   is not higher than one already processed for that backend is refused (STORAGE_FAILED), so an older password can
 *   never be written after a newer one even if messages arrived out of order.
 * No Electron imports (unit-tested); the password is passed through and never logged here.
 */
export type StoreResult = { ok: true; changedAt: string } | { ok: false; code: 'STORAGE_UNAVAILABLE' | 'STORAGE_FAILED' };
export type StoreReply = { type: 'backup-password:stored'; id: string; ok: true; changedAt: string } | { type: 'backup-password:stored'; id: string; ok: false; code: 'STORAGE_UNAVAILABLE' | 'STORAGE_FAILED' };

/** the app-wide write chain (one per BackendSupervisor) */
export interface WriteChain { tail: Promise<unknown> }
export const newWriteChain = (): WriteChain => ({ tail: Promise.resolve() });

/** max time a (re)starting backend waits for backup-password writes still running from before */
export const PENDING_WRITES_WAIT_MS = 30_000;

/**
 * Resolves true once every write queued so far has finished, or false if that takes longer than `ms`. Used before a
 * backend (re)start reads the stored password, so it never starts with a setting that a running write is replacing.
 */
export async function writesSettledWithin(chain: WriteChain, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), ms); });
  try {
    return await Promise.race([chain.tail.then(() => true as const, () => true as const), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A handler for one backend process. Returns the reply for a valid request (or null for a message that is not a store
 * request); replies are produced in the order the requests are written.
 */
export function createPasswordWriteHandler(store: (secret: unknown) => Promise<StoreResult>, chain: WriteChain): (m: any) => Promise<StoreReply> | null {
  let highestSeq = 0; // the highest sequence number processed for this backend
  return (m: any) => {
    if (m?.type !== 'backup-password:store' || typeof m.id !== 'string') return null;
    const id: string = m.id;
    const seq = m.seq;
    const run = async (): Promise<StoreReply> => {
      if (!Number.isSafeInteger(seq) || seq <= highestSeq) return { type: 'backup-password:stored', id, ok: false, code: 'STORAGE_FAILED' };
      highestSeq = seq;
      let r: StoreResult;
      try { r = await store(m.secret); } catch { r = { ok: false, code: 'STORAGE_FAILED' }; }
      return 'code' in r ? { type: 'backup-password:stored', id, ok: false, code: r.code } : { type: 'backup-password:stored', id, ok: true, changedAt: r.changedAt };
    };
    const result = chain.tail.then(run, run);
    chain.tail = result.catch(() => undefined);
    return result;
  };
}
