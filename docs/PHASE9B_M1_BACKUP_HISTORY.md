# Phase 9B — Milestone M1: Backup History (M1a + M1b)

Status: M1a committed (`12974b7`). M1b (engine/runtime/`server.ts` integration, section "M1b") implemented in the working
tree, **not committed**. Tests: Linux only; Windows pending.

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
- **D5 — `server.ts` integration is deferred** until Phase 9A.4 is committed. (Done in M1b, after `3bd13f5`.)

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

## M1b — integration into the engine, runtime and server

Owner decisions: **D1 (option a)** recording and reconciliation run under the same backup lock; **D2** a history write
that fails never fails a published backup.

| Path | Change |
|---|---|
| `server/backup/engine.ts` | two optional hooks: `onPublished(result)` after publish and `onFailed(error)` after a failure's cleanup, both called while the backup lock is still held; an error they throw is ignored |
| `server/backup/historyRecorder.ts` | new: `recordPublished` / `recordFailed` (never throw; log a fixed line with stage and code only), `historyErrorCode` |
| `server/backup/runtime.ts` | option `history: { getDb }`; `runBackup` fixes the attempt id (v4), start time and actor before the engine starts, records from the hooks, returns `attemptId`, `startedAt`, `history`; new `reconcileHistory()` under the lock |
| `server/backup/selftest.ts` | one extra log line `[BACKUP-SELFTEST] history <outcome>` (test-only hook) |
| `server.ts` | runtime gets `history: { getDb: () => db }` (always the current database; a restore replaces it); `reconcileHistory()` at startup after the sweep |
| `tests/unit/backup-history-integration.test.ts`, `tests/characterization/20-backup-history.test.ts` | new tests |

### D1: why the attempt id cannot be lost

`recordVerified` keeps the deterministic id of an UNVERIFIED row if reconciliation saw the file first. M1b makes that
impossible for engine backups: the engine publishes and calls `onPublished` (which writes the VERIFIED row with the
engine attempt's id, start time, actor and cleanup count) **before** it releases the lock, and `reconcileHistory()` only
runs while holding the same lock. `BackupLock` is exclusive across processes (SQLite `BEGIN EXCLUSIVE`) and fails fast
within a process, so a reconciliation during a backup or a restore is skipped (`BACKUP_IN_PROGRESS`, logged as a code)
and never waits. No nested lock: the hooks never take the lock, and `reconcileHistory()` must not be called inside
`exclusive()` (it would be refused, not deadlock). No filename matching was added.

### D2: failures of the history write

`recordPublished` catches every error (e.g. `INVALID_FACTS` when the clock moved backwards so the file name is older than
the header time, `HISTORY_CONFLICT`, `SQLITE_*`, a closed database, or an error while getting the database) and logs
`[BACKUP-HISTORY] … (stage=record-verified code=<CODE>)`: no message text, path, file name or backup id. `runBackup` still
resolves with the backup (`history: 'not-recorded'`); a backup failure still rejects with its own error. The next
reconciliation (at the next start) adds the file as UNVERIFIED with its deterministic id; it does not count as
`lastVerified` until a full check (M3).

**Review finding M-1 (resolved):** the runtime used to call `getDb()` before entering the recorder's error handling, so an
error there was swallowed by the engine's hook guard without a log line, and the result said `history: 'disabled'`. The
runtime now passes `getDb` itself to `recordPublished` / `recordFailed`, which call it inside their own `try`: such an
error is logged like any other (`stage=record-verified` or `stage=record-failure`, with a safe code, e.g. `UNEXPECTED` or
`SQLITE_IOERR`) and the result says `history: 'not-recorded'`. Two tests cover both paths.

### Which attempts are recorded

- Published: VERIFIED/ENGINE. Failed or cancelled **after the lock was taken**: FAILED/CANCELLED with code and stage,
  written after cleanup, still under the lock (so never into a database that a restore is replacing).
- Refusals before the lock (invalid options, another backup or restore holds the lock, private-folder checks) are not
  attempts and are not recorded.
- Kinds: the engine creates `manual`, `scheduled`, `prerestore`; the recorder accepts all four history kinds. `onclose`
  is refused by the engine before the lock until M5. Today the only caller in the server is the test-only self-test
  (`manual`); there is no backup route or scheduler yet.
- Plain `.sqlite` copies are never recorded (reconciliation ignores them). The host-status `lastBackup` field still
  reports the newest plain `.sqlite` copy, unchanged.
- The startup reconciliation does nothing (and creates no folder) when `backups/encrypted` does not exist.

### Known limitations (deferred, not completed work)

These were found in the M1b review and are accepted as open; none of them is fixed in M1b.

- **L-1 — negative duration after a backwards clock correction.** The engine measures `durationMs` with the wall clock.
  If the clock is set back during a backup (e.g. a small time-sync correction), the duration can be negative; the
  history refuses it (`INVALID_FACTS`) and the row is not recorded. The backup itself still succeeds
  (`history: 'not-recorded'`), and a later reconciliation adds the file as UNVERIFIED. There is no dedicated test for
  this case.
- **L-2 — reconciliation is not tested against a lock held by another process.** The test named "another process
  holding the lock" in `backup-history-integration.test.ts` takes the lock in the same process, so it exercises the
  in-process fast path. Cross-process exclusivity of `BackupLock` is covered by the Phase 9A.4 tests, but there is no
  cross-process test specific to reconciliation.
- **L-3 — reporting and timing.** The host-status `lastBackup` field still reports the newest plain `.sqlite` copy (not
  `lastVerified`); reconciliation after a restore happens only at the next start; the `onclose` kind waits for M5
  (see "Deferred").
- **L-4 — no server-level test for a backup cancelled during shutdown.** The CANCELLED row is written by the engine's
  failure hook before the lock is released and before shutdown closes the database (covered at unit level by the
  cancelled-attempt test), but no server-level test verifies that a backup cancelled during shutdown receives a
  CANCELLED history row.

## Deferred

- **M1b leftovers** — report `lastBackup` from `lastVerified` and the newest plain safety copy separately
  (`lastPlainSafetyCopy`) in the host status: not done, the API is unchanged. Reconciliation after a restore runs at the
  next start, not right after the restore.
- **M3** — attempt journal (writes `recordInterrupted` after a crash) and a full password/integrity re-check that
  upgrades UNVERIFIED rows and records check results.
  - **M-3A (groundwork, implemented):** `recordRecoveredPublished` (UNVERIFIED, origin `ATTEMPT_JOURNAL`, the journal's
    attempt id; idempotent; conflicts change nothing), `recordInterrupted` keeps the journal's actor, `reconcile` takes
    `reservedNames` (files named by an unresolved journal never get a derived attempt id), and
    `server/backup/headerCheck.ts` authenticates only a backup's header with a password (`AUTHENTICATED` with the
    backup id, or the neutral `UNREADABLE_WITH_PASSWORD`; never "wrong password"). Nothing in production calls these
    yet: the journal store (M-3B, native addon) and the engine wiring, startup recovery and guards (M-3C to M-3E) wait
    for the native-addon prerequisites. A `.btbackup` restore whose header cannot be authenticated now answers
    `RESTORE_UNREADABLE_WITH_PASSWORD` (was `RESTORE_WRONG_PASSWORD`).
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

- `tests/unit/backup-history-integration.test.ts` (M1b) — 26 tests: recording through runtime and engine, the kinds,
  D1 (hook runs under the lock; reconciliation refused during a backup, a restore, or another holder), attempt-id
  consistency, D2 (clock moved back, closed database, `getDb` throwing for a published and for a failed attempt (M-1),
  throwing hook, conflict; recovery by reconciliation), failed and
  cancelled attempts, plain `.sqlite` separation, restore regression (history follows the current database).
- `tests/characterization/20-backup-history.test.ts` (M1b) — 2 tests: fresh start, and a server self-test backup recorded
  VERIFIED and kept over restarts, with MISSING/UNVERIFIED reconciled at start.

All tests use temporary databases and folders. Results are Linux only; Windows has not been run for M1a or M1b.
