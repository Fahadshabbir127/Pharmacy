/**
 * 0013: backup history rows recovered from an attempt journal (Phase 9B, M3; approved design "migration 0013").
 *
 * 0012 allows an UNVERIFIED row only with origin DISK_SCAN, and a VERIFIED row only with origin ENGINE or DISK_SCAN.
 * A backup that was published just before a crash must be recorded with the attempt id from its journal (approved M3
 * decision), i.e. UNVERIFIED with origin ATTEMPT_JOURNAL, and a later password check must be able to make it VERIFIED
 * without changing its origin or attempt id. This migration changes exactly two CHECK constraints:
 *   1. UNVERIFIED: origin DISK_SCAN or ATTEMPT_JOURNAL; an ATTEMPT_JOURNAL row must have started_at.
 *   2. VERIFIED: origin ENGINE, DISK_SCAN or ATTEMPT_JOURNAL.
 * Everything else (columns, all other constraints, indexes, the no-delete trigger and the update rules) is identical
 * to 0012 (0012 itself is frozen and never edited; its text is repeated here on purpose).
 *
 * SQLite cannot change a CHECK constraint in place, so the table is rebuilt inside this migration's transaction (the
 * migration framework adds a verified pre-migration backup, the row-count comparison and an integrity check, and rolls
 * everything back on any failure): new table, every row copied with its id, AUTOINCREMENT counter carried over, old
 * table dropped (its indexes and triggers go with it; a DROP fires no row triggers), new table renamed, indexes and
 * triggers recreated. No table references backup_history, so no foreign key is involved. This file is frozen once
 * released.
 */
import type { Migration } from '../migrate';

const TS = "GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'";
const COLUMNS = [
  'id', 'attempt_id', 'backup_id', 'kind', 'status', 'origin', 'started_at', 'finished_at', 'file_name', 'file_bytes',
  'plaintext_bytes', 'plaintext_sha256', 'schema_version', 'app_version', 'kdf_n', 'kdf_r', 'kdf_p', 'duration_ms',
  'cleanup_pending', 'error_code', 'error_stage', 'actor_user_id', 'verified_at', 'last_check_at', 'last_check_code',
  'deleted_at', 'deleted_reason',
] as const;
/** the verification facts an UNVERIFIED row may receive once (each must have been NULL or stay equal) */
const FILL_ONCE = ['backup_id', 'file_bytes', 'plaintext_bytes', 'plaintext_sha256', 'schema_version', 'app_version', 'kdf_n', 'kdf_r', 'kdf_p', 'duration_ms', 'verified_at'] as const;

const same = (cols: readonly string[]) => cols.map((c) => `NEW.${c} IS OLD.${c}`).join(' AND ');
const except = (skip: readonly string[]) => COLUMNS.filter((c) => !skip.includes(c));

const VERIFY = `(OLD.status = 'UNVERIFIED' AND NEW.status = 'VERIFIED' AND OLD.deleted_at IS NULL
      AND ${same(except([...FILL_ONCE, 'status']))}
      AND ${FILL_ONCE.map((c) => `(OLD.${c} IS NULL OR NEW.${c} IS OLD.${c})`).join(' AND ')})`;
const MARK_DELETED = `(OLD.deleted_at IS NULL AND OLD.deleted_reason IS NULL AND NEW.deleted_at IS NOT NULL AND NEW.deleted_reason IS NOT NULL
      AND ${same(except(['deleted_at', 'deleted_reason']))})`;
const CHECK_ONLY = `(${same(except(['last_check_at', 'last_check_code']))})`;

export const backupHistoryJournalOrigin: Migration = {
  version: 13,
  name: 'backup_history_journal_origin',
  up(db) {
    const columns = COLUMNS.join(', ');
    const seq = db.get<{ seq: number }>("SELECT seq FROM sqlite_sequence WHERE name = 'backup_history'");
    db.exec(`
      CREATE TABLE backup_history_new (
        id               INTEGER PRIMARY KEY AUTOINCREMENT,
        attempt_id       TEXT NOT NULL UNIQUE CHECK (length(attempt_id) = 36 AND attempt_id NOT GLOB '*[^0-9a-f-]*'),
        backup_id        TEXT UNIQUE CHECK (backup_id IS NULL OR (length(backup_id) = 36 AND backup_id NOT GLOB '*[^0-9a-f-]*')),
        kind             TEXT NOT NULL CHECK (length(kind) BETWEEN 1 AND 16 AND kind GLOB '[a-z]*' AND kind NOT GLOB '*[^a-z0-9]*'),
        status           TEXT NOT NULL CHECK (status IN ('VERIFIED', 'FAILED', 'CANCELLED', 'INTERRUPTED', 'UNVERIFIED')),
        origin           TEXT NOT NULL CHECK (origin IN ('ENGINE', 'ATTEMPT_JOURNAL', 'DISK_SCAN')),
        started_at       TEXT CHECK (started_at IS NULL OR started_at ${TS}),
        finished_at      TEXT NOT NULL CHECK (finished_at ${TS}),
        file_name        TEXT UNIQUE CHECK (file_name IS NULL OR (length(file_name) BETWEEN 10 AND 128 AND file_name LIKE '%.btbackup'
                           AND instr(file_name, '/') = 0 AND instr(file_name, '\\') = 0 AND instr(file_name, ':') = 0)),
        file_bytes       INTEGER CHECK (file_bytes IS NULL OR (typeof(file_bytes) = 'integer' AND file_bytes > 0)),
        plaintext_bytes  INTEGER CHECK (plaintext_bytes IS NULL OR (typeof(plaintext_bytes) = 'integer' AND plaintext_bytes > 0)),
        plaintext_sha256 TEXT CHECK (plaintext_sha256 IS NULL OR (length(plaintext_sha256) = 64 AND plaintext_sha256 NOT GLOB '*[^0-9a-f]*')),
        schema_version   INTEGER CHECK (schema_version IS NULL OR (typeof(schema_version) = 'integer' AND schema_version >= 0)),
        app_version      TEXT CHECK (app_version IS NULL OR (length(app_version) BETWEEN 1 AND 64 AND app_version NOT GLOB '*[^0-9A-Za-z.+_-]*')),
        kdf_n            INTEGER CHECK (kdf_n IS NULL OR (typeof(kdf_n) = 'integer' AND kdf_n BETWEEN 32768 AND 1048576 AND (kdf_n & (kdf_n - 1)) = 0)),
        kdf_r            INTEGER CHECK (kdf_r IS NULL OR (typeof(kdf_r) = 'integer' AND kdf_r BETWEEN 8 AND 16)),
        kdf_p            INTEGER CHECK (kdf_p IS NULL OR (typeof(kdf_p) = 'integer' AND kdf_p BETWEEN 1 AND 4)),
        duration_ms      INTEGER CHECK (duration_ms IS NULL OR (typeof(duration_ms) = 'integer' AND duration_ms >= 0)),
        cleanup_pending  INTEGER NOT NULL DEFAULT 0 CHECK (typeof(cleanup_pending) = 'integer' AND cleanup_pending >= 0),
        error_code       TEXT CHECK (error_code IS NULL OR (length(error_code) BETWEEN 1 AND 40 AND error_code NOT GLOB '*[^A-Z_]*')),
        error_stage      TEXT CHECK (error_stage IS NULL OR (length(error_stage) BETWEEN 1 AND 64 AND error_stage NOT GLOB '*[^A-Za-z0-9:_-]*')),
        actor_user_id    INTEGER CHECK (actor_user_id IS NULL OR (typeof(actor_user_id) = 'integer' AND actor_user_id > 0)),
        verified_at      TEXT CHECK (verified_at IS NULL OR verified_at ${TS}),
        last_check_at    TEXT CHECK (last_check_at IS NULL OR last_check_at ${TS}),
        last_check_code  TEXT CHECK (last_check_code IS NULL OR (length(last_check_code) BETWEEN 1 AND 40 AND last_check_code NOT GLOB '*[^A-Z_]*')),
        deleted_at       TEXT CHECK (deleted_at IS NULL OR deleted_at ${TS}),
        deleted_reason   TEXT CHECK (deleted_reason IS NULL OR deleted_reason IN ('RETENTION', 'MANUAL', 'MISSING')),
        CHECK ((deleted_at IS NULL) = (deleted_reason IS NULL)),
        CHECK ((last_check_code IS NULL) OR (last_check_at IS NOT NULL)),
        CHECK ((kdf_n IS NULL) = (kdf_r IS NULL) AND (kdf_n IS NULL) = (kdf_p IS NULL)),
        CHECK (origin <> 'ENGINE' OR started_at IS NOT NULL),
        CHECK (status <> 'VERIFIED' OR (origin IN ('ENGINE', 'DISK_SCAN', 'ATTEMPT_JOURNAL') AND file_name IS NOT NULL AND backup_id IS NOT NULL
               AND plaintext_sha256 IS NOT NULL AND plaintext_bytes IS NOT NULL AND file_bytes IS NOT NULL
               AND schema_version IS NOT NULL AND app_version IS NOT NULL AND kdf_n IS NOT NULL
               AND verified_at IS NOT NULL AND error_code IS NULL AND error_stage IS NULL)),
        CHECK (status NOT IN ('FAILED', 'CANCELLED') OR (origin = 'ENGINE' AND error_code IS NOT NULL AND file_name IS NULL
               AND backup_id IS NULL AND verified_at IS NULL)),
        CHECK (status <> 'INTERRUPTED' OR (origin = 'ATTEMPT_JOURNAL' AND file_name IS NULL AND backup_id IS NULL
               AND started_at IS NOT NULL AND verified_at IS NULL AND error_code IS NULL)),
        CHECK (status <> 'UNVERIFIED' OR (origin IN ('DISK_SCAN', 'ATTEMPT_JOURNAL') AND file_name IS NOT NULL AND verified_at IS NULL
               AND error_code IS NULL AND error_stage IS NULL AND (origin <> 'ATTEMPT_JOURNAL' OR started_at IS NOT NULL)))
      );
    `);
    db.exec(`INSERT INTO backup_history_new (${columns}) SELECT ${columns} FROM backup_history`);
    db.exec('DROP TABLE backup_history');
    db.exec('ALTER TABLE backup_history_new RENAME TO backup_history');
    // keep the AUTOINCREMENT counter exactly (ids are never reused, even ids of rolled-back inserts)
    db.run("DELETE FROM sqlite_sequence WHERE name IN ('backup_history', 'backup_history_new')");
    if (seq) db.run("INSERT INTO sqlite_sequence (name, seq) VALUES ('backup_history', ?)", [seq.seq]);
    db.exec(`
      CREATE INDEX idx_backup_history_finished ON backup_history(finished_at);
      CREATE INDEX idx_backup_history_verified ON backup_history(finished_at) WHERE status = 'VERIFIED' AND deleted_at IS NULL;
      CREATE TRIGGER trg_backup_history_no_delete BEFORE DELETE ON backup_history
      BEGIN SELECT RAISE(ABORT, 'BACKUP_HISTORY: history rows are never deleted'); END;
      CREATE TRIGGER trg_backup_history_update_rules BEFORE UPDATE ON backup_history
      WHEN NOT (${VERIFY} OR ${MARK_DELETED} OR ${CHECK_ONLY})
      BEGIN SELECT RAISE(ABORT, 'BACKUP_HISTORY: recorded facts cannot be changed'); END;
    `);
  },
};
