/**
 * Phase 9A.4: the backup runtime inside the real server (tsx): host-only restore permission (L1), restore under the
 * shared backup lock (fail closed, 409), generic restore errors, startup sweep, the test-only self-test trigger (T1),
 * and backup-aware graceful shutdown.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fork } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { startServer, makeTempDir, Api, PORT } from '../helpers/server';
import { generateCertificate } from '../../server/lan/tls';
import { pinnedJson, pairWithHost } from '../../server/lan/pinnedClient';
import { BackupLock } from '../../server/backup/lock';
import { backupLayout } from '../../server/backup/paths';
import { ensurePrivateDir } from '../../server/backup/privateDir';
import { isPrivateLan } from '../../server/config';

const isWin = process.platform === 'win32';
const TSX_LOADER = pathToFileURL(createRequire(__filename).resolve('tsx')).href;
const LOCAL = 'local-token-' + crypto.randomBytes(16).toString('hex');
const networkAddress = () => Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal)?.address;
const sha = (p: string) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const layoutOf = (workDir: string) => backupLayout(path.join(workDir, 'data'), path.join(workDir, 'data', 'khushi_pharmacy.sqlite'));
const workLeft = (workDir: string) => { const w = layoutOf(workDir).workDir; return fs.existsSync(w) ? fs.readdirSync(w).filter((n) => !n.startsWith('backup.lock')) : []; };
let cert: ReturnType<typeof generateCertificate>;
let certDir: string;
const tlsEnv = () => ({ PHARMACY_TLS_CERT_FILE: path.join(certDir, 'cert.pem'), PHARMACY_TLS_KEY_FILE: path.join(certDir, 'key.pem') });

beforeAll(() => {
  cert = generateCertificate({ commonName: 'backup-runtime-test', hostnames: [os.hostname()] });
  certDir = makeTempDir();
  fs.writeFileSync(path.join(certDir, 'cert.pem'), cert.certPem);
  fs.writeFileSync(path.join(certDir, 'key.pem'), cert.keyPem);
});

async function exportBackup(api: Api) {
  const exp = await api.post('/backup/export', { password: 'Backup123!' });
  expect(exp.status).toBe(200);
  return exp.body;
}

describe('restore permission on this computer (loopback)', () => {
  it('ADMIN and SUPER_ADMIN may restore; STAFF and CUSTOMER may not', async () => {
    const srv = await startServer();
    try {
      const admin = new Api(); await admin.login('admin', 'admin123');
      const backup = await exportBackup(admin);
      const superadmin = new Api(); await superadmin.login('superadmin', 'admin123');
      expect((await superadmin.post('/backup/import', { backupPayload: backup, password: 'Backup123!' })).status).toBe(200);
      expect((await admin.post('/backup/import', { backupPayload: backup, password: 'Backup123!' })).status).toBe(200);
      const before = sha(srv.dbFile);
      for (const [user, pass] of [['staff', 'staff123'], ['03001234567', 'customer123']]) {
        const api = new Api(); await api.login(user, pass);
        const r = await api.post('/backup/import', { backupPayload: backup, password: 'Backup123!' });
        expect(r.status, user).toBe(403);
      }
      const anonymous = await new Api().post('/backup/import', { backupPayload: backup, password: 'Backup123!' });
      expect([401, 403]).toContain(anonymous.status);
      expect(sha(srv.dbFile)).toBe(before);
    } finally {
      await srv.stop();
    }
  }, 120_000);
});

describe('restore is refused for every caller that is not this computer', () => {
  // needs a private LAN address on this machine (as on a pharmacy PC); CI containers often have only a reserved
  // public-range address, which the LAN guard (correctly) refuses before any route
  const lanIp = networkAddress();
  it.skipIf(!lanIp || !isPrivateLan(lanIp))('host mode: paired LAN ADMIN and SUPER_ADMIN get 403 RESTORE_HOST_ONLY; an unpaired caller is refused; the host itself may restore', async () => {
    const ip = lanIp;
    const srv = await startServer({ tlsPin: cert.fingerprint, env: { ...tlsEnv(), PHARMACY_MODE: 'host', PHARMACY_BIND: '0.0.0.0', PHARMACY_LOCAL_TOKEN: LOCAL } });
    try {
      const host = (p: string) => `https://127.0.0.1:${PORT}/api${p}`;
      const lan = (p: string) => `https://${ip}:${PORT}/api${p}`;
      const json = { 'Content-Type': 'application/json' };
      const code = (await pinnedJson(host('/local/host-status'), cert.fingerprint, { headers: { 'x-local-token': LOCAL } })).body.pairing.code;
      const paired = await pairWithHost({ host: '127.0.0.1', port: PORT, code, clientName: 'Counter 1' });
      const clientHeaders = { ...json, 'x-braintech-client': paired.clientToken };
      const login = async (url: (p: string) => string, headers: Record<string, string>, username: string) => {
        const r = await pinnedJson(url('/auth/login'), cert.fingerprint, { method: 'POST', headers, body: JSON.stringify({ username, password: 'admin123' }) });
        expect(r.status, `login ${username}`).toBe(200);
        return r.body.token as string;
      };
      const hostAdmin = await login(host, json, 'admin');
      const backup = (await pinnedJson(host('/backup/export'), cert.fingerprint, { method: 'POST', headers: { ...json, Authorization: `Bearer ${hostAdmin}` }, body: JSON.stringify({ password: 'Backup123!' }) })).body;
      const before = sha(srv.dbFile);
      const restoreBody = JSON.stringify({ backupPayload: backup, password: 'Backup123!' });

      for (const user of ['admin', 'superadmin']) {
        const token = await login(lan, clientHeaders, user); // a paired LAN computer, logged in as ADMIN / SUPER_ADMIN
        const r = await pinnedJson(lan('/backup/import'), cert.fingerprint, { method: 'POST', headers: { ...clientHeaders, Authorization: `Bearer ${token}` }, body: restoreBody });
        expect([r.status, r.body.code], `LAN ${user}`).toEqual([403, 'RESTORE_HOST_ONLY']);
      }
      // a network caller without pairing (even with a valid user token) never reaches the route
      const unpaired = await pinnedJson(lan('/backup/import'), cert.fingerprint, { method: 'POST', headers: { ...json, Authorization: `Bearer ${hostAdmin}` }, body: restoreBody });
      expect(unpaired.status).toBe(401);
      // forwarded headers are not trusted as proof of a local caller
      const token = await login(lan, clientHeaders, 'superadmin');
      const forwarded = await pinnedJson(lan('/backup/import'), cert.fingerprint, { method: 'POST', headers: { ...clientHeaders, Authorization: `Bearer ${token}`, 'X-Forwarded-For': '127.0.0.1', 'X-Real-IP': '127.0.0.1' }, body: restoreBody });
      expect(forwarded.status).toBe(403);
      expect(sha(srv.dbFile)).toBe(before);
      expect(fs.readdirSync(path.join(srv.workDir, 'data')).filter((f) => f.includes('restore'))).toEqual([]);

      // positive control: the host computer itself (loopback, no pairing) may restore
      const ok = await pinnedJson(host('/backup/import'), cert.fingerprint, { method: 'POST', headers: { ...json, Authorization: `Bearer ${hostAdmin}` }, body: restoreBody });
      expect(ok.status).toBe(200);
    } finally {
      await srv.stop();
    }
  }, 120_000);
});

describe('restore from a non-loopback address (any network address; legacy mode lets it past the LAN guard)', () => {
  it('ADMIN and SUPER_ADMIN connecting from the network address get 403 RESTORE_HOST_ONLY, also with forwarded headers claiming 127.0.0.1', async () => {
    const ip = networkAddress();
    expect(ip, 'this test needs a non-loopback IPv4 address').toBeTruthy();
    const srv = await startServer({ tlsPin: cert.fingerprint, env: { ...tlsEnv(), PHARMACY_BIND: '0.0.0.0' } }); // legacy mode (no pairing), HTTPS
    try {
      const json = { 'Content-Type': 'application/json' };
      const url = (h: string, p: string) => `https://${h}:${PORT}/api${p}`;
      const login = async (h: string, username: string) => (await pinnedJson(url(h, '/auth/login'), cert.fingerprint, { method: 'POST', headers: json, body: JSON.stringify({ username, password: 'admin123' }) })).body.token as string;
      const hostAdmin = await login('127.0.0.1', 'admin');
      const backup = (await pinnedJson(url('127.0.0.1', '/backup/export'), cert.fingerprint, { method: 'POST', headers: { ...json, Authorization: `Bearer ${hostAdmin}` }, body: JSON.stringify({ password: 'Backup123!' }) })).body;
      const body = JSON.stringify({ backupPayload: backup, password: 'Backup123!' });
      const before = sha(srv.dbFile);
      for (const user of ['admin', 'superadmin']) {
        const token = await login(ip!, user);
        expect(token, `login ${user} from the network`).toBeTruthy();
        for (const extra of [{}, { 'X-Forwarded-For': '127.0.0.1', 'X-Real-IP': '127.0.0.1', Forwarded: 'for=127.0.0.1' }]) {
          const r = await pinnedJson(url(ip!, '/backup/import'), cert.fingerprint, { method: 'POST', headers: { ...json, ...extra, Authorization: `Bearer ${token}` }, body });
          expect([r.status, r.body.code], `${user} ${JSON.stringify(extra)}`).toEqual([403, 'RESTORE_HOST_ONLY']);
        }
      }
      expect(sha(srv.dbFile)).toBe(before);
      // the same account over loopback (this computer) may restore
      const ok = await pinnedJson(url('127.0.0.1', '/backup/import'), cert.fingerprint, { method: 'POST', headers: { ...json, Authorization: `Bearer ${hostAdmin}` }, body });
      expect(ok.status).toBe(200);
    } finally {
      await srv.stop();
    }
  }, 120_000);
});

describe('restore under the shared backup lock (fail closed)', () => {
  it('while another process holds the backup lock: 409 BACKUP_IN_PROGRESS and nothing changes; afterwards the restore works', async () => {
    const srv = await startServer();
    const admin = new Api(); await admin.login('admin', 'admin123');
    const backup = await exportBackup(admin);
    const layout = layoutOf(srv.workDir);
    fs.mkdirSync(layout.backupsDir, { recursive: true });
    await ensurePrivateDir(layout.workDir);
    const holder = fork(path.join(__dirname, '..', 'helpers', 'backup-lock-holder.ts'), [JSON.stringify({ dataDir: layout.dataDir, dbFile: layout.dbFile, mode: 'hold' })], { execArgv: ['--import', TSX_LOADER], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    try {
      await new Promise<void>((resolve) => holder.on('message', (m: any) => { if (m?.type === 'locked') resolve(); }));
      const before = sha(srv.dbFile);
      const r = await admin.post('/backup/import', { backupPayload: backup, password: 'Backup123!' });
      expect([r.status, r.body.code]).toEqual([409, 'BACKUP_IN_PROGRESS']);
      expect(r.body.error).toMatch(/Your data is unchanged/);
      expect(sha(srv.dbFile)).toBe(before);
      expect(fs.readdirSync(path.join(srv.workDir, 'data')).filter((f) => f.includes('restore'))).toEqual([]);
      expect(fs.readdirSync(layout.backupsDir).filter((f) => f.startsWith('pre-restore-'))).toEqual([]);
      holder.send({ type: 'release' });
      await new Promise<void>((resolve) => holder.once('exit', () => resolve()));
      expect((await admin.post('/backup/import', { backupPayload: backup, password: 'Backup123!' })).status).toBe(200);
      const l = await BackupLock.acquire(layout); l.release(); // released after the restore
    } finally {
      if (holder.exitCode === null && holder.signalCode === null) { holder.kill('SIGKILL'); await new Promise((r) => holder.once('exit', r)); }
      await srv.stop();
    }
  }, 120_000);

  it.skipIf(isWin)('a lock that cannot be verified (the private folder is a symlink): 409 RESTORE_LOCK_UNAVAILABLE, nothing changes', async () => {
    const srv = await startServer();
    try {
      const admin = new Api(); await admin.login('admin', 'admin123');
      const backup = await exportBackup(admin);
      const layout = layoutOf(srv.workDir);
      fs.mkdirSync(layout.backupsDir, { recursive: true });
      const elsewhere = makeTempDir();
      fs.symlinkSync(elsewhere, layout.workDir);
      const before = sha(srv.dbFile);
      const r = await admin.post('/backup/import', { backupPayload: backup, password: 'Backup123!' });
      expect([r.status, r.body.code]).toEqual([409, 'RESTORE_LOCK_UNAVAILABLE']);
      expect(JSON.stringify(r.body)).not.toContain(srv.workDir);
      expect(sha(srv.dbFile)).toBe(before);
      expect(fs.readdirSync(elsewhere)).toEqual([]);
    } finally {
      await srv.stop();
    }
  }, 120_000);
});

describe('generic restore errors', () => {
  it('a wrong password or a broken payload gives a fixed message with a code; no paths or internal details', async () => {
    const srv = await startServer();
    try {
      const admin = new Api(); await admin.login('admin', 'admin123');
      const backup = await exportBackup(admin);
      const wrong = await admin.post('/backup/import', { backupPayload: backup, password: 'wrong-pass1' });
      expect(wrong.status).toBe(400);
      expect(wrong.body).toEqual({ error: 'Decryption failed. Incorrect backup password or corrupted backup file.', code: 'RESTORE_FAILED' });
      const broken = await admin.post('/backup/import', { backupPayload: { ...backup, iv: 'zz' }, password: 'Backup123!' });
      expect(broken.status).toBe(400);
      expect(broken.body.code).toBe('RESTORE_FAILED');
      // a plain SQLite file with a damaged body: fixed text and code, no SQLite exception or integrity-check output
      const damagedFile = path.join(makeTempDir(), 'damaged.sqlite');
      const d = new Database(damagedFile);
      d.exec("CREATE TABLE users (id INTEGER PRIMARY KEY, x TEXT); CREATE TABLE products (id INTEGER PRIMARY KEY, x TEXT);");
      const ins = d.prepare('INSERT INTO products (x) VALUES (?)');
      for (let i = 0; i < 200; i++) ins.run('x'.repeat(200));
      d.close();
      const raw = Buffer.from(fs.readFileSync(damagedFile));
      raw.fill(0x41, 4096 + 8, 4096 * 4); // keep the header page; break the b-tree pages
      fs.rmSync(path.dirname(damagedFile), { recursive: true, force: true });
      const damaged = await admin.post('/backup/import', { backupPayload: raw.toString('base64') });
      expect(damaged.status).toBe(400);
      expect(damaged.body).toEqual({ error: 'The backup file is damaged and was not restored. Your current data is unchanged.', code: 'RESTORE_DAMAGED' });
      for (const r of [wrong, broken, damaged]) {
        const text = JSON.stringify(r.body);
        expect(text).not.toContain(srv.workDir);
        expect(text).not.toMatch(/\bat \w|stack|EVP_|bad decrypt|Error:/);
      }
      expect(srv.logs()).not.toContain('Backup123!');
    } finally {
      await srv.stop();
    }
  }, 120_000);
});

describe('startup sweep and the test-only self-test trigger', () => {
  it('leftovers of an interrupted backup are removed when the server starts; the log has counts, no paths', async () => {
    const workDir = makeTempDir();
    const layout = layoutOf(workDir);
    fs.mkdirSync(layout.backupsDir, { recursive: true });
    await ensurePrivateDir(layout.workDir);
    for (const n of [`${crypto.randomUUID()}.snapshot.tmp`, `${crypto.randomUUID()}.snapshot.tmp-journal`, `${crypto.randomUUID()}.btbackup.partial`]) fs.writeFileSync(path.join(layout.workDir, n), 'plaintext leftover');
    const srv = await startServer({ workDir });
    try {
      expect(workLeft(workDir)).toEqual([]);
      expect(srv.logs()).toMatch(/\[BACKUP\] startup cleanup: removed 3 leftover file\(s\)/);
      expect(srv.logs().split('\n').filter((l) => l.includes('[BACKUP]')).join('\n')).not.toContain(workDir);
    } finally {
      await srv.stop();
    }
  }, 120_000);

  it('without the test variable nothing runs; with it, one backup is made and verified inside the server process', async () => {
    const plain = await startServer();
    try {
      await new Promise((r) => setTimeout(r, 500));
      expect(plain.logs()).not.toContain('BACKUP-SELFTEST');
      expect(fs.existsSync(layoutOf(plain.workDir).encryptedDir)).toBe(false);
    } finally {
      await plain.stop();
    }
    const srv = await startServer({ env: { PHARMACY_TEST_BACKUP_SELFTEST: JSON.stringify({ secret: 'Selftest-Pass 1', mode: 'ok' }) } });
    try {
      const deadline = Date.now() + 60_000;
      while (!/\[BACKUP-SELFTEST\] result/.test(srv.logs())) { if (Date.now() > deadline) throw new Error('no self-test result'); await new Promise((r) => setTimeout(r, 100)); }
      expect(srv.logs()).toMatch(/\[BACKUP-SELFTEST\] result ok name=manual-\S+ verified=true cleanupPending=0/);
      expect(fs.readdirSync(layoutOf(srv.workDir).encryptedDir)).toHaveLength(1);
      expect(srv.logs()).not.toContain('Selftest-Pass 1');
    } finally {
      await srv.stop();
    }
  }, 120_000);
});

describe('backup-aware graceful shutdown', () => {
  it('a shutdown request during a backup cancels it, waits for cleanup and lock release, then closes the database and exits', async () => {
    // a database big enough that the backup is still running when the shutdown request arrives
    const workDir = makeTempDir();
    const first = await startServer({ workDir });
    await first.stop();
    const layout = layoutOf(workDir);
    const big = new Database(layout.dbFile);
    big.exec(`CREATE TABLE bulk_test (b BLOB); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 300) INSERT INTO bulk_test SELECT randomblob(1048576) FROM n;`);
    big.close();

    const srv = await startServer({ workDir, ipc: true, env: { PHARMACY_TEST_BACKUP_SELFTEST: JSON.stringify({ secret: 'Selftest-Pass 1', mode: 'ok' }) } });
    const deadline = Date.now() + 60_000;
    while (!/\[BACKUP-SELFTEST\] stage (snapshot|inspect|encrypt)/.test(srv.logs())) { if (Date.now() > deadline) throw new Error('backup did not start'); await new Promise((r) => setTimeout(r, 20)); }
    const started = Date.now();
    const code = await srv.requestShutdown();
    expect(code).toBe(0);
    expect(Date.now() - started).toBeLessThan(30_000); // within the server's own deadline
    const logs = srv.logs();
    expect(logs).toMatch(/\[BACKUP-SELFTEST\] result failed code=CANCELLED/);
    expect(logs).toMatch(/\[SHUTDOWN\] backup work stopped and cleaned up/);
    expect(logs).not.toMatch(/deadline reached/);
    expect(workLeft(workDir)).toEqual([]);
    expect(fs.existsSync(layout.encryptedDir) ? fs.readdirSync(layout.encryptedDir) : []).toEqual([]);
    const l = await BackupLock.acquire(layout); l.release();
    const check = new Database(layout.dbFile, { readonly: true });
    expect(check.pragma('integrity_check', { simple: true })).toBe('ok');
    check.close();
  }, 180_000);

  it('without backup work the shutdown is as quick as before', async () => {
    const srv = await startServer({ ipc: true });
    const started = Date.now();
    expect(await srv.requestShutdown()).toBe(0);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(srv.logs()).not.toMatch(/backup work/);
  }, 60_000);
});
