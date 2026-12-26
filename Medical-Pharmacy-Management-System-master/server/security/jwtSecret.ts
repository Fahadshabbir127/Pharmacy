/**
 * Per-installation JWT signing secret (C8).
 * The original app fell back to a secret published in its source code, so anyone could
 * forge tokens.
 *
 * Desktop app (Phase 1 ownership): the secret is created and kept by the Electron main process, encrypted with
 * safeStorage (DPAPI on Windows) in data/jwt.enc, and handed to this backend ONLY in the in-memory startup message
 * (never the environment, a command line or a plain file). Without it the backend refuses to start.
 * Without the desktop app (development, unit and characterization tests): JWT_SECRET from the environment if set
 * (test builds only, see server/buildFlags.ts), otherwise a random 64-byte secret stored in the data directory.
 * Changing the secret invalidates existing sessions: users simply sign in again.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { TEST_HOOKS, testEnv } from '../buildFlags';

/** A secret handed over by the desktop app: 128 hex characters (64 random bytes). */
export const DESKTOP_JWT_SECRET = /^[0-9a-f]{128}$/;

export interface JwtSecretOptions {
  /** the secret from the desktop app's startup message */
  provided?: unknown;
  /** true when the backend runs under the desktop app (an Electron utilityProcess with a parent port) */
  desktop?: boolean;
}

export function loadOrCreateJwtSecret(dataDir: string, opts: JwtSecretOptions = {}): string {
  if (opts.provided !== undefined || opts.desktop || !TEST_HOOKS) {
    // desktop app, or a production bundle: only the secret from the startup message is accepted
    if (typeof opts.provided === 'string' && DESKTOP_JWT_SECRET.test(opts.provided)) return opts.provided;
    throw new Error('JWT_SECRET_MISSING: the desktop app did not provide the signing secret; the backend does not start.');
  }
  const fromEnv = testEnv('JWT_SECRET');
  if (fromEnv && fromEnv.length >= 32) return fromEnv;
  const file = path.join(dataDir, 'jwt.secret');
  fs.mkdirSync(dataDir, { recursive: true });
  if (fs.existsSync(file)) {
    const s = fs.readFileSync(file, 'utf8').trim();
    if (s.length >= 64) return s;
  }
  const secret = crypto.randomBytes(64).toString('hex');
  fs.writeFileSync(file, secret, { mode: 0o600 });
  return secret;
}
