# Testing Report

This report contains only results that were actually executed. Anything not executed is listed as such.

---

## Phase 9B: Group A, DATA-001/002, M-1, legacy import fix, M-3A

| | |
|---|---|
| Dates | 2026-12-13 to 2026-12-21 |
| Platform | Linux (container): every row below unless marked "owner". Linux results do not prove Windows behaviour. |
| Base | HEAD `5d80774` plus uncommitted working-tree changes (Group A, 409 delta, migration 0013, DATA-001/002 v2, corrections v2, M-1 delta, legacy import fix, M-3A) |

| Stage | Command | Result |
|---|---|---|
| Corrections v2 (before M-1) | `npm run lint`; full suite | lint clean; **68 files, 1169 passed, 10 skipped, 0 failed** |
| M-1 (password saves in order) | `npm run lint`; focused (8 files); full suite; `xvfb-run -a npm run test:e2e` | lint clean (after one fix in the new module); focused **204 passed, 1 skipped**; full **69 files, 1182 passed, 10 skipped, 0 failed**; E2E **6 files, 56 of 56 passed** |
| Legacy `.kmhbackup` error consistency | `npm run lint`; `npx vitest run tests/characterization/18-backup-runtime.test.ts` | lint clean; **9 passed, 1 skipped** (the skipped test needs a private LAN address) |
| M-3A groundwork | `npm run lint`; focused (10 files); full suite | lint clean (after one type fix in a new test helper); focused **238 passed, 1 skipped**; full **71 files, 1199 passed, 10 skipped, 0 failed** |
| Owner, Windows | full suite, reported by the owner | **67 files, 1082 passed, 18 skipped, 0 failed**, on a tree before the DATA fixes, M-1 and M-3A |

Cross-copy checks: the Linux and Windows `server.ts` give the same normalised Git hash
(`bb1ed8f93c6c1a3f285944477b07e09b46794a9a`) after the legacy import fix.

### Not executed
- E2E after the legacy import fix and after M-3A (no UI change in either).
- The Windows suite on the current tree (M-1 delta and M-3A).
- Two-PC LAN, hardware and power-loss tests (D-7, D-10).

---

## Phase 9A.4: backup engine in the server, host-only restore, restore interruption protection (A + C)

| | |
|---|---|
| Date | 2026-11-17 |
| Platform | Linux (container) and **Windows (run by the owner)**: automated suite, builds and one manual restore test on disposable data. See "Results (Windows, run by the owner)" and "Manual restore test (Windows)" below. |

Three Linux verification runs are recorded separately below: the A + C implementation, the audit fixes H1/M1/M2, and the F1 fix. All Linux counts are from commands actually run in the Linux container. The Windows results were run and reported by the owner on the Windows test computer; they were not executed in the container.

### Results (Windows, run by the owner)
Recorded 2026-12-06 from the owner's report. Includes the test-only timing fix in `tests/unit/backup-worker.test.ts` and `tests/helpers/backup-worker-faulty.ts`: the idle timeout of the timing tests is derived from the measured worker start-up time (`IDLE = max(300, ceil(3 x STARTUP) + 200)`) instead of a fixed value, because worker start-up on Windows exceeded the fixed window. The start-up figures (about 0.1-0.3 s on Linux, 0.5-1.0 s on Windows) come from the comment in `tests/unit/backup-worker.test.ts`; they were not measured again for this report. No production code was changed for this.

The full suite (`npx vitest run`, `vitest.config.ts`: `tests/**/*.test.ts`) is the **unit and characterization tests together**. The per-file rows below marked "subset" are already included in the full-suite count and must not be added to it. Electron E2E runs separately (`vitest.e2e.config.ts`, `tests/e2e/**/*.e2e.ts`).

| Command | Result |
|---|---|
| Full suite (`npx vitest run`, unit + characterization) | **826 passed, 17 skipped, 0 failed** (826 + 17 = 843, the same total as the Linux run's 834 + 9) |
| `npx vitest run tests/unit/backup-worker.test.ts` (after the timing fix; subset) | **24 passed** |
| `tests/unit/backup-bundle.test.ts` (subset) | **4 passed** (all 4 tests in the file, including `:130`, the built desktop worker) |
| Characterization 18 and 19 (subset; 10 + 4 tests) | **13 passed, 1 skipped** |
| `npm run lint` | clean |
| `npm run build:desktop`, `npm run build` | both succeeded |
| Electron E2E, `backup-worker.e2e.ts` only (separate from the full suite) | **5 passed**. The other 6 E2E files were not reported as run on Windows. |

Windows skips (17): named in the owner's later report of the skipped tests; they match the skip conditions for `win32`:
- **16 are certain from the code** (POSIX-only, always skipped on Windows): `backup-snapshot.test.ts:177`; `restore-marker.test.ts:107,127`; `backup-lock.test.ts:117,143`; `backup-paths.test.ts:129,136`; the 2 tests of `backup-private-dir.test.ts:122`; `restore-swap.test.ts:231`; `backup-engine.test.ts:76`; `backup-fs.test.ts:192,264`; `backup-runtime.test.ts:114,195`; `characterization/18-backup-runtime.test.ts:178`.
- **Ran on Windows, from the per-file results:** `18-backup-runtime.test.ts:75` (paired LAN client denied). Files 18 and 19 hold 14 tests, 13 passed and 1 skipped, and `:178` always skips on Windows. Also `backup-bundle.test.ts:130` (4 of 4 passed).
- **The 17th skip is `backup-engine.test.ts:367`** (large database, skipped because `BT_LARGE_TESTS` was not set). `characterization/01-auth-security.test.ts:187` is not among the 17.

### Windows full-suite runs reported later (owner)
Reported by the owner from the Windows test computer, in the order reported; the run dates were not recorded individually. The assessments come from read-only code inspection in the container; nothing was re-run there, and the Windows logs themselves were not reviewed in the container.

| Run | Reported result | Assessment |
|---|---|---|
| 1 | 815 passed, 11 failed, 17 skipped; 8 failed files, 14 failure log entries | The log never reached the container; **not analysed**. |
| 2 | 2 files, 27 passed, 3 skipped, 0 failed, 166 s | Not a full run: only `tests/unit/backup-runtime.test.ts` and `characterization/18-backup-runtime.test.ts` ran. Most likely a file filter on the command line (exactly these 2 of 60 files contain "runtime"); the configuration includes every file (`vitest.config.ts`: `tests/**/*.test.ts`). The command actually typed was not seen. |
| 3 | Interrupted after about 2–3 hours | Hook timeouts: `03-inventory-purchases-customers.test.ts`, two consecutive tests (90 s); `restore-swap.test.ts`, "a file referenced by a valid PRESERVED marker is never deleted" (90 s; reported duration 401 s); `backup-lock.test.ts`, "this process holding the lock blocks a child" (60 s; reported duration 1,249 s). Another `restore-swap.test.ts` test reported `PERMISSIONS_UNVERIFIED`. **Cause not established.** Hypotheses: the computer paused or was starved (the reported durations far exceed the timeouts, and the waits involved are asynchronous); slow PowerShell access-list checks contributing (15 s limit each, `server/backup/privateDir.ts:22`; several per hook in these two files). Whether the computer slept was not checked. |
| 4 | 57 files passed, 1 failed; 825 passed, 17 skipped, 1 failed; 1,278 s | `tests/unit/migrations.test.ts:261` expects the repository's `data/` folder to hold only the committed corrupt sample; it also held `jwt.secret`, `khushi_pharmacy.sqlite`, `-shm`, `-wal`. These are the files a development server writes when started from the project folder without `PHARMACY_DATA_DIR` (`server.ts:44`, `:46`, `:420`); the import under test cannot create them. A leftover of a local development run, not a product defect. Who started that server, and how the files were removed before run 5, is not recorded. |
| 5 | **58 files passed; 826 passed, 17 skipped, 0 failed; 1,158 s** | Latest result. 58 files = this tree's 60 minus the 2 M1a test files, so the Windows tree evidently did not contain M1a (inferred from the count). |

### Manual restore test (Windows, disposable data)
Run by the owner on the Windows test computer; recorded 2026-12-06. The production database and the installed application were not used.

| Step | Verified result |
|---|---|
| Setup | A disposable test server bound to `127.0.0.1:3000`, production mode, with its database isolated in a new temporary folder (demo seed data) |
| Backup | An encrypted backup export (format 1.0) completed successfully |
| Markers | Two marker suppliers were added **after** the export |
| Restore | `POST /api/backup/import` with the exported backup and its password completed successfully. (By design the server switches to the restored database without a restart; that the server stayed running was not separately recorded.) |
| Health | After the restore, the health endpoint returned HTTP 200 with database status OK |
| Data | The original suppliers were present; the two post-export marker suppliers were absent |
| Safety copy | A pre-restore safety copy was created. (Its folder was not part of the recorded observation; by design it is written to the data folder's `backups` folder.) |
| Audit | Exactly one `BACKUP_RESTORE` audit event was observed, with a loopback IP address; its description recorded invoice-numbering continuity. The code's template for that part of the description is "invoice numbering continues after the numbers already issued (…)" (`server/backup/restoreSwap.ts`); this is the template, not a verbatim copy of the observed text. |
| Cleanup | The disposable server was stopped and the temporary folder was deleted |
| ProgramData | A before/after comparison of the file **paths, lengths and timestamps** under the application's ProgramData folder showed no differences. This is a metadata comparison, **not** a byte-for-byte content comparison |

Incident during the test (not concealed): a second server-start attempt failed with `EADDRINUSE` because the original disposable server was still listening on port 3000. The second process did not become a running server. The ProgramData metadata comparison taken afterwards showed no differences.

Not covered by this manual test: every restore failure and recovery branch (wrong password, damaged or foreign file, disk space, lock held, A7 rollback, process killed during the restore, startup recovery). These remain covered by automated tests only.

### Results (Linux) — A + C implementation (before the audit fixes)
| Command | Result |
|---|---|
| `npm run lint` (`tsc --noEmit`) | clean |
| `npx vitest run` (full suite) | **57 files, 809 passed, 9 skipped, 0 failed**, 354 s |
| `xvfb-run -a npx vitest run -c vitest.e2e.config.ts` (Electron E2E) | **6 files, 56 passed, 0 failed**, 92 s (includes `backup-worker.e2e.ts`: the worker inside Electron's `utilityProcess`) |
| `npm run build:desktop` | succeeded; `dist-electron/server.cjs`, `dist-electron/backup-worker.cjs` |
| `npm run build` | succeeded; `dist/server.cjs`, `dist/backup-worker.cjs` (expected esbuild warning: `import.meta` is empty in CJS; the engine falls back to `__filename`). Note: `build:desktop` empties `dist/`, so run `npm run build` after it. |
| `dist/server.cjs` smoke test (temporary data folder, T1 trigger `ok`) | `[BACKUP-SELFTEST] result ok … verified=true cleanupPending=0`; startup recovery runs first in the startup sequence; with nothing to recover it logged nothing (the log contains no recovery line) |
| `git diff --check` | clean (new files checked separately for trailing whitespace) |

### Results (Linux) — audit fixes H1, M1, M2
| Command | Result |
|---|---|
| `npm run lint` | clean |
| `npx vitest run tests/unit/restore-failure-paths.test.ts` (new) | **21 passed** |
| `npx vitest run` (full suite) | **58 files, 830 passed, 9 skipped, 0 failed**, 361 s (809 + 21) |
| `npm run build:desktop`, `npm run build` | succeeded (same expected `import.meta` warning) |
| `dist/server.cjs` smoke test (T1 `ok`) | `[BACKUP-SELFTEST] result ok … verified=true` |
| Electron E2E, first run | **54 passed, 2 failed** (`standalone.e2e.ts`): the staff-discount approval dialog did not appear within 15 s, and the following "restart" test then counted 7 instead of 8 sales because that sale had not been completed. The cause was **not proven**; neither test touches restore code. |
| Electron E2E, reruns | `standalone.e2e.ts` alone: 18/18 twice; complete suite: **6 files, 56 passed, 0 failed**, 81 s |
| `git diff --check` | clean |

### Results (Linux) — F1 (rollback-finalized needs the database-internal A7 row)
| Command | Result |
|---|---|
| `npm run lint` | clean |
| `npx vitest run tests/unit/restore-failure-paths.test.ts` | **25 passed** (21 + 4 new) |
| 12 related suites (all `restore-*` unit tests, `backup-runtime`, characterization 04, 14, 18, 19) | **211 passed, 1 skipped** (the private-LAN test) |
| `npx vitest run` (full suite) | **58 files, 834 passed, 9 skipped, 0 failed**, 350 s (830 + 4) |
| `npm run build:desktop`, `npm run build` | succeeded (same expected `import.meta` warning) |
| `git diff --check` | clean |
| Electron E2E, `dist/server.cjs` smoke test | **not rerun for F1** (the change only affects startup-recovery logic) |

Skipped (9): 7 Windows-only (4 private-folder access lists, junction, case-insensitive path, new-file access list), 1 gated large-database test (`BT_LARGE_TESTS=1`), 1 restore-denial test for a paired LAN client that needs a private-LAN address (this container only has 192.0.2.2). On Windows the POSIX-only tests skip instead (symlink cases in `backup-runtime`, `restore-marker`, `restore-swap`, characterization 18).

### Results (Linux) — full suite after the Windows timing fix, with the M1a work present (2026-12-06)
Run in the Linux container during the Phase 9B M1a work. The tree held the Phase 9A.4 files exactly as audited (all 31 entries byte-identical to the 2026-12-06 baseline, including the timing fix in `tests/unit/backup-worker.test.ts` and `tests/helpers/backup-worker-faulty.ts`) **plus** the uncommitted M1a files, so this is **not** a Phase 9A.4-only run.

| Command | Result |
|---|---|
| `npm run lint` | clean (M1a files included) |
| `npx vitest run` (full suite) | **60 files: 59 passed, 1 failed; 981 tests: 971 passed, 9 skipped, 1 failed**, 468 s |

- The only failure: `tests/characterization/00-startup.test.ts:23` (exact table list). The extra table is `backup_history`, created by M1a's migration 0012; the cause is M1a, not Phase 9A.4.
- Totals: 843 earlier tests + 138 M1a tests = 981. 971 passed = 138 M1a + 833 of the 834 earlier tests; the one earlier test that did not pass is `00-startup.test.ts`. Per-file results of the Phase 9A.4 files were not listed separately; this rests on the totals and the single named failure.
- Not rerun: Electron E2E and the `dist/server.cjs` smoke test.
- A Linux run of the Phase 9A.4 tree without M1a has not been done since the timing fix.

### New test files
| File | Tests | What |
|---|---|---|
| `backup-stage-timers.test.ts` | 12 | M1: the idle timeout pauses only during `snapshot`/`inspect`; the overall timeout never pauses |
| `backup-runtime.test.ts` | 20 | startup sweep, one backup at a time, restore under the shared lock (fail closed, also against another process), shutdown order and deadlines |
| `characterization/18-backup-runtime.test.ts` | 10 (1 skipped) | restore only for ADMIN/SUPER_ADMIN over loopback; 403 `RESTORE_HOST_ONLY` from a network address (also with forwarded headers); 409 while the lock is held or unverifiable; generic errors; startup sweep; T1 inert/active; shutdown during a backup |
| `e2e/backup-worker.e2e.ts` | 5 | worker in Electron's `utilityProcess`: ok, cancel, missing worker, worker crash, normal start runs nothing |
| `restore-stamp.test.ts` | 9 | stamp value and reserved range; signed/unsigned round trip (0, 1, ±limits, both sides of the range); `application_id` inside a transaction (rollback restores, commit persists) in DELETE and WAL mode; header bytes big-endian; integrity check and **all migrations keep the original value**; WAL rule: stale header, logical read from a private copy with SHM missing, originals unchanged, temp copies removed |
| `restore-marker.test.ts` | 9 | strict names (lower-case uuid v4); write/read back; sequences count invalid and `.tmp` names; checksum, key, id/sequence, phase and preserved-name validation; no-replace publication; crash between link and unlink; temp without final; symlink / hard-link refusal; ascending deletion; the `.work` sweep never touches restore files |
| `restore-audit-pending.test.ts` | 7 | exact 48-character prefix (no false positives from user text, upper case, leading characters); pending format validation (≤ 4 KiB, strict UTF-8, event/source pair …); 0 rows → one insert; retry → no second row; >1 rows → kept + `RESTORE_AUDIT_DUPLICATE`; write failure → kept, no throw; invalid without marker → kept + warning while a valid record is processed; invalid with same-id marker → stop |
| `restore-swap.test.ts` | 31 | successful restore with original `application_id` 0 / 1234 / −1 (safety copy = closed live file by SHA-256, exactly one audit row, no leftovers); refusals before any write (reserved id, disk space 507, pending recovery, non-pharmacy file); disk full at six steps before the replacement (original unchanged and back in service); A7 after an open failure and after a failed commit transaction; rollback impossible → fatal with evidence kept; C3/C3a (only same-restore orphans deleted, valid preserved files and unrelated files kept, ambiguous candidates stop, source change detected, disk full); `finishRollback` stopped at nine points and resumed. Since H1/M1 the state "process ended right after `REPLACED`" for these resume tests is produced by a real child-process `SIGKILL` (an in-process throw at that point is now rolled back by the restore itself); the assertions are unchanged |
| `restore-recovery.test.ts` | 23 | the startup state table: no files (unstamped, stamped, stamp only in WAL, missing database with/without artifacts); two restore ids; invalid markers and malformed names; invalid pending with/without same-id marker; lock unavailable; link/unlink crash resolved; PREPARED; SAFETY_READY with/without safety copy; REPLACED with stamped/missing/damaged database (verified rollback, current file preserved, audit after init); other restore's stamp; foreign database; complete commit evidence; three kinds of contradictory evidence; FINALIZED without proof |
| `restore-crash.test.ts` | 43 | **real process kills** (SIGKILL) at 19 restore steps (incl. between link and unlink, inside an open write transaction, inside the commit transaction), 10 A7 rollback steps, 12 startup-recovery steps followed by another start, and between the audit insert and the pending-record deletion; each followed by recovery and checks of integrity, live data, `application_id`, markers, pending records, audit rows (exactly one), leftovers, and an idempotent second start; plus: a preserved restored database copied back by hand stops startup |
| `restore-failure-paths.test.ts` | 25 | audit fixes. **H1:** the rename succeeds, then the folder sync or the post-rename step callback throws → verified rollback in process (`RESTORE_ROLLED_BACK`; previous data active, no stamp, no `BACKUP_RESTORE` row, exactly one rollback row, the restored file preserved with its stamp, the pre-replacement handler not used); rollback impossible → fatal, adapter closed, evidence kept, next start stops with `RESTORE_SAFETY_COPY_INVALID`. **M1:** `REPLACED` marker publication fails with `EEXIST`, with a raw `ENOSPC` once (both rolled back, no stray temporary marker) and persistently (fatal, adapter closed, startup recovery rolls back); the fatal rule for a closed adapter. **M2:** a real A7 rollback whose marker deletion fails (completely and part-way), then the database is used → the next start finalizes through the A7 row, keeps the data and is idempotent. **F1 and evidence rules** (real `recoverAtStartup` on constructed states): a valid pending record alone → stop, markers/pending record/database unchanged; with exactly one A7 row → finalized; a `RESTORE_ROLLED_BACK_AT_STARTUP` row, an A7 row of another restore, another restore's pending record, another event type, a stamped database, duplicate rollback rows, a `BACKUP_RESTORE` row, a damaged marker, an invalid pending record → stop; an unchanged database → normal cleanup |
| `characterization/19-restore-recovery.test.ts` | 4 | real server: 400 `RESTORE_UNSUPPORTED_FILE`; A7 over HTTP (400 `RESTORE_OPEN_FAILED`, previous data back, failed file preserved with stamp, one audit row, the next restore works); startup stops on a stamped database (fixed code, file untouched); a restore killed after the replacement is undone at the next start before requests are served |

Crash testing uses only a test child (`tests/helpers/restore-crash-child.ts`) that imports the internal modules and passes stop points through their `deps` parameter; no environment variable or production hook was added, and `PHARMACY_TEST_CRASH_MIGRATION` was not used. A process kill keeps the operating system's page cache, so it does not reproduce a power cut.

### Defects found and fixed
- **During A + C:** a kill between `link()` and `unlink()` while publishing the safety copy left two names for one file; recovery refused it as "not a plain file" and stopped startup unnecessarily. Recovery now removes only the temporary name when both names are the same file (and an unpublished temporary copy), and still stops for anything else (`restore-crash.test.ts`, step `link:2`).
- **H1 (independent audit):** a failure after the successful rename (folder sync, step callback) entered the "nothing was replaced" handler, which reopened the restored, stamped database as live, deleted the markers and answered "data unchanged". Fixed with an explicit replacement boundary and a post-replacement path that always rolls back from the verified safety copy or exits.
- **M1 (independent audit):** a `RestoreFailure` while publishing the `REPLACED` marker left the server running with a closed adapter. Fixed by the same post-replacement path and by making a closed active adapter always fatal.
- **M2 (independent audit):** a completed A7 rollback whose marker cleanup failed made the next start stop with a false `RESTORE_DB_CONTRADICTION` once the database had been used. Fixed with the `rollback-finalized` recognition.
- **F1 (post-fix audit):** the first M2 rule also accepted a valid pending record alone, which cannot tie the current database to the rolled-back one (a database replaced by hand would have been accepted). Now exactly one database-internal `RESTORE_ROLLED_BACK_AFTER_OPEN_FAILURE` row of the exact restore is required; otherwise startup stops (the double failure "audit insert and marker cleanup both failed" needs manual recovery when the database has been used since the rollback; if the database is still identical to the old live file, the normal `ROLLED_BACK` cleanup completes).

### Not verified (pending, Windows / hardware)
- All Windows/NTFS behaviour: rename over an existing database, sharing violations (another program holding the database), antivirus/indexer interference with hard-link publication, `ERROR_DISK_FULL` → `ENOSPC`, read-only inspection creating `-shm` in a temp copy, durability of new names after power loss (no folder flush on Windows), abrupt termination during the replacement, Electron's "backend failed" display after a recovery stop.
- Physical power loss (only on disposable test data / a VM hard reset).
- 507 `RESTORE_DISK_SPACE` through the real server (covered at module level; the server has no way to inject free space, by design).
- Restore denial for a paired LAN client on a real two-PC private network. **Not performed: no second PC is available.**
- ~~The Windows-only tests listed above and the full suite on Windows.~~ Done by the owner (826 passed, 17 skipped, 0 failed; see "Results (Windows, run by the owner)"). Still open on Windows: the POSIX-only tests (they skip there) and the gated large-database test.
- Restore failure, rollback and crash-recovery branches on Windows are covered only by the automated suite; only the successful restore was tested by hand.
- Electron's shutdown/restart behaviour and "backend failed" display after a fatal backend exit (Linux E2E does not cover this path).
- Known `rollback-finalized` limits (not defects of a test run): the database-internal row is evidence within the existing trust boundary, not a cryptographic binding; the marker `source` / pending-event consistency is not enforced.

---

## Phase 9A.3: encrypted backup engine (library only)

| | |
|---|---|
| Date | 2026-11-15 |
| Platform | Linux (container) and **Windows 11 (run by the owner)**. The engine is not wired into the server yet (Phase 9A.4). |

### Results (Linux)
| Command | Result |
|---|---|
| `npm run lint` (`tsc --noEmit`) | clean |
| `npx vitest run tests/unit/backup-*.test.ts` | **12 files, 193 passed, 8 skipped, 0 failed** (7 Windows-only, 1 gated large test) |
| `npx vitest run` (full suite) | **47 files, 637 passed, 8 skipped (the same), 0 failed**, 374 s |
| `npm run build:desktop` | succeeded; `dist-electron/backup-worker.cjs` (45.4 kB) produced next to `server.cjs` |
| `BT_LARGE_TESTS=1 npx vitest run tests/unit/backup-engine.test.ts -t "large database"` | passed: **1001 MiB** database backed up and verified with the default KDF in **10.8 s**; peak process RSS +186 MiB (includes scrypt's 128 MiB); main-thread Buffer memory +0 MiB |

### Results (Windows 11, run by the owner)
| Command | Result |
|---|---|
| full test suite | **47 test files passed (47); 634 passed, 11 skipped, 0 failed**; 1213.45 s |
| focused backup tests (12 files) | **12 test files passed (12); 190 passed, 11 skipped, 0 failed**; 583.56 s |
| `npm run build:desktop` | successful |
| previously failing lock cleanup regression test (`backup-engine.test.ts` "another holder of the backup lock") | 1 passed |
| `git diff --check` | clean |

The first Windows run of the focused backup tests had one failure: `EBUSY` when the test cleanup deleted `.work/backup.lock` while the child process holding the lock was still exiting (Windows cannot delete a file another process still has open; Linux can). It was resolved by a **test-only** change to the `createBackup` `afterEach` cleanup hook in `tests/unit/backup-engine.test.ts`, which now waits for each child process to exit before removing the test folder. The production lock and backup implementation were not changed for this correction.

### New test files
| File | Tests (Linux) | What |
|---|---|---|
| `backup-snapshot.test.ts` | 9 | snapshot of a live WAL database into a private file: self-contained (DELETE journal, no side files), facts correct, live files unchanged, plaintext only in `.work`; **consistent while another process keeps committing**; an uncommitted transaction is excluded; unsafe targets (non-empty, symlink, existing side file, missing source); non-pharmacy database; damaged copy fails integrity; **a locked source is refused (better-sqlite3 resolves with 0 pages — detected)**; SQLite error mapping; > 4 GiB (sparse, Linux-only) |
| `backup-pipeline.test.ts` | 9 | encrypt/verify round trip against an independent decode; **64 MiB with bounded Buffer memory** (< 32 MiB growth); FILE_TOO_LARGE before key derivation; disk full / write errors / fsync errors / short writes; run-time KDF failure; wrong password, flipped bit, truncation, appended bytes, damaged header, empty file; plaintext limit and oversized file refused before reading; every mismatching fact is VERIFY_FAILED |
| `backup-engine.test.ts` | 20 + 1 Windows-only + 1 gated | new error codes; KDF_FAILED vs KDF_PARAMS_REJECTED; `'wx+'` partial; `verifyPrivateFile` (POSIX, and Windows rules with an injected runner); end to end: publish only in `encrypted/`, nothing left in `.work`, live database and legacy backups byte-identical, progress stages in order, independent verify and decrypted row counts; default KDF; concurrent writer; lock held by another process; invalid options; disk space; snapshot file access list not verified (no plaintext written); non-pharmacy database; no hard links; plaintext cleanup failure → published with `cleanupPending`, next sweep removes it; **process killed mid-backup → next backup removes the leftovers**; a second backup never replaces the first; no password in results, errors or console |
| `backup-worker.test.ts` | 20 | worker crash, silent exit, exit code, malformed result, wrong job id, leaked field, hang (idle timeout), endless progress (overall timeout), hang after writing the plaintext snapshot, verification failure after the real job, pass-through and invalid codes/stages, heap over the limit, missing worker script; cancellation before start, while plaintext exists, during a real backup — each followed by: right code, nothing published, `.work` clean, lock free; `verifyBackupFile` (good file, wrong password, corrupt, truncated, trailing data, not a backup, missing, relative path, empty password, symlink); protocol validation |
| `backup-bundle.test.ts` | 3 | engine and worker bundled like the desktop build and run by **plain Node** (no TypeScript loader): backup and verify, worker found as `backup-worker.cjs`; the real `dist-electron/backup-worker.cjs` runs a backup (skipped if `build:desktop` has not run) |

### Skipped on Linux (Windows-only, to be run by the owner)
- The 6 from Phase 9A.2 (real PowerShell access lists, junctions, case-insensitive database path).
- `backup-engine.test.ts`: a new file in the private `.work` has exactly the inherited private entries (real PowerShell).
- Gated: the ~1 GB test (`BT_LARGE_TESTS=1`).

On Windows these skip instead (POSIX-only): the 8 from Phase 9A.2, `backup-engine.test.ts` POSIX `verifyPrivateFile`, and the sparse > 4 GiB snapshot test.

### Notes
- Found during implementation: when the source database is locked, better-sqlite3's `backup()` resolves successfully with `{totalPages: 0}` and copies nothing. The snapshot now waits for a read lock (busy timeout) and refuses an empty or incomplete copy (`SNAPSHOT_FAILED` `busy`).
- Not verified yet: the worker inside Electron's `utilityProcess` (the engine is not imported by `server.cjs` until 9A.4).

---

## Phase 9A.1 and 9A.2: backup format, key derivation and safe file operations (library only)

| | |
|---|---|
| Date | 2026-11-15 |
| Platform | Linux (container) and **Windows 11 (run by the owner)**: 9A.1 focused tests (70/70) and the scrypt benchmark; 9A.2 results below. |

### Results (after the Windows/POSIX path fix)
| Platform | Command | Result |
|---|---|---|
| Linux | `npm run lint` (`tsc --noEmit`) | clean |
| Linux | `npx vitest run tests/unit/backup-*.test.ts` | **7 files, 132 passed, 6 skipped (Windows-only), 0 failed** |
| Linux | `npx vitest run` (full suite) | **42 files, 576 passed, 6 skipped (the same Windows-only backup tests), 0 failed**, 342 s |
| Windows 11 (owner) | focused backup tests (7 files) | **130 passed, 8 skipped (Linux-only), 0 failed**; the path-comparison test passes after the fix |
| Windows 11 (owner) | full suite | **574 passed, 8 skipped, 0 failed** |
| Windows 11 (owner) | `npm run build:desktop` | completed successfully |

### Backup test files
| File | Tests (Linux) | What |
|---|---|---|
| `backup-kdf.test.ts` | 28 | scrypt + HKDF keys, NFC, salts, hostile parameters rejected before scrypt, wiping, `DEFAULT_KDF` (2^17/8/1, frozen, within bounds) |
| `backup-format.test.ts` | 41 | round trip, header and record tampering, wrong password, record type/order, truncation, insertion, removal, trailing data, cross-file records, versions, no secrets in errors, `end()` during `push()` races, `maxPlaintextBytes` (no option = unchanged; exactly the limit accepted, one byte over refused from the frame header before the body; invalid values are a TypeError) |
| `backup-detect.test.ts` | 6 | `.btbackup`, legacy `.kmhbackup`, SQLite, base64 SQLite, unknown; read-only |
| `backup-paths.test.ts` | 12 + 1 Windows-only | layout, `samePath`/`isInside` follow the rules of the given platform on any host (Windows: case-insensitive, drive letters, `\` and `/`; POSIX: case-sensitive, `\` is part of a name), `isInside` (a child named `..foo` is inside; `..` itself is not), a real-path error such as a symlink loop is PATH_REJECTED (not ignored), generated names (unique), traversal / separators / streams / reserved names / look-alikes refused, protected paths (database, `-wal`, `-shm`, `-journal`, legacy backups, data folder), symlink to the database refused, 4 GiB limits and format overhead |
| `backup-private-dir.test.ts` | 10 + 4 Windows-only | scripts use no cmdlets (only the PowerShell language and .NET types); the child environment pins `PSModulePath` to the system modules and drops look-alike variables; SDDL check (exact owner/SYSTEM/Administrators, inheritance blocked; extra, deny, inherited, read-only and other-account entries refused); injected PowerShell runner: owner must be the process user or the token owner reported by Windows, fail closed on blocked/timeout/bad output, apply then independent read-back; fixed scripts; POSIX 0700 and owner, symlinked folder refused |
| `backup-fs.test.ts` | 20 | creating and publishing require a held `BackupLock` (a released lock, a layout or a look-alike object is refused, nothing created or published); `encrypted/` must verify as private before publishing (POSIX mode/symlink, and with an injected Windows runner); on Windows a lasting EPERM while linking is FS_BUSY, ENOTSUP is still HARDLINK_UNSUPPORTED; retry codes and waits (7.95 s, then FS_BUSY); exclusive creation (0600, never opens an existing name); short writes, full disk; hard-link publishing (exact bytes, never replaces an existing backup, no-hard-link disks fail safely, locked link retried, cleanup pending); unsafe inputs refused; free space rule; 4 GiB database limit (sparse file); backup-file size checked without reading; a full cycle leaves the live database, its WAL and legacy backups byte-identical (hash, size, mtime) |
| `backup-lock.test.ts` | 15 + 1 Windows-only | lock in one process (rollback journal, empty lock database); **separate processes:** a child holding the lock during asynchronous work blocks this process and the reverse, a killed holder releases at once; planted symlink / hard link as lock or journal refused; symlinked or open `.work` refused; **journal:** exists while held and is removed at release, a dead holder's journal is handled by SQLite, another holder gives BACKUP_IN_PROGRESS immediately without its journal being touched; sweep removes only our temporary files (not folders, links, unknown names or multi-name files), removes a cleanup-pending `.partial`, and cleans up after a writer killed mid-write |

### Skipped on Linux (Windows-only, to be run by the owner)
- `backup-private-dir.test.ts` "Windows (real access lists through PowerShell)": new folder gets exactly owner/SYSTEM/Administrators with inheritance blocked (independent read-back); an existing open folder is tightened; a path with spaces, quotes, brackets and `$` is handled literally; a junction is refused.
- `backup-lock.test.ts`: `.work` replaced by a junction is refused.
- `backup-paths.test.ts`: a differently-cased path to the live database is refused.

On Windows these tests skip instead (POSIX-only): the symlink cases in `backup-paths` (2, including the symlink-loop test) and `backup-lock` (2), the POSIX folder-mode tests in `backup-private-dir` (2), and in `backup-fs` the sparse 4 GiB file test (NTFS would allocate the space) and the non-private `encrypted/` POSIX test (2).

### Notes
- Implementation found one error in the reviewed plan: SQLite creates `backup.lock-journal` itself while the lock is held (an empty database), so a journal on disk may belong to an active holder. The planned deletion of an existing journal before locking was removed (approved by the owner); the journal is only checked to be a plain single-name file and SQLite handles it.
- Security review corrections (approved): M1 creating/publishing require the held lock and a verified `encrypted/`; M2 PowerShell scripts without cmdlets and a pinned `PSModulePath`; L1 lasting EPERM on Windows is FS_BUSY; L2 `isInside` accepts child names starting with `..`; L3 real-path errors other than ENOENT are refused; L7 KDF documentation corrected.
- The PowerShell scripts could not be executed in the Linux container; they are exercised by the Windows-only tests, which passed in the owner's Windows run.
- **Windows run found one defect (fixed):** `samePath`/`isInside` used the host's `path` module, so on Windows `path.win32.relative` compared letter case insensitively even when `'linux'` was passed (`isInside('/a/data', '/a/DATA/backups/x', 'linux')` returned true). They now use `path.win32` or `path.posix` for the given platform. Normal use passes the host platform, so production behaviour did not change; a host-independent test was added.
- Not covered: another Windows account squatting `.work` (needs a second account; the logic is covered with the injected runner); PowerShell blocked by policy on a real machine (covered with the injected runner); SMB/network folders.

---

## Phase 8c: live refresh completed; desktop stream timeout and reconnect backoff

| | |
|---|---|
| Date | 2026-11-15 |
| Platform | Linux (container; desktop tests run Electron under xvfb) and **Windows 11 (run by the owner)**. Physical two-PC LAN test: **PENDING**. |

### Results
| Platform | Command | Result |
|---|---|---|
| Linux | `npm run lint` (`tsc --noEmit`) | clean |
| Linux | `npm run build` / `npm run build:desktop` | both succeeded (web; `main.cjs`, `preload.cjs`, `server.cjs`) |
| Linux | `npx vitest run --maxWorkers=1 --minWorkers=1` | **35 files, 444/444**, 0 unhandled errors, 0 skipped, 343 s |
| Linux | `xvfb-run -a npm run test:e2e` | **5 files, 51/51** (LAN 12, standalone 18, draft cart 9, payments 8, live screens 4), 0 unhandled errors |
| Windows 11 (owner) | `npx.cmd vitest run --maxWorkers=1 --minWorkers=1` | **35 files, 444/444 passed** |
| Windows 11 (owner) | `npm run build:desktop` | completed successfully |

No server process was left running.

### New tests
| File | Tests | What |
|---|---|---|
| `tests/unit/desktop-connection.test.ts` | 8 | **Reconnect backoff:** retries at 1 s, 2 s, 5 s, then 10 s (cumulative 1, 3, 8, 18, 28, 38 s) until a check succeeds, then stops with no timer left; repeated `start()` never adds a schedule; `stop()` clears the pending retry; `stop()` during a running check prevents any later retry; a new run starts again at 1 s; a check that throws continues the backoff. **Stream timeout:** `GET /api/events` gets 45 s and every other request keeps 30 s (including `POST /api/events` and other GETs); 45 s is more than twice the keep-alive, and the server's keep-alive really fires at 20 s. **Heartbeat unchanged:** 5 s with a 3 s timeout, and `connection.ts` uses these values and the stream policy (source check, because the module needs Electron) |
| `tests/unit/pinned-client.test.ts` | +1 | The timeout is an idle timeout (scaled down): a stream with keep-alives every 100 ms stays open for 1.2 s with a 400 ms timeout; once they stop, the stream ends with an error soon after the timeout |
| `tests/e2e/live-screens.e2e.ts` (new) | 4 | Real desktop app. **Customers:** a payment recorded elsewhere updates the row by itself; the selected customer (not the first in the list) stays selected; with a search, the text and the filtered list stay. **Hidden screen:** three changes while Customers is hidden cause **no** request from it; when shown, it reloads **exactly once** (one list and one ledger request). **Reports:** a sale elsewhere updates the total by itself, and the chosen start and end dates stay. **Purchases:** with one row added and a second item half-entered, a stock change elsewhere refreshes the medicine list (the option shows the new stock), while the row, supplier, selected item and quantity stay |

### Notes
- The live-screens tests found one problem in the test itself: an "Add" selector matched hidden buttons on other mounted screens. It now targets the visible item-bar button.
- Not covered: the reconnect backoff inside the real desktop app is exercised only by the existing LAN "host switched off" E2E (which passes) and by unit tests of the scheduler; there is no test that measures its timing inside Electron.

### Open items after Phase 8 (still open)
- **Physical two-PC LAN verification: PENDING.** All host/client tests ran as two app instances on one computer over 127.0.0.1. Real Wi-Fi or cable drops, the Windows Firewall prompt, UDP discovery and pairing revocation over a real network are untested.
- **Pairing revocation of a live-event stream opened over the LAN** is covered by unit tests only. In the test environment every request comes from this computer and carries no paired-client identity.
- **POS cart shows old stock (known limitation).** A live refresh updates the product cards and lists, but lines already in the cart keep the stock figure from when they were added, which sets the on-screen quantity limit. The host still checks stock on every sale and refuses an oversell.
- **Windows: intermittent timeout of the `0008` crash test, root cause UNKNOWN.** On a Windows full run of the Phase 8a code, `tests/unit/payment-migration.test.ts` › "the server is killed inside the 0008 transaction…" timed out at 120 s. It takes about 1.4 s on Linux, and the same crash hook passes on Windows in the `0009`/`0010` and `07-durability` crash tests. Commit `e4b5933` bounded each server readiness probe and added step timings to this test, so a recurrence reports where it stops. The test passed in the later Windows full runs (Phase 8b: 435/435; Phase 8c: 444/444); the cause has not been identified.

---

## Phase 8b: front-end live updates

| | |
|---|---|
| Date | 2026-11-15 |
| Platform | Linux (container; desktop tests run Electron under xvfb) and **Windows 11 (run by the owner)**. Physical two-PC LAN test: **PENDING**. |

### Results
| Platform | Command | Result |
|---|---|---|
| Linux | `npm run lint` (`tsc --noEmit`) | clean |
| Linux | `npm run build` (web bundle and server) | succeeded |
| Linux | `npx vitest run --maxWorkers=1 --minWorkers=1` | **34 files, 435/435**, 0 unhandled errors, 0 skipped, 323 s |
| Linux | `xvfb-run -a npm run test:e2e` | **4 files, 47/47** (LAN 12, standalone 18, draft cart 9, payments 8), 0 unhandled errors |
| Windows 11 (owner) | `npx.cmd vitest run --maxWorkers=1 --minWorkers=1` | **34 files, 435/435 passed** |
| Windows 11 (owner) | `npm run build:desktop` | completed successfully (web, Electron main, preload and backend bundles) |

No server process was left running after any run.

### New tests
| File | Tests | What |
|---|---|---|
| `tests/unit/live-client.test.ts` | 13 | SSE parser: LF, CRLF and CR; multi-line data; comments; the same result for every chunk size, including CR and LF split across chunks. Client: token only in the Authorization header; changes in order; a gap resyncs and still delivers the change; a restore resyncs; reconnect after a drop resyncs; a new boot id is reported and its seq 1 is not a gap; backoff of 1, 2, 4, 8, 16, 30, 30 s, restarting at 1 s after a working stream; 429 and 503 retried; 401 and 403 end without retrying; the five session-end reasons stop the client while SERVER_SHUTDOWN reconnects; `stop()` aborts and nothing reconnects; no token, no connection; all-stores streams track each store; topic matching |
| `tests/characterization/17-live-client.test.ts` | 2 | The client against a real server: receives changes; after a **server restart** it reconnects by itself, reports `boot-changed` and continues without a false gap; a suspended account and logout end the session and the client stops |
| `tests/e2e/lan.e2e.ts` | +2 | Two real Electron instances over the pinned-HTTPS proxy, run after the host was switched off and on again: a stock change on the **host** appears on the **client**'s open Inventory screen with no click or reload; a sale on the **client** appears in the **host**'s open Sales Register with no click or reload |
| `tests/e2e/draft-cart.e2e.ts` | +1 | A live stock refresh updates the POS product card by itself, while the cart lines, customer, discount and saved draft stay exactly as they were |

### Not covered
- Two physical Windows computers on a real network (Wi-Fi drops, firewall): **PENDING**.
- Since Phase 8c, a hidden screen reloading exactly once when shown again and a purchase being entered surviving a live refresh **are covered** by `tests/e2e/live-screens.e2e.ts` (see Phase 8c).

---

## Phase 8a: server event system (server-sent events)

| | |
|---|---|
| Date | 2026-11-14 |
| Platform | Linux (container; desktop tests run Electron under xvfb) and **Windows 11 (run by the owner)**. Physical two-PC LAN test: **PENDING**. |

### Results
| Platform | Command | Result |
|---|---|---|
| Linux | `npm run lint` (`tsc --noEmit`) | clean |
| Linux | `npx vitest run tests/unit/live-events.test.ts tests/characterization/16-live-events.test.ts` | 2 files, 25/25 |
| Linux | `16-live-events` repeated three more times | 12/12 each time |
| Linux | `npx vitest run --maxWorkers=1 --minWorkers=1` | **32 files, 420/420**, 0 unhandled errors, 0 skipped, 286 s |
| Linux | `xvfb-run -a npm run test:e2e` (including LAN host and client) | **4 files, 44/44** |
| Windows 11 (owner) | full Vitest run of the Phase 8a code (420 tests) | **419 passed; 1 timed out**: `payment-migration` › "the server is killed inside the 0008 transaction…" at 120 s. Root cause **UNKNOWN** (see Phase 8c › Open items). The Phase 8a tests, and this test, passed in the later Windows full runs of Phase 8b (435/435) and Phase 8c (444/444). |

No server process was left running after any run.

### New tests
| File | Tests | What |
|---|---|---|
| `tests/unit/live-events.test.ts` | 13 | Payload exactly `{seq, topic, tenantId}`; seq per store from 1; ready message with boot id; new boot id per start; store isolation (SUPER_ADMIN sees all); keep-alive; limits (per user, per paired computer, total; a closed stream frees its place); re-check closes only failing streams with the reason (account, store, **pairing revocation**); revoking one computer closes only its streams; logout closes only that token's streams; re-check at token expiry; a check that throws closes the stream; shutdown closes everything and stops timers; a vanished client is removed; route-to-topic mapping (reads, login, pairing, quote and "log in as" emit nothing) |
| `tests/characterization/16-live-events.test.ts` | 12 | Real server over HTTP: Authorization header required, token in the URL refused (400), bad token 403; events only for successful writes, in order, with no gap; refused (409) and invalid (400) requests emit nothing; a **rolled-back** sale (500) emits nothing; store 1 and store 2 see only their own events, the super admin both; suspending a store or an account ends its streams at once; the periodic re-check ends a stream whose account was disabled outside the API; token expiry ends the stream; logout ends only that token's streams; 5-stream limit per user (429) and release; keep-alive comments; new boot id and seq 0 after a restart; a backup restore sends `backups` and keeps valid streams open; graceful shutdown ends all streams (`SERVER_SHUTDOWN`) and exits with code 0 in well under the 5 s fallback. No customer data, invoice data, passwords or tokens in the stream or the server log |

### Found and fixed during 8a
The super admin's "log in as store owner" (`POST /api/superadmin/tenants/:id/login-as`) was first mapped to `users`/`settings` and emitted two events for the store. It changes no store data, so it now emits nothing. The integration test catches this by checking that a store's first event follows its stream's `ready.seq` with no gap.

### Not covered (and why)
- **Pairing revocation of a stream opened over the LAN:** covered by the unit tests only. In the test environment every request comes from this computer (loopback), and loopback requests never carry a paired-client identity. Still to verify on two physical computers (**PENDING**).
- **The desktop proxy, the backoff and the screens' live refresh:** done since, in Phase 8b (stream through the pinned proxy, screens) and Phase 8c (Customers and Reports, stream timeout, reconnect backoff); see those sections.

---

## Phase 7, Batch 2e: invoice numbering fix (legacy defect R4)

| | |
|---|---|
| Date | 2026-11-13 |
| Platform | **Linux only** (Electron under a virtual display, xvfb). Not run on Windows. |
| Commit | `f179128` (code, tests, docs) |

### Root cause
Invoice numbers were `INV-<store>-<1001 + number of the store's sales>`. A void deletes the invoice, so the count goes down and the next number already exists: the sale failed (UNIQUE constraint, HTTP 500, rolled back), or after voiding the newest invoice its number was issued again to a different sale.

### Fix
- `invoice_sequences` (migration 0011): one row per store holding the next number. Triggers refuse lowering or deleting it.
- The start value is above every number found in invoices, payment records, allocations, and ledger and audit texts that still name deleted invoices, and never below the old formula.
- `takeInvoiceNumber()` advances the sequence inside the sale transaction (`UPDATE … RETURNING`, under SQLite's write lock). It skips a number if it already exists.
- Restoring a backup keeps the higher of the restored and the already-issued sequence, so receipts handed out after the backup are never duplicated.
- No invoice number, payment, allocation, balance or ledger row is changed.

### Results
| Run | Backend (`npm test`) | Desktop E2E (`xvfb-run -a npm run test:e2e`, incl. LAN host + client) |
|---|---|---|
| 1 | 26 files, **368 passed**, 0 failed | 3 files, **36 passed**, 0 failed (standalone 18, payments 8, LAN 10) |
| 2 | 26 files, **368 passed**, 0 failed | 3 files, **36 passed**, 0 failed |

Lint (`tsc --noEmit`) is clean, and the DB call-site audit (291 call sites) finds no problems.

### New and changed tests
| File | Tests | What |
|---|---|---|
| `tests/characterization/14-invoice-numbers.test.ts` (new) | 5 | Void the oldest, a middle and the latest invoice, with new sales after each: INV-1001, INV-1-1002…1005, then 1006–1008, 1009–1011, 1012 (voided), then 1013–1014. No number is reused. 30 simultaneous sales get 30 different consecutive numbers. A failed sale (rolled back) does not use up a number. Numbering continues after restarts. Restoring an older backup continues after the highest number already issued (1005, not 1003). The database refuses lowering or deleting the sequence. |
| `tests/unit/invoice-sequence-migration.test.ts` (new) | 13 | 0011 on copies of all 9 databases made by the original app: no invoice or financial record changes; each store's next number is above every number mentioned anywhere; the originals are untouched. `payments-edge-cases` (where the original app re-issued INV-1-1004) continues at 1007. `multi-tenant`: store 3, whose invoices were deleted, continues at 1004. An injected failure rolls back the table, triggers and audit row. A server killed inside 0011 leaves v10 untouched, with a verified backup, and the restart migrates cleanly and sells INV-1-1007. |
| `tests/e2e/lan.e2e.ts` | +1 | Real desktop host and client: the administrator voids two older invoices from the client (INV-1-1002, INV-1-1004), then 3 host and 3 client sales are sent at once. They get INV-1-1007…1012, all new, and both computers list the same invoices. Run after the host's crash restart. |
| `02-sales`, `00-startup`, `13-payment-integrity`, `migrations` | changed | R4 tests flipped to `[FIXED R4]`. The integrity sweep now requires every sale to succeed (in 2d, 17 sales failed on R4). The expected table list and the upgrade audit types were updated. |

### Not executed
Windows; two physical computers; restoring a backup taken on a different computer that issued numbers of its own (the sequence follows the restored file and this computer's own high-water mark only).

---

## Phase 7, Batch 2d: verification of the payment batches (2a–2c)

| | |
|---|---|
| Date | 2026-11-13 |
| Environment | Linux container (no Windows), Node 22.23.4, Electron 45.2.3 under `xvfb-run` |
| Starting point | `bdfff09`, clean, identical to GitHub |
| Commands | `npm run lint`, `npm run audit:db-callsites`, `npm test`, `xvfb-run -a npm run test:e2e` (run twice) |
| Result | **Unit/backend: 24 files, 350 tests, all passing. Desktop end-to-end: 3 files, 35 tests (incl. 9 LAN host/client), all passing on two consecutive runs (84.4 s, 83.2 s).** Lint clean; DB call-site audit clean. No application code was changed in 2d. |

### Added verification tests
| File | Tests | Covers |
|---|---|---|
| `tests/unit/payment-migration.test.ts` | +4 | **0009 and 0010**: an injected failure at the end rolls back tables, triggers, rows and balances (the 0008 guards survive the 0009 attempt); the server **killed inside** 0009 / 0010 leaves the database untouched, a **verified pre-migration backup** exists and matches, and the next start migrates cleanly (0008 had these checks since 2a) |
| `tests/characterization/13-payment-integrity.test.ts` (new) | 2 | **Seeded sweep of 120 mixed operations** (sales cash/split/partial/credit, customer and invoice payments, refused overpayments, transaction-id replays, reversals incl. refused second reversals, voids incl. refused ones), then every invariant: invoice balance = total − allocations, status correct, payment never over-allocated, at most one reversal, reversed payments hold nothing, **each customer's stored balance = their ledger = what the records explain**, no advance while owing anything (approved order), seeded payment rows unchanged, reconciliation empty. **Protocol 3 request forms** against the protocol 4 host: older POS sale recorded correctly with a payment record; requests without a transaction id refused and nothing written |
| `tests/e2e/payments.e2e.ts` | +1 | **Failed response (server error, nothing saved) → the same transaction id is kept for the retry**; the saved payment carries it; "Record another payment" gets a new id |

### Review results
- **Customer balances:** exactly five places change a stored balance (sale, customer payment, invoice payment, reversal, void), each in one transaction with a ledger row and an audit row. Nothing else writes `current_balance` (opening balance only at customer creation). Backup restore swaps the whole file and migrates older backups after a verified backup; it never deletes payment rows.
- **Payment history:** no code updates or deletes `payments`, `payment_allocations` or `customer_carried_over_balances`; the database triggers refuse it (tested). The only allowed change is clearing an invoice link when the interim void deletes an invoice.
- **Administrator-only operations** (reversal, reconciliation, carried-over confirmation, void, discount limits) are enforced by the host (403 for STAFF, tested via API and from the desktop app).
- **Unrelated files:** Batches 2a–2d changed only payment-related server code, migrations, the POS / Customers / Sales Register / receipt screens, the API client, the demo seed (payment record for its sample sale), tests and docs.

### Findings (not fixed in 2d: verification only)
| Finding | Impact | Recommendation |
|---|---|---|
| **[LEGACY-BUG R4] invoice numbering after a void** (pre-existing; reproduced by the sweep: 17 of 34 sales after voids failed with a duplicate invoice number, each fully rolled back) | After an older invoice is voided, **every later sale fails** until numbering is fixed. No data corruption. | **Fixed in Batch 2e** (see that section) |
| Version-mismatch handling in the client | The blocking "Different software versions" screen stops the user, but the client's request forwarder itself does not refuse API calls in that state | The host stays safe (tested); harden the client in a later batch |

### Not executed (Batch 2d)
Windows hardware; two physical computers; real network drops; printers. See `PAYMENTS.md` §6–7.

---

## Phase 7, Batch 2c: payment screens, advance priority, retry protection

| | |
|---|---|
| Date | 2026-11-13 |
| Environment | Linux container (no Windows), Node 22.23.4, Electron 45.2.3 under `xvfb-run` |
| Commands | `npm run lint`, `npm run audit:db-callsites`, `npm test`, `xvfb-run -a npm run test:e2e` (run three times: twice before and once after a final cosmetic change) |
| Result | **Unit/backend: 23 files, 344 tests, all passing. Desktop end-to-end: 3 files, 34 tests, all passing on three runs (83.0 s, 82.6 s, 82.3 s).** Lint clean; DB call-site audit clean. API protocol 4 (unchanged). |

Decision applied: a customer's advance settles **1. opening balance, 2. confirmed carried-over balances (oldest first), 3. oldest invoices**; the rest stays advance. Applied whenever new debt appears (credit sale, Q1 confirmation, a reversal that re-opens items) and once for existing advances by migration `0010_apply_existing_advances` (permanent allocation rows, one audit row per customer, balances unchanged, unconfirmed discrepancies untouched).

### New and changed tests
| File | Tests | Covers |
|---|---|---|
| `tests/e2e/payments.e2e.ts` (new, real desktop app) | 7 | POS cash 500 + card 80 on a 380 bill: change 200, receipt lists each payment with cash received and change; walk-in must pay in full (Complete disabled, message); customer payment with **server preview** (opening 1200 settled, 300 advance), **answer lost after the host saved it → "NOT CONFIRMED" → Retry with the same transaction id → "already saved earlier - not recorded twice"**, exactly one payment; **double-click records once**; Open invoices / Payment history tabs; advance settles the next credit sale; Sales Register invoice payment (more than owed blocked) and **administrator reversal with mandatory reason** (original kept, reversal row, balance restored); **staff: no Reverse, no Balance review; host refuses with 403**; Q1 balance review: unexplained Rs. 500 listed, reason required, confirmed, stored balance unchanged, item appears in Open invoices. |
| `tests/e2e/lan.e2e.ts` | +1 | Client UI customer payment visible on the host at once; host invoice payment visible in the client's Sales Register; **host and client pay the same remaining 1700 simultaneously: one accepted, one `OVERPAYMENT`; both computers show PAID and balance 0**. |
| `tests/characterization/12-payments.test.ts` | +1, 1 updated | Reversal re-opens items and another advance settles them again; Q1: the existing advance settles part of the confirmed balance; payment preview |
| `tests/unit/payment-service.test.ts` | +2 | Advance priority (opening → carried-over → invoices, never more than owed); migration 0010 on a 2b-state database |

### Screenshots
The E2E runs save screenshots (POS split payment, receipt with split payments, walk-in rule, customer payment preview, NOT CONFIRMED, result after retry, payment history, invoice payment, reversal, staff view, balance review, carried-over item, client payment and client Sales Register).

### Not executed (Batch 2c)
| Area | Status |
|---|---|
| **Windows hardware** | Not executed. All results are Linux (Electron under a virtual display). |
| Real network loss | Simulated in the page (request sent, answer dropped); not a real cable/Wi-Fi drop |
| Two physical computers | Host + client ran on one machine over 127.0.0.1 |
| Printing of split-payment receipts | Screen only (printer work is Batch 5) |

---

## Phase 7, Batch 2b: payment module and APIs, Q1 carried-over balances

| | |
|---|---|
| Date | 2026-11-12 |
| Environment | Linux container (no Windows), Node 22.23.4, Electron 45.2.3 under `xvfb-run` |
| Commands | `npm run lint`, `npm run audit:db-callsites`, `npm test`, `xvfb-run -a npm run test:e2e` (run twice) |
| Result | **Unit/backend: 23 files, 341 tests, all passing. Desktop end-to-end: 2 files, 26 tests, all passing on two consecutive runs (64.6 s, 62.6 s).** Lint clean; DB call-site audit clean. No screen changes (Batch 2c); API protocol 4. |

### New tests
| File | Tests | Covers |
|---|---|---|
| `tests/characterization/12-payments.test.ts` | 15 | Split payments at the sale (cash + card with change from cash only; wallet + Udhar for a customer), 8 refused inputs with **nothing written**; several payments on one invoice, overpayment refused with nothing written, at-sale snapshot kept, ledger rows linked, audit; customer payments opening → oldest invoices → advance, **advance applied to the next credit sale in the same transaction**; transaction-id replay and reuse across operations refused; **20 simultaneous payments on one invoice: exactly 16 accepted, never overpaid**; **10 simultaneous retries of one payment: recorded once**; reversals (ADMIN only, reason, release, ledger, audit, once; **5 simultaneous reversals: exactly one**; a reversal cannot be reversed; walk-in tender only via void); interim void (refused with later payments; checkout-only void keeps payments + reversals; no second reversal; customer balance reduced exactly, no clamp); **3 injected failures after the allocation was written → complete rollback**; Q1 on a database produced by the original app (review list, ADMIN only, reason, stale-difference check, negative difference refused, single confirmation, replay, audit with administrator/time/amount/discrepancy/reason, stored balance unchanged, payments settle the item). |
| `tests/unit/payment-service.test.ts` | 10 | Amount, method and transaction-id validation; allocation order opening → carried-over → invoices; P3 advance; reversal releases everything once (service and database unique index); **requested checks:** original history preserved after 0008 + 0009 on 4 legacy databases; the invoice-link exception (only `sale_id → NULL`, never with another field); carried-over items append-only and unique; 0009 rebuild keeps every allocation row; 0009 catch-up of a 2a-build sale and ledger payment. |

### Legacy tests changed on purpose
| Test | Before | After |
|---|---|---|
| C3 same sale posted twice | (legacy) two sales | **recorded once** (replay); a sale without a transaction id → 400 `TXN_ID_REQUIRED` |
| Customer payment without a transaction id | accepted | **400 `TXN_ID_REQUIRED`, nothing written** (condition 1); the happy-path test now sends an id |
| Customer overpayment | "balance negative, no guard" | balance negative **and the extra recorded as advance** (E5) |
| Startup report after a new sale | sale reported as untracked (2a gap) | tracked, nothing reported |
| Protocol | 3 | 4 |
| E2E direct sale calls | no transaction id | transaction id added (the app's own screens already send one) |

### Not executed (Batch 2b)
| Area | Status |
|---|---|
| **Windows hardware** | Not executed. All results are Linux. |
| Payment screens | Not built yet (Batch 2c); the existing Customers screen only gained an automatic transaction id in `src/lib/api.ts` |
| Host + client payment E2E | Planned with the screens in 2c; this batch tests the host API directly (including concurrency) |

---

## Phase 7, Batch 2a: payment records migration (0008), append-only protection, reconciliation

| | |
|---|---|
| Date | 2026-11-12 |
| Environment | Linux container (no Windows), Node 22.23.4, Electron 45.2.3 under `xvfb-run` |
| Commands | `npm run lint`, `npm run audit:db-callsites`, `npm test`, `xvfb-run -a npm run test:e2e` (run twice) |
| Result | **Unit/backend: 21 files, 315 tests, all passing. Desktop end-to-end: 2 files, 26 tests, all passing on two consecutive runs (77.6 s, 61.2 s).** Lint clean; DB call-site audit clean. |

Scope: database only (decisions P1–P5, P7 at database level; E9). No API or screen changes; protocol stays 3.

### New test file `tests/unit/payment-migration.test.ts` (21 tests)
- **All 9 legacy databases produced by the original app** (incl. the new `payments-edge-cases`): every at-sale payment and every ledger payment carried over exactly once for the recorded amount; **every original sale figure, customer balance and ledger row unchanged**; invoice `balance_due`/`settlement_status` equal total minus allocations, never negative; no payment over-allocated; the startup reconciliation reports exactly the mismatches the migration recorded; FK and integrity checks clean; the fixture file itself unchanged.
- **`payments-edge-cases`, exact outcomes:** opening balance paid first, then the oldest invoice; an overpayment kept as advance and applied to the next credit invoice (P2, P3); a part-paid invoice deleted by the original void → payment kept as advance, the clamped stored balance (0 instead of −300) reported, not corrected; demo customer's unexplained Rs. 1,200 reported; unknown mode "Cheque" → UNSPECIFIED with the text kept; negative opening balance, walk-in overpayment and underpayment reported; part payment + later JazzCash payment → PAID. Six issues and one summary audit row.
- **Database guards:** payments and allocations cannot be deleted or edited; at-sale figures cannot be changed; `balance_due`/`settlement_status` cannot be set directly; a new payment without a transaction id, with amount ≤ 0 or an unknown method is refused; duplicate transaction ids refused; allocations cannot exceed the payment, the invoice or the opening balance, or go to another customer's invoice; releases need a reason and cannot exceed what was applied; a reversal must be OUT, for the full amount, with a reason, once; a reversed payment cannot be allocated again; a new invoice starts fully due; the legacy hard void keeps payment history (invoice link cleared, number kept).
- **Rollback / crash / backup:** an injected failure at the end of 0008 leaves version 7, no new tables, columns or triggers, all money unchanged, and the real migration then succeeds; the server **killed inside the 0008 transaction** leaves version 7 untouched, a **verified pre-migration backup (v7→v8)** exists and matches, and the next start migrates cleanly.
- **Startup report:** a new installation with demo data reconciles cleanly; a sale made through the current (pre-2b) sale route is reported as "money recorded at the sale but no payment record".

### Changed tests
- `migrations.test.ts`: migrations may add their own audit rows (user "Database upgrade", action types limited to the migration report types); every other row count must be unchanged as before.
- `batch-migration.test.ts`: "latest version" instead of the fixed number 7 (all 0007 checks unchanged).
- `00-startup.test.ts`: the three new tables in the schema list. `06-legacy-fixtures.test.ts`: 9 fixtures.

### Legacy defects found while building the fixture
- The original void can leave a stored balance that no record explains (it never lets the balance go below 0).
- After deleting an invoice, the original app re-issued its number to a different sale (R4), so ledger text "Invoice #…" can point at the wrong sale; the migration therefore links payments by invoice id, never by number text.

### Not executed (Batch 2a)
| Area | Status |
|---|---|
| Migration 0008 on a **real** pharmacy database, on **Windows** | Not executed (synthetic databases from the original app only) |
| Migration time on a very large database | Not measured |

---

## Phase 7, Batch 1: server-calculated POS and transaction safety

| | |
|---|---|
| Date | 2026-11-12 |
| Environment | Linux container (no Windows), Node 22.23.4, Electron 45.2.3 under `xvfb-run`, Playwright's Electron driver |
| Commands | `npm run lint`, `npm run audit:db-callsites`, `npm test`, `xvfb-run -a npm run test:e2e` (run twice) |
| Result | **Unit/backend: 20 files, 294 tests, all passing. Desktop end-to-end: 2 files, 26 tests, all passing on two consecutive runs (63.2 s and 61.5 s).** Lint clean; DB call-site audit: no problems. |

Decisions applied: E1 (price from the host's product record), E2 as modified (staff limit default 0 %, administrator limit a store setting up to 100 %, administrator authorization + reason above the staff limit, audited), E3 (round each line to 2 decimals; GST formula unchanged). No database migration in this batch.

### New tests
| File | Tests | Covers |
|---|---|---|
| `tests/unit/pricing-discounts.test.ts` | 11 | Shared formula: plain line; GST after line discount with per-line rounding; bill discount does not reduce GST (legacy rule); agreement with the old POS formula on 3 carts (within rounding); 100 % discount → 0; helpers. Discount limits (defaults, clamping, staff ≤ admin). Authorization grants: bound to cashier and store, maximum %, single use, expiry, malformed tokens. |
| `tests/characterization/11-server-pricing.test.ts` | 11 | Quote and sale priced from the host (tampered client price/GST ignored, GST 17 % with rounding, change returned); price changed on the host → **409 `PRICE_MISMATCH`** with server figures, **nothing written** (sales, lines, ledger, stock, idempotency keys); bill + line discount rule; 9 invalid inputs (discount −1/101/text/150 %, payment method, negative amount, cash below total, PARTIAL overpayment, non-numeric total) all refused with nothing written; CASH/PARTIAL/UDHAR amounts; staff discount without authorization → 403; administrator authorization (wrong password, non-admin authorizer, reason required, too-low %, single use, audited with authorizer and reason); administrator discount needs a reason; store limits validated, ADMIN-only, audited, store maximum binds everyone; lock after 5 wrong passwords; idempotent replay after the grant is used. |

### Legacy tests changed on purpose
| Test | Before | After |
|---|---|---|
| C9/S6 client prices | client unit price, cost and total stored | **Refused with 409 `PRICE_MISMATCH`** when the client total differs; without a client total the sale is priced from the host (Rs. 220 x 5 = 1100) |
| Durability (55-request burst, crash points) | traced each request by a client-supplied price marker (only possible because of C9) | traced by its transaction id, stored in the same transaction as the sale; same checks (no partial rows, no duplicates, acknowledged sales present) |
| Atomicity (mid-sale failure) | malformed line → 500 | malformed lines are 400 before any write; the mid-way failure is injected by a test-only hook (`PHARMACY_TEST_THROW=sale-after-line-1`) after line 1 is fully written → 500, complete rollback |
| Protocol in `09-desktop-backend`, `10-batch-inventory`, standalone E2E | 2 | 3 |

### Desktop end-to-end additions (real UI)
- Standalone: a price changed on the host while the cart is open → the payment screen shows "Prices were updated" and the **server total (Rs. 180.00)**; the sale is charged that amount.
- Standalone: a **staff cashier** gives 10 %; the payment screen requires a reason and an administrator; a wrong password is refused; after authorization the server total (Rs. 279.00) is charged; audit log has the override and the failed attempt.
- Host + client: a price changed on the host while the **client's** cart is open → the client shows and charges the host price; host and client return identical sale records.
- Phase 6 test adjusted: the "another counter sold the last unit" refusal now appears **when the payment screen opens** (the server preview checks stock), before any money is taken; the cart is kept as before.

### Defect found and fixed during Batch 1
| Defect | Found by | Status |
|---|---|---|
| The new price preview also checks stock; a shortage first appeared as a preview error instead of the Phase 6 refusal dialog | Phase 6 E2E regression | Fixed: a stock refusal at preview closes the payment screen with the same dialog, keeps the cart and refreshes stock |
| Legacy (found while implementing): CASH with less money than the bill was stored as a part-paid sale with no customer (the debt was lost); more money than the bill made the amount due negative | review | CASH must cover the bill (change returned, `change_due`); PARTIAL cannot exceed the bill |

### Not executed / limits (Batch 1)
| Area | Status |
|---|---|
| **Windows hardware** | **Not executed for Batch 1.** All results above are Linux. |
| Two physical computers | Host/client E2E ran on one machine over 127.0.0.1 |
| Discount authorizations after a host restart | By design they are kept in memory only and lost on restart (the cashier asks again); not tested on Windows |
| A grant used by a sale that then fails with 500 | The grant is used up (documented); the cashier asks again. Not E2E-tested. |

---

## Phase 6: batch inventory, FEFO, no overselling, expiry rules

| | |
|---|---|
| Date | 2026-11-12 |
| Environment | Linux container (no Windows), Node 22.23.4, Electron 45.2.3 under `xvfb-run`, Playwright's Electron driver |
| Commands | `npm run lint`, `npm run audit:db-callsites`, `npm test`, `xvfb-run -a npm run test:e2e` (run twice) |
| Result | **Unit/backend: 18 files, 272 tests, all passing. Desktop end-to-end: 2 files, 23 tests, all passing on two consecutive runs (58.9 s and 60.1 s).** Lint clean; DB call-site audit: no problems; no stray Electron/backend processes after the runs. |

Approved decisions D1–D7 are implemented as documented: D1 product edit cannot change stock (409 `STOCK_NOT_EDITABLE`); D2 the POS price is charged unchanged, the batch sale price is stored and shown; D3 sellable up to and including the expiry date, month-only expiry = last day of the month; D4 negative legacy stock migrated as 0, recorded in `inventory_migration_issues` and the audit log, reported at startup; D5 batches without expiry are sellable, sold after dated batches, flagged "no expiry"; D6 new sales record the weighted real batch cost; D7 `API_PROTOCOL` = 2.

**Test-only date.** Expiry rules depend on "today". Tests set `PHARMACY_TEST_TODAY=2026-06-01` (backend helper and Electron E2E launcher) so the demo catalogue's 2026 expiry dates cannot change test outcomes as the calendar moves. The backend prints a WARNING at startup whenever the variable is set, and the host status screen shows it (tested). The desktop app never sets it.

### Database-level protection (what stops overselling even if a code path is wrong)
- `product_batches.qty_on_hand` has `CHECK (qty_on_hand >= 0)`: SQLite itself refuses negative stock.
- Triggers keep `products.stock` = sum of its batches; guard triggers **reject any direct write** to `products.stock` (`STOCK_GUARD`). Unit-tested: direct `UPDATE`, `INSERT` with stock ≠ 0, the CHECK constraint, and trigger sync.
- Every batch decrement is guarded (`UPDATE … SET qty_on_hand = qty_on_hand - ? WHERE id = ? AND qty_on_hand >= ?`); if it changes 0 rows the whole sale rolls back.
- The FEFO plan and all validation run **before** the first write (a 4xx answer commits in `tx()`, so nothing may be written before a refusal).

### New and changed tests (`npm test`)

| File | Tests | Covers |
|---|---|---|
| `tests/unit/fefo-expiry.test.ts` (new) | 18 | Expiry normalisation (`YYYY-MM-DD`, `YYYY-MM`, `MM/YYYY`; ambiguous `05/10/2027` not guessed), D3 boundary, FEFO order (expiry, undated last, id), multi-batch split, shared pool for repeated lines, expired skipped, `INSUFFICIENT_STOCK` vs `EXPIRED_STOCK`, weighted cost |
| `tests/unit/batch-migration.test.ts` (new) | 14 | Migration 0007 on all 7 legacy fixtures + the new `inventory-edge-cases` fixture generated by the **original** app: per-product stock and totals unchanged, history untouched, one MIGRATION batch per product with stock, issues recorded (negative, fractional, unreadable expiry) **and D4 audit rows**, FK check clean; guard triggers and CHECK; injected failure rolls back completely; **SIGKILL inside migration 0007** leaves version 6 and the restart migrates cleanly |
| `tests/characterization/10-batch-inventory.test.ts` (new) | 20 | API: FEFO across batches with sale-detail allocations and weighted cost; repeated product lines; D3 (expired yesterday, month-only, today inclusive) and D5; refused sale writes nothing (no header, ledger, stock, idempotency key); invalid quantities and archived product; idempotent replay keeps one allocation; void returns units to the exact batches; void of a pre-batch sale → VOID_RESTORE batch; purchase validation (8 cases, nothing written); purchase batches + links + history; D1; batch corrections (ADMIN only, reason, no quantity edit, audited); per-batch adjustments and history; expiry report and dashboard; product delete with batches. **Concurrency:** 50 simultaneous sales over HTTPS (host mode, 3 paired clients, 2 users) racing for the last 12 units across 2 batches: no 500s, never oversold, stock never below 0, allocations = units sold, FEFO kept, invariant check clean. **Crash:** SIGKILL before COMMIT and after COMMIT of a 2-batch UDHAR sale: batches, allocations, product stock and ledger consistent; the restarted server sells normally. Startup warning and host-status inventory report. |
| `00-startup`, `02-sales`, `03-inventory-purchases-customers`, `08-archiving`, `09-desktop-backend` | updated | See "Legacy tests flipped" below; new tables in the schema list; protocol 2 |
| `06-legacy-fixtures` | updated | 8 fixtures (new `inventory-edge-cases`) |

### Legacy tests flipped on purpose (old defect → fixed behaviour)

| Test | Before | After |
|---|---|---|
| C2/R5 overselling | 200, stock clamped to 0 | **409 `INSUFFICIENT_STOCK`**, nothing recorded |
| C6/R6 purchase | overwrote the product's batch, expiry and cost | **new batch**; the older batch keeps its number, expiry and cost |
| Adjustment REMOVE too much | clamped to 0 but recorded the full quantity | **409 `INSUFFICIENT_BATCH_STOCK`**, nothing recorded; REMOVE requires the batch |
| Ghost product sale (FK5) | 500 from the foreign key | **400 `PRODUCT_NOT_FOUND`** from validation, before any write |
| Purchase with a bad 2nd line (R3), unknown supplier | 500 + rollback | **400**, nothing written |
| C9 cost | client-supplied `cost_price` stored | **cost from the batch** (D6). Client prices/totals are still trusted until Phase 7 (C9) |
| Mid-sale failure (atomicity) | malformed line → 500 | malformed line is now a 400; the mid-way failure is produced by an unstorable value in the 2nd line's INSERT → 500, full rollback (still tested) |

### Desktop end-to-end (`npm run test:e2e`), Phase 6 additions
Standalone app, real UI:
- **Purchase through the Purchases screen** (batch, mfg date, expiry) creates a new PURCHASE batch; the older batch is unchanged.
- **POS sale of 5 spanning two batches**: 3 from the earlier-expiring batch, 2 from the next; the **receipt lists both batches**; sale detail allocations match; product shows the next FEFO batch.
- **Expired stock cannot be put in the cart** (clear message). **Server refusal (409) in the UI:** two units in the cart, another counter sells one meanwhile; completing the sale shows "Sale not saved … 2 requested, 1 available", **the cart is kept**, and the corrected sale goes through.
- **Inventory screen:** batches panel (empty batches hidden/shown), expiry tracker lists the expired batch, **write-off of the expired batch** through the adjustment dialog (batch picker, reason "Expired").
- Restart: all sales, batch quantities and stock persist.

Host + client (two real app instances):
- A **client UI sale spanning two batches** is allocated on the host; host and client show identical batch quantities.
- **Host and client sell the last unit at the same moment:** exactly one 200 and one 409 `INSUFFICIENT_STOCK`; stock 0 on both computers.
- All Phase 4 LAN tests (pairing, crash after COMMIT + "Check status", host switched off) still pass with the batch model.

### Defects found and fixed during Phase 6

| Defect | Found by | Status |
|---|---|---|
| Batch history used a column that does not exist (`sales_headers.created_at`) → 500 | new API test | Fixed (`sale_date`) |
| Deleting a product without history but with stock failed on the new foreign key | existing characterisation test | Fixed: its batches are removed with it (audited with the quantity) |
| Purchases screen pre-filled the product's current batch number and expiry, which would have created duplicate batches or been refused as expired | review during UI work | New lines start empty; batch, mfg date, expiry, cost and sale price are entered per line |
| Purchases screen checked "already expired" against the **local** computer clock; a LAN client's clock can differ from the host | E2E (fixed test date vs real date) | Date-dependent checks are left to the server (the pharmacy's date); the screen checks only quantity, price and mfg ≤ expiry |
| Editing a product sent the stock value back, so a sale made meanwhile would have caused a false 409 | review of D1 | The edit form no longer sends stock, batch or expiry |
| Test only: after a page reload "Print on Save" is ON again and the native print dialog blocked the window | E2E | Test helper turns it off after each reload |

### Not executed (honest list for Phase 6)

| Area | Status |
|---|---|
| **Anything on real Windows hardware**: the batch screens, purchase entry, POS refusal messages, receipts with batch lines, migration 0007 on a real customer database copy, performance with large catalogues | **Not executed.** All results above are from Linux. |
| Migration 0007 on a **real** pharmacy database | Not executed: only synthetic databases produced by the original application (8 fixtures). The pre-migration backup and the rollback/crash safety are tested. |
| Real multi-computer LAN race (two physical PCs, Wi-Fi) | Not executed. The simultaneous host+client sale ran on one computer over 127.0.0.1; the 50-sale race ran over HTTPS on loopback. Paired-client tokens are not enforced on loopback (by design), so the race shows concurrency safety, not token enforcement. |
| Thermal printer output of receipts with several batch lines | Not executed (no printer). Checked on screen only. |
| Long time-travel (real calendar passing an expiry date while the app runs) | Simulated with `PHARMACY_TEST_TODAY`; not observed over real days. |
| Very large inventories (performance of the batch summary per product) | Not measured. |

---

## Phase 4: desktop app, FK1–FK5, first-run setup, HTTPS LAN host/client

| | |
|---|---|
| Date | 2026-11-09 |
| Environment | Linux container (no Windows), Node 22.23.4, **Electron 45.2.3** under `xvfb-run`, Playwright's Electron driver |
| Commands | `npm test` (unit + backend), `xvfb-run -a npm run test:e2e` (builds UI + desktop runtime, then drives the real app) |
| Result | **Unit/backend: 15 files, 220 tests, all passing. Desktop end-to-end: 2 files, 17 tests, all passing on two consecutive runs.** `npm run lint` clean; `audit:db-callsites` 0 problems; no stray processes after the runs. |

### What the desktop end-to-end tests do (real app, real UI, real backend in Electron's utilityProcess)

**Single computer, `standalone.e2e.ts` (12 tests).**

First run and data layout:
- First start opens the setup wizard; no demo login works.
- Wizard flow: "Single computer", "Start a new pharmacy", create the administrator with the demo catalogue, open the pharmacy.
- The login screen shows the pharmacy's own name.
- `config.json`, `data/pharmacy.sqlite`, the certificate, its key and the logs are all in the data folder.

Security:
- The page has no `require`, `process` or `module`. `window.braintech` is frozen, with the exact expected keys.
- The sandboxed preload bundle requires only `electron`.
- Navigation to a website is blocked, and `window.open` to a website is refused.
- An `about:blank` print popup **cannot call the privileged API**.
- HTML responses carry a strict Content-Security-Policy.
- API traffic goes through the pinned HTTPS proxy.

POS through the real UI:
- Sign in, type a batch number, press Enter, CASH, "Complete Sale & Print Receipt".
- The receipt is built from the **saved** sale, `Invoice_INV-1-n.txt` is saved, and stock drops by 1.
- The same `client_txn_id` sent twice through the desktop proxy records one sale.

Restart:
- Closing and reopening goes straight to the pharmacy; every sale and the stock level are still there.

**Host + client, `lan.e2e.ts` (5 tests).** Two app instances with separate data folders.

Pairing:
- The host shows its address, port and pairing code.
- With a **wrong code, the client itself rejects the host's proof**.
- With the right code it pairs, and the host lists "Billing Counter".
- The client keeps **no database** and stores the pinned fingerprint.

Shared data:
- The client signs in with the host's account and sees the host's 12 products.
- A **cash sale made in the client UI** reduces the host's stock and appears in its register.
- A stock adjustment on the host is visible on the client.

Host crash **after COMMIT, before the reply** (one-shot test crash point):
- The client shows **SALE NOT CONFIRMED** and keeps the cart.
- The host's supervisor restarts its backend by itself, and the client reconnects.
- **"Check status" finds the sale**, the receipt appears, and stock dropped **exactly once**.

Host computer closed:
- The client shows the blocking "Pharmacy server unreachable" overlay, and API calls answer 503 `HOST_UNREACHABLE` / outcome `UNKNOWN`.
- When the host restarts, the client reconnects by itself and the overlay disappears.

### New backend tests (`npm test`)

| File | Tests | Covers |
|---|---|---|
| `08-archiving.test.ts` | 9 | FK2/FK3: archive product, customer, user, supplier, store with history; hidden from lists and counts, still on invoices, reports and ledgers; archived logins blocked; unique values reusable; no re-assignment of a user's sales; FK enforced at runtime |
| `09-desktop-backend.test.ts` | 13 | First-run admin (C4): weak password, duplicate, loopback-only, no demo logins, demo catalogue without accounts. Health endpoint, idempotent sales and status lookup. HTTPS-only host: plain HTTP refused, wrong pin refused, **real non-private address refused**. Local admin token. Pairing (wrong code, right code, token hash stored, revoke). **Impostor certificate relaying the real host's answers fails even with the right code.** Standalone refuses network requests. |
| `lan-guard-pairing.test.ts` | 15 | Address ranges; guard decisions with simulated private/public addresses and valid/revoked/missing client tokens; pairing proofs, replay, code rotation and expiry; certificate SANs, validity and fingerprint; JWT secret file; UDP discovery (answer, junk ignored, none found) |
| `07-durability.test.ts` | +2 | Every interrupted sale traced individually; deterministic crash **inside** the transaction (sale fully absent) and **after COMMIT** (sale fully present) |
| `migrations.test.ts`, `fk-audit.test.ts` | updated | All 7 old-format databases: placeholders with the exact missing ids, every original row kept, totals identical, `foreign_key_check` empty, enforcement ON; a new unresolved violation stops startup |

### Crash test (approval condition 5)

- **Random hard kill during a burst** (run in every full-suite run, more than 5 times): 25 acknowledged sales were all present. The 30 interrupted requests were each either fully committed or fully absent; most runs were 0 committed / 30 rolled back, and one run was 1 / 29. There were **0 partial rows and 0 duplicates** across header, line, balance and ledger.
- **Deterministic crash points** make the two hard cases certain, not luck: a crash *inside* the transaction leaves nothing, and a crash *after COMMIT* leaves the complete sale.

### Defects found and fixed during Phase 4

| Defect | Found by | Status |
|---|---|---|
| **Certificate pin not enforced**: Node skips `checkServerIdentity` for self-signed certificates | wrong-pin test | Fixed: the pin is checked on the socket before sending |
| Bundled backend crashed at load (`node-cron` uses `import.meta.url`) | first desktop launch | Fixed in the build |
| That fix broke the sandboxed preload (`window.braintech` missing) | E2E wizard test | Fixed; regression test added |
| A startup database error showed a blocking dialog before any window existed | E2E | Now shows the settings page with the reason |
| UI claimed "SQLite: Encrypted (WAL)"; the database is **not** encrypted at rest | screenshot review | Label corrected |
| Receipts and purchase orders printed another store's address, phone, NTN and a **made-up drug licence number** when the pharmacy had not set its own | screenshot review | Only the pharmacy's own settings are printed |
| Legacy: deleting a user re-assigned their sales to user #1; system emails used fake customer ids (PO emails used the supplier id) | FK work | Fixed |
| Legacy: first boot left every seeded row without a store (`tenant_id NULL`) | Phase 2 finding | Fixed |

### Not executed (honest list)

| Area | Status |
|---|---|
| **Windows**: install, run, uninstall, SmartScreen, Firewall prompts, ProgramData permissions, DPAPI | **Not executed.** No Windows machine; installer is Phase 11 (GitHub Actions `windows-latest`). |
| Real multi-computer LAN, Wi-Fi drop, router restart, DHCP address change | **Not executed.** Both instances ran on one Linux computer over 127.0.0.1. |
| Client-token enforcement for real LAN addresses | Unit-tested with simulated addresses only (loopback bypasses it by design) |
| UDP discovery between computers | Unit-tested over loopback only; the container's network is not a private LAN |
| Printers (Windows, thermal, preview), USB barcode scanners, webcams | **Not executed** (no hardware). Camera permission policy is implemented; native printing IPC exists; the existing `window.print()` paths are kept. |
| `safeStorage` on Windows | Not executed. On this Linux test system it reported encryption available. |
| Long-running stability, memory | Not executed |

---

## Phase 3: database layer (better-sqlite3), migrations, transactions, FK audit

| | |
|---|---|
| Date | 2026-11-08 |
| Command | `cd Medical-Pharmacy-Management-System-master && npm test` |
| Result | **12 files, 178 tests, all passing on two consecutive full runs.** `npm run lint` is clean, `npm run audit:db-callsites` reports 288 call sites and 0 problems, and `npm run build` succeeds. The bundled `dist/server.cjs` was started, served a login and shut down cleanly. |

| New test file | Tests | Covers |
|---|---|---|
| `tests/unit/db-adapter.test.ts` | 22 | Parameter rules, pragmas (WAL, FULL sync, busy_timeout, FK OFF), commit/rollback, nested savepoints, busy-lock behaviour, online backup, `serialize()` includes WAL data, damaged files |
| `tests/unit/transactional-route.test.ts` | 7 | Commit-then-respond, rollback on throw and on 5xx, keep 4xx audit writes, failed COMMIT never sends success |
| `tests/unit/migrations.test.ts` | 22 | **All 7 legacy fixtures migrated on copies:** every row count and money/stock/ledger total unchanged, verified pre-migration backup, originals byte-identical, full legacy column set. Failure cases: corrupt or non-DB file refused untouched, row-deleting migration rolled back, throwing migration rolled back, backup failure blocks migration, newer-version DB refused. Copy-only import (source byte-identical, no overwrite, corrupt/non-pharmacy refused, repo sample refused and untouched). |
| `tests/unit/fk-audit.test.ts` | 11 | Audit is read-only; orphan findings per fixture; what breaks if FK enforcement were switched on |
| `tests/characterization/07-durability.test.ts` | 2 | `SIGKILL` during a burst of concurrent sales: **25/25 acknowledged sales survived**, 30 in-flight requests were interrupted, no partial sale, stock equals stored sales, integrity ok (3 standalone runs + 2 full-suite runs, identical) |

**Characterisation tests changed on purpose.** Each was relabelled `[FIXED …]` with its old behaviour noted in a comment:
- R3: a failed purchase is now fully rolled back.
- R10: a damaged DB stops startup and the file is left untouched.
- S8: restore keeps a verified pre-restore safety copy.
- Schema test: the `schema_migrations` table and WAL mode are expected.
- R11: the daily job is still not a real backup (Phase 9); its source check was updated.

**New tests added:**
- a damaged backup is refused;
- an empty or non-pharmacy SQLite file is refused by restore.

The second closes a gap that existed in the original code too: it only checked the file header, so "restoring" an empty database would silently wipe all data. All other 105 Phase 2 tests pass unchanged.

**Defects found in Phase 3:**
- **Legacy (original app):** on the oldest schema the users-table rebuild drops `users.allowed_services` until the next start. Migration `0003` handles it, and a test records the legacy behaviour.
- **Legacy (original app):** restore accepted any SQLite file, including an empty one. Now refused.
- **Introduced during this phase and fixed before commit:** the restore integrity check left empty `-wal`/`-shm` side files behind. They are now removed, and a test asserts no leftovers.

Foreign keys: see `FK_AUDIT_REPORT.md`. Enforcement stays OFF pending approval of FK1–FK5.

---

## Phase 2: baseline characterisation suite (original application, before functional changes)

| | |
|---|---|
| Date | 2026-11-08 |
| Code under test | `server.ts` and `src/lib/api.ts` at audited revision `ec90af3` (unchanged) |
| Environment | Linux container, Node 22.23.4, npm 10.9.9, vitest 3.2.4. Not Windows (see "Not executed"). |
| Command | `cd Medical-Pharmacy-Management-System-master && npm test` |
| Result | **7 files, 111 tests, all passing** on two consecutive full runs (~147 s each). `npm run lint` (tsc) is clean. |

### How the suite works

- **`tests/helpers/server.ts`** starts the real backend (`tsx server.ts`, `NODE_ENV=production`) as a child process in a **fresh OS temp directory**. The server's `process.cwd()/data` database is therefore always a throwaway file. No test touches the repository's `data/` folder or any real pharmacy database.
- **`tests/helpers/db.ts`** inspects databases read-only by loading a copy into memory with sql.js. `editDbFile()` (used once, to plant an expired OTP) refuses to write anything outside the OS temp directory.
- **Tags.** Tests tagged `[LEGACY-BUG …]`, `[LEGACY-SECURITY …]` or `[CHANGE Cn]` deliberately assert *today's* defective behaviour, so the baseline is green. When a later phase fixes a defect, its tagged test is flipped in the same commit. Untagged tests are regression guards and must keep passing unchanged.
- **Fixed port.** The original server hardcodes port 3000, so test files run sequentially (`fileParallelism: false`).
- **Frozen original.** `tests/legacy/server.original.ts` is a byte-identical copy of the audited `server.ts`, pinned by SHA-256 in a test. It is used **only** to generate legacy databases, so migration tests in later phases always use databases made by the real old code.

### Suite contents

| File | Tests | Covers |
|---|---|---|
| `00-startup.test.ts` | 11 | Empty-dir start, schema (17 tables), seed data, persistence across restart, startup data rewrites, corrupt-DB handling, CORS |
| `01-auth-security.test.ts` | 19 | Login, 7-day tokens, lockout, role checks, forged tokens, settings exposure, `allowed_services`, customer IDOR guard, OTP registration and login, OTP replay, rate limit, OTP expiry |
| `02-sales.test.ts` | 18 | Cash, udhar and partial sales; ledger; notification queues; oversell; price tampering; duplicate posts; invoice-number collisions; ghost products; atomicity/rollback; void; 20 parallel sales; history |
| `03-inventory-purchases-customers.test.ts` | 21 | Product CRUD, filters, sanitising, invented barcodes, adjustments, categories, suppliers, purchases (batch overwrite, non-transactional), customers, payments, deletes, reminders |
| `04-admin-backup-reports.test.ts` | 24 | Dashboard and reports, email/SMS "process", settings, encrypted backup export/import, raw restore, MySQL dump, users lifecycle, token revocation on suspend, audit logs, super admin and tenants, tenant isolation, integrity after many writes |
| `05-offline-queue.test.ts` | 8 | Real `src/lib/api.ts` offline queue with mocked fetch and storage; BillingScreen fallback, scanner timing and camera (source checks) |
| `06-legacy-fixtures.test.ts` | 10 | Original-code checksum, 7 generated legacy DBs with manifest, FK-orphan facts, pre-tenant schema migration by the original code, corrupt-sample read-only report |

### Synthetic legacy databases (`npm run fixtures:legacy`)

These are generated into `tests/.fixtures/legacy/` (git-ignored), each with `manifest.json` entries for row counts, stock, balance and sales sums, integrity results and FK violations.

| Fixture | How it was made | Key facts |
|---|---|---|
| `fresh-first-boot` | Original app, started once | All seed rows `tenant_id NULL` |
| `after-restart` | Started twice | `tenant_id` backfilled; invented barcodes |
| `busy-store` | 40 sales (cash/udhar/partial, discounts), 15 products, 8 customers, 5 purchases, 2 adjustments, 1 payment, 1 void | Stock sum 1050, balances 9183.39, sales 22454.17 |
| `multi-tenant` | 3 stores created by SUPER_ADMIN, 1 deleted | FK orphans: `sale_items→products` (3), `sale_items→sales_headers` (3) |
| `orphans` | Deleted product with sales history; deleted customer with an invoice; SMTP test row | FK orphans: `sale_items→products`, `sales_headers→customers` |
| `pre-tenant-raw` | Hand-built oldest schema (role CHECK; no tenant/email/status/barcode columns) | Never opened by the app |
| `pre-tenant-migrated-by-original` | `pre-tenant-raw` after one start of the original app | All business rows and sums preserved; **2 SUPER_ADMIN accounts injected** |

No anonymised real customer database was available, so these synthetic files are the migration inputs for Phase 3, as you approved.

**Repository sample** `data/khushi_pharmacy.sqlite.corrupt.1785024578279`: read through a copy, it fails with "database disk image is malformed", including `sqlite_master` itself. No tables are recoverable with the available tooling. The original file was verified byte-identical before and after (SHA-256).

---

## Existing defects found by the baseline (confirmed by executed tests)

New items not already listed in `PROJECT_AUDIT.md` are marked **NEW**.

### Data integrity / money

| ID | Defect | Test |
|---|---|---|
| R1 / C3 | A sale whose response is lost is queued offline and re-posted with no idempotency, so **the server records it twice**. A sale rejected with HTTP 400 stays queued and is retried forever. **Any** API error, not only network failure, prints a receipt with an `OFFLINE-…` number. | `05` |
| C3 | Posting the same sale twice creates two invoices and deducts stock twice | `02` |
| R4 | Deleting an older invoice makes **all later sales fail** (HTTP 500, UNIQUE constraint on invoice number). Deleting the newest invoice re-issues its number to a different sale. **Fixed in Phase 7 Batch 2e.** | `02` |
| C2 / R5 | Overselling accepted; stock clamped to 0 | `02` |
| C9 / S6 | Server stores client-supplied price, cost and total (Rs 1 sale of a Rs 220 item at cost 0 accepted) | `02` |
| C6 / R6 | A purchase overwrites the product's batch, expiry and purchase price; the expiry of older stock is lost | `03` |
| R3 | Purchases are not transactional: a failing second line leaves the header, the first line and its stock increase | `03` |
| **NEW** | Sale referencing a non-existent product ID is accepted and recorded | `02` |
| **NEW** | Deleting a product makes its lines **disappear from past invoices** (inner JOIN); the invoice total no longer matches its items | `02` |
| **NEW** | Deleting a zero-balance customer **erases their whole ledger**, removes their login, leaves their invoices pointing at a missing customer, and writes **no audit entry** | `03` |
| **NEW** | Deleting a store (tenant) leaves orphaned `sale_items` (and other child rows) | `06` |
| **NEW** | Customer payment larger than the balance makes the balance negative, with no guard or warning | `03` |
| **NEW** | Stock adjustment REMOVE larger than stock clamps to 0 but records the full requested quantity | `03` |

### Startup / first-run

| ID | Defect | Test |
|---|---|---|
| **NEW** | On the **first start**, every seeded row (users, products, sales, customers, settings…) gets `tenant_id NULL`, because the backfill runs before seeding. Consequences until the app is restarted: the store admin's **audit log screen is empty**, the demo sale is missing from the sales register, the first invoice number restarts at `INV-1-1001`, and a **second store sees store #1's products** (NULL rows are visible to every tenant). | `00`, `02`, `04` |
| C11 | Barcodes `8901000000NNN` are invented for products without one: on the second start for seeded products, immediately for new products | `00`, `03` |
| R8 | The `admin` user's full name is overwritten to "Muhammad Asghar (Owner)" on every start | `00` |
| R10 | A corrupt database is renamed and a fresh demo database with default logins starts **silently** | `00` |
| R11 | The "daily backup" job only re-saves the live file | `04` |
| S8 | Restore keeps no safety copy of the database it replaces | `04` |

### Security

| ID | Defect | Test |
|---|---|---|
| S1 | Token forged with the public hardcoded secret is accepted, **and its role claim is trusted** (STAFF → ADMIN) | `01` |
| S2 | `superadmin`/`admin123` and a personal-email SUPER_ADMIN are force-created, **including into an existing customer database during upgrade** | `00`, `06` |
| S3 | Demo logins `admin/admin123`, `staff/staff123`, `customer123` | `00` |
| **NEW** | Every customer created by staff gets a portal login with the default password `customer123` | `03` |
| S4 | OTP codes returned in API responses (registration and login OTP; login OTP grants SUPER_ADMIN) | `01` |
| **NEW** | An expired OTP is still accepted until UTC midnight (ISO `T` vs SQLite space text comparison) | `01` |
| **NEW** | `send-login-otp` reveals whether an account exists (404 vs 200) | `01` |
| S5 | `Access-Control-Allow-Origin: *` | `00` |
| S9 | STAFF can read SMTP and Twilio secret fields | `01` |
| S11 | `allowed_services` restrictions are UI-only; the API still serves the routes | `01` |
| **NEW** | The CUSTOMER role can read the full inventory, including purchase (cost) prices | `01` |
| **NEW** | An ADMIN of **any** store can clear the audit log of **every** store | `04` |

### Correct behaviours confirmed (must be preserved)

These all passed as regression guards:
- login lockout after 5 failures;
- suspended user's existing token rejected immediately;
- tenant suspension blocks store users;
- customer IDOR guard on invoices;
- OTP single use and rate limit;
- self-registration cannot obtain ADMIN and starts PENDING;
- sale transaction rolls back stock and balance on error;
- 20 parallel sales give exact stock and unique invoice numbers;
- encrypted backup round-trip with wrong-password rejection;
- MySQL dump;
- HTML/script stripping in names;
- duplicate category returns the existing one;
- duplicate customer phone rejected;
- customer with debt cannot be deleted;
- integrity_check clean after many writes.

---

## Not executed in Phase 2

| Area | Why | Plan |
|---|---|---|
| Windows install/run, NSIS, portable | No Windows machine here; packaging not built yet | Phase 11 GitHub Actions `windows-latest` |
| UI rendering and clicks (React screens) | Phase 2 covers backend and API behaviour plus the offline-queue module; no browser E2E yet | Playwright against the Electron app in Phase 4+ |
| Printers, USB scanners, webcams | Hardware | Manual procedures in Phase 12 |
| Multi-PC LAN, Wi-Fi drop, router restart | Hardware/network | Manual procedures; two-instance automated tests in Phase 5/8 |
| Real customer databases | None provided | Synthetic fixtures above; the owner may supply anonymised copies later |
| Power-loss durability of sql.js | Requires killing the process mid-write | Covered after the better-sqlite3 switch (Phase 3) with kill-during-write tests |
