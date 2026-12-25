/**
 * Phase 9A.4 (A+C) through the REAL server process: a backup with a reserved application_id is refused (400), a
 * restored database that cannot be opened is rolled back from the verified safety copy (A7, 400), startup stops on a
 * stamped database without markers, and an interrupted restore (process killed after the replacement) is undone at the
 * next start BEFORE the server accepts requests, with exactly one audit row.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { startServer, makeTempDir, Api } from '../helpers/server';
import { openDatabase } from '../../server/db/open';
import { isReservedAppId } from '../../server/backup/restoreStamp';

const TSX = pathToFileURL(createRequire(__filename).resolve('tsx')).href;
const CHILD = path.join(__dirname, '..', 'helpers', 'restore-crash-child.ts');

/** a fresh, fully migrated pharmacy database file (users/products tables present), optionally changed by `edit` */
async function pharmacyDb(edit?: (db: InstanceType<typeof Database>) => void): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-c19-'));
  const f = path.join(dir, 'db.sqlite');
  const { db } = await openDatabase(f, { backupDir: path.join(dir, 'b'), log: () => undefined });
  db.run("INSERT INTO categories (name) VALUES ('FROM BACKUP')");
  db.close();
  if (edit) { const d = new Database(f); edit(d); d.close(); }
  return f;
}
const ro = (f: string) => new Database(f, { readonly: true });

describe('restore over HTTP (real server)', () => {
  it('a backup marked with the reserved stamp range -> 400 RESTORE_UNSUPPORTED_FILE, data unchanged', async () => {
    const srv = await startServer();
    try {
      const admin = new Api(); await admin.login('admin', 'admin123');
      const before = (await admin.get('/inventory')).body.length;
      const f = await pharmacyDb((d) => d.pragma(`application_id = ${0xb7000042 | 0}`));
      const r = await admin.post('/backup/import', { backupPayload: fs.readFileSync(f).toString('base64') });
      expect(r.status).toBe(400);
      expect(r.body.code).toBe('RESTORE_UNSUPPORTED_FILE');
      expect(JSON.stringify(r.body)).not.toContain(srv.workDir);
      expect((await admin.get('/inventory')).body.length).toBe(before);
    } finally {
      await srv.stop();
    }
  }, 120_000);

  it('A7: a restored database that cannot be opened -> 400 RESTORE_OPEN_FAILED; previous data back via the verified safety copy; failed file preserved, never used; one audit row', async () => {
    const srv = await startServer();
    let workDir = '';
    try {
      workDir = srv.workDir;
      const admin = new Api(); await admin.login('admin', 'admin123');
      await admin.post('/categories', { name: 'Only In Live DB' });
      // passes the integrity and table checks, but its migration history is from an unknown newer version
      const f = await pharmacyDb((d) => d.prepare("INSERT INTO schema_migrations (version, name, applied_at, checksum) VALUES (999, 'future', 'x', 'x')").run());
      const r = await admin.post('/backup/import', { backupPayload: fs.readFileSync(f).toString('base64') });
      expect(r.status).toBe(400);
      expect(r.body).toEqual({ error: 'The backup could not be opened. Your previous data was put back unchanged.', code: 'RESTORE_OPEN_FAILED' });
      // the server keeps working on the previous database
      expect((await admin.get('/categories')).body.map((c: any) => c.name)).toContain('Only In Live DB');
      // a normal restore afterwards is not blocked (no leftover markers)
      const exp = await admin.post('/backup/export', { password: 'Backup123!' });
      expect((await admin.post('/backup/import', { backupPayload: exp.body, password: 'Backup123!' })).status).toBe(200);
    } finally {
      await srv.stop();
    }
    const backups = path.join(workDir, 'data', 'backups');
    const displaced = fs.readdirSync(backups).filter((n) => /^recovery-displaced-.*-a7-001\.sqlite$/.test(n));
    expect(displaced).toHaveLength(1);
    const d = ro(path.join(backups, displaced[0]));
    expect(isReservedAppId(d.pragma('application_id', { simple: true }) as number)).toBe(true);
    d.close();
    expect(fs.readdirSync(backups).filter((n) => n.startsWith('pre-restore-'))).toHaveLength(2); // both safety copies kept
    const live = ro(path.join(workDir, 'data', 'khushi_pharmacy.sqlite'));
    expect((live.prepare("SELECT COUNT(*) n FROM audit_logs WHERE action_type = 'RESTORE_ROLLED_BACK_AFTER_OPEN_FAILURE' AND substr(description,1,11) = '[restoreId='").get() as any).n).toBe(1);
    live.close();
    expect(fs.readdirSync(path.join(backups, '.work')).filter((n) => n.startsWith('restore-'))).toEqual([]);
  }, 180_000);
});

describe('startup recovery (real server)', () => {
  it('a stamped database without markers stops startup with a fixed code (no paths in the log line)', async () => {
    const workDir = makeTempDir();
    const f = await pharmacyDb((d) => d.pragma(`application_id = ${0xb7123456 | 0}`));
    await expect(startServer({ workDir, seedDb: f })).rejects.toThrow(/STARTUP STOPPED \(RESTORE_DB_STAMPED\)/);
    const stamped = ro(path.join(workDir, 'data', 'khushi_pharmacy.sqlite'));
    expect(isReservedAppId(stamped.pragma('application_id', { simple: true }) as number)).toBe(true); // untouched
    stamped.close();
  }, 120_000);

  it('a restore killed after the replacement is undone at the next start, before requests are served; one audit row', async () => {
    const first = await startServer();
    const workDir = first.workDir;
    const admin = new Api(); await admin.login('admin', 'admin123');
    await admin.post('/categories', { name: 'Before The Crash' });
    await first.stop();
    const dataDir = path.join(workDir, 'data');
    const dbFile = path.join(dataDir, 'khushi_pharmacy.sqlite');
    const backupFile = await pharmacyDb();
    // a separate process restores and is killed right after REPLACED (the restored, stamped database is live)
    await new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, ['--import', TSX, CHILD, JSON.stringify({ mode: 'restore', dataDir, dbFile, backupFile, step: 'replaced-marked' })], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      const t = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`not reached: ${out}`)); }, 60_000);
      child.stdout.on('data', (d) => { out += String(d); if (out.includes('REACHED replaced-marked')) child.kill('SIGKILL'); });
      child.on('exit', () => { clearTimeout(t); out.includes('REACHED') ? resolve() : reject(new Error(out)); });
    });
    const d = ro(dbFile);
    expect(isReservedAppId(d.pragma('application_id', { simple: true }) as number)).toBe(true);
    d.close();

    const srv = await startServer({ workDir });
    try {
      expect(srv.logs()).toMatch(/\[RESTORE-RECOVERY\] restoreId=[0-9a-f-]{36} phase=REPLACED decision=rollback/);
      expect(srv.logs()).toMatch(/\[RESTORE-AUDIT\] audit=written/);
      expect(srv.logs()).not.toContain(dataDir);
      const a2 = new Api(); await a2.login('admin', 'admin123');
      expect((await a2.get('/categories')).body.map((c: any) => c.name)).toContain('Before The Crash');
    } finally {
      await srv.stop();
    }
    const live = ro(dbFile);
    expect((live.prepare("SELECT COUNT(*) n FROM audit_logs WHERE action_type = 'RESTORE_ROLLED_BACK_AT_STARTUP'").get() as any).n).toBe(1);
    expect(isReservedAppId(live.pragma('application_id', { simple: true }) as number)).toBe(false);
    live.close();
    expect(fs.readdirSync(path.join(dataDir, 'backups', '.work')).filter((n) => n.startsWith('restore-'))).toEqual([]);
  }, 180_000);
});
