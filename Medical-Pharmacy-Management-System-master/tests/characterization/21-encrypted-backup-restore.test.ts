/**
 * Module 9 Group A: encrypted backups over HTTP in the running server (temporary working folders only).
 * - permissions: only a signed-in ADMIN / SUPER_ADMIN on this computer; STAFF, CUSTOMER and anonymous are refused;
 * - backup password: set (acknowledgement, strength, confirmation), change (current password), never returned or logged;
 * - manual backup: refused without a password, runs in the background with progress, a second start is refused,
 *   the result is a VERIFIED history row and the "last verified backup";
 * - restore of a listed backup and of an uploaded .btbackup file: wrong password, damaged and foreign files are refused
 *   with the current data unchanged; a correct restore brings the backed-up data back;
 * - the legacy export/import keeps working.
 */
import { describe, it, expect } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fork } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { startServer, Api, BASE_URL } from '../helpers/server';
import os from 'node:os';
import Database from 'better-sqlite3';
import { backupLayout } from '../../server/backup/paths';
import { openDatabase } from '../../server/db/open';
import { encodeBackup, MIN_CHUNK_SIZE } from '../../server/backup/format';

const TSX_LOADER = pathToFileURL(createRequire(__filename).resolve('tsx')).href;

const PASSWORD = 'Group-A Backup 2026';
const NEW_PASSWORD = 'Group-A Changed 2026';
const sha = (p: string) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const encryptedOf = (workDir: string) => path.join(workDir, 'data', 'backups', 'encrypted');

async function waitForBackup(api: Api, timeoutMs = 90_000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const s = await api.get('/backup/status');
    expect(s.status).toBe(200);
    if (s.body.job.state !== 'RUNNING' && !s.body.busy) return s.body;
    if (Date.now() > deadline) throw new Error('backup did not finish');
    await new Promise((r) => setTimeout(r, 250));
  }
}

async function upload(api: Api, file: Buffer, password: string | null, requestId?: string) {
  const headers: Record<string, string> = { 'Content-Type': 'application/octet-stream', Authorization: `Bearer ${api.token}` };
  if (password !== null) headers['X-Backup-Password'] = Buffer.from(password, 'utf8').toString('base64');
  if (requestId) headers['X-Restore-Request-Id'] = requestId;
  const res = await fetch(`${BASE_URL}/api/backup/restore-upload`, { method: 'POST', headers, body: file });
  const text = await res.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* text */ }
  return { status: res.status, body };
}

/** POST JSON with a restore request id (DATA-002) */
async function postWithId(api: Api, endpoint: string, body: unknown, requestId: string) {
  const res = await fetch(`${BASE_URL}/api${endpoint}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${api.token}`, 'X-Restore-Request-Id': requestId }, body: JSON.stringify(body) });
  const text = await res.text();
  let parsed: any = text;
  try { parsed = JSON.parse(text); } catch { /* text */ }
  return { status: res.status, body: parsed };
}
const outcome = async (api: Api, requestId: string) => api.get(`/backup/restore-status/${requestId}`);

const supplierNames = async (api: Api) => ((await api.get('/suppliers')).body as any[]).map((s) => s.name);

describe('encrypted backups: permissions', () => {
  it('STAFF, CUSTOMER and anonymous callers are refused on every route; nothing is created', async () => {
    const srv = await startServer();
    try {
      for (const [user, pass] of [['staff', 'staff123'], ['03001234567', 'customer123'], [null, null]] as const) {
        const api = new Api();
        if (user) await api.login(user, pass!);
        const results = [
          await api.get('/backup/status'),
          await api.post('/backup/password', { newPassword: PASSWORD, confirmPassword: PASSWORD, acknowledged: true }),
          await api.post('/backup/run', {}),
          await api.post('/backup/restore', { fileName: 'manual-20260101T000000Z-00000000.btbackup', password: PASSWORD }),
        ];
        for (const r of results) expect([401, 403], `${user}`).toContain(r.status);
      }
      expect(fs.existsSync(encryptedOf(srv.workDir))).toBe(false);
    } finally {
      await srv.stop();
    }
  }, 120_000);
});

describe('encrypted backups: password, manual backup, history, restore', () => {
  it('full round trip with every refusal leaving the data unchanged', async () => {
    const srv = await startServer();
    try {
      const admin = new Api(); await admin.login('admin', 'admin123');

      // --- status before anything: no password, no backup, stale
      let st = await admin.get('/backup/status');
      expect(st.status).toBe(200);
      expect(st.body.password).toEqual({ state: 'NOT_SET', persistent: false, storageAvailable: true, changedAt: null });
      expect(st.body.recentRestores).toEqual([]);
      expect(st.body.lastVerified).toBeNull();
      expect(st.body.stale).toBe(true);
      expect(st.body.history).toEqual([]);

      // --- no backup without a password
      expect((await admin.post('/backup/run', {})).body.code).toBe('BACKUP_PASSWORD_REQUIRED');

      // --- password rules
      const setPwd = (b: Record<string, unknown>) => admin.post('/backup/password', b);
      expect((await setPwd({ newPassword: PASSWORD, confirmPassword: PASSWORD })).body.code).toBe('ACKNOWLEDGEMENT_REQUIRED');
      expect((await setPwd({ newPassword: 'short1', confirmPassword: 'short1', acknowledged: true })).body.code).toBe('PASSWORD_WEAK');
      expect((await setPwd({ newPassword: PASSWORD, confirmPassword: 'x' + PASSWORD, acknowledged: true })).body.code).toBe('PASSWORD_MISMATCH');
      const ok = await setPwd({ newPassword: PASSWORD, confirmPassword: PASSWORD, acknowledged: true });
      expect(ok.status).toBe(200);
      expect(ok.body.password.state).toBe('SET');
      expect(Date.parse(ok.body.password.changedAt)).toBeGreaterThan(0);
      expect(JSON.stringify(ok.body)).not.toContain(PASSWORD);
      // changing needs the current password
      expect((await setPwd({ newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD, acknowledged: true })).body.code).toBe('CURRENT_PASSWORD_REQUIRED');
      const wrong = await setPwd({ newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD, currentPassword: 'Not-The-Password 1', acknowledged: true });
      expect([wrong.status, wrong.body.code]).toEqual([403, 'CURRENT_PASSWORD_WRONG']);

      // --- marker A exists at backup time
      expect((await admin.post('/suppliers', { name: 'Marker A (in backup)' })).status).toBe(200);

      // --- manual backup; a second start while running is refused
      const run = await admin.post('/backup/run', {});
      expect(run.status).toBe(202);
      expect(run.body.job.state).toBe('RUNNING');
      const again = await admin.post('/backup/run', {});
      if (again.status !== 202) expect([again.status, again.body.code]).toEqual([409, 'BACKUP_IN_PROGRESS']);
      st = { status: 200, body: await waitForBackup(admin), headers: new Headers() };
      expect(st.body.job.state).toBe('SUCCEEDED');
      expect(st.body.job.fileName).toMatch(/^manual-\d{8}T\d{6}Z-[0-9a-f]{8}\.btbackup$/);
      expect(st.body.lastVerified).toEqual(expect.objectContaining({ kind: 'manual' }));
      expect(st.body.stale).toBe(false);
      const row = st.body.history.find((h: any) => h.fileName === st.body.job.fileName);
      expect(row).toEqual(expect.objectContaining({ status: 'VERIFIED', kind: 'manual', origin: 'ENGINE' }));
      const fileName: string = st.body.job.fileName;
      const backupFile = fs.readFileSync(path.join(encryptedOf(srv.workDir), fileName));

      // --- marker B added after the backup
      expect((await admin.post('/suppliers', { name: 'Marker B (after backup)' })).status).toBe(200);
      const dbBefore = sha(srv.dbFile);

      // --- refusals: data unchanged each time
      const restoreListed = (b: Record<string, unknown>) => admin.post('/backup/restore', b);
      expect((await restoreListed({ fileName, password: 'Wrong-Password 99' })).body.code).toBe('RESTORE_UNREADABLE_WITH_PASSWORD');
      expect((await restoreListed({ fileName })).body.code).toBe('BACKUP_PASSWORD_REQUIRED');
      expect((await restoreListed({ fileName: '../khushi_pharmacy.sqlite', password: PASSWORD })).status).toBe(400);
      expect((await restoreListed({ fileName: 'manual-20200101T000000Z-00000000.btbackup', password: PASSWORD })).status).toBe(404);
      const tampered = Buffer.from(backupFile); tampered[tampered.length - 50] ^= 0x01;
      expect((await upload(admin, tampered, PASSWORD)).body.code).toBe('RESTORE_DAMAGED');
      expect((await upload(admin, Buffer.from('SQLite format 3\0' + 'x'.repeat(200)), PASSWORD)).body.code).toBe('RESTORE_NOT_A_BACKUP');
      expect((await upload(admin, backupFile, null)).body.code).toBe('BACKUP_PASSWORD_REQUIRED');
      expect((await upload(admin, backupFile, 'Wrong-Password 99')).body.code).toBe('RESTORE_UNREADABLE_WITH_PASSWORD');
      expect(sha(srv.dbFile)).toBe(dbBefore);
      expect(await supplierNames(admin)).toEqual(expect.arrayContaining(['Marker A (in backup)', 'Marker B (after backup)']));

      // --- restore the listed backup: marker B is gone, marker A is back
      const idA = crypto.randomUUID();
      const restored = await postWithId(admin, '/backup/restore', { fileName, password: PASSWORD }, idA);
      expect([restored.status, restored.body.code], JSON.stringify(restored.body)).toEqual([200, undefined]);
      expect(restored.body).toEqual({ message: 'Database restored successfully! All data and settings have been restored.' });
      // DATA-002: the outcome is kept under this request's own id (only once every post-swap step was done)
      const recA = (await outcome(admin, idA)).body;
      expect(recA).toEqual(expect.objectContaining({ state: 'SUCCEEDED', code: null, dataState: 'RESTORED' }));
      expect(Date.parse(recA.finishedAt)).toBeGreaterThanOrEqual(Date.parse(recA.receivedAt));

      // DATA-002: a restore refused at the lock (another process holds it; this one passed the "busy" check) gets its
      // own REFUSED record under its own id; the earlier restore's record is untouched
      const layout = backupLayout(path.join(srv.workDir, 'data'), srv.dbFile);
      const holder = fork(path.join(__dirname, '..', 'helpers', 'backup-lock-holder.ts'), [JSON.stringify({ dataDir: layout.dataDir, dbFile: layout.dbFile, mode: 'hold' })], { execArgv: ['--import', TSX_LOADER], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
      const idB = crypto.randomUUID();
      try {
        await new Promise<void>((resolve, reject) => holder.on('message', (m: any) => { if (m?.type === 'locked') resolve(); else if (m?.type === 'error') reject(new Error(`lock holder: ${m.code}`)); }));
        const refused = await postWithId(admin, '/backup/restore', { fileName, password: PASSWORD }, idB);
        expect([refused.status, refused.body.code]).toEqual([409, 'BACKUP_IN_PROGRESS']);
        holder.send({ type: 'release' });
        await new Promise<void>((resolve) => holder.once('exit', () => resolve()));
      } finally {
        if (holder.exitCode === null && holder.signalCode === null) { holder.kill('SIGKILL'); await new Promise((r) => holder.once('exit', r)); }
      }
      expect((await outcome(admin, idB)).body).toEqual(expect.objectContaining({ state: 'REFUSED', code: 'BACKUP_IN_PROGRESS', dataState: 'UNCHANGED' }));
      expect((await outcome(admin, idA)).body).toEqual(recA);
      expect((await admin.get('/backup/status')).body.recentRestores.map((r: any) => r.state)).toEqual(['REFUSED', 'SUCCEEDED']);
      // ids: unknown -> 404, malformed -> 400, reused -> 409 (nothing restored)
      expect((await outcome(admin, crypto.randomUUID())).status).toBe(404);
      expect((await admin.get('/backup/restore-status/not-an-id')).status).toBe(400);
      const reused = await postWithId(admin, '/backup/restore', { fileName, password: PASSWORD }, idA);
      expect([reused.status, reused.body.code]).toEqual([409, 'RESTORE_REQUEST_ID_REUSED']);
      expect((await postWithId(admin, '/backup/restore', { fileName, password: PASSWORD }, 'abc')).body.code).toBe('RESTORE_REQUEST_ID_INVALID');
      // STAFF cannot read restore outcomes
      const staff = new Api(); await staff.login('staff', 'staff123');
      expect((await staff.get(`/backup/restore-status/${idA}`)).status).toBe(403);
      // the history was reconciled inside the restore itself (the restored database did not know this backup yet)
      const listed = async () => (await admin.get('/backup/status')).body.history.some((h: any) => h.fileName === fileName && !h.deletedAt);
      expect(await listed()).toBe(true);
      let names = await supplierNames(admin);
      expect(names).toContain('Marker A (in backup)');
      expect(names).not.toContain('Marker B (after backup)');

      // --- add marker C, then restore the same backup from an uploaded file
      expect((await admin.post('/suppliers', { name: 'Marker C (after restore)' })).status).toBe(200);
      const up = await upload(admin, backupFile, PASSWORD);
      expect([up.status, up.body.code], JSON.stringify(up.body)).toEqual([200, undefined]);
      names = await supplierNames(admin);
      expect(names).toContain('Marker A (in backup)');
      expect(names).not.toContain('Marker C (after restore)');

      // --- history after the restores still lists the backup file (reconciled inside the restore, no waiting)
      expect(await listed()).toBe(true);

      // --- nothing left over from the restore blocks the next operation: a backup started at once is accepted
      const afterRestore = await admin.post('/backup/run', {});
      expect([afterRestore.status, afterRestore.body.code], JSON.stringify(afterRestore.body)).toEqual([202, undefined]);
      expect((await waitForBackup(admin)).job.state).toBe('SUCCEEDED');

      // --- the password can be changed with the current one; old backups still restore with the old password
      const changed = await setPwd({ newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD, currentPassword: PASSWORD, acknowledged: true });
      expect(changed.status).toBe(200);
      expect((await restoreListed({ fileName, password: NEW_PASSWORD })).body.code).toBe('RESTORE_UNREADABLE_WITH_PASSWORD');

      // --- legacy export/import still works
      const exp = await admin.post('/backup/export', { password: 'Backup123!' });
      expect(exp.status).toBe(200);
      expect((await admin.post('/backup/import', { backupPayload: exp.body, password: 'Backup123!' })).status).toBe(200);

      // --- the passwords never appear in the server output
      for (const p of [PASSWORD, NEW_PASSWORD]) expect(srv.logs()).not.toContain(p);
    } finally {
      await srv.stop();
    }
  }, 300_000);
});

describe('DATA-002: restore outcomes by request id (lifecycle, rollback, concurrency)', () => {
  /** a .btbackup of a pharmacy database whose migration history comes from an unknown newer version: it passes every
   *  pre-swap check, then cannot be opened -> verified rollback (RESTORE_OPEN_FAILED) */
  async function unopenableBackup(password: string): Promise<Buffer> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-c21-'));
    try {
      const f = path.join(dir, 'db.sqlite');
      const { db } = await openDatabase(f, { backupDir: path.join(dir, 'b'), log: () => undefined });
      db.close();
      const d = new Database(f);
      d.prepare("INSERT INTO schema_migrations (version, name, applied_at, checksum) VALUES (999, 'future', 'x', 'x')").run();
      d.close();
      return await encodeBackup(fs.readFileSync(f), { secret: password, kdf: { N: 2 ** 15, r: 8, p: 1 }, chunkSize: MIN_CHUNK_SIZE, appVersion: '1.0.0', schemaVersion: 13, kind: 'manual' });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it('success only after every post-swap step; history failure is RESTORED_HISTORY_PENDING; rollback is ROLLED_BACK; concurrent requests keep their own outcomes', async () => {
    const srv = await startServer();
    try {
      const admin = new Api(); await admin.login('admin', 'admin123');
      expect((await admin.post('/backup/password', { newPassword: PASSWORD, confirmPassword: PASSWORD, acknowledged: true })).status).toBe(200);
      expect((await admin.post('/backup/run', {})).status).toBe(202);
      const done = await waitForBackup(admin);
      expect(done.job.state).toBe('SUCCEEDED');
      const fileName: string = done.job.fileName;
      const encrypted = encryptedOf(srv.workDir);
      const backupFile = fs.readFileSync(path.join(encrypted, fileName));

      // (2) a normal restore: SUCCEEDED is recorded with the answer, and the history is already reconciled by then
      const idS = crypto.randomUUID();
      const ok = await upload(admin, backupFile, PASSWORD, idS);
      expect([ok.status, ok.body]).toEqual([200, { message: 'Database restored successfully! All data and settings have been restored.' }]);
      expect((await outcome(admin, idS)).body).toEqual(expect.objectContaining({ state: 'SUCCEEDED', code: null, dataState: 'RESTORED' }));
      expect((await admin.get('/backup/status')).body.history.some((h: any) => h.fileName === fileName && !h.deletedAt)).toBe(true);

      // (1) the swap succeeds but the backup history cannot be reconciled (the backup folder is not a readable folder):
      //     the restored data is in use, reported as RESTORED_HISTORY_PENDING, never as SUCCEEDED
      const moved = `${encrypted}.moved`;
      fs.renameSync(encrypted, moved);
      fs.writeFileSync(encrypted, 'not a folder');
      const idH = crypto.randomUUID();
      try {
        expect((await admin.post('/suppliers', { name: 'Marker H (before history-pending restore)' })).status).toBe(200);
        const pending = await upload(admin, backupFile, PASSWORD, idH);
        expect(pending.status).toBe(200);
        expect(pending.body).toEqual(expect.objectContaining({ historyReconciled: false, warning: expect.stringMatching(/next start/) }));
        expect((await outcome(admin, idH)).body).toEqual(expect.objectContaining({ state: 'RESTORED_HISTORY_PENDING', code: 'HISTORY_RECONCILE_PENDING', dataState: 'RESTORED' }));
        expect(await supplierNames(admin)).not.toContain('Marker H (before history-pending restore)'); // the restore really happened
      } finally {
        fs.rmSync(encrypted, { force: true });
        fs.renameSync(moved, encrypted);
      }

      // (1b) the backup folder does not exist at all: reconciliation cannot run, so the restore is NEVER reported as
      //      reconciled (no SUCCEEDED, no plain success body); the restored data is in use
      fs.renameSync(encrypted, moved);
      const idM = crypto.randomUUID();
      try {
        expect((await admin.post('/suppliers', { name: 'Marker M (before missing-folder restore)' })).status).toBe(200);
        const missing = await upload(admin, backupFile, PASSWORD, idM);
        expect(missing.status).toBe(200);
        expect(missing.body).toEqual({ message: 'Database restored successfully! All data and settings have been restored.', historyReconciled: false, warning: expect.stringMatching(/backup folder does not exist/) });
        const recM = (await outcome(admin, idM)).body;
        expect(recM).toEqual(expect.objectContaining({ state: 'RESTORED_HISTORY_PENDING', code: 'HISTORY_FOLDER_MISSING', dataState: 'RESTORED' }));
        expect(recM.state).not.toBe('SUCCEEDED');
        expect(await supplierNames(admin)).not.toContain('Marker M (before missing-folder restore)');
        expect(fs.existsSync(encrypted)).toBe(false); // nothing was created by the restore
      } finally {
        fs.renameSync(moved, encrypted);
      }

      // (1c) the folder exists but reconcile cannot use it (a link instead of a real folder): pending, not reconciled
      const real = `${encrypted}.real`;
      fs.renameSync(encrypted, real);
      fs.symlinkSync(real, encrypted, process.platform === 'win32' ? 'junction' : 'dir');
      const idL = crypto.randomUUID();
      try {
        const linked = await upload(admin, backupFile, PASSWORD, idL);
        expect(linked.status).toBe(200);
        expect(linked.body).toEqual(expect.objectContaining({ historyReconciled: false, warning: expect.stringMatching(/next start/) }));
        expect((await outcome(admin, idL)).body).toEqual(expect.objectContaining({ state: 'RESTORED_HISTORY_PENDING', code: 'HISTORY_RECONCILE_PENDING', dataState: 'RESTORED' }));
      } finally {
        fs.unlinkSync(encrypted);
        fs.renameSync(real, encrypted);
      }

      // (1d) back to a real, readable folder: reconciled again, SUCCEEDED with the unchanged plain success body
      const idOk = crypto.randomUUID();
      const again = await upload(admin, backupFile, PASSWORD, idOk);
      expect([again.status, again.body]).toEqual([200, { message: 'Database restored successfully! All data and settings have been restored.' }]);
      expect((await outcome(admin, idOk)).body).toEqual(expect.objectContaining({ state: 'SUCCEEDED', code: null, dataState: 'RESTORED' }));

      // (3) a restore that is rolled back: FAILED with ROLLED_BACK (the previous data is in use again)
      expect((await admin.post('/suppliers', { name: 'Marker R (before rollback)' })).status).toBe(200);
      const idR = crypto.randomUUID();
      const rolled = await upload(admin, await unopenableBackup(PASSWORD), PASSWORD, idR);
      expect([rolled.status, rolled.body.code]).toEqual([400, 'RESTORE_OPEN_FAILED']);
      expect((await outcome(admin, idR)).body).toEqual(expect.objectContaining({ state: 'FAILED', code: 'RESTORE_OPEN_FAILED', dataState: 'ROLLED_BACK' }));
      expect(await supplierNames(admin)).toContain('Marker R (before rollback)');

      // a request refused before it could start (wrong password) left the data unchanged
      const idW = crypto.randomUUID();
      expect((await upload(admin, backupFile, 'Wrong-Password 99', idW)).body.code).toBe('RESTORE_UNREADABLE_WITH_PASSWORD');
      expect((await outcome(admin, idW)).body).toEqual(expect.objectContaining({ state: 'FAILED', code: 'RESTORE_UNREADABLE_WITH_PASSWORD', dataState: 'UNCHANGED' }));

      // (4)(5) two restores sent at the same time: each id holds exactly its own request's outcome
      const [id1, id2] = [crypto.randomUUID(), crypto.randomUUID()];
      const [r1, r2] = await Promise.all([upload(admin, backupFile, PASSWORD, id1), upload(admin, backupFile, PASSWORD, id2)]);
      const expectedFor = (r: { status: number; body: any }) => (r.status === 200
        ? expect.objectContaining({ state: 'SUCCEEDED', dataState: 'RESTORED' })
        : expect.objectContaining({ state: 'REFUSED', code: r.body.code, dataState: 'UNCHANGED' }));
      expect([200, 409]).toContain(r1.status);
      expect([200, 409]).toContain(r2.status);
      expect(r1.status === 200 || r2.status === 200).toBe(true); // at least one ran
      const o1 = (await outcome(admin, id1)).body;
      const o2 = (await outcome(admin, id2)).body;
      expect(o1).toEqual(expectedFor(r1));
      expect(o2).toEqual(expectedFor(r2));
      // earlier outcomes are unchanged by the later requests
      expect((await outcome(admin, idS)).body.state).toBe('SUCCEEDED');
      expect((await outcome(admin, idH)).body.state).toBe('RESTORED_HISTORY_PENDING');
      expect((await outcome(admin, idR)).body.dataState).toBe('ROLLED_BACK');

      // no password or path in any restore outcome or status
      const everything = JSON.stringify([o1, o2, (await admin.get('/backup/status')).body.recentRestores]);
      expect(everything).not.toContain(PASSWORD);
      expect(everything).not.toContain(srv.workDir);
      expect(srv.logs()).not.toContain(PASSWORD);
    } finally {
      await srv.stop();
    }
  }, 300_000);

  const permissionsEnforced = process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0;
  it.skipIf(!permissionsEnforced)('an existing but unreadable backup folder: pending, never reported as reconciled', async () => {
    const srv = await startServer();
    const encrypted = encryptedOf(srv.workDir);
    try {
      const admin = new Api(); await admin.login('admin', 'admin123');
      expect((await admin.post('/backup/password', { newPassword: PASSWORD, confirmPassword: PASSWORD, acknowledged: true })).status).toBe(200);
      expect((await admin.post('/backup/run', {})).status).toBe(202);
      const done = await waitForBackup(admin);
      const backupFile = fs.readFileSync(path.join(encrypted, done.job.fileName));
      fs.chmodSync(encrypted, 0o000);
      const id = crypto.randomUUID();
      try {
        const r = await upload(admin, backupFile, PASSWORD, id);
        expect(r.status).toBe(200);
        expect(r.body).toEqual(expect.objectContaining({ historyReconciled: false }));
        expect((await outcome(admin, id)).body).toEqual(expect.objectContaining({ state: 'RESTORED_HISTORY_PENDING', code: 'HISTORY_RECONCILE_PENDING', dataState: 'RESTORED' }));
      } finally {
        fs.chmodSync(encrypted, 0o700);
      }
    } finally {
      await srv.stop();
    }
  }, 300_000);
});
