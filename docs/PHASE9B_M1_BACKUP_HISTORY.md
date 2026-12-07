# Phase 9B — Milestone M1a: Backup History

Status: implemented (M1a only). Not integrated into `server.ts` yet (see "Deferred", D5).

## Scope

M1a adds a persistent, append-only history of encrypted backup attempts (`.btbackup`) and a service to record,
reconcile and query it. Files:

| Path | Change |
|---|---|
| `server/db/migrations/0012_backup_history.ts` | new migration (version 12) |
| `server/db/migrations/index.ts` | import + append `backupHistory` |
| `server/backup/history.ts` | new service |
| `tests/unit/backup-history-migration.test.ts` | migration tests |
| `tests/unit/backup-history.test.ts` | service tests |
| `docs/PHASE9B_M1_BACKUP_HISTORY.md` | this document |

No other file is changed. `history.ts` imports only `node:crypto`, `node:fs`, `node:path`, the `DbAdapter` type and
`./errors`, `./kdf`, `./paths`; it has no dependency on the engine, runtime or restore modules (a test checks this).

## Decisions

- **D1 — history in SQLite, with reconciliation.** The table lives in the database that is backed up. Rows are written
  only when an attempt has finished, and `reconcile()` brings the table back in line with the backup folder (see
  "Restore and history").
- **D2 — plain `.sqlite` safety copies are separate.** Pre-migration and pre-restore `.sqlite` copies are never
  recorded and never count as "last verified backup". The requirement for *encrypted* pre-migration / pre-restore
  safety backups remains and is future work.
- **D3 — kinds.** The application accepts `manual`, `scheduled`, `onclose`, `prerestore` (`HISTORY_KINDS`). The
  database checks the shape only (`[a-z][a-z0-9]{0,15}`), so a future kind (e.g. `premigration`) needs no table rebuild.
- **D4 — this new document** (ARCHITECTURE / TESTING_REPORT are not edited in M1a).
- **D5 — `server.ts` integration is deferred** until Phase 9A.4 is committed.

## Schema (`backup_history`)

One row per finished attempt or per discovered file. Key columns:

| Column | Notes |
|---|---|
| `attempt_id` | UNIQUE, UUID-shaped. Engine attempts: v4 from the caller. Discovered files: deterministic id from the file name (`discoveredAttemptId`). |
| `backup_id` | UNIQUE, from the backup header; NULL until verified. |
| `kind` | shape-checked (D3). |
| `status` | `VERIFIED`, `FAILED`, `CANCELLED`, `INTERRUPTED`, `UNVERIFIED`. |
| `origin` | `ENGINE`, `ATTEMPT_JOURNAL`, `DISK_SCAN`. |
| `started_at`, `finished_at`, `verified_at`, `last_check_at`, `deleted_at` | `YYYY-MM-DDTHH:MM:SS.mmmZ` only. |
| `file_name` | UNIQUE, a bare `*.btbackup` name; `/`, `\` and `:` refused. Never a path. |
| `file_bytes`, `plaintext_bytes`, `plaintext_sha256`, `schema_version`, `app_version`, `kdf_n/r/p`, `duration_ms`, `cleanup_pending` | verification facts; typed and range-checked (KDF within the engine's bounds). |
| `error_code`, `error_stage` | upper-case code and a short safe label only. No message text, path or stack is ever stored. |
| `actor_user_id` | positive integer; no foreign key (history must outlive users). |
| `last_check_code` | result code of a later check. |
| `deleted_reason` | `RETENTION`, `MANUAL`, `MISSING`. |

Table CHECKs tie each status to its shape:
- `VERIFIED`: origin ENGINE or DISK_SCAN, every verification fact present (including `app_version`), no error.
- `FAILED` / `CANCELLED`: origin ENGINE, an error code, no file, no backup id, no `verified_at`.
- `INTERRUPTED`: origin ATTEMPT_JOURNAL, a start time, no file, no error.
- `UNVERIFIED`: origin DISK_SCAN, a file, no `verified_at`, no error.
- Also: the deleted pair is both set or both NULL; a check code needs a check time; KDF columns are all set or all
  NULL; ENGINE rows need `started_at`.

Indexes: `idx_backup_history_finished(finished_at)` and partial `idx_backup_history_verified`
(`status = 'VERIFIED' AND deleted_at IS NULL`).

### Immutability rules (triggers)

- `DELETE` is always refused (`BACKUP_HISTORY: history rows are never deleted`).
- An `UPDATE` is accepted only in one of three forms; anything else is refused
  (`BACKUP_HISTORY: recorded facts cannot be changed`):
  1. **UNVERIFIED → VERIFIED** on a non-deleted row: verification facts that were NULL are filled once (a present
     value must stay equal); every other column unchanged.
  2. **Mark deleted**: `deleted_at` and `deleted_reason` set once from NULL; everything else unchanged. A deleted row
     is never revived.
  3. **Record a check**: only `last_check_at` / `last_check_code` change.

The CHECK constraints validate the resulting row independently, so a permitted form still cannot produce an invalid row.

## Service API (`server/backup/history.ts`)

All writes run in one transaction. Invalid input throws `TypeError('backup history: invalid …')` and writes nothing.
Conflicts throw `HistoryError` with code `HISTORY_CONFLICT`; unknown rows `HISTORY_NOT_FOUND`.

| Function | Behaviour |
|---|---|
| `recordVerified(db, facts, ctx)` | After a successful engine run. Inserts VERIFIED/ENGINE → `inserted`. Same facts again → `unchanged`; different facts for the same file or attempt → conflict. If the file was discovered first (UNVERIFIED, same kind and size, not deleted) it is upgraded in place → `upgraded` (keeps its deterministic attempt id). Validates: bare safe name, name prefix = kind, name time ≥ `createdAt` (to the second), v4 ids, real timestamps, hash, sizes, KDF bounds, app version. Extra fields (e.g. `path`, `rowCounts`) are ignored and never stored. |
| `recordFailure(db, f)` | FAILED, or CANCELLED for code `CANCELLED`. A code outside `BACKUP_ERROR_CODES` is stored as `UNKNOWN`; an unsafe stage label is dropped. Idempotent per attempt. |
| `recordInterrupted(db, j)` | INTERRUPTED/ATTEMPT_JOURNAL from an attempt journal (the journal itself is M3). Idempotent. |
| `upgradeVerified(db, name, facts)` | UNVERIFIED → VERIFIED after a full check (M3). Refuses a different name, size or kind, a deleted row, or an unknown file. |
| `recordCheck(db, name, code, at?)` | Updates only the check columns. |
| `markDeleted(db, name, reason, at?)` | Sets the deletion once; a second call → `unchanged`. |
| `reconcile(db, dir, fsx?)` | See below. |
| `lastVerified(db, dir, fsx?)` | Newest VERIFIED, non-deleted row whose file currently exists as a plain file → `{ finishedAt, kind }` or `null`. |
| `list(db, { limit })` | Newest first; limit clamped to 1–500 (default 100). Returns no path, no plaintext hash, no backup id. |
| `parseBackupName`, `discoveredAttemptId`, `isHistoryKind` | Helpers. |

### `reconcile`

- The folder must be a real directory (not a link). If it is missing, a link, or unreadable, the result is
  `folderUnavailable: true` and **nothing is changed**.
- Only plain files whose name matches the engine's backup name pattern with an allowed kind are considered. Links,
  folders, `.partial` files, `.sqlite` copies, empty files, unknown kinds and malformed names are counted as `ignored`.
- A row whose file is gone is marked deleted with reason `MISSING` **only** when `lstat` reports `ENOENT`. Any other
  error (e.g. `EACCES`) changes nothing.
- A file without a row is added as `UNVERIFIED` / `DISK_SCAN`, with the time from the file name, the size from the
  file, and a deterministic attempt id. It is never added as VERIFIED.
- A file whose row is already deleted is ignored (never revived).
- All changes happen in one transaction; a second run changes nothing. Returns
  `{ discovered, markedMissing, ignored, folderUnavailable }`.

## Restore and history

Because the history lives in the database being backed up, restoring an older backup also restores an older history.
Backups made after that point are missing from the restored table. `reconcile()` adds them back as UNVERIFIED with
the same deterministic attempt ids, so repeated reconciliation is stable. They do not count as `lastVerified` until a
full check (M3, `upgradeVerified`) confirms them. A test covers this.

## `lastVerified`: existence is not proof of integrity

`lastVerified` checks only that the file exists as a plain file. It does not read, decrypt or hash it. A file that
exists may still be damaged or have been replaced. Before any restore, M3 must do a real check (header, password,
authentication tag and hash), and record the result with `recordCheck`.

## Other notes

- **MySQL export** includes every table, so it includes `backup_history`.
- **Downgrade**: an older application refuses a database at schema version 12 (the existing newer-version refusal).
- The migration is forward-only and frozen once released; it adds one table and changes no existing row.

## Deferred

- **M1b** — `server.ts` integration: call `recordVerified` / `recordFailure` around the engine, run `reconcile` at
  start, report `lastBackup` from `lastVerified`, and report the newest plain safety copy separately
  (`lastPlainSafetyCopy`). Waits for Phase 9A.4 to be committed (D5).
- **M3** — attempt journal (writes `recordInterrupted` after a crash) and a full password/integrity re-check that
  upgrades UNVERIFIED rows and records check results.
- **M4** — after a restore, re-record the pre-restore backup's row in the restored database.
- **M5** — the `onclose` engine kind (the engine currently supports `manual`, `scheduled`, `prerestore`).
- **Future** — `premigration` kind and encrypted pre-migration / pre-restore safety backups.

## Tests

- `tests/unit/backup-history-migration.test.ts` — 93 tests: appended as version 12; on all 9 legacy fixtures it adds only
  `backup_history` with row counts, integrity and foreign keys unchanged, and it is idempotent; an injected failure rolls back
  completely; every CHECK, uniqueness rule and trigger rule (accepted and refused cases).
- `tests/unit/backup-history.test.ts` — 45 tests: every service function, including validation, idempotency, conflicts,
  reconciliation edge cases (missing/linked/unreadable folder, `ENOENT` vs `EACCES`, ignored entries, no revival,
  the restore case), `lastVerified`, `list` privacy, and import isolation.

All tests use temporary databases and folders. Results are Linux only; Windows has not been run for M1a.
