/**
 * Stage 2, job "portable": the UI parts. The workflow starts the PORTABLE EXE itself (with BRAINTECH_DATA_ROOT and
 * BRAINTECH_USER_DATA under RUNNER_TEMP and the debugging port), identifies the launcher and its child process, and
 * closes the app gracefully afterwards. These tests only connect (mode "cdp"); the portable launcher starts the
 * real app as a child process, which Playwright's Electron driver cannot attach to.
 *   first    T06 connection to the child's window, T07 setup + login
 *   restart  T10 login after the restart, with the data from the first run
 * If the connection is not possible, T06/T07/T10 are skipped and reported UNSUPPORTED (the file checks in the
 * workflow still run).
 */
import { describe, it, expect, afterAll } from 'vitest';
import { controlProbe, connectViaCdp, requireControl, runWizardLocal, loginUi, printOff, apiFromRenderer, onAppPage, env, readRecord, writeRecord, type Control } from './helpers-packaged';

const PHASE = env('BPX_PHASE');
const EXE = env('BPX_EXE');
const PORT = Number(env('BPX_CDP_PORT'));
const DATA_ROOT = env('BPX_DATA_ROOT');
const ADMIN = { store: env('BPX_STORE'), owner: 'Stage Two Owner', user: env('BPX_ADMIN_USER'), password: env('BPX_ADMIN_PASSWORD'), demo: true };

let control: Control | null = null;
const disconnect = async () => { if (control?.browser) { try { await control.browser.close(); } catch { /* disconnect only */ } } };

describe.runIf(PHASE === 'first')('portable, first run', () => {
  afterAll(disconnect, 30_000);

  it('T06 the debugging connection reaches the portable app window', async (ctx) => {
    const r = await controlProbe('portable', { exe: EXE, port: PORT, modes: 'connect', dataRoot: DATA_ROOT });
    if (!r.ok) ctx.skip();
    control = (r as any).control;
  });

  it('T07 setup and login in the isolated data folder', async (ctx) => {
    requireControl(ctx, control);
    await control.win.waitForSelector('[data-mode="standalone"]', { timeout: 60_000 });
    await runWizardLocal(control.win, 'standalone', ADMIN);
    await loginUi(control.win, ADMIN.user, ADMIN.password);
    await printOff(control.win);
    expect(await onAppPage(control.win)).toBe(true);
    const inv = (await apiFromRenderer(control.win, 'GET', '/inventory')).body as any[];
    writeRecord('portable-first', { products: Array.isArray(inv) ? inv.length : -1 });
  });
});

describe.runIf(PHASE === 'restart')('portable, after restart', () => {
  afterAll(disconnect, 30_000);

  it('T10 login after the restart; the demo data from the first run is present', async (ctx) => {
    const probe = readRecord<{ ok: boolean }>('probe-portable');
    const first = readRecord<{ products: number }>('portable-first');
    if (!probe?.ok || !first) ctx.skip();
    const r = await connectViaCdp(PORT, null);
    if (!('mode' in r)) throw new Error(`control lost after restart (${r.reason})`);
    control = r;
    expect(await control.win.locator('[data-mode="standalone"]').count()).toBe(0);
    await loginUi(control.win, ADMIN.user, ADMIN.password);
    expect(await onAppPage(control.win)).toBe(true);
    const inv = (await apiFromRenderer(control.win, 'GET', '/inventory')).body as any[];
    expect(inv.length).toBe(first!.products);
  });
});
