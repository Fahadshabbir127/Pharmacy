# Release Readiness and Final Report Material

Status on 2026-12-21. "Done" means implemented **and** verified as recorded in `TESTING_REPORT.md`; nothing is marked
done on the basis of code alone.

## 1. Release checklist

### Code and data safety
- [x] Phase 3: better-sqlite3 database layer, migrations with verified pre-migration copies, FK audit
- [x] Phase 4: Electron desktop app, setup wizard, HTTPS LAN host/client, pairing
- [x] Phase 6: batch inventory, FEFO, no overselling
- [x] Phase 7: server-calculated POS, payments, invoice numbering
- [x] Phase 8: live updates between computers (server-sent events)
- [x] Phase 9A.4: backup engine in the server; host-only restore with crash-safe replacement and startup recovery
- [x] Phase 9B M1: backup history (migrations 0012 and 0013)
- [x] Module 9 Group A: backup password, manual encrypted backup, `.btbackup` restore, history and status UI
- [x] DATA-001, DATA-002, M-1 fixes; legacy `.kmhbackup` error consistency fix
- [x] M-3A groundwork (Linux verified; Windows pending)
- [ ] M-3B to M-3F attempt journal (blocked: native prerequisites, see `PHASE9B_M3_DECISIONS.md`)
- [ ] Group B: scheduled backups and retention
- [ ] Phase 10: security pass, logging, dependency cleanup (completion not verified in this record)

### Verification
- [x] Linux full suite after M-3A: 71 files, 1199 passed, 10 skipped, 0 failed
- [ ] Windows full suite on the current tree (with M-1 delta and M-3A) — **owner**
- [ ] Electron E2E on the current tree (last Linux run: 56 of 56 on the M-1 build)
- [ ] D-7 owner test procedure on Windows 10/11 — **owner**
- [ ] Two-PC LAN test: pairing, live updates, host-only restore refusal on the client — **owner, hardware**
- [ ] Printers, USB barcode scanner, camera scanning — **owner, hardware**
- [ ] One restore drill on a spare computer with real-size data — **owner**
- [ ] `FEATURE_PRESERVATION_CHECKLIST.md`: 102 rows still marked "pending" need ticking against tests or manual checks

### Packaging (Phase 11)
- [ ] Windows CI workflow (build, tests, artifacts, checksums)
- [ ] NSIS installer and portable build; smoke test of both
- [ ] Code signing (app; native binary when B1 lands)
- [ ] Upgrade test from the previous installed version with a real-size database copy (never the live one)

### Repository
- [ ] All working-tree changes reviewed and committed (current HEAD `5d80774`; changes are uncommitted) — **owner approval**
- [ ] M1b commits and the current work pushed to GitHub — **owner approval**
- [ ] Release notes (Phase 12)

### Documentation
- [x] `ARCHITECTURE.md`, `PHASE9B_M1_BACKUP_HISTORY.md` (updated through M-3A)
- [x] `BACKUP_RESTORE_GUIDE.md` (operator guide)
- [x] `PHASE9B_M3_DECISIONS.md`, `KNOWN_LIMITATIONS.md`, this file
- [x] `TESTING_REPORT.md` Phase 9B section
- [ ] User manual for the rest of the application, release notes

## 2. Final report material

**What the project is.** BrainPharmX (formerly BrainTech Pharmacy AI): a Windows desktop pharmacy system (Electron, React, Node, SQLite)
that runs on a main computer and serves other computers in the shop over an encrypted local network.

**What was done (by phase).**
- Phase 2: a characterisation test suite that recorded the original application's behaviour before any change.
- Phase 3: the database moved to better-sqlite3 with transactions, versioned migrations, verified pre-migration copies
  and foreign keys.
- Phase 4/5: the desktop shell, first-run setup, HTTPS between computers with certificate pinning and pairing.
- Phase 6: batch-level stock with first-expiry-first-out allocation and no overselling.
- Phase 7: sales calculated on the server, payments, retry-safe sales and gap-free invoice numbers.
- Phase 8: screens update live on every computer.
- Phase 9: encrypted, verified backups (scrypt and AES-256-GCM, read back and checked before saving); a restore that
  keeps a verified safety copy, replaces the database in one step and recovers automatically after a crash; a
  permanent backup history; a backup password protected by Windows; per-request restore outcomes.

**Engineering approach.** Every change was made against tests that describe existing behaviour; data-risky steps stop
rather than guess; the real pharmacy database was never used for development or tests; Linux and Windows results are
reported separately and only from executed runs.

**Key numbers.** Linux full suite after M-3A: 71 test files, 1199 tests passed, 10 skipped. The latest
owner-reported Windows full suite: 67 files, 1082 passed, 18 skipped, 0 failed (before the DATA fixes, M-1 and M-3A).

**Open work.** See section 1 and `KNOWN_LIMITATIONS.md`: the attempt journal (blocked by the native addon), scheduled
backups and retention, packaging and signing, hardware and two-PC testing.
