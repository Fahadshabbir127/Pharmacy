/**
 * PROBE ONLY (branch probe/backup-acl, never merged): creates disposable pharmacy data for the Windows backup
 * read-access probe (.github/workflows/backup-acl-probe.yml). Runs only when BPX_PROBE_BASE is set to a
 * C:\ProgramData\BpxAclProbe-<12 hex> folder; everywhere else (normal E2E runs) the suite is skipped.
 * Steps as in v1-pilot.e2e.ts: first launch (owner recorded), setup wizard, backup password, one encrypted backup,
 * a restore of that backup (which writes the pre-restore safety copy), then quit so no file stays open.
 */
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { launch, quit, runWizardLocal, loginUi, apiFromRenderer, Instance, sleep } from './helpers';

const BASE = process.env.BPX_PROBE_BASE || '';
const ADMIN = { store: 'ACL Probe Pharmacy', owner: 'Probe Owner', user: 'probeadmin', password: 'Pr0be-Admin!' };
const BACKUP_PASSWORD = crypto.randomBytes(18).toString('base64') + 'aA1!';
let inst: Instance | undefined;
afterAll(async () => { if (inst) await quit(inst); }, 60_000);

describe.runIf(!!BASE)('ACL probe: disposable data, encrypted backup and pre-restore copy', () => {
  it('creates the data in the probe folder only', async () => {
    expect(BASE).toMatch(/^[A-Za-z]:\\ProgramData\\BpxAclProbe-[0-9a-f]{12}$/);
    expect(fs.existsSync(path.join(path.dirname(BASE), 'BrainTechPharmacyAI'))).toBe(false); // never the real data folder
    inst = await launch(BASE);
    await inst.win.waitForURL('app://braintech/__app/setup.html', { timeout: 60_000 });
    await runWizardLocal(inst.win, 'standalone', ADMIN);
    await loginUi(inst.win, ADMIN.user, ADMIN.password);
    expect((await apiFromRenderer(inst.win, 'POST', '/backup/password', { newPassword: BACKUP_PASSWORD, confirmPassword: BACKUP_PASSWORD, acknowledged: true })).status).toBe(200);
    expect((await apiFromRenderer(inst.win, 'POST', '/backup/run')).status).toBe(202);
    let job: any;
    for (let t = 0; t < 240; t++) {
      job = (await apiFromRenderer(inst.win, 'GET', '/backup/status')).body.job;
      if (job.state !== 'RUNNING') break;
      await sleep(500);
    }
    expect(job.state).toBe('SUCCEEDED');
    const r = await inst.win.evaluate(async ([fileName, password, id]) => {
      const token = localStorage.getItem('khushi_token');
      const res = await fetch('/api/backup/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'X-Restore-Request-Id': id as string },
        body: JSON.stringify({ fileName, password }),
      });
      return { status: res.status };
    }, [job.fileName, BACKUP_PASSWORD, crypto.randomUUID()] as const);
    expect(r.status).toBe(200);
    await quit(inst);
    inst = undefined;
    const data = path.join(BASE, 'data', 'data');
    expect(fs.existsSync(path.join(data, 'pharmacy.sqlite'))).toBe(true);
    expect(fs.readdirSync(path.join(data, 'backups')).some((n) => /^pre-restore-.*\.sqlite$/.test(n))).toBe(true);
    expect(fs.readdirSync(path.join(data, 'backups', 'encrypted')).some((n) => n.endsWith('.btbackup'))).toBe(true);
  }, 300_000);
});
