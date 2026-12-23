# Phase 11: Packaging and Windows CI (DRAFT)

Status: **draft files only; nothing here has been run.** Files:
- `.github/workflows/windows-ci.yml` (repository root): lint, unit and characterization tests, desktop build, NSIS
  installer and portable build (x64), SHA-256 checksums, artifacts; Electron E2E as a separate informational job.
- `Medical-Pharmacy-Management-System-master/electron-builder.yml`: packaging configuration.

## How it is built
1. `npm ci` (lockfile only), `npm run lint`, `npx vitest run`.
2. `npm run build:desktop` builds `dist/` (React UI) and `dist-electron/` (main, preload, server, backup worker, setup
   pages).
3. `npx electron-builder@26.0.12 --win --x64 --publish never` packages `dist/`, `dist-electron/` and the production
   dependencies into `release/`. electron-builder is **not** added to `package.json`: CI runs a pinned version, so the
   lockfile does not change.
4. `release/SHA256SUMS.txt` lists the SHA-256 of every `.exe` and `.blockmap`; CI uploads the `.exe` files and the list.

The workflow runs only by hand (`workflow_dispatch`) or for pull requests, with read-only repository permission. It
never publishes a release.

## Design choices
- **asar off** for the first release: the backend runs in a utilityProcess and starts the backup worker from a file next
  to `server.cjs`; whether both work from inside an asar archive is unverified. Turning asar on is a later, tested
  change.
- **No Electron rebuild:** `better-sqlite3` 13 is a Node-API addon (built by `npm ci`), so one binary serves Node and
  Electron (the Linux E2E suite already runs it inside Electron).
- **Per-machine NSIS install** with a choice of folder. The data stays in `C:\ProgramData\BrainTechPharmacyAI` and is
  **never removed** on uninstall.
- **x64 only.**

## Owner decisions before the first run
1. **`appId`: decided.** `com.braintech.pharmacyai` (approved 2026-12-21) is the Windows identity of the installed
   app; it must not change after the first release.
2. **Icon: done.** The BrainPharmX logo is in `build-resources/` (`icon-source.png` cropped from the supplied image,
   `icon.ico` with 16–256 px, `icon.png` 512 px) and is used for the executable, installer, uninstaller and shortcuts;
   `electron/ui/icon.png` is the window icon and setup-wizard logo, `public/brainpharmx-logo.png` the login logo.
3. **Code signing:** without a certificate Windows SmartScreen warns on first start. Signing needs a certificate and the
   CI secrets `CSC_LINK` and `CSC_KEY_PASSWORD`.
4. **Push and Actions:** the workflow runs only after the code is on GitHub with Actions enabled (needs your approval).

## Unverified (must be proven on Windows)
- The pinned electron-builder version builds this project, and the packaged app starts (backend in the utilityProcess,
  backup worker, `better-sqlite3` loaded from `node_modules`).
- The installer: install, first-run setup, upgrade over an older install with a **copy** of real-size data, uninstall
  keeps the data.
- The portable build starts and uses the same data folder.
- The Windows firewall prompt for host mode (LAN) on first start.
- Electron E2E on a Windows runner (informational job).

## Smoke test after the first green run (owner, disposable data only)
1. Install the NSIS build on a test PC (never the pharmacy PC first). 2. Complete the setup wizard as host.
3. Sign in, make a sale, set a backup password, run **Back up now**, restore that backup. 4. Close and reopen the
app. 5. Uninstall and check that `C:\ProgramData\BrainTechPharmacyAI` is still there. 6. Repeat 2–4 with the
portable build.
