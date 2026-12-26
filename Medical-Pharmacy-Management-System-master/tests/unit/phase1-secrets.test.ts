/**
 * Phase 1 ownership: the JWT signing secret (main process: electron/jwtKey.ts; backend: server/security/jwtSecret.ts),
 * the certificate that is never deleted automatically (electron/certs.ts), the backend's restricted environment
 * (electron/backend.ts) and the test-only switches (server/buildFlags.ts).
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

vi.mock('electron', () => ({
  app: { getPath: () => { throw new Error('no app in unit tests'); }, getVersion: () => '0.0.0-test' },
  safeStorage: { isAsyncEncryptionAvailable: async () => false },
  utilityProcess: {},
}));

const { loadOrCreateDesktopJwtSecret, SECRET_HEX } = await import('../../electron/jwtKey');
const { ensureLocalCertificate, CertKeyUnreadableError } = await import('../../electron/certs');
const { backendEnv } = await import('../../electron/backend');
const { loadOrCreateJwtSecret, DESKTOP_JWT_SECRET } = await import('../../server/security/jwtSecret');
const { testEnv, TEST_HOOKS } = await import('../../server/buildFlags');

const roots: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bpx-p1-')); roots.push(d); return d; };
afterEach(() => { for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true }); });

const hex = (c: string) => c.repeat(128);
function deps(dir: string, over: Partial<Parameters<typeof loadOrCreateDesktopJwtSecret>[0]> = {}) {
  let n = 0;
  const lines: string[] = [];
  return {
    lines,
    d: {
      dataDir: () => dir,
      // a reversible stand-in for safeStorage (DPAPI): "enc:" + secret; "bad" decrypts to nothing
      protect: async (s: string) => ({ enc: Buffer.from(`enc:${s}`).toString('base64') }),
      unprotect: async (p: { enc?: string; plain?: string }) => {
        if (!p.enc) return p.plain ?? null;
        const t = Buffer.from(p.enc, 'base64').toString();
        return t.startsWith('enc:') ? t.slice(4) : null;
      },
      log: (_c: string, m: string) => { lines.push(m); },
      now: () => new Date('2026-12-26T10:00:00Z'),
      random: () => hex(String(n++ % 10)),
      ...over,
    },
  };
}

describe('desktop JWT secret (main process)', () => {
  it('NEW: creates an encrypted jwt.enc, and the same secret is read next time', async () => {
    const dir = tmp();
    const { d } = deps(dir);
    const a = await loadOrCreateDesktopJwtSecret(d);
    expect(a.rotation).toBe('NEW');
    expect(a.secret).toMatch(SECRET_HEX);
    const stored = JSON.parse(fs.readFileSync(path.join(dir, 'jwt.enc'), 'utf8'));
    expect(stored.enc).toBeTruthy();
    expect(JSON.stringify(stored)).not.toContain(a.secret); // never stored in plain text when encryption is available
    expect(await loadOrCreateDesktopJwtSecret(d)).toEqual({ secret: a.secret, rotation: null });
    expect(fs.readdirSync(dir).sort()).toEqual(['jwt.enc']); // no temporary file left behind
  });

  it('LEGACY_PLAINTEXT: the old plain jwt.secret is replaced (never imported) and removed only after the new one verified', async () => {
    const dir = tmp();
    const old = 'a'.repeat(128);
    fs.writeFileSync(path.join(dir, 'jwt.secret'), old);
    const r = await loadOrCreateDesktopJwtSecret(deps(dir).d);
    expect(r.rotation).toBe('LEGACY_PLAINTEXT');
    expect(r.secret).not.toBe(old);
    expect(fs.existsSync(path.join(dir, 'jwt.secret'))).toBe(false);
  });

  it('the old plain file stays if the new secret cannot be verified', async () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'jwt.secret'), 'a'.repeat(128));
    const { d } = deps(dir, { unprotect: async () => null });
    await expect(loadOrCreateDesktopJwtSecret(d)).rejects.toThrow(/JWT_SECRET_VERIFY_FAILED/);
    expect(fs.existsSync(path.join(dir, 'jwt.secret'))).toBe(true);
  });

  it('UNREADABLE: an undecryptable jwt.enc is moved aside (never deleted) and replaced', async () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'jwt.enc'), JSON.stringify({ v: 1, enc: Buffer.from('other-account').toString('base64'), createdAt: 'x' }));
    const r = await loadOrCreateDesktopJwtSecret(deps(dir).d);
    expect(r.rotation).toBe('UNREADABLE');
    const names = fs.readdirSync(dir);
    expect(names).toContain('jwt.enc');
    expect(names.some((n) => n.startsWith('jwt.enc.unreadable-'))).toBe(true);
  });
});

describe('backend JWT secret', () => {
  it('the desktop app must provide it; the environment and plain files are not used then', () => {
    const dir = tmp();
    const s = hex('b');
    expect(loadOrCreateJwtSecret(dir, { provided: s, desktop: true })).toBe(s);
    expect(() => loadOrCreateJwtSecret(dir, { desktop: true })).toThrow(/JWT_SECRET_MISSING/);
    expect(() => loadOrCreateJwtSecret(dir, { provided: 'short', desktop: true })).toThrow(/JWT_SECRET_MISSING/);
    const saved = process.env.JWT_SECRET;
    process.env.JWT_SECRET = 'x'.repeat(64);
    try { expect(() => loadOrCreateJwtSecret(dir, { desktop: true })).toThrow(/JWT_SECRET_MISSING/); } finally {
      if (saved === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = saved;
    }
    expect(fs.existsSync(path.join(dir, 'jwt.secret'))).toBe(false);
    expect(DESKTOP_JWT_SECRET.test(s)).toBe(true);
  });
  it('without the desktop app (development and tests) the existing behaviour is unchanged', () => {
    const dir = tmp();
    const a = loadOrCreateJwtSecret(dir);
    expect(fs.existsSync(path.join(dir, 'jwt.secret'))).toBe(true);
    expect(loadOrCreateJwtSecret(dir)).toBe(a);
  });
});

describe('certificate: never deleted or replaced automatically', () => {
  it('a missing certificate is created', async () => {
    const dir = path.join(tmp(), 'certs');
    const c = await ensureLocalCertificate(dir);
    expect(c.fingerprint).toBeTruthy();
    expect(fs.existsSync(path.join(dir, 'cert.pem'))).toBe(true);
    expect((await ensureLocalCertificate(dir)).fingerprint).toBe(c.fingerprint);
  });
  it('an unreadable key or a half-present set: CERT_KEY_UNREADABLE and every file unchanged', async () => {
    for (const files of [{ 'cert.pem': 'CERT', 'key.enc': 'not-decryptable' }, { 'cert.pem': 'CERT' }, { 'key.enc': 'x' }]) {
      const dir = path.join(tmp(), 'certs');
      fs.mkdirSync(dir, { recursive: true });
      for (const [n, t] of Object.entries(files)) fs.writeFileSync(path.join(dir, n), t);
      await expect(ensureLocalCertificate(dir), Object.keys(files).join(',')).rejects.toBeInstanceOf(CertKeyUnreadableError);
      expect(Object.fromEntries(fs.readdirSync(dir).map((n) => [n, fs.readFileSync(path.join(dir, n), 'utf8')]))).toEqual(files);
    }
  });
});

describe('backend environment', () => {
  const base = { SystemRoot: 'C:\\Windows', Path: 'C:\\x', TEMP: 'C:\\t', JWT_SECRET: 'leak', PHARMACY_LOCAL_TOKEN: 'leak', NODE_OPTIONS: '--require evil',
    BRAINTECH_DATA_ROOT: 'C:\\evil', PHARMACY_TEST_TODAY: '2030-01-01', PHARMACY_TLS_KEY_FILE: 'C:\\k', ELECTRON_RUN_AS_NODE: '1' };
  const fixed = { PHARMACY_MODE: 'standalone', PHARMACY_TEST_LEGACY_SEED: '' };
  it('production: only the allow-listed variables and the fixed settings', () => {
    expect(backendEnv(base, fixed, false)).toEqual({ SystemRoot: 'C:\\Windows', Path: 'C:\\x', TEMP: 'C:\\t', ...fixed });
  });
  it('test builds additionally pass the PHARMACY_TEST_* switches (still no secrets)', () => {
    const e = backendEnv(base, fixed, true);
    expect(e.PHARMACY_TEST_TODAY).toBe('2030-01-01');
    for (const k of ['JWT_SECRET', 'PHARMACY_LOCAL_TOKEN', 'NODE_OPTIONS', 'BRAINTECH_DATA_ROOT', 'PHARMACY_TLS_KEY_FILE', 'ELECTRON_RUN_AS_NODE']) expect(e[k], k).toBeUndefined();
  });
});

describe('test-only switches', () => {
  it('are readable in unbundled code (unit tests); production bundles are built with them disabled (scripts/build-electron.mjs)', () => {
    expect(TEST_HOOKS).toBe(true);
    process.env.BPX_UNIT_PROBE = 'on';
    try { expect(testEnv('BPX_UNIT_PROBE')).toBe('on'); } finally { delete process.env.BPX_UNIT_PROBE; }
  });
});
