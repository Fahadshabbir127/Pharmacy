# Known Limitations

Open limitations of the current build that the owner has accepted or deferred, collected in one place. Each one is
either documented in more detail elsewhere (linked) or described here. "Accepted" means known and agreed as open, not
fixed.

## Backups and restore

| # | Limitation | Effect | Status |
|---|---|---|---|
| B-1 | **No attempt journal in production yet** (M-3B to M-3E) | A crash or power loss during a backup leaves no INTERRUPTED row; a backup published just before the crash is added back as UNVERIFIED with a file-name-derived id | Blocked by the native-addon prerequisites (`PHASE9B_M3_DECISIONS.md`) |
| B-2 | **No password re-check or admin resolution actions** (M-3F) | UNVERIFIED rows stay UNVERIFIED; they can still be restored with their password | Waits for M-3D/E |
| B-3 | **No scheduled backups and no retention** (Group B) | Backups are made by hand; old files are never deleted automatically | Not built |
| B-4 | `onclose` backup kind (M5) and re-recording the pre-restore backup's row after a restore (M4) | History after a restore starts from the restored data | Deferred |
| B-5 | Host status `lastBackup` reports the newest plain `.sqlite` copy, not the newest verified backup | The backup panel's own "last verified" is correct | M1 leftover (`PHASE9B_M1_BACKUP_HISTORY.md`) |
| B-6 | Restores are read and decrypted **in memory** (up to 1 GiB file) | High memory use for very large databases | Accepted (review L-8) |
| B-7 | A backup's `durationMs` uses the wall clock; a clock set backwards during a backup can make the history row not recorded | The backup itself succeeds and is re-added as UNVERIFIED | Accepted (M1 L-1) |
| B-8 | Windows cannot flush folder entries; durability ordering on NTFS is unproven | Covered by the required D-10 power-loss tests | Open (D-10) |
| B-9 | The backup password lives in Windows DPAPI for the current Windows account | Another account or a reinstalled Windows must set it again; older backups need their old password | By design |
| B-10 | The legacy `.kmhbackup` format uses AES-256-CBC with a fixed salt | Weak key derivation for old files | Kept for compatibility (read-only use recommended) |

Code-review findings accepted as open (M3 pre-review): L-1 `express.raw` size refusals are not recorded in the
restore-outcome registry; L-2 the backup route's message when the password is UNCERTAIN or UNREADABLE is generic;
L-3 the restore request id is created outside the `try`; L-6 a noisy "pending" warning when no backup folder exists
yet; L-7 the password file's temporary name uses the process id. L-4 (the code named `RESTORE_WRONG_PASSWORD`) is
fixed by M-3A; L-5 (architecture notes for DATA-001, DATA-002 and 0013) is partly addressed by
`PHASE9B_M3_DECISIONS.md`; L-8 is B-6 above.

M1 test gaps (accepted): no cross-process reconciliation test (M1 L-2); no server-level test for a backup cancelled
during shutdown (M1 L-4).

## Platform and release

| # | Limitation | Status |
|---|---|---|
| R-1 | No installer, portable build or Windows CI workflow (Phase 11) | Not built |
| R-2 | x64 only (the planned native addon is built for win-x64 and linux-x64) | By design |
| R-3 | Two-PC LAN operation, printers, barcode scanners and the camera are verified only by manual tests on real hardware | Manual testing required |
| R-4 | Code signing of the app and the native binary | Phase 11 |

## Verification boundaries

- Linux results come from a container; they do not prove Windows behaviour (file locks, antivirus, NTFS timing).
- Windows results are those reported by the owner (`TESTING_REPORT.md`).
