# BrainPharmX V1: building the Windows installer

V1 is the local pilot release: one Windows account per pharmacy computer, recorded automatically at the first
start (see "First start" below). The installer is built on **Windows x64** (a developer PC or the `windows-ci`
GitHub workflow, which runs the same commands). A build made on Linux or macOS is not a Windows installer.

## Requirements (build PC)
- Windows 10/11 or Windows Server 2022, x64.
- Node.js 22 LTS (x64) with npm, and Git. Nothing else: `better-sqlite3` installs a prebuilt Windows binary; it is a
  Node-API addon, so the same binary loads in Electron and no Electron rebuild is needed (`npmRebuild: false`).
  If a prebuilt binary cannot be downloaded, `npm ci` compiles it and then needs the "Desktop development with C++"
  workload of Visual Studio Build Tools and Python 3.

## Build (Command Prompt, `cmd.exe`)
```bat
cd Pharmacy\Medical-Pharmacy-Management-System-master
npm ci
npm run lint
npx vitest run
npm run build:desktop
npx --yes electron-builder@26.0.12 --win --x64 --publish never
```
- `npm run build:desktop` is the **production** build (test-only switches compiled out; the build fails if a bundle
  still reads one). Never package `npm run build:desktop:test` output.
- Output folder: `Medical-Pharmacy-Management-System-master\release\`
  - installer: `BrainPharmX-<version>-x64-setup.exe` (version from `package.json`, currently `BrainPharmX-1.0.0-x64-setup.exe`)
  - portable: `BrainPharmX-<version>-x64-portable.exe`
- The executables are **not code-signed**: Windows SmartScreen shows "Windows protected your PC" on first run
  (More info, Run anyway) until a signing certificate is configured.

## First start (V1)
- Start BrainPharmX normally from the Start menu or desktop shortcut (not "Run as administrator": an elevated start
  is refused with `ELEVATED_NOT_ALLOWED`).
- The first start records the Windows account that started it as the owner of the pharmacy data
  (`C:\ProgramData\BrainTechPharmacyAI\owner.json`, operation `first-launch-v1`). It only adds that file; it never
  replaces an existing owner record and never changes pharmacy data. A data folder from an earlier BrainPharmX
  version (no owner record yet) is opened the same way, with its data and accounts unchanged.
- The setup wizard then asks for the pharmacy name and the first administrator (user name and password). The first
  administrator can be created only once; after that the normal sign-in is used.
- Other Windows accounts on the same computer see "This pharmacy belongs to another Windows account"
  (`WRONG_ACCOUNT`). Changing the owner account (administrator recovery) is V2.

## Data, backup and uninstall
- All pharmacy data stays in `C:\ProgramData\BrainTechPharmacyAI` (outside the install folder). Uninstall does not
  delete it (`deleteAppDataOnUninstall: false`); reinstalling opens the same data.
- Encrypted backups (`.btbackup`) are made in Settings > Backup after setting a backup password, and restored from
  the same screen. Keep a copy of the backups and the backup password off the computer.
