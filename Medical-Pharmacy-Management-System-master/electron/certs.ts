/**
 * The per-installation TLS certificate of a standalone/host computer.
 * cert.pem is public; the private key is stored encrypted with safeStorage (DPAPI on Windows)
 * as key.enc, or as key.pem with owner-only permissions where encryption is unavailable.
 *
 * Phase 1 ownership: only called after the ownership gate passed for the registered owner. A certificate is created
 * only when NONE of its files exists. If they exist but the key cannot be used (another account's or a lost DPAPI
 * key, or a half-present set), nothing is deleted or replaced: CertKeyUnreadableError, and an administrator recovery
 * (Phase 2) moves the old files aside and creates a new certificate (LAN clients then pair again).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateCertificate, certificateFingerprint } from '../server/lan/tls';
import { localIPv4Addresses } from '../server/config';
import { paths, protect, unprotect, log } from './store';

export interface LocalCert { cert: string; key: string; fingerprint: string }

export class CertKeyUnreadableError extends Error {
  readonly code = 'CERT_KEY_UNREADABLE';
  constructor() { super('CERT_KEY_UNREADABLE: the stored certificate or its private key cannot be used by this Windows account. Nothing was changed; an administrator recovery is needed.'); }
}

export async function ensureLocalCertificate(dir: string = paths.certs()): Promise<LocalCert> {
  fs.mkdirSync(dir, { recursive: true });
  const certFile = path.join(dir, 'cert.pem');
  const encFile = path.join(dir, 'key.enc');
  const plainFile = path.join(dir, 'key.pem');
  const present = [certFile, encFile, plainFile].filter((f) => fs.existsSync(f));
  if (!present.length) return createLocalCertificate(dir); // first start of this owner: nothing to replace
  if (fs.existsSync(certFile) && (fs.existsSync(encFile) || fs.existsSync(plainFile))) {
    const cert = fs.readFileSync(certFile, 'utf8');
    const key = fs.existsSync(encFile) ? await unprotect({ enc: fs.readFileSync(encFile, 'utf8') }) : fs.readFileSync(plainFile, 'utf8');
    if (key) return { cert, key, fingerprint: certificateFingerprint(cert) };
  }
  log('tls', 'the stored certificate or its private key cannot be used by this account (another account\'s or a lost key, or a missing file); nothing was changed - administrator recovery is needed');
  throw new CertKeyUnreadableError();
}

/** A new certificate when none exists (never replaces or deletes anything). */
async function createLocalCertificate(dir: string): Promise<LocalCert> {
  const c = generateCertificate({ commonName: os.hostname(), hostnames: [os.hostname()], ips: localIPv4Addresses() });
  const p = await protect(c.keyPem);
  if (p.enc) fs.writeFileSync(path.join(dir, 'key.enc'), p.enc, { mode: 0o600, flag: 'wx' });
  else fs.writeFileSync(path.join(dir, 'key.pem'), c.keyPem, { mode: 0o600, flag: 'wx' });
  fs.writeFileSync(path.join(dir, 'cert.pem'), c.certPem, { flag: 'wx' });
  log('tls', `new certificate generated, fingerprint ${c.fingerprint.slice(0, 16)}..., key ${p.enc ? 'encrypted (safeStorage)' : 'stored with owner-only permissions (safeStorage unavailable)'}`);
  return { cert: c.certPem, key: c.keyPem, fingerprint: c.fingerprint };
}

/**
 * Replace the certificate (an explicit action only: the end-to-end tests' rotation check; the Phase 2 administrator
 * recovery moves the old files aside first). Never called automatically at startup.
 */
export async function renewLocalCertificate(): Promise<LocalCert> {
  const dir = paths.certs();
  const c = generateCertificate({ commonName: os.hostname(), hostnames: [os.hostname()], ips: localIPv4Addresses() });
  for (const f of ['cert.pem', 'key.enc', 'key.pem']) fs.rmSync(path.join(dir, f), { force: true });
  const p = await protect(c.keyPem);
  if (p.enc) fs.writeFileSync(path.join(dir, 'key.enc'), p.enc, { mode: 0o600 });
  else fs.writeFileSync(path.join(dir, 'key.pem'), c.keyPem, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'cert.pem'), c.certPem);
  log('tls', `new certificate generated, fingerprint ${c.fingerprint.slice(0, 16)}..., key ${p.enc ? 'encrypted (safeStorage)' : 'stored with owner-only permissions (safeStorage unavailable)'}`);
  return { cert: c.certPem, key: c.keyPem, fingerprint: c.fingerprint };
}
