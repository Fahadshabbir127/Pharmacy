/**
 * Where data lives and how the desktop configuration is stored.
 *
 * Windows: %ProgramData%\BrainTechPharmacyAI (the CommonApplicationData known folder), owned by ONE designated
 *          Windows account (Phase 1 ownership, electron/ownership.ts). There is no fallback to a per-user folder: a
 *          second, silent database per account is never created. The folder's access rules are set by the elevated
 *          administrator helper (Phase 2); the app never changes them.
 * Others: <userData>/BrainTechPharmacyAI. Test builds only: BRAINTECH_DATA_ROOT (server/buildFlags.ts).
 * The data root is fixed by the ownership gate BEFORE anything is read or written in it (openDataRoot); until then
 * paths.*() throw and log() writes only to this account's own log folder.
 * The installation directory is never used for data.
 *
 * Secrets in config.json (the LAN client token) and the TLS private key are encrypted with
 * Electron safeStorage (DPAPI on Windows) when available.
 */
import fs from 'node:fs';
import path from 'node:path';
import { app, safeStorage } from 'electron';

export type Mode = 'standalone' | 'host' | 'client';

export interface ClientLink {
  address: string;
  port: number;
  fingerprint: string;
  clientId: string;
  hostName: string;
  clientTokenEnc?: string; // safeStorage-encrypted, base64
  clientTokenPlain?: string; // only when safeStorage is unavailable (documented)
}

export interface DesktopConfig {
  version: 1;
  mode: Mode | null;
  hostPort: number;
  computerName: string;
  client?: ClientLink;
}

const DEFAULT_CONFIG: DesktopConfig = { version: 1, mode: null, hostPort: 3747, computerName: '' };

let openedRoot: string | null = null;

/** Called once, by the ownership gate, after it decided OK for this account. */
export function openDataRoot(root: string): void {
  if (openedRoot && openedRoot !== root) throw new Error('The data folder is already open.');
  const exe = path.dirname(app.getPath('exe'));
  if (root === exe || root.startsWith(exe + path.sep)) throw new Error('The data folder must not be inside the installation folder.');
  openedRoot = root;
}

export function dataRootOpen(): boolean { return openedRoot !== null; }

export function dataRoot(): string {
  if (!openedRoot) throw new Error('DATA_ROOT_NOT_OPEN: the ownership check has not passed.');
  return openedRoot;
}

export const paths = {
  data: () => path.join(dataRoot(), 'data'),
  db: () => path.join(dataRoot(), 'data', 'pharmacy.sqlite'),
  backups: () => path.join(dataRoot(), 'data', 'backups'),
  certs: () => path.join(dataRoot(), 'certs'),
  logs: () => path.join(dataRoot(), 'logs'),
  config: () => path.join(dataRoot(), 'config.json'),
  /** Module 9 Group A: the backup password, encrypted with safeStorage (DPAPI on Windows); never stored in plain text */
  backupPassword: () => path.join(dataRoot(), 'backup-password.enc'),
};

export function loadConfig(): DesktopConfig {
  try {
    const raw = JSON.parse(fs.readFileSync(paths.config(), 'utf8'));
    return { ...DEFAULT_CONFIG, ...raw, version: 1 };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

export function saveConfig(cfg: DesktopConfig): void {
  fs.mkdirSync(path.dirname(paths.config()), { recursive: true });
  const tmp = `${paths.config()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, paths.config());
}

export async function canEncrypt(): Promise<boolean> {
  try { return await safeStorage.isAsyncEncryptionAvailable(); } catch { return false; }
}

export async function protect(secret: string): Promise<{ enc?: string; plain?: string }> {
  return (await canEncrypt()) ? { enc: (await safeStorage.encryptStringAsync(secret)).toString('base64') } : { plain: secret };
}

export async function unprotect(p: { enc?: string; plain?: string }): Promise<string | null> {
  if (p.enc) {
    try { return (await safeStorage.decryptStringAsync(Buffer.from(p.enc, 'base64'))).result; } catch { return null; }
  }
  return p.plain ?? null;
}

let logFailures = 0;
/** How many log lines could not be written since the app started (shown in the app's information). */
export function logWriteFailures(): number { return logFailures; }

/**
 * Append-only log with simple size rotation (never logs secrets: callers pass safe messages).
 * Before the ownership gate opened the data folder, lines go to this Windows account's own log folder (gate.log),
 * never into the pharmacy data folder. A failed write never crashes the app, but it is counted and reported once on
 * the standard error stream instead of being silently dropped.
 */
export function log(category: string, message: string): void {
  try {
    const dir = openedRoot ? paths.logs() : app.getPath('logs');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, openedRoot ? 'main.log' : 'gate.log');
    if (fs.existsSync(file) && fs.statSync(file).size > 5 * 1024 * 1024) fs.renameSync(file, `${file}.1`);
    fs.appendFileSync(file, `${new Date().toISOString()} [${app.getVersion()}] [${category}] ${message}\n`);
  } catch (e: any) {
    logFailures++;
    if (logFailures === 1) {
      try { process.stderr.write(`[log] a log line could not be written (${String(e?.code ?? 'error')}); further failures are only counted\n`); } catch { /* nothing else to do */ }
    }
  }
}
