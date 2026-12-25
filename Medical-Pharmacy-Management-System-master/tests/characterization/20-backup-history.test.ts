/**
 * Phase 9B M1b: backup history in the running server.
 * - startup: the history is reconciled with data/backups/encrypted under the backup lock (never stops startup; nothing is
 *   created when there is no encrypted folder; logs counts only);
 * - an engine backup inside the server process (test-only self-test hook) is recorded as VERIFIED;
 * - restarts keep it; a deleted file is marked MISSING; a backup file the database does not know (e.g. after a restore of an
 *   older database) is added back as UNVERIFIED.
 * Temporary working folders only.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { startServer, makeTempDir } from '../helpers/server';
import { openReadOnly, all, tableNames } from '../helpers/db';

const SELFTEST = { PHARMACY_TEST_BACKUP_SELFTEST: JSON.stringify({ secret: 'History-Selftest 2', mode: 'ok' }) };
const encryptedOf = (workDir: string) => path.join(workDir, 'data', 'backups', 'encrypted');
const historyLines = (logs: string) => logs.split('\n').filter((l) => l.includes('[BACKUP-HISTORY]'));
async function historyRows(dbFile: string) {
  const db = await openReadOnly(dbFile);
  try { return all<any>(db, 'SELECT attempt_id, kind, status, origin, file_name, deleted_reason, actor_user_id FROM backup_history ORDER BY id'); } finally { db.close(); }
}

describe('backup history at startup and for engine backups', () => {
  it('a fresh start: backup_history exists and is empty, no encrypted folder is created, nothing is logged', async () => {
    const srv = await startServer();
    try {
      const db = await openReadOnly(srv.dbFile);
      try { expect(tableNames(db)).toContain('backup_history'); } finally { db.close(); }
      expect(await historyRows(srv.dbFile)).toEqual([]);
      expect(fs.existsSync(encryptedOf(srv.workDir))).toBe(false);
      expect(historyLines(srv.logs())).toEqual([]);
    } finally {
      await srv.stop();
    }
  }, 120_000);

  it('self-test backup is recorded VERIFIED; restarts keep it; MISSING and UNVERIFIED are reconciled at start; logs hold no names or paths', async () => {
    const workDir = makeTempDir();
    let srv = await startServer({ workDir, env: SELFTEST });
    let name: string;
    try {
      const deadline = Date.now() + 60_000;
      while (!/\[BACKUP-SELFTEST\] history/.test(srv.logs())) { if (Date.now() > deadline) throw new Error('no self-test history line'); await new Promise((r) => setTimeout(r, 100)); }
      expect(srv.logs()).toMatch(/\[BACKUP-SELFTEST\] result ok name=manual-\S+ verified=true/);
      expect(srv.logs()).toContain('[BACKUP-SELFTEST] history inserted');
      const files = fs.readdirSync(encryptedOf(workDir));
      expect(files).toHaveLength(1);
      name = files[0];
      const rows = await historyRows(srv.dbFile);
      expect(rows).toEqual([expect.objectContaining({ kind: 'manual', status: 'VERIFIED', origin: 'ENGINE', file_name: name, actor_user_id: null })]);
      expect(rows[0].attempt_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4/);
    } finally {
      await srv.stop();
    }
    const firstRow = (await historyRows(path.join(workDir, 'data', 'khushi_pharmacy.sqlite')))[0];

    // a plain restart: reconciliation finds nothing to change
    srv = await startServer({ workDir });
    try {
      expect(historyLines(srv.logs())).toEqual([]);
      expect(await historyRows(srv.dbFile)).toEqual([firstRow]);
    } finally {
      await srv.stop();
    }

    // the file is renamed outside the program: the old entry becomes MISSING, the "new" file is added as UNVERIFIED
    const renamed = name.replace(/-[0-9a-f]{8}\.btbackup$/, '-0badc0de.btbackup');
    fs.renameSync(path.join(encryptedOf(workDir), name), path.join(encryptedOf(workDir), renamed));
    srv = await startServer({ workDir });
    try {
      const lines = historyLines(srv.logs());
      expect(lines).toEqual(['[BACKUP-HISTORY] reconciled: 1 backup file(s) added as unverified, 1 entry(ies) marked missing']);
      for (const l of lines) { expect(l).not.toContain(name); expect(l).not.toContain(renamed); expect(l).not.toContain(workDir); }
      const rows = await historyRows(srv.dbFile);
      expect(rows).toEqual([
        { ...firstRow, deleted_reason: 'MISSING' },
        expect.objectContaining({ kind: 'manual', status: 'UNVERIFIED', origin: 'DISK_SCAN', file_name: renamed }),
      ]);
    } finally {
      await srv.stop();
    }
  }, 240_000);
});
