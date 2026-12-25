# Phase 9A.4 sign-off readiness report

Date: 2026-12-06 (sections 2, 3 and 5 updated 2026-12-07). Branch `claude/beautiful-einstein-ps972s`, HEAD `9e9d52c`. Phase 9A.4 is **not committed** (owner's decision).

Scope of Phase 9A.4: the backup engine wired into the server (one job at a time, stage-aware worker timeouts, bounded shutdown), the legacy-build worker, host-only restore under an exclusive lock, and restore interruption protection (markers, stamp, safety copy, A7 rollback, startup recovery).

## 1. Recommendation: READY WITH CAVEATS

The implementation, the automated suite on Linux and Windows, and a manual restore on disposable Windows data are complete and consistent. Nothing found in this audit blocks sign-off of the code. The caveats in sections 5 and 6 are verification gaps (physical LAN, power loss, Electron failure display, restore failure branches by hand), not known defects. The owner must still approve the commit.

## 2. Worktree (audited read-only)

`git status --short` at the 2026-12-06 audit: 9 modified, 22 untracked (31 entries, including this report), nothing staged. `git diff --check`: clean.

Later addition, **not part of Phase 9A.4**: the Phase 9B M1a work was afterwards added to the same working tree (1 modified, 5 untracked): `server/db/migrations/index.ts` (modified), `server/db/migrations/0012_backup_history.ts`, `server/backup/history.ts`, `tests/unit/backup-history-migration.test.ts`, `tests/unit/backup-history.test.ts`, `docs/PHASE9B_M1_BACKUP_HISTORY.md`. `git status --short` then shows 10 modified and 27 untracked. The 31 Phase 9A.4 entries are unchanged by it (each file's SHA-256 is identical to the 2026-12-06 baseline). M1a adds the `backup_history` table, which `tests/characterization/00-startup.test.ts` does not expect, so that test fails while M1a is present. M1a must not be committed together with Phase 9A.4.

| Kind | Files |
|---|---|
| Modified, source | `server.ts` (+/- 199 lines: runtime, host-only restore, restore route, startup recovery, shutdown), `server/backup/engine.ts` (stage timers; `moduleFile()` fallback to `__filename` for the CJS build), `electron/backend.ts:107` (backend stop timeout 8 s → 35 s, above the backend's 30 s shutdown), `package.json:9` (`build` also bundles `dist/backup-worker.cjs`) |
| Modified, tests | `tests/unit/backup-bundle.test.ts` (child diagnostics on stderr, 90 s child timeout), `tests/unit/backup-worker.test.ts` and `tests/helpers/backup-worker-faulty.ts` (measured `IDLE`, new fault modes `slow-blocking`, `stuck-in-snapshot`, `resume-then-hang`) |
| Modified, docs | `docs/ARCHITECTURE.md`, `docs/TESTING_REPORT.md` |
| New, source | `server/backup/{restoreAuditPending,restoreMarker,restoreRecovery,restoreStamp,restoreSwap,runtime,selftest,stageTimers}.ts` |
| New, tests | `tests/characterization/18-backup-runtime.test.ts`, `19-restore-recovery.test.ts`; `tests/e2e/backup-worker.e2e.ts`; `tests/helpers/restore-crash-child.ts`; `tests/unit/{backup-runtime,backup-stage-timers,restore-audit-pending,restore-crash,restore-failure-paths,restore-marker,restore-recovery,restore-stamp,restore-swap}.test.ts` |

At the 2026-12-06 audit no unrelated or accidental changes were found: every diff belongs to the backup/restore scope, its tests, its build script, the Electron stop timeout, or the docs.

## 3. Evidence

### A. Automated tests passed
| Platform | Evidence |
|---|---|
| Linux (container) | Full suite (unit + characterization) **834 passed, 9 skipped, 0 failed**, lint and both builds: from the F1 verification run. Electron E2E **56/56** and the `dist/server.cjs` self-test: from the earlier runs (A + C, and the H1/M1/M2 reruns); E2E was **not rerun for F1** (`TESTING_REPORT.md`, Phase 9A.4). **After the timing fix** (2026-12-06, with the uncommitted M1a work also present): 981 tests, 971 passed, 9 skipped, 1 failed. The failure is `00-startup.test.ts`, caused by M1a's `backup_history` table; the other 833 of the 834 earlier tests passed, including `backup-worker.test.ts`. **Not done:** a Linux run of the Phase 9A.4 tree without M1a after the timing fix; Electron E2E since F1. |
| Windows (owner) | Full suite (unit + characterization) **826 passed, 17 skipped, 0 failed** (latest reported run: 58 files, 1,158 s; earlier interrupted and failing runs and their assessment: `TESTING_REPORT.md`, "Windows full-suite runs reported later"). Subsets already included in that count, not to be added: `backup-worker.test.ts` 24/24 after the timing fix; `backup-bundle.test.ts` 4/4; characterization 18 and 19: 13 passed, 1 skipped. Separately: lint; `build:desktop` and `build`; Electron E2E `backup-worker.e2e.ts` only, 5/5 (the other E2E files were not reported as run on Windows) |

Key restore tests: `restore-swap.test.ts` "successful restore (A1-A6)" (`:77`), "not enough free disk space -> RESTORE_DISK_SPACE (507), nothing written" (`:108`), "disk full at ${step}" (`:135`); `restore-failure-paths.test.ts` (H1/M1/M2/F1); `restore-crash.test.ts` (real process kills at restore, rollback and recovery steps); `characterization/04-admin-backup-reports.test.ts:110-170` (restore over HTTP, safety copy, damaged/foreign files); `18-backup-runtime.test.ts` (roles, loopback only, 409 lock, generic errors); `19-restore-recovery.test.ts` (unsupported file, A7 over HTTP, stamped-database stop, killed restore undone at start).

### B. Automated tests skipped
| Test (file:line) | Condition | Linux | Windows |
|---|---|---|---|
| `backup-lock.test.ts:157` junction | Windows only | skip | runs |
| `backup-paths.test.ts:146` differently-cased path | Windows only | skip | runs |
| `backup-private-dir.test.ts:147` (4 tests, PowerShell access lists) | Windows only | skip | runs |
| `backup-engine.test.ts:134` new-file access list | Windows only | skip | runs |
| `backup-engine.test.ts:367` large database | `BT_LARGE_TESTS=1` | skip | skip (`BT_LARGE_TESTS` not set); the 17th Windows skip, named in the owner's report of the skipped tests |
| `18-backup-runtime.test.ts:75` paired LAN client denied | needs a private-LAN address | skip (container has none) | ran (per-file result, see note) |
| `backup-snapshot.test.ts:177`, `backup-fs.test.ts:192` sparse files over 4 GiB | POSIX only | runs | skip |
| `restore-marker.test.ts:107,127`; `backup-lock.test.ts:117,143`; `backup-paths.test.ts:129,136`; `restore-swap.test.ts:231`; `backup-engine.test.ts:76`; `backup-fs.test.ts:264`; `backup-runtime.test.ts:114,195`; `18-backup-runtime.test.ts:178` | POSIX only (symlinks, hard links, permission bits) | runs | skip |
| `backup-private-dir.test.ts:122` (2 tests) | POSIX only | runs | skip |
| `backup-bundle.test.ts:130` built desktop worker | `dist-electron/backup-worker.cjs` must exist | runs when built | runs when built |
| `01-auth-security.test.ts:187` | first 2 minutes after UTC midnight only | normally runs | normally runs |

Note: Linux's 9 skips are 7 Windows-only + 1 gated large-database test + 1 LAN test. Windows' 17 skips (named in the owner's later report of the skipped tests):
- **16 certain from the code**: the POSIX-only rows above (they always skip on `win32`).
- **Ran on Windows, from the per-file results** (not from totals): `18-backup-runtime.test.ts:75`, because files 18 and 19 hold 14 tests, 13 passed and 1 skipped, and `:178` always skips on Windows; and `backup-bundle.test.ts:130`, because 4 of 4 passed.
- **The 17th skip is `backup-engine.test.ts:367`** (large database; `BT_LARGE_TESTS` was not set), as named in the owner's report listing all 17 skipped tests. `01-auth-security.test.ts:187` is not among them.

The LAN test uses the host computer's own private address, so it is not a two-computer test.

### C. Manually verified (Windows, disposable data)
One successful restore on a disposable server (`127.0.0.1:3000`, temporary data folder): backup export, two marker suppliers added afterwards, restore succeeded, health 200 with database OK, original suppliers present and markers absent, pre-restore safety copy created, exactly one `BACKUP_RESTORE` audit event (loopback IP) recording invoice-numbering continuity, server stopped and temp folder deleted, ProgramData before/after **metadata** comparison (paths, lengths, timestamps) with no differences. Incident: a second start attempt hit `EADDRINUSE` while the first server was running; it did not become a second server, and the later ProgramData comparison showed no differences. Full record: `TESTING_REPORT.md`, "Manual restore test (Windows, disposable data)".

### D. Not yet verified
- **Restore failure and recovery branches by hand on Windows**: wrong password, damaged/foreign file, 507 disk space, 409 lock held, A7 rollback, `RESTORE_LIVE_NOT_QUIESCENT`, process killed mid-restore and startup recovery. Automated only. The A3 refusal `RESTORE_LIVE_NOT_QUIESCENT` at `restoreSwap.ts:374` has **no dedicated test** at that point.
- **507 `RESTORE_DISK_SPACE` through the real server**: module level only (`restore-swap.test.ts:108`); free space cannot be injected into the server, by design.
- **Physical LAN / two computers**: restore denial (`403 RESTORE_HOST_ONLY`) for a paired client on a real second PC. **Not performed: no second PC is available.** The automated test `18-backup-runtime.test.ts:75` uses the host's own LAN address on one computer and does not replace this check.
- **Physical power loss** during a restore (process kills keep the OS page cache; no folder flush on Windows, `restoreMarker.ts:81-82`).
- **Windows/NTFS interference**: antivirus or indexer holding files during the swap beyond the about 8 s retry (`restoreMarker.ts:66-77`), sharing violations from another program.
- **Electron**: "backend failed" display after a fatal backend exit or a recovery stop, and the 35 s stop timeout (`electron/backend.ts:107`) in the installed app.
- **POSIX-only tests on Windows** and the gated large-database test (by design).
- **ProgramData content**: compared by metadata only, not byte for byte.

## 4. Known limitations (not defects of a run)
- `rollback-finalized` evidence is a database-internal audit row inside the existing trust boundary, not a cryptographic binding (`TESTING_REPORT.md`, Phase 9A.4, "Not verified").
- **Inference from code order, not observed:** the restored database should not contain the `BACKUP_EXPORT` audit row of its own export, because the export serialises the database (`server.ts:3400`) before writing that row (`server.ts:3415`). This was not checked in the manual test. Worth knowing when reading audit logs.
- **Committed tree versus uncommitted working tree:** the Windows checkpoint `0129e1d` and HEAD `9e9d52c` are different commits with an identical tree (`6b43122`; `git diff --quiet 0129e1d HEAD` shows no difference), so the committed code is the same on both machines. The Windows tests, however, ran on the Windows **uncommitted** working tree. That it is byte-identical to the uncommitted Phase 9A.4 files here is **not verified**; a hash manifest of the changed files produced on both machines would prove it.
- The legacy `npm run build` prints an `import.meta` warning; the engine falls back to `__filename` (`server/backup/engine.ts`, `moduleFile()`).

## 5. Blockers before final sign-off
None found in code or tests. Before sign-off the owner decides:
1. Whether the "not yet verified" items in section 3D are accepted as caveats or must be tested first (the physical two-PC check is the most significant).
2. Approval to commit and push the 31 uncommitted Phase 9A.4 entries (the 30 implementation, test and documentation entries listed in section 2, plus this report) and nothing else.
