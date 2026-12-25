# Phase 9B M3: Decision Record and Status

M3 adds a crash-safe **attempt journal** for encrypted backups, so that a backup interrupted by a crash or power loss
is recorded correctly at the next start, with its original attempt id. This file records the owner's approved
decisions and the implementation status. History-table details: `PHASE9B_M1_BACKUP_HISTORY.md`.

## Status

| Batch | Content | Status |
|---|---|---|
| Migration 0013 | `backup_history` allows UNVERIFIED and VERIFIED rows with origin `ATTEMPT_JOURNAL` | **Implemented** |
| DATA-001, DATA-002 | Late password-save audit; restore outcome per request id; history reconciliation result after a restore | **Implemented** |
| M-1 | Backup-password saves written one at a time and in order (Electron main process, sequence numbers) | **Implemented** |
| **M-3A** | Groundwork: `recordRecoveredPublished`, `recordInterrupted` with actor, `reconcile` reserved names, header-only password check (`headerCheck.ts`), restore code `RESTORE_UNREADABLE_WITH_PASSWORD` | **Implemented; not yet called by production code** |
| M-3B (B1) | Journal store on the native addon (Design C) | **Blocked** by the native prerequisites (below) |
| M-3C (B3) | Engine writes J and R, publishes, records history, then removes J and R | Waits for M-3B |
| M-3D (B4) | Startup maintenance: recovery, sweep and reconcile under one lock; quarantine | Waits for M-3B |
| M-3E | Restore and backup guards (409 while unresolved) | Waits for M-3D; **C, D and E ship together** |
| M-3F | Admin actions and UI: check with password, accept by file name, acknowledge conflict, quarantine delete | Waits for M-3D and M-3E |

**Native prerequisites for M-3B:** D-3 Linux compatibility values (open); addon source, loader and build copy step;
a CI workflow building win-x64 and linux-x64; the M1b commits on GitHub with Actions enabled; the D-6 Electron smoke
test; the D-7 owner test on Windows; the D-10 power-loss tests on NTFS and ext4.

## Files of the journal (approved Design C)

All in the private `backups/.work/` folder.

| File | Contents | Rule |
|---|---|---|
| J `backup-attempt.json` | `{v, attemptId, kind, startedAt, actorUserId?}` | Created once, never replaced or changed |
| R `backup-attempt.publishing.json` | `{v, attemptId, kind, startedAt, actorUserId?, publishing, backupId}` (D-2) | Created once and synced before the backup is published |
| Hold `backup-attempt.hold-<attemptId>.json` | Conflict hold | Removed only by an audited admin acknowledgement |
| `backup-attempt.quarantined-<UTC>[-n].json` | Private copy of an unreadable journal | Kept; deleted only by an audited admin action |

Order: J → backup built and verified → R → publish → history row → remove J, then R. Evidence is never removed before
the history row has been committed.

## Approved decisions

### Architecture (P-1 to P-10, D-1 to D-10)
- **P-1 to P-3:** native, handle-based file operations (Windows: NT handle APIs; Linux: anchored directory handles,
  `RENAME_NOREPLACE`), in a custom Node-API addon written in C.
- **P-4, P-5:** GitHub Actions builds the binaries; reviewed, versioned binaries go in a reviewable patch.
- **P-6:** fail closed when a native operation or the binary is unavailable.
- **P-7, P-8:** `setPublishing` race-safety is part of B1; Design C (immutable J and a separate immutable R).
- **P-9:** on Linux, deletion is detection-only (documented). **P-10:** B1, B3 and B4 are separate batches.
- **D-1:** the data folder is the trust root. **D-2:** R contents as above. **D-3: open.** **D-4:** Windows NTFS only,
  Windows 10 or later. **D-5:** Linux claim subfolders. **D-6:** Electron utility-process smoke test required.
  **D-7:** owner test on Windows required. **D-8:** journal/record mismatch: quarantine both, record INTERRUPTED.
  **D-9 (a):** new backups are blocked while a journal or record is unresolved. **D-10:** power-loss testing required
  on NTFS and ext4.

### Product decisions
1. **Uncertain attempt:** the admin first checks it with a password; only after that fails may the admin "accept by
   file name" (the row stays UNVERIFIED, with the journal's attempt id, and is audited).
2. **Backup id** is read only after the header has been authenticated with a password.
3. **Journal and record disagree:** quarantine both, record INTERRUPTED, block until an admin acknowledges.
4. **B1 scope:** native addon.
5. **Quarantined journals** are kept and shown in the UI.
6. **Restore history:** current behaviour is accepted (rows of backups made after the restored point come back as
   UNVERIFIED with file-name-derived ids).

### M-3 implementation decisions (2026-12-21)
1. M-3A first; the native addon stays; **no interim pure-Node journal store**.
2. The conflict hold is a **private hold file in `.work`** (it survives a database restore).
3. "Password first" before accept-by-name is **enforced by the server**.
4. Startup recovery runs a **header-only check with the current password**.
5. A successful full password check may upgrade a recovered backup to **VERIFIED**.
6. Quarantined journals are deleted only by an **audited admin action**; above **100** quarantined files new backups
   are blocked.
7. `RESTORE_WRONG_PASSWORD` is renamed **`RESTORE_UNREADABLE_WITH_PASSWORD`** (done in M-3A).
8. Lock unavailable at startup: **fail closed** (`MAINTENANCE_PENDING`, backups and restores refused) with a safe
   retry.
9. The Windows working tree is verified before implementation work (done for `server.ts` and `docs/ARCHITECTURE.md`).

### Principles
- Never infer a wrong password from a failed decryption: a failed header check is `UNREADABLE_WITH_PASSWORD`.
- Preserve the journal's original attempt id after a crash just after publishing.
- Unreadable journals are quarantined privately and do not block startup.
- Unresolved or inconsistent evidence blocks backups and restores (fail closed), never startup.
- The password manager starts before journal recovery; recovery, sweep and reconciliation run under one held lock.

## Startup order (approved, M-3D)

```
startup message → password manager → restore recovery (may stop startup, as today) → database
→ backup runtime → ONE backup lock: journal recovery → work-folder sweep → reconcile (reserved names) → release
   (lock unavailable: skip all three, MAINTENANCE_PENDING)
→ pending audits → HTTP listen
```
