/**
 * Stage 2 Windows EXE verification: drive the PACKAGED BrainPharmX.exe (installed or portable), never the source
 * build. Used only by .github/workflows/windows-exe-verify-stage2.yml through vitest.packaged.config.ts.
 *
 * Rules (see the Stage 2 specification):
 *  - controlProbe() proves control first: Playwright's Electron driver (mode "electron"), else the Chromium
 *    debugging connection on 127.0.0.1 (mode "cdp"). It is only run on a FIRST launch (no mode configured, no
 *    database), so a launch that Playwright aborts can never interrupt an open database.
 *  - Every UI test calls requireControl(ctx) first: without proven control it is skipped (reported UNSUPPORTED),
 *    so no UI test can pass without a working probe.
 *  - gracefulQuit() asks the app to quit and waits; it NEVER kills the app. Whether the shutdown was clean is
 *    proven afterwards by the workflow (all processes gone, database not held open).
 *  - Results that the workflow needs (probe outcome, process id, test data identifiers) are written as JSON to
 *    BPX_OUT (a folder under RUNNER_TEMP). Credentials are read from the environment and never written or logged.
 *
 * The existing tests/e2e/helpers.ts is reused for its window helpers only; its launch() and quit() are not used
 * (quit() kills the app after 20 s, which Stage 2 must never do).
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { runWizardLocal, loginUi, printOff, apiFromRenderer } from '../e2e/helpers';

export { runWizardLocal, loginUi, printOff, apiFromRenderer };

const require_ = createRequire(__filename);
// Playwright is a dev dependency of the project (installed by `npm ci`); only its Electron and Chromium drivers are used.
const { _electron, chromium } = require_('playwright') as {
  _electron: { launch(o: Record<string, unknown>): Promise<any> };
  chromium: { connectOverCDP(endpoint: string, o?: Record<string, unknown>): Promise<any> };
};

export const EXPECTED_ELECTRON = '45.2.3';
export const APP_ORIGIN = 'app://braintech/';

export type ProbeReason =
  | 'PROBE_LAUNCH_TIMEOUT' | 'PROBE_LAUNCH_ERROR' | 'PROBE_NO_WINDOW' | 'PROBE_WRONG_VERSION'
  | 'CDP_PORT_CLOSED' | 'CDP_NO_APP_PAGE' | 'CDP_CONNECT_ERROR' | 'CONTROL_LOST' | 'NOT_FIRST_LAUNCH'
  | 'FALLBACK_BLOCKED_PROCESS_REMAINS' | 'FALLBACK_BLOCKED_STATE_UNKNOWN';

export interface Control {
  mode: 'electron' | 'cdp';
  win: any;
  app?: any; // ElectronApplication (mode electron)
  browser?: any; // CDP-connected browser (mode cdp)
  pid: number | null;
}

/** Environment given by the workflow. Missing required values are a harness error. */
export function env(name: string, required = true): string {
  const v = process.env[name];
  if (required && !v) throw new Error(`harness: environment variable ${name} is not set`);
  return v ?? '';
}

export function outDir(): string {
  const d = env('BPX_OUT');
  fs.mkdirSync(d, { recursive: true });
  return d;
}

/** Writes a small JSON record for the workflow (never credentials). */
export function writeRecord(name: string, data: Record<string, unknown>): void {
  fs.writeFileSync(path.join(outDir(), `${name}.json`), JSON.stringify(data, null, 2));
}

export function readRecord<T = any>(name: string): T | null {
  const f = path.join(outDir(), `${name}.json`);
  return fs.existsSync(f) ? (JSON.parse(fs.readFileSync(f, 'utf8')) as T) : null;
}

/** The app's environment: the parent's, plus an isolated data root / profile when the workflow sets them. */
function appEnv(): Record<string, string> {
  const e: Record<string, string> = { ...(process.env as Record<string, string>) };
  // the app never receives the harness's variables (test credentials included) or any GitHub token
  for (const k of Object.keys(e)) {
    if (k.startsWith('BPX_') || ['GITHUB_TOKEN', 'GH_TOKEN', 'ACTIONS_RUNTIME_TOKEN', 'ACTIONS_ID_TOKEN_REQUEST_TOKEN'].includes(k)) delete e[k];
  }
  if (process.env.BPX_APP_DATA_ROOT) e.BRAINTECH_DATA_ROOT = process.env.BPX_APP_DATA_ROOT;
  if (process.env.BPX_APP_USER_DATA) e.BRAINTECH_USER_DATA = process.env.BPX_APP_USER_DATA;
  if (process.env.BPX_APP_TODAY) e.PHARMACY_TEST_TODAY = process.env.BPX_APP_TODAY;
  return e;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function getJson(url: string, timeoutMs = 3_000): Promise<any> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => { try { resolve(JSON.parse(body)); } catch (e) { reject(e); } });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

function wire(win: any): any {
  win.on('dialog', (d: any) => void d.accept()); // window.confirm() inside the app page (for example the restore)
  return win;
}

/** Mode "electron": Playwright starts the EXE and connects to its main process and window. */
async function attachElectron(exe: string): Promise<Control | { reason: ProbeReason }> {
  let app: any;
  try {
    app = await _electron.launch({ executablePath: exe, args: [], env: appEnv(), timeout: 90_000 });
  } catch (e: any) {
    return { reason: /timeout/i.test(String(e?.message)) ? 'PROBE_LAUNCH_TIMEOUT' : 'PROBE_LAUNCH_ERROR' };
  }
  // started but not usable: ask that instance to quit (never kill it), so it does not keep the single-instance lock
  const giveUp = async (reason: ProbeReason) => {
    const proc = app.process();
    try { await app.evaluate(({ app: a }: any) => { a.quit(); }); } catch { /* connection ends */ }
    const until = Date.now() + 60_000;
    while (Date.now() < until && proc.exitCode === null && proc.signalCode === null) await sleep(250);
    return { reason };
  };
  try {
    const version = await app.evaluate(() => process.versions.electron);
    if (version !== EXPECTED_ELECTRON) return giveUp('PROBE_WRONG_VERSION');
    const win = await app.firstWindow({ timeout: 60_000 });
    await win.waitForLoadState('domcontentloaded');
    if (!String(win.url()).startsWith(APP_ORIGIN)) return giveUp('PROBE_NO_WINDOW');
    return { mode: 'electron', app, win: wire(win), pid: app.process()?.pid ?? null };
  } catch {
    return giveUp('PROBE_NO_WINDOW');
  }
}

/** Connects to an app already listening on the debugging port (started by us or by the workflow). */
export async function connectViaCdp(port: number, pid: number | null): Promise<Control | { reason: ProbeReason }> {
  const until = Date.now() + 60_000;
  let up = false;
  while (Date.now() < until) {
    try { await getJson(`http://127.0.0.1:${port}/json/version`); up = true; break; } catch { await sleep(500); }
  }
  if (!up) return { reason: 'CDP_PORT_CLOSED' };
  let pageUp = false;
  while (Date.now() < until) {
    try {
      const list = await getJson(`http://127.0.0.1:${port}/json/list`);
      if (Array.isArray(list) && list.some((t: any) => t.type === 'page' && String(t.url).startsWith(APP_ORIGIN))) { pageUp = true; break; }
    } catch { /* retry */ }
    await sleep(500);
  }
  if (!pageUp) return { reason: 'CDP_NO_APP_PAGE' };
  let browser: any;
  try {
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 30_000 });
  } catch {
    return { reason: 'CDP_CONNECT_ERROR' };
  }
  const pages = browser.contexts().flatMap((c: any) => c.pages());
  const win = pages.find((p: any) => String(p.url()).startsWith(APP_ORIGIN));
  if (!win) return { reason: 'CDP_NO_APP_PAGE' };
  return { mode: 'cdp', browser, win: wire(win), pid };
}

/**
 * Process IDs of every running BrainPharmX process (main, backend, helpers, portable launcher), from Windows'
 * tasklist.exe (a read-only query). null when the list cannot be obtained: the state is then UNKNOWN, never "none".
 */
export function appProcessIds(): number[] | null {
  try {
    const out = execFileSync('tasklist.exe', ['/FI', 'IMAGENAME eq BrainPharmX*', '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
    return out.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^"BrainPharmX[^"]*\.exe",/i.test(l))
      .map((l) => Number(l.split('","')[1])).filter((n) => Number.isInteger(n) && n > 0);
  } catch {
    return null;
  }
}

/**
 * Positively establishes that no BrainPharmX process is running before anything else is launched.
 *  - 'none'    nothing was running
 *  - 'exited'  something was running; a graceful close was requested and every process was seen to exit
 *  - 'remains' something is still running 60 s after the close request: an unsafe state
 *  - 'unknown' the process list could not be read: treated as unsafe
 * The close request is `taskkill /PID <pid>` WITHOUT /F: Windows only posts a close message to the process's
 * windows (as clicking the window's close button does), and the app runs its own quit path. Nothing is killed.
 */
export async function ensureNoAppProcess(): Promise<'none' | 'exited' | 'remains' | 'unknown'> {
  const first = appProcessIds();
  if (first === null) return 'unknown';
  if (!first.length) return 'none';
  for (const pid of first) {
    try { execFileSync('taskkill.exe', ['/PID', String(pid)], { stdio: 'ignore', windowsHide: true, timeout: 30_000 }); } catch { /* windowless helpers cannot take a close message */ }
  }
  const until = Date.now() + 60_000;
  while (Date.now() < until) {
    await sleep(500);
    const now = appProcessIds();
    if (now === null) return 'unknown';
    if (!now.length) return 'exited';
  }
  return 'remains';
}

/**
 * Mode "cdp" started by us: the EXE is started detached (so it is never ended with this test process).
 * It is never started while any BrainPharmX process remains or that cannot be established (no unsafe launch).
 */
async function attachCdpSpawned(exe: string, port: number): Promise<Control | { reason: ProbeReason }> {
  const before = await ensureNoAppProcess();
  if (before === 'remains') return { reason: 'FALLBACK_BLOCKED_PROCESS_REMAINS' };
  if (before === 'unknown') return { reason: 'FALLBACK_BLOCKED_STATE_UNKNOWN' };
  let pid: number | null = null;
  try {
    const child = spawn(exe, [`--remote-debugging-port=${port}`], { env: appEnv(), detached: true, stdio: 'ignore' });
    pid = child.pid ?? null;
    child.unref();
  } catch {
    return { reason: 'PROBE_LAUNCH_ERROR' };
  }
  return connectViaCdp(port, pid);
}

/**
 * The control probe. Only on a FIRST launch: the data root must hold no database and no configured mode.
 * modes: "electron-then-cdp" (installer, smoke, administrator in the permissions jobs) or "connect" (portable and
 * second user: the workflow has already started the app with the debugging port).
 */
export async function controlProbe(label: string, opts: { exe: string; port: number; modes: 'electron-then-cdp' | 'connect'; pid?: number | null; dataRoot: string }): Promise<{ ok: true; control: Control } | { ok: false; reason: ProbeReason }> {
  const record = (r: Record<string, unknown>) => writeRecord(`probe-${label}`, r);
  if (opts.modes !== 'connect') {
    const db = path.join(opts.dataRoot, 'data', 'pharmacy.sqlite');
    let mode: unknown = null;
    try { mode = JSON.parse(fs.readFileSync(path.join(opts.dataRoot, 'config.json'), 'utf8')).mode ?? null; } catch { mode = null; }
    if (fs.existsSync(db) || mode) { record({ ok: false, reason: 'NOT_FIRST_LAUNCH' }); return { ok: false, reason: 'NOT_FIRST_LAUNCH' }; }
  }
  let firstReason: ProbeReason | null = null;
  if (opts.modes === 'electron-then-cdp') {
    const r = await attachElectron(opts.exe);
    if ('mode' in r) { record({ ok: true, mode: r.mode, pid: r.pid }); return { ok: true, control: r }; }
    firstReason = r.reason;
    // The Electron attempt failed: before the fallback, positively establish that no BrainPharmX process remains
    // (a close request and proof of exit if one does). Otherwise no fallback is launched, and the state is recorded
    // as unsafe: the workflow's shutdown proof then decides, and blocks every dependent check if it fails.
    const state = await ensureNoAppProcess();
    if (state === 'remains' || state === 'unknown') {
      const reason: ProbeReason = state === 'remains' ? 'FALLBACK_BLOCKED_PROCESS_REMAINS' : 'FALLBACK_BLOCKED_STATE_UNKNOWN';
      record({ ok: false, reason, electronReason: firstReason, unsafe: true, fallbackLaunched: false });
      return { ok: false, reason };
    }
    const r2 = await attachCdpSpawned(opts.exe, opts.port);
    if ('mode' in r2) { record({ ok: true, mode: r2.mode, pid: r2.pid, electronReason: firstReason }); return { ok: true, control: r2 }; }
    record({ ok: false, reason: r2.reason, electronReason: firstReason, beforeFallback: state, pid: (r2 as any).pid ?? null });
    return { ok: false, reason: r2.reason };
  }
  const r = await connectViaCdp(opts.port, opts.pid ?? null);
  if ('mode' in r) { record({ ok: true, mode: r.mode, pid: r.pid }); return { ok: true, control: r }; }
  record({ ok: false, reason: r.reason });
  return { ok: false, reason: r.reason };
}

/** A later launch (restart, reinstall, second data root) in the mode the probe proved. No new probe. */
export async function attachAgain(label: string, mode: 'electron' | 'cdp', exe: string, port: number): Promise<{ ok: true; control: Control } | { ok: false; reason: ProbeReason }> {
  // the workflow proved the previous shutdown; nothing is launched unless that still holds
  const before = appProcessIds();
  if (before === null || before.length) {
    writeRecord(`attach-${label}`, { ok: false, reason: 'CONTROL_LOST', detail: before === null ? 'FALLBACK_BLOCKED_STATE_UNKNOWN' : 'FALLBACK_BLOCKED_PROCESS_REMAINS', launched: false });
    return { ok: false, reason: 'CONTROL_LOST' };
  }
  const r = mode === 'electron' ? await attachElectron(exe) : await attachCdpSpawned(exe, port);
  if ('mode' in r) { writeRecord(`attach-${label}`, { ok: true, mode: r.mode, pid: r.pid }); return { ok: true, control: r }; }
  // a failed Electron-mode launch may have been ended by Playwright: everything that depends on it is blocked
  writeRecord(`attach-${label}`, { ok: false, reason: 'CONTROL_LOST', detail: r.reason });
  return { ok: false, reason: 'CONTROL_LOST' };
}

/** Skips the calling test (reported UNSUPPORTED) when control is not proven. */
export function requireControl(ctx: { skip: (note?: string) => void }, control: Control | null): asserts control is Control {
  if (!control) ctx.skip();
}

/**
 * Ask the app to quit and wait for it, without ever killing it.
 *  - electron: app.quit() in the main process (runs the app's own before-quit: the backend is stopped first),
 *    then wait up to 60 s for the main process to exit.
 *  - cdp: only disconnect (this does not close the app); the workflow then closes the window (CloseMainWindow) and
 *    proves the shutdown.
 * Returns whether the main process was seen to exit (cdp: "handed-over").
 */
export async function gracefulQuit(label: string, control: Control | null): Promise<'exited' | 'not-exited' | 'handed-over' | 'none'> {
  if (!control) { writeRecord(`quit-${label}`, { result: 'none' }); return 'none'; }
  if (control.mode === 'cdp') {
    try { await control.browser?.close(); } catch { /* disconnect only */ }
    writeRecord(`quit-${label}`, { result: 'handed-over', pid: control.pid });
    return 'handed-over';
  }
  const proc = control.app.process();
  try { await control.app.evaluate(({ app }: any) => { app.quit(); }); } catch { /* the connection ends as the app quits */ }
  const until = Date.now() + 60_000;
  while (Date.now() < until && proc.exitCode === null && proc.signalCode === null) await sleep(250);
  const result = proc.exitCode === null && proc.signalCode === null ? 'not-exited' : 'exited';
  writeRecord(`quit-${label}`, { result, pid: control.pid, exitCode: proc.exitCode });
  return result;
}

/** The current page is the pharmacy app (not the setup or settings page). */
export async function onAppPage(win: any): Promise<boolean> {
  return String(win.url()).startsWith(`${APP_ORIGIN}index.html`);
}

/** Schema version through the app's own preload API (window.braintech), as the settings page shows it. */
export async function schemaVersion(win: any): Promise<number | null> {
  try {
    const st = await win.evaluate(() => (window as any).braintech?.server?.status?.());
    const v = st?.db?.schemaVersion;
    return typeof v === 'number' ? v : null;
  } catch { return null; }
}

/** Newest .btbackup under a data root (the backup never leaves the runner's temporary folder). */
export function newestBackup(dataRoot: string): string | null {
  const found: { f: string; t: number }[] = [];
  const walk = (d: string) => {
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && e.name.toLowerCase().endsWith('.btbackup')) found.push({ f: p, t: fs.statSync(p).mtimeMs });
    }
  };
  walk(path.join(dataRoot, 'data', 'backups'));
  found.sort((a, b) => b.t - a.t);
  return found[0]?.f ?? null;
}
