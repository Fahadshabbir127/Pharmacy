/**
 * Phase 1 ownership: the backend's JWT signing secret, kept by the main process.
 *
 * data/jwt.enc = { "v": 1, "enc": <base64 safeStorage ciphertext> | "plain": <hex, only where safeStorage is
 * unavailable>, "createdAt": <ISO time> }. safeStorage is DPAPI for this Windows account. The decrypted secret goes
 * to the backend only in its in-memory startup message (electron/backend.ts), never the environment or a file.
 *
 * Only called after the ownership gate passed (the registered owner). Rotation (a new secret) signs everybody out
 * and is otherwise harmless, so it is used instead of ever reusing an exposed secret:
 *   - LEGACY_PLAINTEXT  data/jwt.secret from before Phase 1 (a plain file others may have read): a new secret is
 *                       written and verified, THEN the plain file is deleted
 *   - UNREADABLE        jwt.enc exists but cannot be decrypted (another account's or a lost DPAPI key): it is moved
 *                       aside as jwt.enc.unreadable-<time> (never deleted) and a new secret is written
 *   - NEW               no secret yet
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { paths, protect, unprotect, log } from './store';

export type JwtRotation = 'NEW' | 'LEGACY_PLAINTEXT' | 'UNREADABLE';
export interface DesktopJwtSecret { secret: string; rotation: JwtRotation | null }

export const SECRET_HEX = /^[0-9a-f]{128}$/;
const MAX_FILE = 8 * 1024;

export interface JwtKeyDeps {
  dataDir: () => string;
  protect: (s: string) => Promise<{ enc?: string; plain?: string }>;
  unprotect: (p: { enc?: string; plain?: string }) => Promise<string | null>;
  log: (category: string, message: string) => void;
  now: () => Date;
  random: () => string;
}
const defaultDeps: JwtKeyDeps = { dataDir: () => paths.data(), protect, unprotect, log, now: () => new Date(), random: () => crypto.randomBytes(64).toString('hex') };

async function readSecret(file: string, deps: JwtKeyDeps): Promise<string | null> {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size > MAX_FILE) return null;
    const o = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!o || o.v !== 1) return null;
    const s = await deps.unprotect({ enc: typeof o.enc === 'string' ? o.enc : undefined, plain: typeof o.plain === 'string' ? o.plain : undefined });
    return s && SECRET_HEX.test(s) ? s : null;
  } catch { return null; }
}

/** Write a new secret to `file` via an exclusive temporary file and a rename, then read it back. */
async function writeSecret(file: string, deps: JwtKeyDeps): Promise<string> {
  const secret = deps.random();
  if (!SECRET_HEX.test(secret)) throw new Error('JWT_SECRET_GENERATION_FAILED');
  const p = await deps.protect(secret);
  const body = JSON.stringify({ v: 1, ...(p.enc ? { enc: p.enc } : { plain: p.plain }), createdAt: deps.now().toISOString() });
  const tmp = `${file}.tmp-${crypto.randomBytes(8).toString('hex')}`;
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try { fs.writeSync(fd, body); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
  if ((await readSecret(file, deps)) !== secret) throw new Error('JWT_SECRET_VERIFY_FAILED: the new signing secret could not be read back.');
  return secret;
}

export async function loadOrCreateDesktopJwtSecret(deps: JwtKeyDeps = defaultDeps): Promise<DesktopJwtSecret> {
  const dir = deps.dataDir();
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'jwt.enc');
  const legacy = path.join(dir, 'jwt.secret');
  const legacyPresent = fs.existsSync(legacy);
  if (fs.existsSync(file)) {
    const s = await readSecret(file, deps);
    if (s) {
      if (legacyPresent) { fs.rmSync(legacy, { force: true }); deps.log('security', 'removed the old plain signing secret file (jwt.secret)'); }
      return { secret: s, rotation: null };
    }
    const aside = `${file}.unreadable-${deps.now().toISOString().replace(/[:.]/g, '-')}`;
    fs.renameSync(file, aside);
    deps.log('security', 'the signing secret could not be decrypted by this account; it was moved aside and a new one created (users sign in again)');
    const secret = await writeSecret(file, deps);
    if (legacyPresent) fs.rmSync(legacy, { force: true });
    return { secret, rotation: 'UNREADABLE' };
  }
  const secret = await writeSecret(file, deps);
  if (legacyPresent) {
    // only after the new secret was written and read back
    fs.rmSync(legacy, { force: true });
    deps.log('security', 'replaced the old plain signing secret file (jwt.secret) with an encrypted one; users sign in again');
    return { secret, rotation: 'LEGACY_PLAINTEXT' };
  }
  return { secret, rotation: 'NEW' };
}
