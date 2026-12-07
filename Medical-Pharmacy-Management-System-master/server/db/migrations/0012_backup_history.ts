/**
 * 0012: backup history (Phase 9B, Milestone M1a).
 *
 * Creates `backup_history`: one append-only row per finished encrypted-backup attempt (`.btbackup`), plus rows for
 * backup files found on disk without a row (after a restore brought back an older history). Plain `.sqlite` safety
 * copies (pre-migration, pre-restore) are never recorded here. No existing table or row is changed.
 *
 * Rows are never deleted (trigger). An UPDATE is accepted only in one of three forms, checked by a trigger; the CHECK
 * constraints then validate the resulting row on their own:
 *   1. UNVERIFIED -> VERIFIED: the verification facts that were empty are filled in once; every other column unchanged;
 *      not allowed on a deleted row.
 *   2. Marking the row deleted: deleted_at and deleted_reason are set once (from NULL); every other column unchanged.
 *   3. Recording a later check: only last_check_at and last_check_code change.
 * The backup kind is validated by shape only (the allowed kinds are decided by the application), so a future kind does
 * not need a table rebuild. This file is frozen once released.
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

export const backupHistory: Migration = {
  version: 12,
  name: 'backup_history',
  up(db) {
    db.exec(`
      CREATE TABLE backup_history (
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
        CHECK (status <> 'VERIFIED' OR (origin IN ('ENGINE', 'DISK_SCAN') AND file_name IS NOT NULL AND backup_id IS NOT NULL
               AND plaintext_sha256 IS NOT NULL AND plaintext_bytes IS NOT NULL AND file_bytes IS NOT NULL
               AND schema_version IS NOT NULL AND app_version IS NOT NULL AND kdf_n IS NOT NULL
               AND verified_at IS NOT NULL AND error_code IS NULL AND error_stage IS NULL)),
        CHECK (status NOT IN ('FAILED', 'CANCELLED') OR (origin = 'ENGINE' AND error_code IS NOT NULL AND file_name IS NULL
               AND backup_id IS NULL AND verified_at IS NULL)),
        CHECK (status <> 'INTERRUPTED' OR (origin = 'ATTEMPT_JOURNAL' AND file_name IS NULL AND backup_id IS NULL
               AND started_at IS NOT NULL AND verified_at IS NULL AND error_code IS NULL)),
        CHECK (status <> 'UNVERIFIED' OR (origin = 'DISK_SCAN' AND file_name IS NOT NULL AND verified_at IS NULL
               AND error_code IS NULL AND error_stage IS NULL))
      );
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
