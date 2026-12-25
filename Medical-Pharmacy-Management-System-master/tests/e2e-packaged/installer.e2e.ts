/**
 * Stage 2, job "installer": the UI parts, run against the INSTALLED BrainPharmX.exe in three phases chosen by
 * BPX_PHASE. The workflow does everything else (silent install, registry, shortcuts, shutdown proof, manifests,
 * uninstall, reinstall) between the phases.
 *   first     I07 probe, I08 setup shown, I09 administrator setup, I10 login, I11 test sale; then a graceful quit
 *   restart   I13 no setup, login, the sale is still there; then a graceful quit
 *   reinstall I19 after uninstall + reinstall: no setup, login, the sale is there, same schema version; graceful quit
 * Each test title starts with its check ID; the workflow maps passed / failed / skipped to PASS / FAIL / UNSUPPORTED.
 * Data: the runner's own default data folder (a fresh VM). Credentials come from the environment, never written.
 */
import crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  controlProbe, attachAgain, requireControl, gracefulQuit, runWizardLocal, loginUi, printOff, apiFromRenderer,
  onAppPage, schemaVersion, env, writeRecord, readRecord, type Control,
} from './helpers-packaged';

const PHASE = env('BPX_PHASE');
const EXE = env('BPX_EXE');
const PORT = Number(env('BPX_CDP_PORT'));
const DATA_ROOT = env('BPX_DATA_ROOT');
const ADMIN = { store: env('BPX_STORE'), owner: 'Stage Two Owner', user: env('BPX_ADMIN_USER'), password: env('BPX_ADMIN_PASSWORD'), demo: true };

let control: Control | null = null;

describe.runIf(PHASE === 'first')('installer, first launch', () => {
  afterAll(async () => { await gracefulQuit('first', control); }, 90_000);

  it('I07 control probe', async (ctx) => {
    const r = await controlProbe('installer', { exe: EXE, port: PORT, modes: 'electron-then-cdp', dataRoot: DATA_ROOT });
    if (!r.ok) ctx.skip();
    control = (r as any).control;
  });

  it('I08 first launch shows the setup screens', async (ctx) => {
    requireControl(ctx, control);
    await control.win.waitForSelector('[data-mode="standalone"]', { timeout: 60_000 });
  });

  it('I09 administrator setup reaches the pharmacy', async (ctx) => {
    requireControl(ctx, control);
    await runWizardLocal(control.win, 'standalone', ADMIN);
    expect(await onAppPage(control.win)).toBe(true);
  });

  it('I10 login reaches the POS', async (ctx) => {
    requireControl(ctx, control);
    await loginUi(control.win, ADMIN.user, ADMIN.password);
    await printOff(control.win);
  });

  it('I11 a test sale is saved', async (ctx) => {
    requireControl(ctx, control);
    const inv = (await apiFromRenderer(control.win, 'GET', '/inventory')).body as any[];
    const p = inv.find((x) => x.batch_number === 'BF-109');
    expect(p, 'demo product BF-109').toBeTruthy();
    const txn = crypto.randomUUID();
    const sale = { items: [{ product: p, quantity: 1, unit_price: p.sale_price, discount_percent: 0, discount_amount: 0, gst_amount: 0, subtotal: p.sale_price }], total_amount: p.sale_price, discount_percent: 0, discount_amount: 0, net_amount: p.sale_price, total_gst: 0, grand_total: p.sale_price, payment_method: 'CASH', amount_paid: p.sale_price, client_txn_id: txn };
    expect((await apiFromRenderer(control.win, 'POST', '/sales', sale)).status).toBe(200);
    const saved = await apiFromRenderer(control.win, 'GET', `/sales/by-txn/${txn}`);
    expect(saved.status).toBe(200);
    expect(saved.body.status).toBe('committed');
    writeRecord('installer-sale', { txn, invoice: saved.body.invoice_number, schema: await schemaVersion(control.win), mode: control.mode });
  });
});

/** Restart and reinstall: the mode the probe proved; no new probe. */
function laterPhase(phase: 'restart' | 'reinstall', id: 'I13' | 'I19') {
  describe.runIf(PHASE === phase)(`installer, ${phase}`, () => {
    afterAll(async () => { await gracefulQuit(phase, control); }, 90_000);

    it(`${id} no setup screens, login works, the test sale is still there${phase === 'reinstall' ? ', same schema version' : ''}`, async (ctx) => {
      const probe = readRecord<{ ok: boolean; mode?: 'electron' | 'cdp' }>('probe-installer');
      const sale = readRecord<{ txn: string; schema: number | null }>('installer-sale');
      if (!probe?.ok || !probe.mode || !sale) ctx.skip();
      const r = await attachAgain(phase, probe!.mode!, EXE, PORT);
      if (!r.ok) throw new Error(`control lost on ${phase}`); // FAIL:CONTROL_LOST (later checks are blocked by the workflow)
      control = r.control;
      expect(await control.win.locator('[data-mode="standalone"]').count()).toBe(0);
      await loginUi(control.win, ADMIN.user, ADMIN.password);
      expect(await onAppPage(control.win)).toBe(true);
      const saved = await apiFromRenderer(control.win, 'GET', `/sales/by-txn/${sale!.txn}`);
      expect(saved.status).toBe(200);
      expect(saved.body.status).toBe('committed');
      if (phase === 'reinstall') {
        const v = await schemaVersion(control.win);
        expect(v).not.toBeNull();
        expect(v).toBe(sale!.schema);
      }
    });
  });
}
laterPhase('restart', 'I13');
laterPhase('reinstall', 'I19');

beforeAll(() => {
  if (!['first', 'restart', 'reinstall'].includes(PHASE)) throw new Error(`harness: unknown BPX_PHASE ${PHASE}`);
});
