/**
 * Real desktop app (standalone, throw-away data folder, demo data): the Refresh buttons of the Sales Register
 * and the Sales & Profit Reports screens, and the POS cart and purchase quantity fields (a click selects the
 * value, so the next digit replaces it). Real mouse clicks and key presses, as a cashier would.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { launch, quit, tempRoot, runWizardLocal, loginUi, apiFromRenderer, printOff, Instance } from './helpers';

const ADMIN = { store: 'Refresh Qty Pharmacy', owner: 'Test Owner', user: 'owner', password: 'Str0ngPass!', demo: true };
let inst: Instance;
const w = () => inst.win;
const nav = (label: string) => w().click(`button:has-text("${label}")`);

/** records the window's own API requests; `failMatch` makes matching requests fail as an unreachable server would */
const watchRequests = (failMatch = '') => w().evaluate((fail) => {
  const win = window as any;
  win.__requests = [] as string[];
  win.__failMatch = fail;
  if (!win.__fetchWrapped) {
    const orig = window.fetch.bind(window);
    window.fetch = ((input: any, init?: any) => {
      const url = typeof input === 'string' ? input : input.url;
      win.__requests.push(url);
      if (win.__failMatch && url.includes(win.__failMatch)) return Promise.reject(new TypeError('Failed to fetch'));
      return orig(input, init);
    }) as typeof window.fetch;
    win.__fetchWrapped = true;
  }
}, failMatch);
const requests = () => w().evaluate(() => (window as any).__requests as string[]);

beforeAll(async () => {
  inst = await launch(tempRoot('refresh-qty'));
  await runWizardLocal(inst.win, 'standalone', ADMIN);
  await loginUi(inst.win, ADMIN.user, ADMIN.password);
  await printOff(inst.win);
}, 180_000);
afterAll(async () => { if (inst) await quit(inst); }, 60_000);

describe('Sales Register: Refresh', () => {
  it('reloads the register, shows the time of the reload, and runs one reload at a time', async () => {
    await nav('Sales Register');
    const btn = w().locator('button[aria-label="Refresh sales register"]');
    await btn.waitFor();
    await watchRequests();
    await btn.click();
    await w().locator('[data-testid="sales-refreshed-at"]').waitFor({ timeout: 10_000 });
    expect(await w().locator('[data-testid="sales-refreshed-at"]').innerText()).toMatch(/^Updated \d/);
    expect((await requests()).filter((u) => u.includes('/api/sales/history'))).toHaveLength(1);
    await expect.poll(() => btn.isEnabled()).toBe(true);

    // two clicks at once: one reload
    await watchRequests();
    await btn.evaluate((b) => { (b as HTMLButtonElement).click(); (b as HTMLButtonElement).click(); });
    await expect.poll(() => btn.isEnabled()).toBe(true);
    expect((await requests()).filter((u) => u.includes('/api/sales/history'))).toHaveLength(1);
  }, 60_000);
});

describe('Sales & Profit Reports: Refresh', () => {
  it('reloads with the chosen dates and view and changes none of them; a failed reload is shown, the next one clears it', async () => {
    await nav('Sales & Profit Reports');
    const start = w().locator('input[aria-label="Report start date"]');
    const end = w().locator('input[aria-label="Report end date"]');
    const view = w().locator('select:has(option[value="monthly"]):visible');
    await start.fill('2020-01-01');
    await view.selectOption('monthly');
    const endValue = await end.inputValue();
    const btn = w().locator('button[aria-label="Refresh reports"]');
    await expect.poll(() => btn.isEnabled()).toBe(true);

    await watchRequests();
    await btn.click();
    await w().locator('[data-testid="reports-refreshed-at"]').waitFor({ timeout: 10_000 });
    const report = (await requests()).filter((u) => u.includes('/api/reports/sales'));
    expect(report).toHaveLength(1);
    expect(report[0]).toContain('start_date=2020-01-01');
    expect(report[0]).toContain(`end_date=${endValue}`);
    expect(report[0]).toContain('group_by=monthly');
    expect((await requests()).filter((u) => u.includes('/api/reports/dashboard'))).toHaveLength(1);
    expect(await start.inputValue()).toBe('2020-01-01');
    expect(await end.inputValue()).toBe(endValue);
    expect(await view.inputValue()).toBe('monthly');
    await expect.poll(() => btn.isEnabled()).toBe(true);

    // two clicks at once: one reload
    await watchRequests();
    await btn.evaluate((b) => { (b as HTMLButtonElement).click(); (b as HTMLButtonElement).click(); });
    await expect.poll(() => btn.isEnabled()).toBe(true);
    expect((await requests()).filter((u) => u.includes('/api/reports/sales'))).toHaveLength(1);

    // the server cannot be reached: the message is shown, the figures and filters stay
    await watchRequests('/api/reports/sales');
    await btn.click();
    await w().locator('[data-testid="reports-error"]').waitFor({ timeout: 10_000 });
    expect(await w().locator('[data-testid="reports-error"]').innerText()).toMatch(/^Could not load the reports: /);
    expect(await w().locator('[data-testid="report-total-orders"]').count()).toBe(1);
    expect(await start.inputValue()).toBe('2020-01-01');
    expect(await view.inputValue()).toBe('monthly');

    // reachable again: the next Refresh clears the message
    await expect.poll(() => btn.isEnabled()).toBe(true);
    await watchRequests();
    await btn.click();
    await expect.poll(() => w().locator('[data-testid="reports-error"]').count(), { timeout: 10_000 }).toBe(0);
    await view.selectOption('daily');
  }, 90_000);
});

describe('POS cart quantity', () => {
  it('a click selects the quantity: 1 then typing 5 gives 5; +/- still work; the stock limit still applies; an emptied field keeps the quantity', async () => {
    await nav('Billing / POS');
    const search = w().locator('input[placeholder^="Scan Barcode or Search Medicine"]');
    await search.fill('BF-109');
    await search.press('Enter');
    const qty = w().locator('input[title="Click to type quantity manually"]');
    await qty.waitFor();
    const line = qty.locator('xpath=ancestor::div[contains(@class,"justify-between")][1]');
    expect(await qty.inputValue()).toBe('1');

    await qty.click();
    await w().keyboard.type('5');
    expect(await qty.inputValue()).toBe('5');
    await expect.poll(() => line.innerText()).toMatch(/x 5\b/);

    // the second click on a field that already has focus places the cursor as usual (no forced select)
    await w().locator('button[title="Increase Qty"]').click();
    expect(await qty.inputValue()).toBe('6');
    await w().locator('button[title="Decrease Qty"]').click();
    expect(await qty.inputValue()).toBe('5');

    // the stock limit: the existing alert and cap
    const alerts: string[] = [];
    const onDialog = (d: any) => { alerts.push(d.message()); }; // helpers.ts accepts every dialog
    w().on('dialog', onDialog);
    const max = Number(await qty.getAttribute('max'));
    expect(max).toBeGreaterThan(5);
    await qty.click();
    await w().keyboard.type(String(max + 1));
    await expect.poll(() => alerts.length).toBeGreaterThan(0);
    expect(alerts[0]).toMatch(/Maximum available stock reached/);
    expect(Number(await qty.inputValue())).toBe(max);
    w().off('dialog', onDialog);

    // emptied and left: the cart keeps its quantity; nothing else is changed
    await w().locator('button[title="Decrease Qty"]').click();
    const before = await qty.inputValue();
    await qty.click();
    await w().keyboard.press('Backspace');
    expect(await qty.inputValue()).toBe('');
    await expect.poll(() => line.innerText()).toMatch(new RegExp(`x ${before}\\b`));
    await w().keyboard.press('Tab');
    expect(await qty.inputValue()).toBe(before);

    // invalid or negative quantities still become 1 (existing rule)
    await qty.click();
    await w().keyboard.type('-3');
    expect(await qty.inputValue()).toBe('1');
    await w().keyboard.press('Tab'); // leave the field: only the click that focuses it selects the value
    await qty.click();
    await w().keyboard.type('0');
    expect(await qty.inputValue()).toBe('1');

    await line.locator('button:has-text("Remove")').click();
    await expect.poll(() => qty.count()).toBe(0);
  }, 90_000);
});

describe('Purchase quantity', () => {
  it('a click selects the quantity: typing 2 gives 2; an emptied field stays empty; empty, 0 and -3 are still refused', async () => {
    await nav('Purchases & Stock-In');
    const inv = (await apiFromRenderer(w(), 'GET', '/inventory')).body as any[];
    const brufen = inv.find((x) => x.batch_number === 'BF-109');
    const item = w().locator('select[aria-label="Medicine item"]');
    await expect.poll(() => item.locator('option').count()).toBeGreaterThan(2);
    await item.selectOption(String(brufen.id));
    const qty = w().locator('input[aria-label="Purchase quantity"]');
    const add = w().locator('button:visible', { hasText: /^\s*Add\s*$/ });
    const rows = w().locator('[data-testid="purchase-rows"]');
    const error = w().locator('[role="alert"]:has-text("Quantity must be a whole number greater than zero.")');

    await qty.click();
    await w().keyboard.type('2');
    expect(await qty.inputValue()).toBe('2');

    // emptied: stays empty (not 0), so the next digit is not appended to a 0
    await w().keyboard.press('Backspace');
    expect(await qty.inputValue()).toBe('');
    await w().keyboard.type('2');
    expect(await qty.inputValue()).toBe('2');

    // refused as before
    for (const bad of ['', '0', '-3']) {
      await qty.click();
      if (bad) await w().keyboard.type(bad); else await w().keyboard.press('Backspace');
      await add.click();
      await error.waitFor({ timeout: 5_000 });
      expect(await rows.innerText()).not.toContain('P-QTY-2');
    }

    // a valid quantity is added with the existing calculation (quantity x cost price)
    await qty.click();
    await w().keyboard.type('2');
    await w().fill('input[aria-label="Cost price"]', '60');
    await w().fill('input[aria-label="Batch number"]', 'P-QTY-2');
    await add.click();
    await expect.poll(() => rows.innerText()).toContain('P-QTY-2');
    expect(await error.count()).toBe(0);
    const row = rows.locator('tr', { hasText: 'P-QTY-2' });
    expect(await row.innerText()).toMatch(/Rs\. 120\.00/);
    expect(await qty.inputValue()).toBe('10'); // the form resets as before
  }, 90_000);
});
