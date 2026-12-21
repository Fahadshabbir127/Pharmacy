/**
 * Module 9 Group A: the backup password, kept by the Electron main process.
 *
 * File: <data root>/backup-password.enc = JSON { v: 1, enc: <base64 safeStorage ciphertext>, changedAt: <ISO time> }. safeStorage uses DPAPI
 * on Windows, bound to the Windows account that runs the app. There is NO plain-text fallback: if encryption is not
 * available, the password is not saved at all (the backend reports STORAGE_UNAVAILABLE).
 *
 * The backend (utilityProcess) receives the state in its startup message and asks for a new password to be stored
 * with { type: 'backup-password:store', id, secret }; the reply is { type: 'backup-password:stored', id, ok, code?,
 * changedAt? }, sent only after the new file is complete and in place (DATA-001).
 * The password is never logged (log lines here are fixed texts).
 */
import fs from 'node:fs';
import path from 'node:path';
import { safeStorage } from 'electron';
import { canEncrypt, log, paths } from './store';

export interface BackupPasswordStartup {
  state: 'NOT_SET' | 'SET' | 'UNREADABLE';
  secret?: string;
  storageAvailable: boolean;
  /** when the stored password was last written (files written before DATA-001 have none) */
  changedAt?: string | null;
}

const isoOrNull = (v: unknown): string | null => (typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/.test(v) ? v : null);

const MAX_FILE_BYTES = 64 * 1024;

/** Read and decrypt the stored backup password (never throws). */
export async function loadBackupPassword(): Promise<BackupPasswordStartup> {
  const storageAvailable = await canEncrypt();
  let raw: string;
  try {
    const st = fs.lstatSync(paths.backupPassword());
    if (!st.isFile() || st.size > MAX_FILE_BYTES) {
      log('backup', 'stored backup password file is not a regular file; treated as unreadable');
      return { state: 'UNREADABLE', storageAvailable };
    }
    raw = fs.readFileSync(paths.backupPassword(), 'utf8');
  } catch (e: any) {
    if (e?.code === 'ENOENT') return { state: 'NOT_SET', storageAvailable };
    log('backup', 'stored backup password could not be read');
    return { state: 'UNREADABLE', storageAvailable };
  }
  let changedAt: string | null = null;
  try {
    const v = JSON.parse(raw);
    changedAt = isoOrNull(v?.changedAt);
    if (!v || v.v !== 1 || typeof v.enc !== 'string' || !storageAvailable) throw new Error('unusable');
    const secret = (await safeStorage.decryptStringAsync(Buffer.from(v.enc, 'base64'))).result;
    if (typeof secret !== 'string' || secret.length === 0) throw new Error('empty');
    return { state: 'SET', secret, storageAvailable, changedAt };
  } catch {
    log('backup', 'stored backup password could not be decrypted (another Windows account or damaged file)');
    return { state: 'UNREADABLE', storageAvailable, changedAt };
  }
}

/** Encrypt and store a new backup password (replaces the previous one only after the new file is complete). */
export async function storeBackupPassword(secret: unknown): Promise<{ ok: true; changedAt: string } | { ok: false; code: 'STORAGE_UNAVAILABLE' | 'STORAGE_FAILED' }> {
  if (typeof secret !== 'string' || secret.length === 0 || secret.length > 1024) return { ok: false, code: 'STORAGE_FAILED' };
  if (!(await canEncrypt())) {
    log('backup', 'backup password not saved: secure storage is not available');
    return { ok: false, code: 'STORAGE_UNAVAILABLE' };
  }
  const file = paths.backupPassword();
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    const enc = (await safeStorage.encryptStringAsync(secret)).toString('base64');
    const changedAt = new Date().toISOString();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify({ v: 1, enc, changedAt }));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
    log('backup', 'backup password saved (encrypted)');
    return { ok: true, changedAt };
  } catch {
    try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
    log('backup', 'backup password could not be saved');
    return { ok: false, code: 'STORAGE_FAILED' };
  }
}
