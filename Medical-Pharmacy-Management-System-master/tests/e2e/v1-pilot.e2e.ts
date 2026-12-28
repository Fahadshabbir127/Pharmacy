/**
 * V1 pilot, through the real desktop app (test build) from a completely empty data folder, exactly like a fresh
 * installation: first launch records this Windows account as the owner, the setup wizard creates the pharmacy and its
 * administrator, the data is saved, an encrypted backup is made and restored, and everything survives a restart.
 * The administrator account can be created only once.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { launch, quit, tempRoot, runWizardLocal, loginUi, apiFromRenderer, Instance, sleep } from './helpers';

const ADMIN = { store: 'Pilot Pharmacy', owner: 'Pilot Owner', user: 'pilot', password: 'Pil0t-Pass!' };
const BACKUP_PASSWORD = 'backup-Pass-2026!';
let base: string;
let inst: Instance;

beforeAll(async () => {
  base = tempRoot('v1-pilot');
  expect(fs.existsSync(path.join(base, 'data'))).toBe(false);
  inst = await launch(base);
}, 120_000);
afterAll(async () => { if (inst) await quit(inst); }, 60_000);

async function customers(): Promise<string[]> {
  const r = await apiFromRenderer(inst.win, 'GET', '/customers');
  expect(r.status).toBe(200);
  return (r.body as any[]).map((c) => c.name).sort();
}

describe('V1 pilot: fresh installation to backup, restore and restart', () => {
  it('fresh install: no ownership block; the setup wizard opens and the owner is recorded', async () => {
    await inst.win.waitForURL('app://braintech/__app/setup.html', { timeout: 60_000 });
    expect(fs.existsSync(path.join(inst.dataRoot, 'owner.json'))).toBe(true);
  });

  it('first-run setup: pharmacy name and administrator; then the password sign-in works, wrong passwords do not, and there is no OTP sign-in', async () => {
    await runWizardLocal(inst.win, 'standalone', ADMIN);
    await inst.win.waitForSelector(`text=${ADMIN.store}`, { timeout: 30_000 });
    expect((await apiFromRenderer(inst.win, 'POST', '/auth/login', { username: ADMIN.user, password: 'wrong-password' })).status).toBe(401);
    // V1: the sign-in screen offers only user name and password (no e-mail one-time-code sign-in)
    const text = await inst.win.evaluate(() => document.body.innerText);
    expect(text).not.toMatch(/OTP|one-time|verification code/i);
    expect(await inst.win.locator('input[type=email]').count()).toBe(0);
    expect(await inst.win.locator('input[type=password]').count()).toBe(1);
    const otp = await apiFromRenderer(inst.win, 'POST', '/auth/send-login-otp', { email: 'pilot@test.local' });
    expect(otp.status).toBe(410);
    expect(JSON.stringify(otp.body)).not.toMatch(/otp_code|token/);
    await loginUi(inst.win, ADMIN.user, ADMIN.password);
  }, 120_000);

  it('the first administrator can be created only once', async () => {
    const st = await apiFromRenderer(inst.win, 'GET', '/setup/status');
    expect(st.body.needsSetup).toBe(false);
    expect(st.body.storeName).toBe(ADMIN.store);
    const again = await apiFromRenderer(inst.win, 'POST', '/setup/initial-admin', { storeName: 'X', ownerName: 'Intruder', username: 'intruder', password: 'Intruder-123' });
    expect(again.status).toBe(409);
    expect((await apiFromRenderer(inst.win, 'POST', '/auth/login', { username: 'intruder', password: 'Intruder-123' })).status).toBe(401);
  });

  it('backup and restore: a record added after the backup is gone after restoring it; earlier records are back', async () => {
    const add = async (name: string, phone: string) => expect((await apiFromRenderer(inst.win, 'POST', '/customers', { name, phone })).status).toBeLessThan(300);
    await add('Before Backup', '03001234567');
    const pw = await apiFromRenderer(inst.win, 'POST', '/backup/password', { newPassword: BACKUP_PASSWORD, confirmPassword: BACKUP_PASSWORD, acknowledged: true });
    expect(pw.status).toBe(200);
    expect((await apiFromRenderer(inst.win, 'POST', '/backup/run')).status).toBe(202);
    let job: any;
    for (let t = 0; t < 240; t++) {
      job = (await apiFromRenderer(inst.win, 'GET', '/backup/status')).body.job;
      if (job.state !== 'RUNNING') break;
      await sleep(500);
    }
    expect(job.state).toBe('SUCCEEDED');
    expect(fs.existsSync(path.join(inst.dataRoot, 'data', 'backups'))).toBe(true);

    await add('After Backup', '03007654321');
    expect(await customers()).toEqual(expect.arrayContaining(['After Backup', 'Before Backup']));

    const r = await inst.win.evaluate(async ([fileName, password, id]) => {
      const token = localStorage.getItem('khushi_token');
      const res = await fetch('/api/backup/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'X-Restore-Request-Id': id as string },
        body: JSON.stringify({ fileName, password }),
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    }, [job.fileName, BACKUP_PASSWORD, crypto.randomUUID()] as const);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    // the restored database may end the session (its own accounts); sign in again if needed
    if ((await apiFromRenderer(inst.win, 'GET', '/customers')).status === 401) {
      const login = await apiFromRenderer(inst.win, 'POST', '/auth/login', { username: ADMIN.user, password: ADMIN.password });
      await inst.win.evaluate((t) => localStorage.setItem('khushi_token', t as string), login.body.token);
    }
    const names = await customers();
    expect(names).toContain('Before Backup');
    expect(names).not.toContain('After Backup');
  }, 300_000);

  it('restart: the app opens the pharmacy directly (no ownership block, no setup) and the restored data is still there', async () => {
    await quit(inst);
    inst = await launch(base);
    await inst.win.waitForURL('app://braintech/index.html', { timeout: 60_000 });
    await loginUi(inst.win, ADMIN.user, ADMIN.password);
    const names = await customers();
    expect(names).toContain('Before Backup');
    expect(names).not.toContain('After Backup');
  }, 180_000);

  it('an installation from before the owner record (same data, no owner.json): it opens, the existing administrator signs in, nothing is lost', async () => {
    await quit(inst);
    fs.rmSync(path.join(base, 'data', 'owner.json')); // exactly what a data folder of the earlier version looks like
    const dbBefore = fs.statSync(path.join(base, 'data', 'data', 'pharmacy.sqlite')).size;
    inst = await launch(base);
    await inst.win.waitForURL('app://braintech/index.html', { timeout: 60_000 });
    expect(fs.existsSync(path.join(base, 'data', 'owner.json'))).toBe(true);
    await loginUi(inst.win, ADMIN.user, ADMIN.password);
    expect(await customers()).toContain('Before Backup');
    expect(fs.statSync(path.join(base, 'data', 'data', 'pharmacy.sqlite')).size).toBeGreaterThanOrEqual(dbBefore);
  }, 180_000);
});
