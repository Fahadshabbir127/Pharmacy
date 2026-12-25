/**
 * Stage 2, jobs "permissions-pre-backup" / "permissions-post-backup": the UI parts, in two phases (BPX_PHASE).
 *   admin   (as the runner's administrator account) P01 probe + setup + login; post-backup leg (BPX_LEG=post):
 *           P02 set a backup password and make one backup; then a graceful quit
 *   second  (the app was started by the workflow AS THE SECOND, STANDARD ACCOUNT with the debugging port):
 *           connect to it and record D (which page), E1 (login), E2 (backup status), E3 (backup run, post leg)
 * The second-account results are diagnostics: they are written as codes to BPX_OUT and the workflow reports them
 * as FINDING / UNSUPPORTED. They never fail this job. Only codes are recorded, never page text or credentials.
 * P01 can be PASS, FINDING (the setup itself failed: app behaviour) or UNSUPPORTED (P01 runs the control probe; without
 * Electron or debugging-port control the setup cannot be attempted at all: a platform limit, not app behaviour).
 */
import { describe, it, expect, afterAll } from 'vitest';
import {
  controlProbe, requireControl, gracefulQuit, runWizardLocal, loginUi, printOff, apiFromRenderer, onAppPage,
  connectViaCdp, env, writeRecord, type Control,
} from './helpers-packaged';

const PHASE = env('BPX_PHASE');
const LEG = env('BPX_LEG'); // 'pre' | 'post'
const EXE = env('BPX_EXE');
const PORT = Number(env('BPX_CDP_PORT'));
const DATA_ROOT = env('BPX_DATA_ROOT');
const ADMIN = { store: env('BPX_STORE'), owner: 'Stage Two Owner', user: env('BPX_ADMIN_USER'), password: env('BPX_ADMIN_PASSWORD'), demo: true };

let control: Control | null = null;
const KNOWN_CODES = ['RESTORE_LOCK_UNAVAILABLE', 'RESTORE_EVIDENCE_WITHOUT_DB', 'PERMISSIONS_UNVERIFIED', 'SQLITE_READONLY', 'SQLITE_CANTOPEN', 'SQLITE_PERM', 'EACCES', 'EPERM', 'EBUSY'];
const codeOf = (v: unknown) => String(v ?? '').toUpperCase().replace(/[^A-Z0-9_]/g, '_').replace(/_+/g, '_').slice(0, 40) || 'NONE';

describe.runIf(PHASE === 'admin')('permissions, administrator setup', () => {
  afterAll(async () => { await gracefulQuit('perm-admin', control); }, 90_000);

  it('P01 administrator setup and login', async (ctx) => {
    const r = await controlProbe('perm-admin', { exe: EXE, port: PORT, modes: 'electron-then-cdp', dataRoot: DATA_ROOT });
    if (!r.ok) ctx.skip();
    control = (r as any).control;
    requireControl(ctx, control);
    await control.win.waitForSelector('[data-mode="standalone"]', { timeout: 60_000 });
    await runWizardLocal(control.win, 'standalone', ADMIN);
    await loginUi(control.win, ADMIN.user, ADMIN.password);
    await printOff(control.win);
    expect(await onAppPage(control.win)).toBe(true);
  });

  it.runIf(LEG === 'post')('P02 the administrator sets a backup password and makes one verified backup', async (ctx) => {
    requireControl(ctx, control);
    const backupPassword = env('BPX_BACKUP_PASSWORD');
    const w = control.win;
    await w.click('button:has-text("Settings & Backups")');
    await w.waitForSelector('text=Back up now', { timeout: 60_000 });
    await w.fill('input[placeholder="At least 10 characters, letters and digits/symbols"]', backupPassword);
    await w.fill('input[placeholder="Repeat the password"]', backupPassword);
    await w.locator('label:has-text("I have written this password down") input[type=checkbox]').check();
    await w.click('button:has-text("Save password")');
    await w.waitForSelector('button:has-text("Change backup password")', { timeout: 60_000 });
    await w.click('button:has-text("Back up now")');
    const until = Date.now() + 240_000;
    let last: unknown = null;
    while (Date.now() < until) {
      const s = await apiFromRenderer(w, 'GET', '/backup/status');
      last = s.body?.lastVerified ?? null;
      if (s.status === 200 && last && !s.body.busy) break;
      await w.waitForTimeout(2_000);
    }
    expect(last, 'a verified backup').toBeTruthy();
  }, 300_000);
});

describe.runIf(PHASE === 'second')('permissions, second account (diagnostic)', () => {
  afterAll(async () => { if (control?.browser) { try { await control.browser.close(); } catch { /* disconnect only */ } } }, 30_000);

  it('DIAG second account: page, login and backup behaviour (codes only)', async () => {
    const rec: Record<string, string> = { connect: 'UNSUPPORTED', d: 'UNSUPPORTED', e1: 'UNSUPPORTED', e2: 'UNSUPPORTED', e3: 'UNSUPPORTED' };
    const r = await connectViaCdp(PORT, null);
    if (!('mode' in r)) { rec.connect = r.reason; writeRecord(`second-${LEG}`, rec); return; }
    control = r;
    rec.connect = 'CDP';
    const w = control.win;
    await w.waitForTimeout(5_000); // let the app settle on its first page
    const url = String(w.url());
    const text = String(await w.evaluate(() => document.body?.innerText ?? '')).toUpperCase();
    const known = KNOWN_CODES.find((c) => text.includes(c));
    if (url.includes('index.html')) rec.d = 'APP_PAGE';
    else if (await w.locator('[data-mode="standalone"]').count()) rec.d = 'SETUP_PAGE';
    else rec.d = text.includes('BACKEND_FAILED') || known ? `BACKEND_FAILED_${known ?? 'UNKNOWN_REASON'}` : 'SETTINGS_PAGE';
    if (rec.d === 'APP_PAGE') {
      try { await loginUi(w, ADMIN.user, ADMIN.password); rec.e1 = 'LOGIN_OK'; } catch { rec.e1 = 'LOGIN_FAILED'; }
      if (rec.e1 === 'LOGIN_OK') {
        const s = await apiFromRenderer(w, 'GET', '/backup/status');
        rec.e2 = `HTTP_${s.status}${s.status === 200 ? (s.body?.lastVerified ? '_LAST_VERIFIED' : '_NO_VERIFIED_BACKUP') : ''}`;
        if (LEG === 'post') {
          const b = await apiFromRenderer(w, 'POST', '/backup/run', {});
          rec.e3 = `HTTP_${b.status}_${codeOf(b.body?.code ?? b.body?.error_code ?? b.body?.state ?? 'NONE')}`;
        }
      }
    }
    writeRecord(`second-${LEG}`, rec);
  }, 300_000);
});
