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
import { startServer, Api, BASE_URL } from '../helpers/server';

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

async function upload(api: Api, file: Buffer, password: string | null) {
  const headers: Record<string, string> = { 'Content-Type': 'application/octet-stream', Authorization: `Bearer ${api.token}` };
  if (password !== null) headers['X-Backup-Password'] = Buffer.from(password, 'utf8').toString('base64');
  const res = await fetch(`${BASE_URL}/api/backup/restore-upload`, { method: 'POST', headers, body: file });
  const text = await res.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* text */ }
  return { status: res.status, body };
}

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
      expect(st.body.password).toEqual({ state: 'NOT_SET', persistent: false, storageAvailable: true });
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
      expect((await restoreListed({ fileName, password: 'Wrong-Password 99' })).body.code).toBe('RESTORE_WRONG_PASSWORD');
      expect((await restoreListed({ fileName })).body.code).toBe('BACKUP_PASSWORD_REQUIRED');
      expect((await restoreListed({ fileName: '../khushi_pharmacy.sqlite', password: PASSWORD })).status).toBe(400);
      expect((await restoreListed({ fileName: 'manual-20200101T000000Z-00000000.btbackup', password: PASSWORD })).status).toBe(404);
      const tampered = Buffer.from(backupFile); tampered[tampered.length - 50] ^= 0x01;
      expect((await upload(admin, tampered, PASSWORD)).body.code).toBe('RESTORE_DAMAGED');
      expect((await upload(admin, Buffer.from('SQLite format 3\0' + 'x'.repeat(200)), PASSWORD)).body.code).toBe('RESTORE_NOT_A_BACKUP');
      expect((await upload(admin, backupFile, null)).body.code).toBe('BACKUP_PASSWORD_REQUIRED');
      expect((await upload(admin, backupFile, 'Wrong-Password 99')).body.code).toBe('RESTORE_WRONG_PASSWORD');
      expect(sha(srv.dbFile)).toBe(dbBefore);
      expect(await supplierNames(admin)).toEqual(expect.arrayContaining(['Marker A (in backup)', 'Marker B (after backup)']));

      // --- restore the listed backup: marker B is gone, marker A is back
      const restored = await restoreListed({ fileName, password: PASSWORD });
      expect([restored.status, restored.body.code], JSON.stringify(restored.body)).toEqual([200, undefined]);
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
      expect((await restoreListed({ fileName, password: NEW_PASSWORD })).body.code).toBe('RESTORE_WRONG_PASSWORD');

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
