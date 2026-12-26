/**
 * Runs the Express backend as an Electron utilityProcess (Electron's bundled Node; no Node.js
 * installation needed on the customer PC) and restarts it if it crashes.
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { app, utilityProcess, UtilityProcess } from 'electron';
import { paths, log } from './store';
import { loadBackupPassword, storeBackupPassword } from './backupPassword';
import { createPasswordWriteHandler, newWriteChain, PENDING_WRITES_WAIT_MS, writesSettledWithin } from './passwordWriteQueue';
import type { LocalCert } from './certs';
import type { JwtRotation } from './jwtKey';
import { TEST_HOOKS } from '../server/buildFlags';

export interface BackendInfo { port: number; fingerprint: string; localToken: string }

type Listener = (event: { type: 'started' | 'exited' | 'restarting' | 'failed'; detail?: string }) => void;

/**
 * Phase 1 ownership: the backend gets only these variables from this process's environment (the names are compared
 * case-insensitively, as Windows does), plus its own fixed PHARMACY_* settings below. Secrets never travel in the
 * environment. Test builds also pass the PHARMACY_TEST_* switches the end-to-end tests use.
 */
export const BACKEND_ENV_ALLOW = ['systemroot', 'windir', 'systemdrive', 'path', 'pathext', 'comspec', 'temp', 'tmp', 'tz', 'lang',
  'number_of_processors', 'processor_architecture', 'programdata', 'home', 'userprofile', 'localappdata', 'appdata'];

export function backendEnv(base: NodeJS.ProcessEnv, fixed: Record<string, string>, testHooks: boolean = TEST_HOOKS): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (typeof v !== 'string') continue;
    const lk = k.toLowerCase();
    if (BACKEND_ENV_ALLOW.includes(lk) || (testHooks && /^pharmacy_test_/i.test(k))) env[k] = v;
  }
  return { ...env, ...fixed };
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
}

export class BackendSupervisor {
  private child: UtilityProcess | null = null;
  private stopping = false;
  private crashes: number[] = [];
  private listeners: Listener[] = [];
  info: BackendInfo | null = null;
  /** M-1: backup-password writes run one at a time, in order, for the whole app (also across backend restarts) */
  private readonly passwordWrites = newWriteChain();

  /** reported to the backend (audit) only once, on the first start */
  private jwtRotation: JwtRotation | null;

  constructor(private readonly opts: { mode: 'standalone' | 'host'; hostPort: number; cert: LocalCert; jwtSecret: string; jwtRotation: JwtRotation | null }) {
    this.jwtRotation = opts.jwtRotation;
  }

  onEvent(l: Listener) { this.listeners.push(l); }
  private emit(e: Parameters<Listener>[0]) { for (const l of this.listeners) l(e); }

  async start(): Promise<BackendInfo> {
    this.stopping = false;
    const port = this.opts.mode === 'host' ? this.opts.hostPort : await freePort();
    const localToken = crypto.randomBytes(32).toString('hex');
    // Module 9 Group A: the backup password (decrypted here) travels only in the in-memory startup message below,
    // never in the environment or a plain file
    // M-1: a write still running from a previous backend finishes first; if it does not finish in time the stored
    // setting is not known, so the new backend starts without a usable password (backups paused until it is set again)
    const writesSettled = await writesSettledWithin(this.passwordWrites, PENDING_WRITES_WAIT_MS);
    const loadedPassword = await loadBackupPassword();
    if (!writesSettled) log('backup', 'a backup password save was still running; the stored backup password is treated as unreadable');
    const backupPassword = writesSettled ? loadedPassword : { state: 'UNREADABLE' as const, storageAvailable: loadedPassword.storageAvailable, changedAt: null };
    fs.mkdirSync(paths.logs(), { recursive: true });
    const out = fs.createWriteStream(path.join(paths.logs(), 'backend.log'), { flags: 'a' });
    // a log file that cannot be opened or written must never stop the app (an unhandled stream error would)
    let outBroken = false;
    out.on('error', (e: any) => { if (!outBroken) { outBroken = true; log('backend', `backend.log cannot be written (${String(e?.code ?? 'error')}); backend output is not kept`); } });
    const write = (d: unknown) => { if (!outBroken) { try { out.write(d as any); } catch { outBroken = true; } } };

    const child = utilityProcess.fork(path.join(__dirname, 'server.cjs'), [], {
      serviceName: 'BrainPharmX backend',
      stdio: 'pipe',
      env: backendEnv(process.env, {
        NODE_ENV: 'production',
        PHARMACY_MODE: this.opts.mode,
        PHARMACY_PORT: String(port),
        PHARMACY_BIND: this.opts.mode === 'host' ? '0.0.0.0' : '127.0.0.1',
        PHARMACY_DATA_DIR: paths.data(),
        PHARMACY_DB_FILENAME: 'pharmacy.sqlite',
        PHARMACY_APP_VERSION: app.getVersion(),
        PHARMACY_TEST_LEGACY_SEED: '', // never in the desktop app
      }),
    });
    this.child = child;
    child.stdout?.on('data', write);
    child.stderr?.on('data', write);

    const listening = new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('The pharmacy backend did not start within 60 seconds. See logs/backend.log.')), 60_000);
      child.on('message', (m: any) => {
        if (m?.type === 'listening') { clearTimeout(timer); resolve(m.port); }
      });
      child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`The pharmacy backend stopped during startup (exit code ${code}). See logs/backend.log - a damaged database or failed upgrade stops startup on purpose.`)); });
    });
    // Module 9 Group A: the backend asks this process to store a new backup password (encrypted with safeStorage).
    // M-1: strictly one write at a time and in order; an out-of-order (older) request is refused
    const handlePasswordWrite = createPasswordWriteHandler(storeBackupPassword, this.passwordWrites);
    child.on('message', (m: any) => {
      const reply = handlePasswordWrite(m);
      if (!reply) return;
      void reply.then((r) => {
        if (this.child !== child) return;
        try { child.postMessage(r); } catch { /* backend gone */ }
      });
    });
    // Phase 1 ownership: the JWT signing secret travels only in this in-memory message (like the TLS key)
    child.postMessage({ tls: { cert: this.opts.cert.cert, key: this.opts.cert.key }, localToken, backupPassword, jwtSecret: this.opts.jwtSecret, jwtRotation: this.jwtRotation });
    this.jwtRotation = null;

    const actualPort = await listening;
    this.info = { port: actualPort, fingerprint: this.opts.cert.fingerprint, localToken };
    log('backend', `started (${this.opts.mode}) on port ${actualPort}`);
    this.emit({ type: 'started' });

    child.once('exit', (code) => {
      out.end();
      if (this.child !== child) return;
      this.child = null;
      if (this.stopping) return;
      log('backend', `exited unexpectedly with code ${code}`);
      this.emit({ type: 'exited', detail: String(code) });
      const now = Date.now();
      this.crashes = [...this.crashes.filter((t) => t > now - 120_000), now];
      if (this.crashes.length >= 5) {
        this.emit({ type: 'failed', detail: 'The pharmacy backend crashed 5 times in 2 minutes and was not restarted. See logs/backend.log.' });
        return;
      }
      const delay = Math.min(30_000, 1000 * 2 ** (this.crashes.length - 1));
      this.emit({ type: 'restarting', detail: `${delay}` });
      setTimeout(() => { if (!this.stopping) this.start().catch((e) => this.emit({ type: 'failed', detail: e.message })); }, delay);
    });
    return this.info;
  }

  /** Graceful stop: the backend closes its HTTP server and the database (WAL checkpoint). */
  async stop(): Promise<void> {
    this.stopping = true;
    const child = this.child;
    if (!child) return;
    await new Promise<void>((resolve) => {
      // Phase 9A.4: 35 s, longer than the backend's own 30 s bounded shutdown (backup cancellation and cleanup)
      const t = setTimeout(() => { child.kill(); resolve(); }, 35_000);
      child.once('exit', () => { clearTimeout(t); resolve(); });
      child.postMessage({ type: 'shutdown' });
    });
    this.child = null;
  }
}
