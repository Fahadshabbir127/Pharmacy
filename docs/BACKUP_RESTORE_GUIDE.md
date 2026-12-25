# Backup and Restore: Operator Guide

For the pharmacy owner or administrator. It describes the program as it is built today (Phase 9B, M1 and M-3A). The
technical design is in `ARCHITECTURE.md` ("Backups"); the backup history in `PHASE9B_M1_BACKUP_HISTORY.md`.

## Who can do what

- Only a signed-in **ADMIN** (or SUPER_ADMIN) **on the main (host) computer itself** can manage encrypted backups.
  Paired LAN computers cannot set the password, make a backup or restore, whatever their role.
- The screen is **Settings & Backups**, panel **Encrypted Backups**.

## 1. Set the backup password (once)

1. Open **Settings & Backups → Encrypted Backups**.
2. Enter the password twice. It needs 10 to 128 characters, with letters and digits or symbols, and no spaces at the
   start or end.
3. Tick **"I have written this password down…"** and choose **Save password**.

Important:
- **Write the password down and keep it somewhere safe, away from the computer.** It cannot be recovered. Without it
  no encrypted backup can be restored, not even by the developer.
- Windows keeps the password encrypted for your Windows account (DPAPI). Another Windows account, or a reinstalled
  Windows, cannot read it: you then set it again (older backups still need the password they were made with).
- **Changing the password** needs the current password. Backups made before the change still need the **old**
  password: keep a record of every password and the date it was in use.

Password states (the panel shows a message for each):
- `NOT_SET`: no password yet; set one before the first backup.
- `UNREADABLE`: the stored password cannot be decrypted (for example another Windows account). Set it again.
- `UNCERTAIN`: saving the password could not be confirmed. Backups are paused; wait a moment and reload, or set the
  password again (no current password is needed in this state).

## 2. Make a backup

1. Choose **Back up now**. The panel shows the stages (copying, checking, encrypting, verifying, saving).
2. When it finishes, the backup appears in the history as **VERIFIED**: it was read back from disk and checked with the
   password before it was saved.

Notes:
- One backup or restore runs at a time; a second request is refused ("already running").
- Backups are stored in the data folder under `backups\encrypted\` as `manual-<date>T<time>Z-<code>.btbackup`.
- **Copy backups to another place regularly** (a USB drive or a second computer). A backup on the same disk does not
  protect against a failed disk, theft or fire.
- The panel warns when the newest verified backup is older than 26 hours.
- There is **no automatic schedule yet** and no automatic deletion of old backups: make backups by hand and delete old
  copies yourself when you no longer need them.

## 3. Restore

**A restore replaces all current data with the backup.** Everything entered after that backup is lost.

Before restoring:
- Make sure nobody is working on the other computers.
- If you can, make one more backup first.

Restore a backup from the list:
1. In the history, choose **Restore…** on the backup, then **Restore this backup**.
2. Enter the password **this backup was made with** and confirm.

Restore a file (for example from a USB drive):
1. Under **Restore from a backup file (.btbackup)**, choose the file, enter its password and choose
   **Restore from file**.

What happens:
- The program first keeps a verified copy of the current database (`backups\pre-restore-<time>.sqlite`), then replaces
  it in one step. If the restored data cannot be opened, the previous data is put back automatically.
- After a successful restore all screens refresh. The backup history is the one stored in the restored data; backup
  files made after that point are added back as **UNVERIFIED** ("found on disk, not checked").

Messages you may see:

| Message (code) | Meaning | What to do |
|---|---|---|
| The backup could not be opened with this password (`RESTORE_UNREADABLE_WITH_PASSWORD`) | The password may be different from the one this backup was made with, **or** the start of the file is damaged. The program cannot tell which and never claims the password is wrong. | Try the password that was in use when the backup was made. If none works, try another copy of the backup. |
| The backup file is damaged (`RESTORE_DAMAGED`) | The file was changed or is incomplete. | Use another copy. |
| Not a BrainPharmX encrypted backup (`RESTORE_NOT_A_BACKUP`) | Wrong file. | Choose a `.btbackup` file. |
| Larger than supported (`RESTORE_TOO_LARGE`) | Over 1 GiB. | Contact support. |
| A backup or another restore is running (`BACKUP_IN_PROGRESS`) | Try again when it has finished. | |
| Restored, but the history could not be updated | The restored data is in use; the history is updated at the next start. | Restart the program when convenient. |

In every refused or failed case the message says whether your data is unchanged.

## 4. Old backups (`.kmhbackup`)

The legacy export and import (**Legacy Export (.kmhbackup)**) still work for old files. A failed legacy import always
reports "Decryption failed. Incorrect backup password or corrupted backup file." (code `RESTORE_FAILED`). Prefer the
encrypted `.btbackup` backups: they are verified and use a much stronger key derivation.

## 5. If the program does not start after an interrupted restore

If the program stops with `[RESTORE-RECOVERY] STARTUP STOPPED (<code>)` in `logs\backend.log`, **nothing was deleted**.
Do not delete or move files in the data folder. Copy the **whole data folder** (including `backups\` and
`backups\.work\`) to a safe place, note the code and the restore id from the log, and contact support. Details:
`ARCHITECTURE.md`, "Recovery procedure (operator)".

## 6. Rules

- Never edit, rename or delete files inside `backups\.work\` by hand.
- Never copy a database file over the live database by hand; always use **Restore**.
- Keep every backup password you have ever used, with its dates.
- Test a restore now and then on a spare computer (never on the live pharmacy data).
