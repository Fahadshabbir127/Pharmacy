/**
 * Stage 2, job "packaged-smoke": the INSTALLED BrainPharmX.exe with two isolated data roots under RUNNER_TEMP
 * (BPX_APP_DATA_ROOT / BPX_APP_USER_DATA set by the workflow per phase). Two phases (BPX_PHASE):
 *   root1  S00 probe, S01 setup, S02 login, S03 product, S04 purchase, S05 POS sale, S06 Udhar, S07 Sales Register,
 *          S08 Reports, S09 backup; then a graceful quit (the workflow then proves the shutdown and hashes root 1: S10)
 *   root2  S11 setup of a second, empty pharmacy, S12 restore of root 1's backup file, S13 the restored data;
 *          then a graceful quit (the workflow proves the shutdown, re-hashes root 1: S14, checks backup locations: S15)
 * Without proven control every test is skipped and reported UNSUPPORTED. The backup file never leaves RUNNER_TEMP
 * and is never uploaded; credentials come from the environment and are never written.
 */
import crypto from 'node:crypto';
import { describe, it, expect, afterAll } from 'vitest';
import {
  controlProbe, attachAgain, requireControl, gracefulQuit, runWizardLocal, loginUi, printOff, apiFromRenderer,
  onAppPage, newestBackup, env, writeRecord, readRecord, type Control,
} from './helpers-packaged';

const PHASE = env('BPX_PHASE');
const EXE = env('BPX_EXE');
const PORT = Number(env('BPX_CDP_PORT'));
const DATA_ROOT = env('BPX_APP_DATA_ROOT');
const ROOT1 = env('BPX_ROOT1');
const ADMIN = { store: env('BPX_STORE'), owner: 'Stage Two Owner', user: env('BPX_ADMIN_USER'), password: env('BPX_ADMIN_PASSWORD'), demo: true };
const PRODUCT = { name: `TEST-MED-001 ${crypto.randomBytes(3).toString('hex').toUpperCase()}`, batch: 'TM-0001', purchaseBatch: 'TM-0002', expiry: '2028-12-31' };
const CUSTOMER = 'Chaudhry Muhammad Ali'; // demo customer

let control: Control | null = null;
const nav = (label: string) => control!.win.click(`button:has-text("${label}")`);
const api = (method: string, endpoint: string, body?: unknown) => apiFromRenderer(control!.win, method, endpoint, body);
const productRow = async (name: string) => ((await api('GET', '/inventory')).body as any[]).find((p) => p.name === name);
const balance = async (name: string) => Number(((await api('GET', '/customers')).body as any[]).find((c) => c.name === name)?.current_balance);
const salesCount = async () => ((await api('GET', '/sales/history')).body as any[]).length;
async function until<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  let v = await fn();
  while (!ok(v) && Date.now() < end) { await control!.win.waitForTimeout(500); v = await fn(); }
  return v;
}

describe.runIf(PHASE === 'root1')('packaged smoke, root 1', () => {
  afterAll(async () => { await gracefulQuit('smoke-root1', control); }, 90_000);

  it('S00 control probe', async (ctx) => {
    const r = await controlProbe('smoke', { exe: EXE, port: PORT, modes: 'electron-then-cdp', dataRoot: DATA_ROOT });
    if (!r.ok) ctx.skip();
    control = (r as any).control;
  });

  it('S01 first-run setup', async (ctx) => {
    requireControl(ctx, control);
    await control.win.waitForSelector('[data-mode="standalone"]', { timeout: 60_000 });
    await runWizardLocal(control.win, 'standalone', ADMIN);
    expect(await onAppPage(control.win)).toBe(true);
  });

  it('S02 login', async (ctx) => {
    requireControl(ctx, control);
    await loginUi(control.win, ADMIN.user, ADMIN.password);
    await printOff(control.win);
  });

  it('S03 a product is created in Inventory & Stock', async (ctx) => {
    requireControl(ctx, control);
    const w = control.win;
    await nav('Inventory & Stock');
    await w.waitForSelector('text=Store Inventory Management', { timeout: 30_000 });
    await w.click('button:has-text("Add Medicine")');
    const form = w.locator('form', { hasText: 'Add New Medicine / Item' });
    const field = (label: string) => form.locator(`xpath=.//label[normalize-space()="${label}"]/following-sibling::input[1]`);
    await field('Medicine Name*:').fill(PRODUCT.name);
    await field('Purchase Price (Rs.)*:').fill('40');
    await field('Sale Price (Rs.)*:').fill('60');
    await field('Opening Stock Quantity*:').fill('10');
    await field('Opening Batch Number:').fill(PRODUCT.batch);
    await field('Opening Batch Expiry Date:').fill(PRODUCT.expiry);
    await form.locator('button[type=submit]').click();
    const p = await until(() => productRow(PRODUCT.name), (v) => !!v);
    expect(p, 'product listed').toBeTruthy();
    expect(Number(p.stock)).toBe(10);
  });

  it('S04 purchase and stock-in adds exactly 5', async (ctx) => {
    requireControl(ctx, control);
    const w = control.win;
    const p = await productRow(PRODUCT.name);
    await nav('Purchases & Stock-In');
    await w.waitForSelector('text=Add Purchased Medicine Items', { timeout: 30_000 });
    await w.locator('select').filter({ hasText: 'Select Item...' }).selectOption(String(p.id));
    await w.fill('input[aria-label="Purchase quantity"]', '5');
    await w.fill('input[aria-label="Cost price"]', '40');
    await w.fill('input[aria-label="Batch number"]', PRODUCT.purchaseBatch);
    await w.fill('input[aria-label="Expiry date"]', PRODUCT.expiry);
    await w.getByRole('button', { name: 'Add', exact: true }).click();
    await w.waitForSelector(`td:has-text("${PRODUCT.purchaseBatch}")`);
    await w.click('button:has-text("Confirm Stock-In & Update Inventory")');
    const after = await until(() => productRow(PRODUCT.name), (v) => Number(v?.stock) === 15);
    expect(Number(after.stock)).toBe(15);
    // A saved stock-in opens the Purchase Order preview (PurchaseOrderModal: a full-window "fixed inset-0" overlay)
    // that covers the sidebar. Close it with its X button, the button right after "Print / Download PDF".
    const po = w.locator('div.fixed.inset-0').filter({ has: w.locator('button[title="Print or Save as PDF"]') });
    await po.waitFor({ state: 'visible', timeout: 30_000 });
    await po.locator('button[title="Print or Save as PDF"] + button').click();
    await po.waitFor({ state: 'detached', timeout: 30_000 });
  });

  /** Adds the product to the POS cart, sets the quantity, opens the payment window. */
  async function cartAndPay(qty: number) {
    const w = control!.win;
    await nav('Billing / POS');
    const search = w.locator('input[placeholder^="Scan Barcode or Search Medicine"]');
    await search.fill(PRODUCT.batch);
    await search.press('Enter');
    const q = w.locator('input[title="Click to type quantity manually"]');
    await q.waitFor({ timeout: 30_000 });
    await q.click();
    await w.keyboard.type(String(qty));
    expect(await q.inputValue()).toBe(String(qty));
    await w.click('button:has-text("CASH")');
    await w.waitForSelector('[data-testid="server-grand-total"]', { timeout: 30_000 });
  }

  it('S05 POS cash sale of 3: receipt shown, stock down by exactly 3', async (ctx) => {
    requireControl(ctx, control);
    const w = control.win;
    await cartAndPay(3);
    await w.click('button:has-text("Complete Sale & Print Receipt")');
    await w.waitForSelector('text=Invoice / Thermal Receipt', { timeout: 30_000 });
    await w.click('button:has-text("Close")');
    const after = await until(() => productRow(PRODUCT.name), (v) => Number(v?.stock) === 12);
    expect(Number(after.stock)).toBe(12);
  });

  it('S06 Full Udhar sale with the customer chosen in the payment window: balance up by exactly the total', async (ctx) => {
    requireControl(ctx, control);
    const w = control.win;
    const before = await balance(CUSTOMER);
    const customer = ((await api('GET', '/customers')).body as any[]).find((c) => c.name === CUSTOMER);
    await cartAndPay(1);
    // shown as "Rs. 60.00" (BillingScreen): drop the "Rs." prefix first, or its dot turns the number into ".60.00" (NaN)
    const total = Number((await w.locator('[data-testid="server-grand-total"]').innerText()).trim().replace(/^Rs\.\s*/, '').replace(/,/g, ''));
    expect(Number.isFinite(total) && total > 0, 'grand total read from the payment window').toBe(true);
    await w.selectOption('select[aria-label="Payment customer"]', String(customer.id));
    await w.click('button:has-text("Full Udhar (")');
    await expect.poll(async () => w.locator('button:has-text("Complete Sale & Print Receipt")').isEnabled()).toBe(true);
    await w.click('button:has-text("Complete Sale & Print Receipt")');
    await w.waitForSelector('text=Invoice / Thermal Receipt', { timeout: 30_000 });
    await w.click('button:has-text("Close")');
    const after = await until(() => balance(CUSTOMER), (v) => Math.abs(v - (before + total)) < 0.005);
    expect(after).toBeCloseTo(before + total, 2);
  });

  it('S07 Sales Register lists the sales and Refresh reloads', async (ctx) => {
    requireControl(ctx, control);
    const w = control.win;
    expect(await salesCount()).toBeGreaterThanOrEqual(2);
    await nav('Sales Register');
    await w.click('button[aria-label="Refresh sales register"]');
    await w.waitForSelector('[data-testid="sales-refreshed-at"]', { timeout: 30_000 });
  });

  it('S08 Reports: Refresh keeps the chosen dates and view', async (ctx) => {
    requireControl(ctx, control);
    const w = control.win;
    await nav('Sales & Profit Reports');
    const start = w.locator('input[aria-label="Report start date"]');
    const end = w.locator('input[aria-label="Report end date"]');
    const view = w.locator('select:has(option[value="monthly"]):visible');
    await start.fill('2020-01-01');
    await view.selectOption('monthly');
    const endValue = await end.inputValue();
    await w.click('button[aria-label="Refresh reports"]');
    await w.waitForSelector('[data-testid="reports-refreshed-at"]', { timeout: 30_000 });
    expect(await start.inputValue()).toBe('2020-01-01');
    expect(await end.inputValue()).toBe(endValue);
    expect(await view.inputValue()).toBe('monthly');
  });

  it('S09 backup: password set, one verified backup', async (ctx) => {
    requireControl(ctx, control);
    const w = control.win;
    const backupPassword = env('BPX_BACKUP_PASSWORD');
    await nav('Settings & Backups');
    await w.waitForSelector('text=Back up now', { timeout: 60_000 });
    await w.fill('input[placeholder="At least 10 characters, letters and digits/symbols"]', backupPassword);
    await w.fill('input[placeholder="Repeat the password"]', backupPassword);
    await w.locator('label:has-text("I have written this password down") input[type=checkbox]').check();
    await w.click('button:has-text("Save password")');
    await w.waitForSelector('button:has-text("Change backup password")', { timeout: 60_000 });
    await w.click('button:has-text("Back up now")');
    const s = await until(() => api('GET', '/backup/status'), (v) => v.status === 200 && !!v.body?.lastVerified && !v.body?.busy, 240_000);
    expect(s.body?.lastVerified, 'a verified backup').toBeTruthy();
    const file = newestBackup(DATA_ROOT);
    expect(file, 'backup file inside root 1').toBeTruthy();
    writeRecord('smoke-root1', {
      product: PRODUCT.name, stock: Number((await productRow(PRODUCT.name)).stock), customer: CUSTOMER,
      balance: await balance(CUSTOMER), sales: await salesCount(), backupFile: file, mode: control.mode,
    });
  }, 300_000);
});

describe.runIf(PHASE === 'root2')('packaged smoke, restore into root 2', () => {
  afterAll(async () => { await gracefulQuit('smoke-root2', control); }, 90_000);

  it('S11 a second, empty pharmacy is set up in root 2', async (ctx) => {
    const probe = readRecord<{ ok: boolean; mode?: 'electron' | 'cdp' }>('probe-smoke');
    const r1 = readRecord<{ backupFile: string }>('smoke-root1');
    if (!probe?.ok || !probe.mode || !r1) ctx.skip();
    if (!r1!.backupFile.startsWith(ROOT1)) throw new Error('harness: the backup file is not inside root 1');
    const r = await attachAgain('smoke-root2', probe!.mode!, EXE, PORT);
    if (!r.ok) throw new Error('control lost on the root 2 launch');
    control = r.control;
    await control.win.waitForSelector('[data-mode="standalone"]', { timeout: 60_000 });
    await runWizardLocal(control.win, 'standalone', { store: `${ADMIN.store} Two`, owner: 'Stage Two Second', user: env('BPX_ADMIN2_USER'), password: env('BPX_ADMIN2_PASSWORD'), demo: false });
    await loginUi(control.win, env('BPX_ADMIN2_USER'), env('BPX_ADMIN2_PASSWORD'));
    await printOff(control.win);
  });

  it('S12 restore of root 1\'s backup file completes (the page reloads and root 1\'s administrator can sign in)', async (ctx) => {
    requireControl(ctx, control);
    const w = control.win;
    const r1 = readRecord<{ backupFile: string }>('smoke-root1')!;
    await nav('Settings & Backups');
    await w.waitForSelector('text=Restore from a backup file (.btbackup)', { timeout: 60_000 });
    await w.locator('input[type=file][accept=".btbackup"]').setInputFiles(r1.backupFile);
    await w.locator('input[placeholder="Password this backup was made with"]').last().fill(env('BPX_BACKUP_PASSWORD'));
    await w.click('button:has-text("Restore from file")');
    await w.waitForSelector('text=Reloading...', { timeout: 300_000 });
    await w.waitForEvent('load', { timeout: 120_000 }).catch(() => undefined);
    await loginUi(w, ADMIN.user, ADMIN.password);
    expect(await onAppPage(w)).toBe(true);
  }, 480_000);

  it('S13 the restored data: product with its stock, the sales and the customer balance', async (ctx) => {
    requireControl(ctx, control);
    const r1 = readRecord<{ product: string; stock: number; customer: string; balance: number; sales: number }>('smoke-root1')!;
    const p = await productRow(r1.product);
    expect(p, 'restored product').toBeTruthy();
    expect(Number(p.stock)).toBe(r1.stock);
    expect(await balance(r1.customer)).toBeCloseTo(r1.balance, 2);
    expect(await salesCount()).toBe(r1.sales);
  });
});
