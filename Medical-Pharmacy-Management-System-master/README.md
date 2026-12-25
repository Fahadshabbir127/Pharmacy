![BrainPharmX](screenshots/banner.png)

# BrainPharmX

An offline-first pharmacy management system for Windows: point of sale, batch-level stock with expiry tracking,
customers and credit (udhar), purchases, reports and encrypted, verified backups. It runs on one computer or on a
main computer that serves the other counters in the shop over the local network (no internet needed).

> **Status:** release candidate. The Windows installer and portable build are produced by CI, but they are **not yet
> code-signed** and have **not yet been tested on real pharmacy hardware**. Read [Known limitations](#known-limitations)
> before using it with real data.

## Features

- **Point of sale:** search by name, barcode, batch number or HSN; USB barcode scanners and camera scanning; prices,
  discounts and totals calculated on the server; split payments; retry-safe sales (a lost answer never sells twice);
  gap-free invoice numbers.
- **Stock by batch:** every purchase is a batch with its expiry date; sales take the earliest-expiring stock first
  (FEFO) and can never oversell; expired stock cannot be sold; write-offs per batch; low-stock and expiry alerts.
- **Customers and payments:** registered and walk-in customers, credit balances, payments with preview and
  administrator reversal.
- **Purchases, sales register and reports.**
- **Several computers:** a main computer keeps the database; other counters connect over HTTPS with certificate
  pinning and a pairing code; screens update live on every computer.
- **Users and roles:** administrator, staff and other roles, per-user screen access, an audit log.
- **Encrypted backups:** password-protected `.btbackup` files (scrypt key derivation, AES-256-GCM), read back and
  verified before they are saved; a backup history; restore with a verified safety copy and automatic recovery if the
  computer stops during a restore. Old `.kmhbackup` exports can still be imported.

## Technology

| Part | Technology |
| --- | --- |
| Desktop app | Electron 45 (hardened window, sandboxed preload, `app://` protocol) |
| User interface | React 19, Vite, Tailwind CSS |
| Server | Node.js 22, Express, run inside Electron as a utility process |
| Database | SQLite through better-sqlite3 (WAL, versioned migrations, foreign keys) |
| Backups | scrypt + AES-256-GCM in a worker thread |
| Tests | Vitest (unit and characterization), Playwright for Electron end-to-end tests |
| Packaging | electron-builder (NSIS installer and portable EXE, x64), GitHub Actions |

The live database file itself is **not** encrypted; backups are.

## System requirements

- Windows 10 or 11, 64-bit (x64), on an NTFS drive.
- Installing for all users needs administrator rights.
- For several computers: all on the same router (Wi-Fi or cable).

## Download

Until a release is published, the Windows builds are attached to the CI runs of this repository:

1. Open the repository's **Actions** tab, choose the **windows-ci** workflow and the latest successful run
   (sign in to GitHub).
2. Under **Artifacts**, download **brainpharmx-windows-x64** (a zip, kept for 14 days). It contains:
   - `BrainPharmX-<version>-x64-setup.exe`: the installer;
   - `BrainPharmX-<version>-x64-portable.exe`: the portable build (no installation);
   - `SHA256SUMS.txt`: the SHA-256 of each file.
3. Check a file before running it (PowerShell): `Get-FileHash .\BrainPharmX-1.0.0-x64-setup.exe -Algorithm SHA256`
   must print the value listed in `SHA256SUMS.txt`.

## Installation

**Installer (recommended).** Run `…-setup.exe`. Because the files are not code-signed yet, Windows SmartScreen may
show "Windows protected your PC": choose **More info → Run anyway** only for a file whose checksum you checked. Choose
the installation folder and finish; shortcuts are created on the desktop and in the Start menu.

**Portable.** Run `…-portable.exe` directly. It uses the same data folder as the installed app.

**Where the data lives:** `C:\ProgramData\BrainTechPharmacyAI` (shared by all Windows accounts on the computer). The
folder keeps the product's former name (BrainTech Pharmacy AI) so that existing installations keep their data.
Uninstalling the app **does not delete** this folder.

## First-time setup

The setup wizard opens on the first start:

1. **How will this computer be used?**
   - **Single computer:** everything is stored on this computer.
   - **Main pharmacy server:** this computer keeps the database; other computers connect to it.
   - **Connect to the pharmacy server:** a counter or laptop that uses the main computer's database (you need the
     pairing code shown on the main computer).
2. **Start a new pharmacy**, or **import from the previous version** (choose its `khushi_pharmacy.sqlite`; the original
   file is copied, never changed).
3. **Create the administrator** (pharmacy name, administrator name, user name and a password of at least 8
   characters). This account manages users, settings and backups.

The connection mode can be changed later in **File › Connection & Server Settings**. Multi-computer setup:
[docs/LAN_SETUP_GUIDE.md](../docs/LAN_SETUP_GUIDE.md).

## Backups and the backup password

Encrypted backups are managed in **Settings & Backups → Encrypted Backups** by an administrator **on the main
computer** (paired computers cannot back up or restore).

- **Set the backup password first.** It needs 10 to 128 characters with letters and digits or symbols.
- **Write it down and keep it away from the computer. It cannot be recovered:** without it no backup can be
  restored, by anyone.
- Windows keeps the password encrypted for your Windows account. Another account or a reinstalled Windows must set it
  again; backups made before a password change still need the old password, so keep a record of every password and
  its dates.
- **Back up now** makes a verified backup in `C:\ProgramData\BrainTechPharmacyAI\data\backups\encrypted`. Copy backups
  to a USB drive or another computer regularly. There is no automatic schedule yet.
- A restore replaces all current data with the backup; a verified safety copy of the current data is kept first.

Full operator guide: [docs/BACKUP_RESTORE_GUIDE.md](../docs/BACKUP_RESTORE_GUIDE.md).

## Known limitations

- The Windows builds are **not code-signed** and have **not yet been tested on real pharmacy hardware** (installer,
  printers, scanners, two real computers).
- **No scheduled backups or automatic deletion of old backups** yet: make backups by hand.
- A backup interrupted by a crash or power loss is not recorded as interrupted; a backup saved just before the crash
  is listed as UNVERIFIED (the attempt journal, M-3, is designed but not built).
- Restores are decrypted in memory (backup files up to 1 GiB).
- x64 Windows only. The live database is not encrypted.

Full list: [docs/KNOWN_LIMITATIONS.md](../docs/KNOWN_LIMITATIONS.md).

## Documentation

| Topic | Document |
| --- | --- |
| Architecture and design | [docs/ARCHITECTURE.md](../docs/ARCHITECTURE.md) |
| Backup and restore (operator guide) | [docs/BACKUP_RESTORE_GUIDE.md](../docs/BACKUP_RESTORE_GUIDE.md) |
| Several computers (LAN) | [docs/LAN_SETUP_GUIDE.md](../docs/LAN_SETUP_GUIDE.md) |
| Packaging and Windows CI | [docs/PHASE11_PACKAGING.md](../docs/PHASE11_PACKAGING.md) |
| Testing report (executed results only) | [docs/TESTING_REPORT.md](../docs/TESTING_REPORT.md) |
| Known limitations | [docs/KNOWN_LIMITATIONS.md](../docs/KNOWN_LIMITATIONS.md) |
| Release readiness | [docs/RELEASE_READINESS.md](../docs/RELEASE_READINESS.md) |
| Backup history and journal design | [docs/PHASE9B_M1_BACKUP_HISTORY.md](../docs/PHASE9B_M1_BACKUP_HISTORY.md), [docs/PHASE9B_M3_DECISIONS.md](../docs/PHASE9B_M3_DECISIONS.md) |

## Development

Requires Node.js 22 and npm. From this folder:

```bash
npm ci                # install exactly the locked dependencies
npm run desktop       # build and start the desktop app
npm run lint          # TypeScript check
npm test              # unit and characterization tests
npm run test:e2e      # build, then Electron end-to-end tests
```

Tests use temporary folders only; never point the app or the tests at a real pharmacy database. Windows packages are
built by `.github/workflows/windows-ci.yml` with `electron-builder.yml`.

## Screenshots

| POS Terminal | Purchases & Stock-In | Inventory & Stock |
| :---: | :---: | :---: |
| ![POS](screenshots/pos.png) | ![Purchases](screenshots/purchases.png) | ![Inventory](screenshots/inventory.png) |

| Sales Register | Customers & Udhar | Sales & Reports |
| :---: | :---: | :---: |
| ![Sales](screenshots/sales.png) | ![Customers](screenshots/customers.png) | ![Reports](screenshots/reports.png) |

## Credits and licence

Based on the original Khushi Medical Hall POS by **Urva Sohail** ([@urva734](https://github.com/urva734)).
Released under the MIT License: see [LICENSE](LICENSE).
