::: {custom-style="Cover Title"}
Software Requirements Specification (SRS)
:::

::: {custom-style="Cover For"}
for
:::

::: {custom-style="Cover Product"}
BrainPharmX – Pharmacy Management System
:::

::: {custom-style="Cover Meta"}
Version 1.0.0
:::

::: {custom-style="Cover Small"}
Desktop release V1 (local pilot), Windows x64
:::

::: {custom-style="Cover Small"}
28 December 2026
:::

::: {.cover-fields}
Submission Details

- Student Name(s):
- Registration / Roll Number(s):
- University Name:
- Department:
- Degree / Program:
- Course / Subject:
- Submitted To / Supervisor:
:::

::: {custom-style="Cover Fill Note"}
The submission details are to be completed by the student(s) before submission (Appendix C: TBD-1 and TBD-2).
:::

::: {custom-style="Cover Note"}
Copyright © BrainTech. This specification describes the BrainPharmX software as implemented in the source repository at commit 9d9b97f (main branch, 28 December 2026).
:::

<!-- pagebreak -->

::: {custom-style="Front Heading"}
Table of Contents
:::

<!-- toc -->

<!-- pagebreak -->

::: {custom-style="Front Heading"}
Revision History
:::

| Name | Date | Reason for Changes | Version |
|---|---|---|---|
| BrainPharmX project team | 28 December 2026 | Initial specification of the implemented V1 desktop system, prepared from the source code, the database migrations, the project documentation and recorded test results. | 1.0.0 |

::: {custom-style="Front Heading"}
List of Figures
:::

| Figure | Title | Section |
|---|---|---|
| 1 | System architecture of one BrainPharmX computer | 2.1 |
| 2 | Operating modes and the local network topology | 2.1 |
| 3 | Use case diagram of the V1 system | 2.3 |
| 4 | Entity-relationship diagram of the core database tables | Appendix B |
| 5 | Activity diagram: first launch, owner registration and setup | Appendix B |
| 6 | Activity diagram: a point-of-sale transaction | Appendix B |
| 7 | Activity diagram: encrypted backup and restore | Appendix B |

<!-- pagebreak -->

# 1. Introduction

BrainPharmX is an offline-first pharmacy management system for Windows. It runs as a desktop application on the pharmacy's own computers and keeps all pharmacy data in a local SQLite database. One computer can operate alone, or act as the main (host) computer for other counters in the same shop, which connect to it over an encrypted local network. The software covers the daily work of a retail pharmacy: selling at the counter, managing medicines and their batches, receiving stock from suppliers, tracking expiry dates, keeping customer credit ("Udhar") accounts, reporting sales and profit, and protecting the data with encrypted backups.

This document specifies the requirements that the existing V1 implementation satisfies. It was prepared by inspecting the source code, the database migrations, the configuration files, the existing project documentation [10] and the recorded results of the automated tests and of the Windows continuous-integration (CI) builds. Statements that could not be verified are marked "TBD" and collected in Appendix C.

## 1.1 Purpose

The purpose of this Software Requirements Specification (SRS) is to give a complete, verifiable description of the BrainPharmX Pharmacy Management System, version 1.0.0, as delivered for its first local pilot on Windows computers. It defines the product's functions, its external interfaces, its quality attributes and its constraints, and it records for each requirement how it has been verified.

The document serves three purposes:

1. It is the reference against which the V1 release is accepted, maintained and extended.
2. It documents the architecture, the data model and the security mechanisms of the existing system in one place.
3. It separates clearly what is implemented and verified from what is implemented but not yet verified, what is a known limitation, and what is planned for later versions.

The scope of this SRS is the BrainPharmX desktop application, consisting of the Electron desktop shell, the React user interface, the Express backend, the SQLite database, and the Windows installer.

## 1.2 Document Conventions

This document follows the structure of the IEEE 830-1998 recommended practice for software requirements specifications [1], as adapted in the reference SRS template supplied for this submission [6]. The requirements are written to be necessary, unambiguous and verifiable, following ISO/IEC/IEEE 29148 [2] and the guidance of Wiegers and Beatty [5]. As instructed, Section 2.4 (Use Case and Requirements Tracing) and Section 5 (Test Driven Design Reference Prototypes) of the template are not included; the remaining section numbers are kept unchanged so that the document can be compared with the template section by section.

The following conventions are used:

- **Requirement identifiers.** Functional requirements are numbered FR-001, FR-002, and so on, and are grouped by system feature in Section 4. Non-functional requirements are numbered NFR-001, NFR-002, and so on, in Section 6. External interface requirements are numbered IR-001, IR-002, and so on, in Section 3. Each identifier is unique and is never reused.
- **Priority.** Each requirement has a priority: **High** (essential for pharmacy operation or for data safety; the release cannot be used without it), **Medium** (important for normal operation, but a work-around exists), or **Low** (convenience or administrative function).
- **Verification method.** Each requirement names how it was verified:
  - **T** – automated test (unit, integration or characterization test run with Vitest);
  - **E2E** – automated end-to-end test that drives the real desktop application through its user interface (Playwright with Electron);
  - **CI** – the automated Windows build and test workflow (`windows-ci`) on GitHub-hosted Windows Server 2022 machines;
  - **I** – inspection of the source code or configuration;
  - **M** – manual test recorded in the project's testing report.
  A requirement marked "not verified" has been implemented but no test evidence exists for it.
- **Status terms.** *Implemented* means the function exists in the source code. *Verified* means, in addition, that recorded test evidence exists. *Known limitation* means a documented restriction of V1. *Future enhancement* means a function that is planned but not part of V1.
- **Typography.** Names of files, folders, database tables, API routes and configuration values are written in `monospace`. User-interface labels are written in quotation marks, for example "Billing / POS".
- **Currency and dates.** Amounts are shown in Pakistani rupees (Rs.), the currency used by the user interface. Dates in the database use the ISO format `YYYY-MM-DD`.

## 1.3 Intended Audience and Reading Suggestions

This SRS is intended for the following readers:

| Reader | Interest | Suggested sections |
|---|---|---|
| Academic supervisors and examiners | Completeness, correctness and traceability of the requirements | 1, 2, 4, 6, Appendix D |
| Developers and maintainers | Architecture, data model, interfaces and constraints | 2.1, 2.5, 2.6, 3, 4, Appendix B |
| Testers and quality assurance | Verification methods and recorded results | 4, 6, Appendix D |
| Pharmacy owner and pilot users | What the system does, how it is installed and what its limitations are | 1.4, 2.2, 2.3, 2.7, 4, 6.2 |
| System administrators | Installation, data location, backup and recovery | 2.5, 3.2, 4.13, 4.14, 6.2, 6.3 |

Readers who are new to the system should read Section 1 and Section 2 first, which describe the product and its context, and then the system features in Section 4. Section 3 and Section 6 contain the detailed interface and quality requirements. Appendix A explains the abbreviations used, Appendix B contains the analysis models (database diagram and activity diagrams), Appendix C lists the open (TBD) items, and Appendix D summarizes the test evidence.

## 1.4 Product Scope

BrainPharmX supports the daily operation of a small or medium retail pharmacy that has one or more Windows computers at its counters. Its main goals are:

- **Reliable counter sales.** Sales are priced and recorded by the server in one database transaction, stock is never oversold, and every sale receives a gap-free invoice number.
- **Accurate stock with batch and expiry control.** Stock is held per batch. Sales take stock from the batch that expires first (first-expiry, first-out, FEFO). Expired stock cannot be sold.
- **Customer credit management.** Customer accounts record credit sales ("Udhar"), payments, advances and the outstanding balance.
- **Business insight.** Sales, profit, top products, low stock and expiring stock are reported.
- **Offline operation and data ownership.** The system works without an Internet connection. All data stays on the pharmacy's computers.
- **Data safety.** Encrypted, verified backups can be made and restored. Restores keep a safety copy and recover automatically after an interruption.
- **Multi-counter operation.** Additional counters can work with the main computer over the shop's private network, using encrypted and authenticated connections.

The V1 release is a **local pilot**. It is intended for use by one designated Windows account on each pharmacy computer. The functions planned for a later version (V2), such as an elevated administrator procedure to change the owner account, scheduled automatic backups and code signing, are listed in Section 2.8 and Appendix C and are not part of V1.

## 1.5 References

1. IEEE Computer Society. *IEEE Recommended Practice for Software Requirements Specifications*, IEEE Std 830-1998. IEEE, 1998.
2. ISO/IEC/IEEE 29148:2018. *Systems and software engineering – Life cycle processes – Requirements engineering*. ISO, 2018.
3. ISO/IEC 25010:2011. *Systems and software engineering – Systems and software Quality Requirements and Evaluation (SQuaRE) – System and software quality models*. ISO, 2011.
4. Object Management Group. *Unified Modeling Language (UML), Version 2.5.1*. OMG, 2017. https://www.omg.org/spec/UML/2.5.1/
5. Wiegers, K. and Beatty, J. *Software Requirements*, 3rd ed. Microsoft Press, 2013.
6. Siewert, S. *Software Requirements Specification for Linux File RAID [SQA Example]*, Version 1.0 draft. Embry-Riddle Aeronautical University, 2018 (reference template supplied for this submission).
7. Electron project. *Electron Documentation: Security, Process Model, utilityProcess, safeStorage*. https://www.electronjs.org/docs/latest/
8. SQLite Consortium. *SQLite Documentation: Write-Ahead Logging, Foreign Key Support*. https://www.sqlite.org/docs.html
9. electron-builder project. *NSIS target configuration*. https://www.electron.build/nsis
10. BrainPharmX repository documents: `docs/ARCHITECTURE.md`, `docs/BACKUP_RESTORE_GUIDE.md`, `docs/LAN_SETUP_GUIDE.md`, `docs/PAYMENTS.md`, `docs/KNOWN_LIMITATIONS.md`, `docs/TESTING_REPORT.md`, `docs/V1_WINDOWS_BUILD.md` (repository `Fahadshabbir127/Pharmacy`, main branch, commit 9d9b97f).
11. BrainPharmX Windows CI run 52066669537 (workflow `windows-ci`, pull request 30, commit 97b8f76), GitHub Actions, 27 December 2026.

# 2. Overall Description

## 2.1 Product Perspective

BrainPharmX is a self-contained desktop product. It is the successor of an earlier pharmacy application ("Khushi Medical", whose database file was `khushi_pharmacy.sqlite`) that ran as a web application. The current product keeps the earlier user interface and business logic, which were first recorded in a characterization test suite, and adds a Windows desktop shell, a safer database layer, batch-level inventory, server-side pricing, payment tracking, live updates between computers, encrypted backups and a Windows installer. The setup wizard can import a database of the earlier application (Section 4.1).

**Architecture.** Each BrainPharmX computer runs one Electron application with three kinds of processes [7] (Figure 1):

- **Renderer.** It displays the React user interface. The renderer is sandboxed, has no Node.js access, and loads only the user interface bundled with the installed application through the private `app://braintech` protocol.
- **Main process.** It controls the application: the ownership check at start-up, configuration, logs, windows and menus, printing, file dialogs, and a proxy that forwards the user interface's `/api` requests to the backend over HTTPS with a pinned certificate.
- **Backend.** It runs in an Electron utility process (only in the standalone and host modes). It is an Express web server that implements the REST API, authentication, pricing, stock control, payments, invoices, reports, live update events and the backup engine. It stores its data in a local SQLite database through the `better-sqlite3` library.

![Figure 1. System architecture of one BrainPharmX computer](figures/fig1_architecture.png){width=6.4in}

**Operating modes.** During setup the user chooses one of three modes (Figure 2):

- **Standalone** – a single computer; the backend listens only on the loopback address `127.0.0.1`.
- **Host** – the main computer of a shop with several counters; the backend also listens on the private network (default TCP port 3747) and holds the only database.
- **Client** – an additional counter with no backend and no database; it uses the host over the network after it has been paired with the host.

![Figure 2. Operating modes and the local network topology](figures/fig2_modes.png){width=6.4in}

**Data location.** On Windows, all pharmacy data is kept in `C:\ProgramData\BrainTechPharmacyAI` (Table 1), outside the installation folder, so that uninstalling or upgrading the program does not remove it.

Table 1. Contents of the data folder

| Path (relative to the data folder) | Content |
|---|---|
| `owner.json` | The Windows account (security identifier, SID) that owns the pharmacy data on this computer |
| `config.json` | Operating mode, host address and pinned certificate fingerprint (client), port; no passwords |
| `data\pharmacy.sqlite` (and `-wal`, `-shm`) | The pharmacy database |
| `data\jwt.enc` | The secret that signs sign-in tokens, encrypted with Windows DPAPI through Electron `safeStorage` |
| `data\backups\` | Verified safety copies made before migrations and restores (for example `pre-restore-<time>.sqlite`) |
| `data\backups\encrypted\` | Encrypted backups (`.btbackup` files) |
| `data\backups\.work\` | Temporary files of a backup in progress and the backup lock (private folder) |
| `certs\cert.pem`, `certs\key.enc` | The computer's own TLS certificate and its encrypted private key |
| `backup-password.enc` | The backup password, encrypted with Windows DPAPI |
| `logs\main.log`, `logs\backend.log` | Application logs |

**System context.** BrainPharmX has no mandatory external systems. It interacts only with the Windows operating system (user account, file system, printers, network), with the pharmacy's other BrainPharmX computers on the local network, and optionally with a USB barcode scanner or a camera used as a barcode reader. The source code contains message queues for e-mail and SMS notifications, but V1 does not send messages to any external service (Section 3.4 and Section 4.12).

## 2.2 Product Functions

The major functions of BrainPharmX V1 are summarized below. The detailed requirements are given in Section 4.

1. **First-run setup and ownership.** On first start, the program records the Windows account that started it as the owner of the pharmacy data. A setup wizard then creates the pharmacy and its first administrator account, or imports a database of the earlier application.
2. **Authentication and access control.** Users sign in with a user name and password. Role-based permissions (Administrator, Staff) control access to screens and functions. Sign-in tokens expire after 7 days, and repeated failed sign-ins lock the account temporarily.
3. **Dashboard indicators.** The application shows the day's, month's and year's sales and gross profit, the total customer credit, and counts of low-stock and expiring items.
4. **Medicine and inventory management.** Medicines (products) are created, edited and archived with categories, suppliers, prices, GST rate, minimum stock, rack location and barcode. Stock is held per batch with batch number and expiry date. Stock can be adjusted with a reason.
5. **Point of sale (POS).** Medicines are found by name, barcode or batch number, added to a cart and sold. The server calculates every price, discount and tax, takes stock from the earliest-expiring batches, assigns the invoice number and records the payment, all in one transaction.
6. **Sales and invoice management.** A sales register lists past invoices. Payments can be added to unpaid invoices. An Administrator can void an invoice, which restores its stock.
7. **Purchases and stock-in.** Purchases from suppliers are recorded; each purchase line creates a new stock batch.
8. **Expiry and stock alerts.** The system blocks the sale of expired batches, lists expired and soon-expiring stock, allows expired stock to be written off per batch, and identifies products at or below their minimum stock (a "Low Stock" filter and a sidebar count).
9. **Customer and credit (Udhar) management.** Customer accounts record credit sales, payments, advances and carried-over balances in a ledger. Payments are previewed before they are saved and can be reversed by an Administrator.
10. **Reports.** Sales and profit reports for a chosen period, top-selling products and an expiry report are available and can be exported to Excel.
11. **Receipts and printing.** A receipt is produced from the saved sale and can be printed on a Windows printer or saved as a text invoice file.
12. **User management and audit.** Administrators create and manage user accounts, roles and permissions. Security-relevant actions are recorded in an audit log.
13. **Backup and restore.** Administrators set a backup password, create encrypted, verified backups, and restore a backup. The restore keeps a safety copy and recovers automatically if it is interrupted.
14. **Multi-computer (LAN) operation.** A host computer serves paired client computers over HTTPS with certificate pinning. Screens on all computers update live when data changes.
15. **Installation.** A Windows NSIS installer and a portable executable are built for x64 Windows.

## 2.3 Use Cases

The V1 system has four actors:

- **Windows user (owner account)** – the Windows account that starts BrainPharmX for the first time on a computer and becomes the owner of that computer's pharmacy data.
- **Administrator** – a BrainPharmX user with the ADMIN role, normally the pharmacy owner or manager.
- **Staff** – a BrainPharmX user with the STAFF role, normally a cashier or counter assistant.
- **Client computer** – another BrainPharmX computer in client mode, which uses the host's data over the local network.

Figure 3 shows the main use cases in UML use case notation [4]. Table 2 describes each use case briefly and names the system feature in Section 4 that specifies it.

![Figure 3. Use case diagram of the V1 system](figures/fig3_usecases.png){width=6.2in}

Table 2. Use case descriptions

| ID | Use case | Primary actor | Description | Feature |
|---|---|---|---|---|
| UC-01 | Register owner account | Windows user | On the first start, the program records the current Windows account as the owner of the data folder. | 4.1 |
| UC-02 | Set up pharmacy and first administrator | Administrator | The setup wizard creates the pharmacy (name) and the first administrator account, or imports an earlier database. | 4.1 |
| UC-03 | Sign in and sign out | Administrator, Staff | A user signs in with user name and password and signs out at the end of work. | 4.2 |
| UC-04 | Sell at the POS | Staff, Administrator | A cashier builds a cart, takes payment and produces a receipt. | 4.5 |
| UC-05 | Manage medicines and stock batches | Staff, Administrator | Medicines are created and edited; batches are viewed, corrected or written off. | 4.4 |
| UC-06 | Track expiry and low stock | Staff, Administrator | The user reviews expired, expiring and low-stock items. | 4.8 |
| UC-07 | Manage customers and Udhar credit | Staff, Administrator | Customer accounts and their credit ledger are maintained. | 4.9 |
| UC-08 | Record customer payments | Staff, Administrator | A payment is previewed and recorded; an Administrator can reverse it. | 4.9 |
| UC-09 | Record purchases (stock-in) | Administrator | Goods received from a supplier are entered and become new batches. | 4.7 |
| UC-10 | View sales and profit reports | Administrator | Sales, profit, top products and expiry reports are viewed and exported. | 4.10 |
| UC-11 | Manage users and permissions | Administrator | User accounts, roles, status and allowed screens are managed. | 4.12 |
| UC-12 | Back up and restore the database | Administrator | Encrypted backups are created and restored on the host computer. | 4.13 |
| UC-13 | Pair a client computer | Administrator, Client computer | A client computer is connected to the host with a pairing code. | 4.14 |

**Main success scenario of UC-04 (Sell at the POS).** (1) The cashier signs in. (2) The cashier searches for a medicine by name, scans its barcode, or enters its batch number. (3) The system adds the medicine to the cart; it limits the quantity to the sellable (unexpired) stock. (4) The system obtains the prices, discounts and GST for the cart from the server. (5) The cashier opens the payment window and enters one or more payments (cash, card, bank transfer, mobile wallet) or assigns the unpaid amount to a customer's credit account. (6) The system saves the sale in one transaction, allocates stock from the earliest-expiring batches, assigns the next invoice number, and records the payments and the customer ledger entry. (7) The system shows the receipt produced from the saved sale, which can be printed or saved.

**Alternative flows of UC-04.** (a) If a discount exceeds the Staff user's discount limit, an Administrator must authorize it (Section 4.5). (b) If the server refuses the sale, for example because stock was sold on another counter in the meantime or a batch has expired, the system explains the reason and keeps the cart. (c) If the connection is lost after the sale was sent, the system shows that the sale is not confirmed and offers to check its status; the sale is never recorded twice (Section 4.6).

## 2.5 Operating Environment

**Hardware.** BrainPharmX V1 runs on x64 personal computers. The minimum memory, processor and disk requirements, including the installed size of the program, have not been measured (TBD-3). For reference, the compressed CI artifact that contains both the installer and the portable executable is 279 MB. A restore reads the backup file into memory, so a computer must have enough free memory for the largest backup to be restored (backup files up to 1 GiB are accepted).

**Operating system.** Microsoft Windows, 64-bit (x64). The application is built with Electron 45.2.3, which supports Windows 10 and later. Automated verification was carried out on GitHub-hosted Windows Server 2022 machines; earlier phases were also tested by the project owner on Windows 11. Testing of the V1 installer on Windows 10 and Windows 11 desktop computers is still outstanding (TBD-4).

**Software components (bundled).** The installed application contains everything it needs; no separate installation of Node.js, a database server or a web browser is required.

Table 3. Main technologies

| Layer | Technology (version from `package.json` / lock file) |
|---|---|
| Programming languages | TypeScript 5.8 (application, backend, tests); JavaScript; HTML and CSS; PowerShell (fixed scripts used for Windows account and folder-permission checks) |
| Desktop framework | Electron 45.2.3 (Chromium renderer, Node.js main and utility processes) |
| User interface | React 19, Vite 6 (build), Tailwind CSS 4, lucide-react icons, motion (animations) |
| Backend | Express 4 on the Node.js runtime bundled with Electron; zod (input validation); jsonwebtoken; bcryptjs; node-forge (certificate generation); node-cron |
| Database | SQLite through better-sqlite3 13.0.3 (Node-API binary), write-ahead logging (WAL) mode, foreign keys enforced |
| Spreadsheet export | xlsx (SheetJS) 0.18 |
| Barcode reading by camera | html5-qrcode 2.3 |
| Packaging | esbuild (bundling), electron-builder 26.0.12 (NSIS installer and portable executable) |
| Testing | Vitest 3, Playwright 1.65 (Electron end-to-end tests), sql.js (legacy fixtures) |

**Network.** No Internet connection is needed. In host and client mode the computers must be on the same private network (addresses 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16 or link-local). The host uses TCP port 3747 for HTTPS and, optionally, UDP port 3748 for host discovery.

**Coexistence.** The application keeps a single running instance per Windows session. It does not require administrator rights for normal use; it refuses to run "as administrator" (Section 4.1).

## 2.6 Design and Implementation Constraints

1. **Windows x64 only.** The release targets 64-bit Windows; no macOS, Linux or 32-bit builds are produced for end users (Linux is used only for development and automated testing).
2. **Single owner account per computer.** The pharmacy data of a computer belongs to one Windows account, recorded on first start. Other Windows accounts on the same computer cannot open it (Section 4.1).
3. **Unelevated operation.** The application must be started normally, not "as administrator". On computers where User Account Control (UAC) is turned off, administrator accounts always run elevated and therefore cannot use the application (Section 6.3).
4. **Local SQLite database.** All data is stored in one SQLite file on the standalone or host computer. Client computers never hold a copy of the database. Concurrent counters are therefore served by one database on the host, which serializes all writes.
5. **No plain-text network traffic.** All communication between the user interface and the backend uses HTTPS, also on the same computer; the backend has no plain HTTP listener.
6. **Server-side business rules.** Prices, discounts, taxes, stock allocation, invoice numbers and payment allocation are calculated only by the backend. The user interface displays them but cannot override them.
7. **Database-level integrity.** Stock and payment rules are enforced by database constraints and triggers in addition to the application code, so that a missed code path fails instead of corrupting data (Appendix B).
8. **Packaging constraints.** The application is packaged without an ASAR archive (`asar: false`) because the backend runs in a utility process and starts the backup worker from a file next to it. No native module rebuild is performed (`npmRebuild: false`), which is possible because better-sqlite3 13 provides Node-API binaries.
9. **Unsigned executables.** The V1 executables are not code-signed; Windows SmartScreen therefore warns on first start (Section 2.8).
10. **Compatibility with the earlier database.** The database format, table names and the stored passwords of the earlier application are kept so that its data can be imported and its users can continue to sign in.
11. **Versioned migrations.** Every database schema change is a numbered migration (currently 0001 to 0013), applied automatically on start-up after a verified copy of the database has been made.

## 2.7 User Documentation

The following user and administrator documentation is delivered with the source repository:

Table 4. Available documentation

| Document | Audience | Content |
|---|---|---|
| `docs/V1_WINDOWS_BUILD.md` | Administrator, developer | Building the Windows installer, first start, data location, backup and uninstall behaviour |
| `docs/BACKUP_RESTORE_GUIDE.md` | Administrator | Setting the backup password, making and restoring backups, recovery after interruptions |
| `docs/LAN_SETUP_GUIDE.md` | Administrator | Setting up a host and client computers, pairing, Windows Firewall, troubleshooting |
| `docs/PAYMENTS.md` | Administrator, developer | Payment rules, credit sales, advances and reversals |
| `docs/KNOWN_LIMITATIONS.md` | All | Accepted limitations of the current build |
| `docs/ARCHITECTURE.md` | Developer | Design of the desktop architecture, security and data layer |

Within the application, the setup wizard guides the user through the first configuration, and the blocking screens of the ownership check explain each state and the action required. A complete end-user manual for the daily screens (POS, inventory, customers, reports) does not exist yet (TBD-5).

## 2.8 Assumptions and Dependencies

**Assumptions**

1. Each pharmacy computer is used with one designated Windows account, and normal work is done without administrator rights.
2. The computer clock and calendar are correct; "today" for expiry decisions is the host computer's local date.
3. The pharmacy network used for host and client operation is a private network that is not shared with untrusted parties.
4. The administrator keeps the backup password and copies of the backup files in a safe place outside the computer.
5. Users are trained in the pharmacy's procedures; the application does not provide clinical decision support (for example, drug interaction checks).

**Dependencies**

1. Windows PowerShell must be available and not blocked by policy: the application uses it to read the identity of the current Windows account and to check folder permissions. If PowerShell cannot run, the application refuses to open the data (state `IDENTITY_UNVERIFIED`).
2. Windows DPAPI (through Electron `safeStorage`) protects the sign-in secret, the certificate key and the backup password. These secrets are tied to the Windows account; another account, or a new Windows installation, cannot decrypt them.
3. Printing depends on the printer drivers installed in Windows.
4. Barcode scanning depends on a scanner that behaves as a keyboard, or on a camera usable by Chromium.

**Items outside V1 (future enhancements)**

The following items are planned but are not implemented in V1: an elevated administrator procedure for changing the owner account and recovering from lost Windows credentials; scheduled and on-close automatic backups with retention; renewal of the host certificate with automatic hand-over to paired clients; Electron security fuses and code signing; encryption of the database file at rest; actual delivery of e-mail and SMS notifications; and an end-user manual.

# 3. External Interface Requirements

External interfaces are the interfaces between BrainPharmX and its users, the computer hardware, other software, and other computers.

## 3.1 User Interfaces

The user interface is a single-window desktop application with a left navigation bar and a main working area. It is built with React and Tailwind CSS and is designed for mouse and keyboard use at a pharmacy counter.

Table 5. Main screens and their availability

| Screen (navigation label) | Purpose | Shown to |
|---|---|---|
| Setup wizard | Mode selection, new pharmacy or legacy import, first administrator | First start only |
| Sign-in | User name and password (sign-in with an e-mail one-time code is disabled in V1, see NFR-024) | All users |
| Billing / POS | Cart, search and barcode entry, payment window, receipt | Administrator, Staff |
| Sales Register | List of invoices, invoice payments, reversals, voiding | Administrator, Staff (voiding and reversal: Administrator) |
| Inventory & Stock | Medicines, batches panel, expiry tracker, stock adjustment, write-off | Administrator, Staff |
| Customers & Udhar | Customer accounts, ledger, payments, carried-over balances | Administrator, Staff |
| Purchases & Stock-In | Purchase entry from suppliers | Administrator |
| Sales & Profit Reports | Sales, profit, top products, expiry report, Excel export | Administrator |
| Email Alert Center | Queued e-mail and SMS notification records | Administrator, Staff |
| User Verification | User accounts, roles, status and permissions | Administrator |
| System Audit Logs | Audit trail of security-relevant actions | Administrator |
| Settings & Backups | Pharmacy details, discount limits, printing, encrypted backups and restore | Administrator |
| Connection & Server Settings | Mode, host status, pairing, connected clients | Any user of the computer (desktop menu "File > Connection & Server Settings", Ctrl+,) |
| Blocked page | Explains why the data was not opened (ownership states) | Shown instead of the application when the ownership check fails |

Table 6. User interface requirements

| ID | Requirement | Priority | Verification |
|---|---|---|---|
| IR-001 | The application shall show only the screens permitted for the signed-in user's role and allowed services in its navigation bar. | High | I (`src/components/Sidebar.tsx`); E2E (staff role tests) |
| IR-002 | The sidebar shall display the number of low-stock items and of expiring items, refreshed when inventory changes. | Medium | I (`src/App.tsx`) |
| IR-003 | The sign-in screen shall display the pharmacy's own name once the pharmacy has been set up. | Low | E2E (`standalone.e2e.ts`) |
| IR-004 | Error messages from the server (for example, a refused sale) shall be shown to the user in plain language, and the user's input (cart) shall be kept. | High | E2E (`standalone.e2e.ts`, `payments.e2e.ts`) |
| IR-005 | Quantity fields in the POS cart and the purchase screen shall select their content on the first click, so that typing replaces the value. | Low | E2E (`refresh-and-quantity.e2e.ts`; one intermittent failure, see Appendix D) |
| IR-006 | The Sales Register and Reports screens shall provide a visible "Refresh" action that shows the time of the last reload. | Low | E2E (`refresh-and-quantity.e2e.ts`) |
| IR-007 | When the ownership check fails, the application shall show a page explaining the state and the required action instead of the pharmacy data. | High | E2E (`ownership.e2e.ts`) |

## 3.2 Hardware Interfaces

| ID | Requirement | Priority | Verification |
|---|---|---|---|
| IR-008 | The application shall print receipts and invoices on any printer installed in Windows through the Chromium print system, with a choice of printer, paper size, orientation and silent printing. | Medium | I (`electron/main.ts`, channel `print:html`); not verified on physical printers |
| IR-009 | The POS search field shall accept input from a USB barcode scanner that acts as a keyboard. | Medium | I; not verified with a physical scanner |
| IR-010 | The POS shall be able to read barcodes with a camera; camera access shall be granted only to the application's own pages. | Low | I (`BillingScreen.tsx` with html5-qrcode; permission handler in `electron/main.ts`); not verified with a physical camera |
| IR-011 | All data shall be stored on the local disk of the standalone or host computer in the data folder of Table 1. | High | E2E (`standalone.e2e.ts`); CI |

## 3.3 Software Interfaces

| ID | Requirement | Priority | Verification |
|---|---|---|---|
| IR-012 | The backend shall store data in a SQLite database [8] through better-sqlite3 in WAL mode with foreign keys enabled, and shall check the database's integrity before applying migrations. | High | T (`db-adapter`, `migrations`, `07-durability`) |
| IR-013 | The application shall use the Windows identity of the current process (security identifier, elevation, ProgramData known folder), obtained through a fixed PowerShell script, to decide whether the data may be opened. | High | T (`ownership-gate.test.ts`); CI (Windows test of the real script) |
| IR-014 | Secrets (sign-in token secret, certificate key, backup password, client token) shall be encrypted with Electron `safeStorage`, which uses Windows DPAPI for the current account. | High | T (`phase1-secrets.test.ts`, `backup-password.test.ts`); E2E (`ownership.e2e.ts`) |
| IR-015 | The user interface shall communicate with the backend only through the REST API under `/api`, forwarded by the main process; the renderer shall have no direct file, database or network access. | High | E2E (`standalone.e2e.ts`, security boundary tests) |
| IR-016 | The renderer shall use only the fixed preload API `window.braintech`, whose IPC channels (`app:info`, `conn:state`, `setup:state`, `setup:discover`, `setup:pair`, `setup:finish`, `server:status`, `print:printers`, `print:html`) accept requests only from `app://braintech` pages and validate their arguments. | High | E2E (security boundary tests); I (`electron/ipc.ts`) |
| IR-017 | Reports, inventory and audit lists shall be exportable to Excel workbook files. | Low | I (`src/lib/excel.ts`) |
| IR-018 | The setup wizard shall import a database of the earlier application (`khushi_pharmacy.sqlite`) by copying it; the original file shall not be changed, and existing users and passwords shall keep working. | Medium | T (`06-legacy-fixtures`); I (`server/db/legacyImport.ts`) |

The backend REST API consists of 103 routes, grouped as follows: setup and health (`/api/setup/*`, `/api/health`), authentication (`/api/auth/*`), users (`/api/users/*`), inventory and batches (`/api/inventory/*`, `/api/batches/*`, `/api/categories`, `/api/suppliers`), sales (`/api/sales/*`), purchases (`/api/purchases/*`), customers and payments (`/api/customers/*`, `/api/payments/*`), reports (`/api/reports/*`), settings (`/api/settings`), backups (`/api/backup/*`), notifications (`/api/email/*`, `/api/sms/*`), audit (`/api/audit-logs`), live events (`/api/events`), LAN pairing and host administration (`/api/pair/*`, `/api/local/*`), and multi-store administration (`/api/superadmin/*`, `/api/customer-portal/me`), which is inherited from the earlier web application and is not part of the V1 scope (Section 4.12).

## 3.4 Communications Interfaces

| ID | Requirement | Priority | Verification |
|---|---|---|---|
| IR-019 | All traffic between the user interface and the backend shall use HTTPS (TLS) with the computer's self-signed RSA-2048 certificate; clients shall trust the host only by its pinned SHA-256 certificate fingerprint, checked on the connection before any request is sent. | High | T (`pinned-client`, `lan-guard-pairing`); E2E (`standalone.e2e.ts`, `lan.e2e.ts`) |
| IR-020 | In standalone mode the backend shall accept connections only from the loopback address; in host mode it shall accept connections only from loopback and private-network addresses, and every non-loopback request shall carry a valid client token issued at pairing. | High | T (`lan-guard-pairing`, `15-lan-host`) |
| IR-021 | A client computer shall be paired with a host using an 8-character pairing code that expires after 10 minutes; both sides shall prove knowledge of the code with HMAC values bound to the observed certificate fingerprint, so that a wrong code or an intercepted connection aborts the pairing. | High | T (`lan-guard-pairing`); E2E (`lan.e2e.ts`) |
| IR-022 | The host shall optionally answer discovery requests on UDP port 3748 from private-network addresses; manual entry of the host address shall always be available. | Low | T (`lan-guard-pairing`, loopback only) |
| IR-023 | The backend shall publish server-sent events (`/api/events`) so that open screens on all computers refresh when the data they show changes. | Medium | T (`16-live-events`, `17-live-client`); E2E (`live-screens.e2e.ts`, `lan.e2e.ts`) |
| IR-024 | The client shall check the host every 5 seconds (`/api/health`, 3-second timeout) and show the connection state (connected, degraded, disconnected, certificate mismatch, version mismatch). | Medium | T (`desktop-connection`, `live-client`) |

E-mail and SMS: the application keeps an e-mail queue and an SMS queue (for example, payment reminders and SMTP test messages), but V1 contains no code that delivers these messages to a mail server or SMS gateway; "processing" the queue only marks the records as sent (Section 4.12 and Appendix C, TBD-6). No other external communication takes place.

# 4. System Features

The functional requirements are organized by system feature. For each feature, the description and priority, the stimulus/response sequences and the functional requirements are given. The requirement tables state the verification method and the main evidence; Appendix D lists the test suites.

## 4.1 First-Run Setup, Ownership and Administrator Registration

### 4.1.1 Description and Priority

Priority: **High**. Before any pharmacy data is read or written, the application checks which Windows account is running it and whether that account owns the data folder. On a fresh installation, the first start records the current account as the owner. The setup wizard then asks for the operating mode, creates the pharmacy and its first administrator, or imports an earlier database.

### 4.1.2 Stimulus/Response Sequences

1. *The user starts BrainPharmX for the first time.* The system reads the Windows identity, finds no owner record, writes `owner.json` naming the current account, opens the data folder and shows the setup wizard (Figure 5).
2. *The user chooses "Single computer" and "Start a new pharmacy" and enters the pharmacy name, owner name, user name and password.* The system creates the pharmacy and the administrator and shows the sign-in screen with the pharmacy's name.
3. *The user chooses "Import from the previous version" and selects a `khushi_pharmacy.sqlite` file.* The system copies and migrates the file; the existing accounts can sign in.
4. *A different Windows account starts BrainPharmX on the same computer.* The system shows "This pharmacy belongs to another Windows account" and does not open the data.
5. *The user starts BrainPharmX "as administrator".* The system shows "Please start BrainPharmX normally" and does not open the data.

### 4.1.3 Functional Requirements

| ID | Requirement | Priority | Verification |
|---|---|---|---|
| FR-001 | The system shall determine the current Windows account's security identifier (SID), whether the process is elevated, and the ProgramData folder before reading or writing any pharmacy data. | High | T; CI (real script on Windows) |
| FR-002 | The system shall refuse to open the data when the process is elevated ("Run as administrator") and show the state `ELEVATED_NOT_ALLOWED`. | High | I (`electron/main.ts`); not verified on Windows by an automated test (TBD-4) |
| FR-003 | When no owner record exists, the system shall record the current account as the owner by writing `owner.json` atomically (temporary file and hard link) so that an interrupted write never leaves a partial record and two simultaneous starts produce exactly one owner. | High | T (`ownership-gate.test.ts`); E2E (`ownership.e2e.ts`, `v1-pilot.e2e.ts`); CI |
| FR-004 | The system shall never replace an existing owner record. A different account shall receive `WRONG_ACCOUNT`; a damaged record shall produce `RECORD_INVALID`; in both cases no file shall be written. | High | T; E2E; CI |
| FR-005 | The system shall refuse to open a data folder that is, or contains, a symbolic link or junction in place of a fixed folder (`PATH_UNSAFE`), or whose location reported by Windows is inconsistent (`PATH_UNTRUSTED`). | High | T (`ownership-gate.test.ts`) |
| FR-006 | A data folder created by an earlier version (data present, no owner record) shall be opened for the account that starts the program, without changing any existing file. | High | E2E (`ownership.e2e.ts`, `v1-pilot.e2e.ts`); CI |
| FR-007 | The setup wizard shall offer the modes "single computer" (standalone), "main computer" (host) and "other computer" (client). | High | E2E (`standalone.e2e.ts`, `lan.e2e.ts`) |
| FR-008 | The setup wizard shall create the first administrator with pharmacy name, owner name, user name and a password of at least 8 characters containing letters and digits or symbols; the password shall be stored only as a bcrypt hash. | High | E2E (`v1-pilot.e2e.ts`); T (`01-auth-security`) |
| FR-009 | The first administrator shall be creatable only once, only from the computer itself (loopback), and only while no active administrator exists; later attempts shall be refused with HTTP 409. | High | E2E (`v1-pilot.e2e.ts`); T |
| FR-010 | The setup wizard shall optionally load a demonstration catalogue of medicines (without any sign-in accounts). | Low | E2E (`standalone.e2e.ts`) |
| FR-011 | No default or demonstration sign-in account (for example `admin`/`admin123`) shall exist in a new pharmacy. | High | E2E (`standalone.e2e.ts`) |

## 4.2 Authentication and Access Control

### 4.2.1 Description and Priority

Priority: **High**. Users sign in with a user name and password. The server issues a signed token (JSON Web Token) valid for 7 days. Every API request is checked against the user's role and status, which are always read from the database. The roles used in V1 are ADMIN (Administrator) and STAFF; the source also contains the roles SUPER_ADMIN and CUSTOMER inherited from the earlier multi-store web application (Section 4.12).

### 4.2.2 Stimulus/Response Sequences

1. *A user enters a correct user name and password.* The system issues a token and opens the POS screen.
2. *A user enters a wrong password five times.* The system locks the account temporarily and records the event in the audit log.
3. *A Staff user opens a function reserved for Administrators.* The function is not shown in the navigation; a direct API request is refused with HTTP 403.

### 4.2.3 Functional Requirements

| ID | Requirement | Priority | Verification |
|---|---|---|---|
| FR-012 | The system shall authenticate users by user name and password compared with the stored bcrypt hash, and issue a signed token valid for 7 days. | High | T (`01-auth-security`, 7-day token test); E2E |
| FR-013 | The system shall lock an account temporarily after five consecutive failed sign-in attempts and record the lock in the audit log. | High | T (`01-auth-security`) |
| FR-014 | The system shall read the user's role and status from the database on every request (never from the token) and refuse requests of users whose status is not approved (pending, rejected or suspended). | High | T (`01-auth-security`, `08-archiving`) |
| FR-015 | The token signing secret shall be generated randomly per installation, stored encrypted (`data\jwt.enc`) and passed to the backend only in memory at start-up; an old plain-text secret file shall be replaced. | High | T (`phase1-secrets.test.ts`); E2E (`ownership.e2e.ts`); CI |
| FR-016 | Administrators shall be able to restrict a Staff user to selected services (POS, inventory, Udhar, purchases, reports, and others). | Medium | I (`allowed_services`); T |
| FR-017 | The system shall support signing out, which ends the session on the computer. | Medium | I; E2E (implicitly in restart tests) |

## 4.3 Dashboard Indicators

### 4.3.1 Description and Priority

Priority: **Medium**. The application computes summary indicators for the current store, which are shown in the navigation bar and in the application header. There is no separate dashboard screen in V1.

### 4.3.2 Stimulus/Response Sequences

1. *A user signs in, or inventory or sales change.* The system reloads the indicators and updates the low-stock and expiring counts in the sidebar.

### 4.3.3 Functional Requirements

| ID | Requirement | Priority | Verification |
|---|---|---|---|
| FR-018 | The system shall compute the sales total, number of sales and gross profit for today, the current month and the current year. | Medium | T (`04-admin-backup-reports`) |
| FR-019 | The system shall compute the total outstanding customer credit (Udhar). | Medium | T |
| FR-020 | The system shall count products whose sellable (unexpired) stock is at or below their minimum stock level (low stock), batches expiring within 90 days, and expired batches with their units. | Medium | I (`server.ts`, `/api/reports/dashboard`); T |

## 4.4 Medicine and Inventory Management

### 4.4.1 Description and Priority

Priority: **High**. Medicines (products) are the items sold. Each product has a name, unit, category, supplier, purchase and sale price, GST rate, minimum stock, rack location, HSN code and optional barcode. Its stock is the sum of the quantities on hand of its batches. Each batch has a batch number, manufacturing and expiry date, prices and quantities.

### 4.4.2 Stimulus/Response Sequences

1. *A user adds a medicine with an opening quantity, batch number and expiry date.* The system creates the product and its first batch.
2. *A user opens the batches panel of a medicine.* The system lists its batches with their quantities and expiry dates.
3. *A user adjusts the stock of a batch with a reason.* The system changes the batch quantity, records the adjustment and keeps the product stock equal to the sum of its batches.
4. *An Administrator deletes a medicine.* The system archives it; its history is kept.

### 4.4.3 Functional Requirements

| ID | Requirement | Priority | Verification |
|---|---|---|---|
| FR-021 | The system shall allow Administrators and Staff to create and edit medicines with the attributes listed in 4.4.1, and Administrators to archive them. | High | T (`03-inventory-purchases-customers`, `08-archiving`) |
| FR-022 | The system shall hold stock per batch and keep each product's stock equal to the sum of its batches' quantities on hand, enforced by database triggers. | High | T (`10-batch-inventory`, `batch-migration`) |
| FR-023 | The database shall reject any change that would make a batch quantity negative or a product's stock differ from its batches. | High | T (`10-batch-inventory`) |
| FR-024 | The system shall record every stock adjustment with batch, quantity, reason code and user. | High | T (`10-batch-inventory`); E2E (`standalone.e2e.ts`, write-off) |
| FR-025 | The system shall show the history of a batch (receipts, sales, adjustments). | Medium | I (`/api/batches/:id/history`); T |
| FR-026 | The system shall manage categories and suppliers (create, edit, archive). | Medium | T (`03-inventory-purchases-customers`) |
| FR-027 | The inventory list shall be exportable to Excel. | Low | I |

## 4.5 Point of Sale (POS)

### 4.5.1 Description and Priority

Priority: **High**. The POS ("Billing / POS") is the main working screen. The cashier builds a cart; the server prices it and records the sale.

### 4.5.2 Stimulus/Response Sequences

1. *The cashier scans a barcode or types a name or batch number.* The system shows matching sellable medicines and adds the selected one to the cart.
2. *The cashier changes a quantity above the available stock.* The system shows "Maximum available stock reached" and limits the quantity.
3. *The cashier requests payment.* The system obtains a server quote; the payment window shows the server's total.
4. *The cashier completes the payment.* The system saves the sale and shows the receipt (Figure 6).

### 4.5.3 Functional Requirements

| ID | Requirement | Priority | Verification |
|---|---|---|---|
| FR-028 | The POS shall find medicines by name, barcode and batch number. | High | E2E (`standalone.e2e.ts`) |
| FR-029 | The POS shall not allow expired stock to be added to the cart, and shall limit the quantity to the sellable stock. | High | E2E (`standalone.e2e.ts`, `refresh-and-quantity.e2e.ts`) |
| FR-030 | The server shall calculate every line price, line discount, GST (calculated after the line discount), bill discount and total; a total displayed by the client that differs from the server's shall be refused (HTTP 409, `PRICE_MISMATCH`). | High | T (`11-server-pricing`, `pricing-discounts`); E2E |
| FR-031 | A Staff user's discount shall not exceed the store's staff discount limit (default 0 %); a higher discount shall require a one-time authorization by an Administrator. | High | T (`pricing-discounts`); E2E (`standalone.e2e.ts`) |
| FR-032 | The server shall record a sale in one database transaction, allocating stock from the batches with the earliest expiry date first (FEFO), with undated batches used last. | High | T (`fefo-expiry`, `10-batch-inventory`); E2E |
| FR-033 | The server shall never sell more than the stock on hand; when two counters sell the last unit at the same time, exactly one sale shall succeed. | High | T; E2E (`lan.e2e.ts`) |
| FR-034 | Each sale shall carry a transaction identifier, so that a retried request (for example after a lost answer) is recorded only once. | High | T (`02-sales`); E2E (`standalone.e2e.ts`, `lan.e2e.ts`) |
| FR-035 | The POS shall support split payments with the methods cash, card, bank transfer and mobile wallet, calculate change from cash only, and allow the unpaid amount to be charged to a customer's credit account; a walk-in customer shall pay in full. | High | E2E (`payments.e2e.ts`); T (`12-payments`) |
| FR-036 | The POS shall save the open cart as a draft and offer to resume it when the POS screen is opened again (verified after a reload of the window). Resuming after a full application restart has not been tested. | Medium | E2E (`draft-cart.e2e.ts`, window reload); T (`draft-cart`) |

## 4.6 Sales and Invoice Management

### 4.6.1 Description and Priority

Priority: **High**. Every saved sale is an invoice with a unique number. The "Sales Register" lists the invoices with their payment status.

### 4.6.2 Stimulus/Response Sequences

1. *A user opens the Sales Register.* The system lists the invoices with dates, totals, paid amounts and balances.
2. *A user records a payment against an unpaid invoice.* The system records the payment and updates the balance.
3. *An Administrator voids an invoice.* The system restores the invoice's stock to its batches, reverses its payments and removes the invoice; it refuses if later payments depend on it.

### 4.6.3 Functional Requirements

| ID | Requirement | Priority | Verification |
|---|---|---|---|
| FR-037 | The system shall assign invoice numbers from a per-store sequence (starting at INV-1001) that never decreases and is never reused, also after a restore. | High | T (`14-invoice-numbers`, `invoice-sequence-migration`) |
| FR-038 | The system shall list past invoices with their items, payments and balance, and show a single invoice in detail. | High | T (`02-sales`); E2E (`payments.e2e.ts`) |
| FR-039 | The system shall allow payments to be recorded against an invoice's outstanding balance. | High | E2E (`payments.e2e.ts`) |
| FR-040 | An Administrator shall be able to void an invoice; voiding shall restore the stock to the original batches and reverse the invoice's payments, and shall be refused when later payments depend on it. | Medium | T (`02-sales`, `13-payment-integrity`) |
| FR-041 | When the connection to the host is lost after a sale was sent, the client shall show that the sale is not confirmed, keep the cart and allow the user to check whether the sale was saved. | High | E2E (`lan.e2e.ts`) |

## 4.7 Purchases and Stock-In

### 4.7.1 Description and Priority

Priority: **High**. Purchases record goods received from suppliers and add stock.

### 4.7.2 Stimulus/Response Sequences

1. *An Administrator enters a purchase with supplier, invoice number and lines (medicine, quantity, prices, batch number, expiry date).* The system saves the purchase; each line becomes a new batch, and existing batches are unchanged.

### 4.7.3 Functional Requirements

| ID | Requirement | Priority | Verification |
|---|---|---|---|
| FR-042 | The system shall record purchases with supplier, supplier invoice number, date and lines. | High | T (`03-inventory-purchases-customers`); E2E (`standalone.e2e.ts`) |
| FR-043 | Each purchase line shall create a new batch with its own batch number, expiry date, purchase price and sale price, linked to the purchase line. | High | T (`10-batch-inventory`); E2E |
| FR-044 | The purchase screen shall keep the rows being entered when the medicine list is refreshed by a live update. | Medium | E2E (`live-screens.e2e.ts`) |
| FR-045 | The purchase screen shall refuse empty, zero and negative quantities. | Medium | E2E (`refresh-and-quantity.e2e.ts`) |

## 4.8 Batch Expiry Tracking and Stock Alerts

### 4.8.1 Description and Priority

Priority: **High**. Expiry dates are central to pharmacy safety. A batch is sellable up to and including its expiry date and blocked from the next day. A month-only expiry date (for example `10/2027`) means the last day of that month. Ambiguous dates (for example `05/10/2027`) are not guessed and are reported.

### 4.8.2 Stimulus/Response Sequences

1. *A user opens the expiry tracker.* The system lists expired batches and batches expiring soon.
2. *A user writes off an expired batch.* The system sets the batch quantity to zero with the reason "write-off" and records the adjustment.

### 4.8.3 Functional Requirements

| ID | Requirement | Priority | Verification |
|---|---|---|---|
| FR-046 | The system shall interpret expiry dates only in unambiguous formats (`YYYY-MM-DD`, `YYYY/MM/DD`, `YYYY-MM`, `MM/YYYY`), using the last day of the month for month-only dates, and shall keep unrecognized input for review. | High | T (`fefo-expiry`) |
| FR-047 | The system shall block the sale of a batch from the day after its expiry date, using the host computer's local date. | High | T (`fefo-expiry`); E2E (`standalone.e2e.ts`) |
| FR-048 | The system shall provide an expiry report and an expiry tracker listing expired and soon-expiring batches. | High | E2E (`standalone.e2e.ts`); I (`/api/inventory/expiry-report`) |
| FR-049 | The system shall allow expired stock to be written off from the specific batch. | High | E2E (`standalone.e2e.ts`) |
| FR-050 | The system shall identify products whose sellable stock is at or below their minimum stock (low stock): the inventory screen shall provide a "Low Stock" filter, and the sidebar shall show the number of low-stock products. A separate out-of-stock indicator is not provided. | Medium | I (`InventoryScreen.tsx`, `/api/reports/dashboard`) |

## 4.9 Customer Management and Credit (Udhar) Records

### 4.9.1 Description and Priority

Priority: **High**. Customers buy on credit ("Udhar") and pay later. Every credit sale, payment and adjustment is recorded in the customer's ledger.

### 4.9.2 Stimulus/Response Sequences

1. *A user creates a customer with name and phone number.* The system creates the account; a duplicate phone number is refused.
2. *A user records a payment from a customer.* The system shows a preview of how the payment will be applied to the open invoices, then records it; any amount above the debt is kept as an advance.
3. *An Administrator reverses a payment with a reason.* The system records a reversal; the original payment is kept.

### 4.9.3 Functional Requirements

| ID | Requirement | Priority | Verification |
|---|---|---|---|
| FR-051 | The system shall manage customer accounts with name, phone, address and opening balance, refuse duplicate phone numbers within a store, and archive (not delete) customers. | High | T (`03-inventory-purchases-customers`, `08-archiving`) |
| FR-052 | The system shall keep a ledger per customer with every credit sale, payment and adjustment and the balance after each entry. | High | T (`12-payments`, `13-payment-integrity`) |
| FR-053 | Before a customer payment is saved, the system shall show a preview of its allocation (first the opening balance, then confirmed carried-over balances, then the oldest open invoices); an amount above the debt shall be kept as an advance and applied automatically to the customer's next credit sale. | High | E2E (`payments.e2e.ts`); T (`payment-service`) |
| FR-054 | Payments and allocations shall be append-only: they cannot be edited or deleted; a correction is made by a reversal with a reason, permitted only for Administrators. | High | T (`13-payment-integrity`); E2E (`payments.e2e.ts`) |
| FR-055 | A payment request retried after a lost answer shall be recorded once; two simultaneous payments for the same debt shall not over-settle it. | High | E2E (`payments.e2e.ts`, `lan.e2e.ts`) |
| FR-056 | An Administrator shall be able to review balances that cannot be explained by recorded transactions (from before payment tracking) and confirm them with a reason, without changing the stored balance. | Medium | E2E (`payments.e2e.ts`); T (`payment-migration`) |
| FR-057 | The system shall provide a payment reconciliation view comparing stored balances with recorded transactions. | Low | I (`/api/payments/reconciliation`); T |

## 4.10 Sales and Profit Reports

### 4.10.1 Description and Priority

Priority: **Medium**. Reports help the owner monitor the business.

### 4.10.2 Stimulus/Response Sequences

1. *An Administrator opens "Sales & Profit Reports" and selects a date range.* The system shows sales, gross profit and top-selling products for the period; a sale made on another counter updates the open report.

### 4.10.3 Functional Requirements

| ID | Requirement | Priority | Verification |
|---|---|---|---|
| FR-058 | The system shall report sales totals and gross profit (sale price minus the batch cost of the items sold) for a selected date range. | Medium | T (`04-admin-backup-reports`); E2E (`live-screens.e2e.ts`) |
| FR-059 | The system shall report the top-selling products. | Low | T |
| FR-060 | Open report screens shall update when a sale is recorded elsewhere, keeping the chosen dates. | Low | E2E (`live-screens.e2e.ts`) |
| FR-061 | Reports shall be exportable to Excel. | Low | I |

## 4.11 Receipt and Invoice Printing

### 4.11.1 Description and Priority

Priority: **Medium**. After a sale, a receipt is produced from the saved sale (not from the cart), so that it always shows the recorded prices, batches and payments.

### 4.11.2 Stimulus/Response Sequences

1. *A sale is saved and "Print on Save" is on.* The system prints the receipt on the configured printer.
2. *A sale is saved.* The system can save the invoice as a text file in the user's downloads location.

### 4.11.3 Functional Requirements

| ID | Requirement | Priority | Verification |
|---|---|---|---|
| FR-062 | The system shall produce the receipt from the saved sale, including batch numbers of the items and each payment. | High | E2E (`standalone.e2e.ts`, `payments.e2e.ts`) |
| FR-063 | The system shall save an invoice text file of the sale. | Medium | E2E (`standalone.e2e.ts`) |
| FR-064 | The system shall print through the Windows printing system, one print job at a time, and report an answer even when a printer driver never responds. | Medium | I (`electron/main.ts`); not verified on a physical printer |
| FR-065 | The user shall be able to switch automatic printing on and off ("Print on Save"). | Low | E2E (`helpers.ts`, `printOff`) |

## 4.12 User Management, Audit and Administrative Functions

### 4.12.1 Description and Priority

Priority: **Medium**. Administrators manage the people who use the system and review what was done.

### 4.12.2 Stimulus/Response Sequences

1. *An Administrator creates a Staff user.* The system creates the account; the user can sign in.
2. *An Administrator suspends a user.* The user can no longer sign in, and open sessions are refused.
3. *An Administrator opens the audit log.* The system lists recorded actions with user, time, IP address and description.

### 4.12.3 Functional Requirements

| ID | Requirement | Priority | Verification |
|---|---|---|---|
| FR-066 | Administrators shall be able to create users, change their role and status (approved, pending, rejected, suspended), reset their password, set their allowed services and archive them. | Medium | T (`01-auth-security`, `08-archiving`); E2E (staff tests) |
| FR-067 | The system shall record security-relevant and data-changing actions (sign-in, failed and blocked sign-in, sales, voids, payments, reversals, backups, restores, settings changes) in an audit log with user, time, IP address and user agent. | High | T (`01-auth-security`, `21-encrypted-backup-restore`) |
| FR-068 | Administrators shall be able to view and export the audit log. An Administrator can also clear the audit log; the clearing itself is recorded as a new entry. | Low | I (`/api/audit-logs/clear`) |
| FR-069 | Administrators shall be able to maintain the pharmacy's details (name, address, phone), the staff and administrator discount limits, and printing settings. | Medium | T (`11-server-pricing`); E2E |
| FR-070 | The system shall store e-mail and SMS notification records (for example payment reminders) in queues that can be listed, edited and deleted. V1 does not deliver these messages (TBD-6). | Low | I (`/api/email/*`, `/api/sms/*`) |

**Functions inherited from the earlier web application.** The source code also contains a multi-store "Super Admin" console (`/api/superadmin/*`) and a customer self-service portal (role CUSTOMER). These two functions are present in the code but are **not part of the V1 scope** and have not been verified for the desktop release. The earlier application's e-mail one-time-code sign-in (`/api/auth/send-login-otp`, `/api/auth/login-otp`) and its public self-registration of users and stores (`/api/auth/send-otp`, `/api/auth/register`, `/api/auth/register-store`) are **disabled in V1**: these five endpoints answer HTTP 410 (Gone) without creating, reading or changing any data, and the sign-in screen offers only user name and password (NFR-024). User accounts are created by an Administrator (FR-066) or, for the first administrator, by the setup wizard (FR-008, FR-009). E-mail delivery and one-time-code sign-in are a possible future enhancement, not a V1 feature (TBD-10).

## 4.13 Backup and Restore

### 4.13.1 Description and Priority

Priority: **High**. Backups protect the pharmacy's data against hardware failure, mistakes and loss of the computer (Figure 7). Backups and restores are available only to Administrators, and only on the standalone or host computer itself.

### 4.13.2 Stimulus/Response Sequences

1. *An Administrator sets a backup password and confirms that it cannot be recovered.* The system stores it encrypted with Windows DPAPI.
2. *An Administrator selects "Back up now".* The system creates an encrypted backup in a background worker, reads it back and verifies it, publishes it and records it in the backup history.
3. *An Administrator restores a listed backup or a chosen `.btbackup` file and enters its password.* The system decrypts and checks the backup, keeps a verified safety copy of the current database, replaces the database in one step and refreshes all screens.
4. *The computer loses power during a restore.* At the next start the system completes or undoes the interrupted restore automatically.

### 4.13.3 Functional Requirements

| ID | Requirement | Priority | Verification |
|---|---|---|---|
| FR-071 | An Administrator shall be able to set and change the backup password; it shall be stored only encrypted with Windows DPAPI, never in plain text, and never returned by the API. | High | T (`backup-password`, `password-write-queue`) |
| FR-072 | The system shall create backups of a consistent snapshot of the database, encrypted with a key derived from the backup password by scrypt and the AES-256-GCM cipher (`.btbackup` format), in a worker thread so that the application stays responsive. | High | T (`backup-format`, `backup-kdf`, `backup-engine`, `backup-worker`); E2E (`backup-worker.e2e.ts`) |
| FR-073 | A backup shall be read back and verified before it is published; a failed or cancelled backup shall leave no new backup file and no temporary files. | High | T (`backup-pipeline`, `backup-engine`); E2E (`backup-worker.e2e.ts`) |
| FR-074 | The system shall keep a permanent backup history (status, size, checksum, application and schema version, verification time) that cannot be deleted. | Medium | T (`backup-history`, `20-backup-history`) |
| FR-075 | An Administrator shall be able to restore a backup listed in the history or a `.btbackup` file chosen from disk (for example a USB drive), with its password. | High | T (`21-encrypted-backup-restore`, `btbackup-restore`); E2E (`v1-pilot.e2e.ts`); M (Windows, earlier format) |
| FR-076 | Before replacing the database, the system shall keep a verified safety copy of the current database, and it shall replace the database in one step so that the data is either the old or the restored database, never a mixture. | High | T (`restore-swap`, `restore-crash`, `restore-failure-paths`) |
| FR-077 | After an interruption (crash or power loss) during a restore, the system shall recover automatically at the next start. | High | T (`19-restore-recovery`, `restore-recovery`, `restore-marker`) |
| FR-078 | Backups and restores shall be refused for paired client computers and for non-Administrators. | High | T (`21-encrypted-backup-restore`) |
| FR-079 | A restored database shall continue the invoice numbering after the numbers already issued. | High | T (`14-invoice-numbers`); M |
| FR-080 | The system shall report the outcome of each restore request by its identifier, so that a lost answer can be checked. | Medium | T (`restore-outcomes`) |
| FR-081 | The system shall keep supporting the export and import of the earlier backup format (`.kmhbackup`) for compatibility. | Low | T (`04-admin-backup-reports`); M |

## 4.14 Multi-Computer (LAN) Operation

### 4.14.1 Description and Priority

Priority: **Medium**. A pharmacy with several counters runs one host and several clients (Figure 2). The LAN function is implemented and verified by automated tests that run a host and a client on the same machine; it has **not** been verified on two physical computers (TBD-7).

### 4.14.2 Stimulus/Response Sequences

1. *An Administrator opens the host's server settings.* The system shows the host's addresses, port, certificate fingerprint and a pairing code.
2. *A user on the client chooses "other computer", enters the host address (or picks a discovered host) and the pairing code.* The systems verify each other and pair; the client pins the host's certificate.
3. *A user signs in on the client.* The client uses the host's accounts and data; sales on either computer are seen on the other at once.
4. *An Administrator revokes a client.* The host refuses the client's requests from then on.

### 4.14.3 Functional Requirements

| ID | Requirement | Priority | Verification |
|---|---|---|---|
| FR-082 | The host shall display its pairing details and generate a new pairing code on request. | Medium | E2E (`lan.e2e.ts`) |
| FR-083 | A client shall pair with a host as specified in IR-021, receive a per-client token whose hash only is stored on the host, and pin the host certificate. | High | T; E2E (`lan.e2e.ts`) |
| FR-084 | Clients shall use the host's accounts, stock and prices; a price changed on the host shall be charged on the client. | High | E2E (`lan.e2e.ts`) |
| FR-085 | An Administrator shall be able to list and revoke paired clients. | Medium | T (`15-lan-host`) |
| FR-086 | A client shall refuse to operate with a host whose certificate no longer matches the pinned fingerprint, or whose API protocol version differs, and shall show the reason. | High | T (`desktop-connection`, `pinned-client`) |

## 4.15 Database Persistence and Application Restart

### 4.15.1 Description and Priority

Priority: **High**. All data must survive closing the application, restarting the computer and upgrading the program.

### 4.15.2 Stimulus/Response Sequences

1. *The user closes and reopens the application.* The system opens the pharmacy directly (no setup) and all data is present.
2. *A new version with a schema change is started.* The system makes a verified copy of the database, applies the new migrations and records them.

### 4.15.3 Functional Requirements

| ID | Requirement | Priority | Verification |
|---|---|---|---|
| FR-087 | All committed data shall remain available after the application is closed and reopened. | High | E2E (`standalone.e2e.ts`, `v1-pilot.e2e.ts`); CI |
| FR-088 | On close, the backend shall stop accepting requests, close the live event streams, cancel running backup work and wait for its clean-up, and then close the database (which checkpoints the write-ahead log); it shall exit forcibly if this takes longer than 30 seconds. | High | T (`07-durability`, `09-desktop-backend`) |
| FR-089 | On start-up, the system shall check an existing database read-only with SQLite's integrity check; a database that cannot be read or fails the check shall not be opened or modified (start-up stops with an explanation). Pending migrations shall run only after a verified copy of the database has been made, and a failed migration shall leave the database unchanged. | High | T (`migrations`, `07-durability`) |
| FR-090 | The backend shall be restarted automatically after a crash, with increasing delays (1 s to 30 s); after five crashes within two minutes the application shall stop restarting it and show the reason and the location of the logs. | High | T (`09-desktop-backend`) |
| FR-091 | Only one instance of the application shall run per Windows session. | Medium | I (`electron/main.ts`) |

## 4.16 Windows Installation and Packaging

### 4.16.1 Description and Priority

Priority: **High**. The product is delivered as a Windows installer and as a portable executable, both built with electron-builder [9].

### 4.16.2 Stimulus/Response Sequences

1. *An administrator runs `BrainPharmX-1.0.0-x64-setup.exe`.* The installer installs BrainPharmX for all users of the computer (with elevation), creates Start-menu and desktop shortcuts, and allows the installation folder to be changed.
2. *The program is uninstalled.* The installation folder is removed; the data folder in ProgramData is kept.
3. *The program is reinstalled.* The new installation opens the existing data.

### 4.16.3 Functional Requirements

| ID | Requirement | Priority | Verification |
|---|---|---|---|
| FR-092 | The build shall produce an NSIS installer `BrainPharmX-<version>-x64-setup.exe` (per-machine, not one-click, installation folder selectable, desktop and Start-menu shortcuts) and a portable executable `BrainPharmX-<version>-x64-portable.exe`, with the application identifier `com.braintech.pharmacyai`. | High | CI (run 52066669537) |
| FR-093 | The production build shall exclude all test-only switches; the build shall fail if a bundle still reads a test-only environment variable. | High | CI; I (`scripts/build-electron.mjs`) |
| FR-094 | Uninstalling shall not delete the pharmacy data folder. | High | I (`electron-builder.yml`, `deleteAppDataOnUninstall: false`); packaged test on an earlier build (Appendix D, Stage 2) |
| FR-095 | A reinstalled program shall open the existing data. | High | Packaged test on an earlier build (Appendix D, Stage 2); not yet repeated with the V1 build (TBD-4) |
| FR-096 | The production application shall refuse remote debugging and inspection switches unless an administrator has enabled diagnostics in the Windows registry (`HKLM\SOFTWARE\BrainPharmX\Diagnostics`). | Medium | I (`electron/main.ts`); verified on Linux with the production build |

# 6. Other Nonfunctional Requirements

## 6.1 Performance Requirements

| ID | Requirement | Priority | Verification |
|---|---|---|---|
| NFR-001 | The application shall remain responsive while a backup is created; the backup shall run in a separate worker thread. | High | T; E2E (`backup-worker.e2e.ts`) |
| NFR-002 | Changes made on one computer shall appear on the other computers' open screens without a manual reload (server-sent events). | Medium | E2E (`live-screens.e2e.ts`, `lan.e2e.ts`) |
| NFR-003 | A client computer shall detect a lost host within one heartbeat interval (5 s, with a 3 s timeout). | Medium | T (`desktop-connection`) |
| NFR-004 | Hidden screens shall not reload on live updates; they shall reload once when shown again. | Low | E2E (`live-screens.e2e.ts`) |
| NFR-005 | Quantitative response-time targets (for example, maximum time to save a sale or to open a report with a given database size) have not been defined or measured. | — | TBD-8 |

## 6.2 Safety Requirements

In a pharmacy, "safety" concerns the integrity of stock and sales data and the prevention of selling unsuitable medicines, as well as the protection of the pharmacy's records against loss.

| ID | Requirement | Priority | Verification |
|---|---|---|---|
| NFR-006 | Expired batches shall never be sold (FR-047). | High | T; E2E |
| NFR-007 | Stock shall never become negative and shall always equal the sum of the batch quantities, enforced by the database (FR-022, FR-023). | High | T |
| NFR-008 | Payment records shall be append-only and protected by database triggers against update and deletion (FR-054). | High | T |
| NFR-009 | No operation of the application shall delete pharmacy data automatically: uninstalling keeps the data folder; restores keep a safety copy; migrations keep a pre-migration copy; the ownership check never replaces or deletes files; an unreadable certificate key is reported instead of being regenerated. | High | T; E2E; I |
| NFR-010 | The real pharmacy database shall never be used for development or testing; all automated tests use temporary, synthetic data folders. | High | I (test helpers start the backend in a new temporary folder, `docs/TESTING_REPORT.md`); project rule recorded in `docs/RELEASE_READINESS.md` |
| NFR-011 | The administrator shall be warned that the backup password cannot be recovered and that backups made with an earlier password still need that password. | Medium | T (`backup-password`) |

## 6.3 Security Requirements

| ID | Requirement | Priority | Verification |
|---|---|---|---|
| NFR-012 | The renderer shall run with context isolation, sandboxing, no Node.js integration and web security enabled, under a strict Content Security Policy; navigation and new windows to other sites shall be blocked. | High | E2E (`standalone.e2e.ts`, security boundary tests) |
| NFR-013 | Passwords shall be stored only as bcrypt hashes. | High | T; I |
| NFR-014 | All network communication shall be encrypted (TLS) and authenticated by certificate pinning and per-client tokens (IR-019 to IR-021). | High | T; E2E |
| NFR-015 | Secrets shall be stored only encrypted with Windows DPAPI (IR-014). | High | T; CI |
| NFR-016 | The pharmacy data of a computer shall be opened only for its registered Windows owner account, and never for an elevated process (FR-001 to FR-006). | High | T; E2E; CI |
| NFR-017 | API access shall be restricted by role; Administrator-only operations (users, settings, purchases screen, reports screen, voids, reversals, backups, restores) shall be refused for Staff users at the server. | High | T (`01-auth-security`); E2E (staff tests) |
| NFR-018 | Sign-in attempts shall be rate-limited (lock after five failures); pairing attempts shall be rate-limited per address. | High | T |
| NFR-019 | The backend shall reject requests from public network addresses (LAN guard). | High | T |
| NFR-020 | Security-relevant events shall be recorded in the audit log (FR-067). | Medium | T |
| NFR-021 | Developer tools shall be disabled in production builds. | Medium | I |
| NFR-022 | Backups shall be encrypted with authenticated encryption (AES-256-GCM) and a memory-hard key derivation (scrypt), so that a backup file alone reveals no pharmacy data. | High | T |
| NFR-023 | The database file itself is not encrypted at rest in V1; its protection relies on the Windows account and the folder permissions. | — | Known limitation (Appendix C, TBD-9) |
| NFR-024 | Sign-in with an e-mail one-time code and public self-registration shall be disabled. The endpoints `/api/auth/send-login-otp`, `/api/auth/login-otp`, `/api/auth/send-otp`, `/api/auth/register` and `/api/auth/register-store` shall answer HTTP 410 (Gone); they shall not return a one-time code, issue a sign-in token, or create or change users, stores or one-time-code records, and they shall give the same answer whether or not an account exists. The sign-in screen shall offer only user name and password. (Before V1, these endpoints returned the code in the API response although no e-mail was sent, so a person who knew a user's e-mail address could sign in without the password; V1 removes this.) | High | T (`01-auth-security`, disabled-endpoint tests); E2E (`v1-pilot.e2e.ts`, sign-in screen); I (`server.ts`, `src/components/LoginModal.tsx`) |

## 6.4 Software Quality Attributes

The quality attributes below are named after the product quality characteristics of ISO/IEC 25010 [3].

| ID | Attribute | Requirement | Priority | Verification |
|---|---|---|---|---|
| NFR-025 | Reliability | Retried requests (sales, payments, restores) shall be idempotent; a lost answer shall never cause a duplicate record (FR-034, FR-055, FR-080). | High | T; E2E |
| NFR-026 | Reliability | The system shall recover automatically from backend crashes and interrupted restores (FR-077, FR-090). | High | T |
| NFR-027 | Maintainability | All schema changes shall be versioned migrations with recorded checksums (`schema_migrations`). | Medium | T (`migrations`) |
| NFR-028 | Maintainability | The source shall type-check without errors (`npm run lint`, TypeScript `tsc --noEmit`). | Medium | CI |
| NFR-029 | Testability | Test-only switches shall exist only in test builds (`build:desktop:test`) and be compiled out of the production build. | High | CI; I |
| NFR-030 | Correctness | The behaviour of the earlier application was recorded in characterization tests before any change, and is preserved except for documented, approved corrections. | Medium | T (`tests/characterization`, 22 suites) |
| NFR-031 | Portability | The backend and its tests run under plain Node.js on Windows and Linux; the production release targets Windows x64 only. | Low | T (Linux and Windows CI) |
| NFR-032 | Usability | The application shall be operable with mouse and keyboard, support barcode input in the POS search field, and keep user input when an operation is refused. | Medium | E2E |
| NFR-033 | Availability | The system shall operate without an Internet connection. | High | I; E2E (no external service used) |

## 6.5 Business Rules

| ID | Rule |
|---|---|
| BR-01 | Prices, discounts, GST and totals are determined by the host computer (server), never by the counter that displays them. |
| BR-02 | GST is calculated per line after the line discount; the bill discount does not reduce GST. |
| BR-03 | A Staff cashier may give a discount up to the store's staff discount limit (default 0 %); a higher discount needs an Administrator's authorization, up to the administrator limit. |
| BR-04 | Stock is sold first-expiry, first-out; a batch is sellable up to and including its expiry date; undated batches are used after all dated batches. |
| BR-05 | A walk-in customer (no customer account) must pay the full amount; only a customer account can receive credit (Udhar). |
| BR-06 | Change is given only from cash payments. |
| BR-07 | Customer payments settle the opening balance first, then confirmed carried-over balances, then the oldest open invoices; an excess is kept as an advance and applied to the next credit sale. |
| BR-08 | Payments are never edited or deleted; only an Administrator can reverse a payment, with a reason. |
| BR-09 | Invoice numbers are issued in sequence and are never reused. |
| BR-10 | Only an Administrator can void an invoice, create users, change settings, and make or restore backups; backups and restores are performed only on the host computer. |
| BR-11 | The pharmacy data on a computer belongs to one Windows account (the first to start the program); the program is used without administrator rights. |

# 7. Other Requirements

**Database requirements.** The database is a single SQLite file with 29 tables (including the migration record table), 22 triggers and 46 indexes after all 13 migrations. Its structure is described in Appendix B. The following rules apply:

| ID | Requirement | Priority | Verification |
|---|---|---|---|
| OR-001 | Foreign keys shall be enforced (`PRAGMA foreign_keys = ON`). | High | T (`fk-audit`) |
| OR-002 | Records that other records refer to (users, products, customers, suppliers, categories, sales, purchases, stores) shall be archived instead of deleted. | High | T (`08-archiving`) |
| OR-003 | Each applied migration shall be recorded with its version, name, application version and checksum. | Medium | T (`migrations`) |
| OR-004 | Data of different stores in the same database shall be separated by a store (tenant) identifier; V1 operates one store (store 1). | Medium | I |

**Localization.** The user interface is in English. Amounts are shown in rupees with two decimals. Customer-facing terms used in Pakistan ("Udhar", GST, mobile wallet) are part of the interface.

**Legal and regulatory.** No legal or regulatory certification (for example, for medical device software or tax authority integration) is claimed for V1. Applicable pharmacy and data-protection regulations for the pilot site have not been assessed (TBD-11).

**Reuse.** The pricing formula (`shared/pricing.ts`) is shared by the server and the user interface, so that the displayed and the charged amounts are computed by the same code.

# Appendix A: Glossary

| Term | Meaning |
|---|---|
| ADMIN, Administrator | A BrainPharmX user role with full access to the store's functions |
| API | Application Programming Interface; here the REST interface of the backend under `/api` |
| Batch | A quantity of one medicine received together, with one batch number and expiry date |
| bcrypt | A password hashing function used to store passwords |
| `.btbackup` | The encrypted BrainPharmX backup file format (scrypt and AES-256-GCM) |
| CI | Continuous integration; here the `windows-ci` workflow on GitHub Actions |
| Client | A BrainPharmX computer without its own database, which uses a host |
| CSP | Content Security Policy, a browser mechanism that restricts which content a page may load |
| DPAPI | Windows Data Protection API, which encrypts data for the current Windows account |
| E2E | End-to-end test: an automated test that drives the real application through its user interface |
| Electron | A framework for desktop applications built with web technologies (Chromium and Node.js) |
| FEFO | First-expiry, first-out: stock is taken from the batch that expires first |
| GST | General Sales Tax applied to sale lines |
| Host | The main BrainPharmX computer, which holds the database and serves clients |
| HTTPS / TLS | Encrypted HTTP / Transport Layer Security |
| IPC | Inter-process communication between the renderer and the Electron main process |
| JWT | JSON Web Token, the signed token issued at sign-in |
| LAN | Local area network |
| NSIS | Nullsoft Scriptable Install System, the installer technology used by electron-builder |
| OTP | One-time password (code) |
| POS | Point of sale; the counter sales screen |
| SID | Security identifier of a Windows account |
| SQLite | An embedded relational database engine stored in a single file |
| SRS | Software Requirements Specification |
| SSE | Server-sent events, a one-way stream of update notifications from server to client |
| STAFF | A BrainPharmX user role for counter staff |
| Udhar | Credit given to a customer, to be paid later |
| UAC | User Account Control, the Windows elevation mechanism |
| WAL | Write-ahead logging, a SQLite journal mode |

# Appendix B: Analysis Models

## B.1 Entity-Relationship Model

Figure 4 (on the following landscape page) shows the core tables of the database and their main foreign-key relationships. The model was derived from a database created by running all migrations (0001 to 0013) of the current source code.

<!-- landscape-start -->

![Figure 4. Entity-relationship diagram of the core database tables](figures/fig4_er.png){width=7.6in}

<!-- landscape-end -->

Table 7. Database tables (29 tables after migration 0013)

| Table | Purpose | Foreign keys (column → table) |
|---|---|---|
| `tenants` | Store (pharmacy) records; V1 uses store 1 | — |
| `users` | User accounts, roles, status, allowed services | — |
| `categories` | Medicine categories | — |
| `suppliers` | Suppliers | — |
| `products` | Medicines with prices, GST rate, minimum stock, stock total | category_id → categories; supplier_id → suppliers |
| `product_batches` | Stock batches with expiry date and quantities | product_id → products; supplier_id → suppliers; purchase_item_id → purchase_items |
| `purchase_headers` | Purchases from suppliers | supplier_id → suppliers |
| `purchase_items` | Purchase lines | purchase_id → purchase_headers; product_id → products; batch_id → product_batches |
| `stock_adjustments` | Stock corrections and write-offs | product_id → products; batch_id → product_batches; user_id → users |
| `sales_headers` | Invoices with totals, GST, paid amount and balance | customer_id → customers; created_by_user_id → users |
| `sale_items` | Invoice lines with price, cost, discount and GST | sale_id → sales_headers; product_id → products |
| `sale_item_batches` | Allocation of each invoice line to batches (FEFO) | sale_item_id → sale_items; batch_id → product_batches |
| `invoice_sequences` | Next invoice number per store | — |
| `customers` | Customer accounts with opening and current balance | — |
| `customer_ledger` | Customer ledger entries (debit, credit, balance after) | customer_id → customers; payment_id → payments |
| `payments` | Payments received and reversals (append-only) | customer_id → customers; sale_id → sales_headers; received_by_user_id → users; reverses_payment_id → payments |
| `payment_allocations` | Allocation of payments to invoices and balances (append-only) | payment_id → payments; customer_id → customers; sale_id → sales_headers; carried_over_id → customer_carried_over_balances; releases_allocation_id → payment_allocations; created_by_user_id → users |
| `customer_carried_over_balances` | Confirmed balances from before payment tracking | customer_id → customers; confirmed_by_user_id → users; migration_issue_id → payment_migration_issues |
| `payment_migration_issues` | Balances that could not be explained during migration 0008 | — |
| `inventory_migration_issues` | Issues found when converting stock to batches (migration 0007) | — |
| `idempotency_keys` | Stored results of requests with a transaction identifier | — |
| `paired_clients` | Paired client computers (token hash, last seen, revoked) | — |
| `backup_history` | Permanent record of backups | — |
| `settings` | Key-value settings per store | — |
| `audit_logs` | Audit trail | — |
| `email_queue` | Queued e-mail notifications | customer_id → customers |
| `sms_queue` | Queued SMS notifications | customer_id → customers |
| `otp_verifications` | One-time codes of the earlier application's registration and OTP sign-in. Not read or written in V1 (the endpoints are disabled); the table and any existing rows are kept unchanged | — |
| `schema_migrations` | Applied migrations with checksums | — |

**Integrity rules enforced in the database (triggers).** Batch changes keep the product stock equal to the sum of its batches and refuse negative quantities (`trg_batches_*`, `trg_products_stock_guard_*`); payments and allocations cannot be updated or deleted and reversals are checked (`trg_payments_*`, `trg_alloc_*`); invoice balances stay consistent with their allocations (`trg_sales_balance_*`, `trg_sales_snapshot_guard`); carried-over balances cannot be changed (`trg_cob_*`); the invoice sequence cannot decrease or be deleted (`trg_invoice_seq_*`); and backup history rows cannot be deleted and change only in permitted ways (`trg_backup_history_*`).

## B.2 Activity Models

The activity diagrams use UML activity notation [4].

Figure 5 shows the start-up sequence with the ownership check and the first-run setup (Section 4.1).

![Figure 5. Activity diagram: first launch, owner registration and setup](figures/fig5_firstrun.png){width=5.6in}

Figure 6 shows a point-of-sale transaction (Sections 4.5 and 4.6).

![Figure 6. Activity diagram: a point-of-sale transaction](figures/fig6_pos.png){width=5.6in}

Figure 7 shows the encrypted backup and the restore (Section 4.13).

![Figure 7. Activity diagram: encrypted backup and restore](figures/fig7_backup.png){width=6.4in}

## B.3 Ownership States

Table 8. States of the start-up ownership check

| State | Meaning | Data opened |
|---|---|---|
| `OK` | The current account is the registered owner (or was just registered on first start) | Yes |
| `NOT_REGISTERED` | No owner and no data, and recording this account failed (for example, the folder could not be written) | No |
| `MIGRATION_REQUIRED` | Data from an earlier version exists, and recording this account failed | No |
| `WRONG_ACCOUNT` | Another Windows account is the owner | No |
| `RECORD_INVALID` | The owner record or the operation journal is damaged | No |
| `ADMIN_OPERATION_INCOMPLETE` | An administrator operation recorded in the journal did not finish | No |
| `PATH_UNSAFE` | The data folder or a fixed sub-folder is a link, junction or not a folder | No |
| `PATH_UNTRUSTED` | The ProgramData location could not be established reliably | No |
| `IDENTITY_UNVERIFIED` | The current Windows account could not be read | No |
| `ELEVATED_NOT_ALLOWED` | The program was started "as administrator" | No |
| `CERT_KEY_UNREADABLE` | (After the check) the certificate key cannot be decrypted by this account | No |

# Appendix C: To Be Determined List

| ID | Open item | Section |
|---|---|---|
| TBD-1 | Names and student details of the authors of this document. | Cover page |
| TBD-2 | Institution, department and course for which the document is submitted. | Cover page |
| TBD-3 | Minimum and recommended hardware (processor, memory, disk) and the installed size of the program have not been measured. | 2.5 |
| TBD-4 | The V1 installer (`BrainPharmX-1.0.0-x64-setup.exe`) has not yet been installed and tested on Windows 10 or Windows 11 desktop computers: first start as a standard account, refusal of an elevated start, uninstall and reinstall with the data kept. | 2.5, 4.1, 4.16 |
| TBD-5 | An end-user manual for the daily screens does not exist. | 2.7 |
| TBD-6 | E-mail and SMS notifications are only queued; no delivery to a mail server or SMS gateway is implemented. | 3.4, 4.12 |
| TBD-7 | Host and client operation has not been verified on two physical computers on a real network (including Windows Firewall configuration and discovery). | 4.14 |
| TBD-8 | Quantitative performance targets and measurements (response times, database size limits). | 6.1 |
| TBD-9 | Encryption of the database file at rest (planned for a later version). | 6.3 |
| TBD-10 | Whether a later version should offer sign-in with an e-mail one-time code or self-registration. In V1 these functions are disabled (NFR-024) and are not an enabled feature. Offering them again would require actual e-mail delivery (TBD-6), one-time codes that are never returned in API responses, and limits on attempts; this is a future consideration, not a V1 commitment. | 4.12, 6.3 |
| TBD-11 | Assessment of the pharmacy and data-protection regulations applicable at the pilot site. | 7 |
| TBD-12 | Verification of printing on physical receipt printers, of USB barcode scanners and of camera barcode reading. | 3.2, 4.11 |
| TBD-13 | Code signing of the executables and Electron security fuses (planned for a later version). | 2.6, 2.8 |
| TBD-14 | Scheduled and on-close automatic backups and backup retention (the daily scheduled task only checkpoints the database log; it does not create a backup). | 2.8, 4.13 |
| TBD-15 | The intermittent failure of the POS stock-limit end-to-end test (Appendix D) has not been diagnosed. | 3.1, Appendix D |

# Appendix D: Verification and Test Evidence

This appendix summarizes the automated and manual verification on which the "Verification" columns of this document are based, including the Windows CI run of the V1 release [11]. Only results that were actually executed and recorded are reported.

## D.1 Testing Approach

The project follows a test-first, behaviour-preserving approach. Before the original application was changed, its behaviour was recorded in a characterization test suite. Every later change was made against these tests and new tests. Four levels of tests exist:

Table 9. Test levels

| Level | Location | Tool | Content |
|---|---|---|---|
| Characterization (integration) | `tests/characterization` (22 suites) | Vitest | Start-up, authentication and security, sales, inventory, purchases, customers, administration and reports, offline queue, legacy fixtures, durability, archiving, desktop backend, batch inventory, server pricing, payments, payment integrity, invoice numbers, LAN host, live events and client, backup runtime, restore recovery, backup history, encrypted backup and restore. Each suite starts the real backend with a temporary database. |
| Unit | `tests/unit` (50 files) | Vitest | Database adapter and migrations, FEFO and expiry rules, pricing and discounts, payment service, LAN guard, pairing and pinned client, live events, backup format, key derivation, engine, pipeline, history, restore swap, crash and recovery, ownership check and secrets. |
| End-to-end (desktop) | `tests/e2e` (9 files, 73 tests) | Vitest with Playwright `_electron` | The real desktop application (test build) is started from an empty data folder and driven through its user interface: first run, security boundaries, POS sales, batches and expiry, server pricing, payments, draft carts, live screens, LAN host and client on one machine, backup worker, ownership, and the V1 pilot flow. |
| Packaged executable (Stage 2) | `tests/e2e-packaged`, workflow `windows-exe-verify-stage2` | Playwright, PowerShell | The built installer and portable executable are installed, started, uninstalled and reinstalled on a disposable Windows Server 2022 machine. |

## D.2 Recorded Results

Table 10. Automated results for the V1 release

| Date | Environment | Command / run | Result |
|---|---|---|---|
| 27 Dec 2026 | Windows Server 2022 (GitHub Actions), commit 97b8f76 merged with main | `windows-ci` run 52066669537, job `test-and-package`: `npm ci`, `npm run lint`, `npx vitest run`, `npm run build:desktop`, electron-builder 26.0.12 `--win --x64` | **Success.** Type check passed; 72 test files, **1146 passed, 21 skipped, 0 failed**; production build passed; NSIS installer `BrainPharmX-1.0.0-x64-setup.exe` and portable `BrainPharmX-1.0.0-x64-portable.exe` built and uploaded as artifact `brainpharmx-windows-x64` (279 MB) with SHA-256 checksums |
| 27 Dec 2026 | Windows Server 2022 (GitHub Actions), same commit | Same run, job `e2e`: `npm run test:e2e` | **Success.** 9 files, **73 of 73 passed** |
| 27 Dec 2026 | Linux container (development) | `npx vitest run` | 72 files, **1156 passed, 11 skipped, 0 failed** |
| 27 Dec 2026 | Linux container (development) | `npm run test:e2e` (under a virtual display) | **72 of 73 passed.** One intermittent failure in `refresh-and-quantity.e2e.ts` (POS stock-limit alert not shown in time); the same test also failed intermittently on the unmodified main branch (2 of 4 runs), so it is not caused by the V1 change (TBD-15) |
| 27 Dec 2026 | Linux container (development) | `npm run build:desktop` and two starts of the production application from an empty profile | Production build passed; first start recorded the owner and opened setup; second start opened the pharmacy directly |

The numbers of skipped tests differ between Linux (11) and Windows (21) because some tests apply only to one platform (for example, tests of POSIX file permissions on Linux, and of Windows folder-permission scripts on Windows).

## D.3 Packaged Executable Verification (Stage 2)

The Stage 2 workflow verifies a built installer on a disposable Windows Server 2022 machine. Its most recent run (run 7, identifier 52060326378, 27 December 2026) verified the installer built from commit 32535ba, which **precedes** the V1 ownership changes. In that run, the jobs `verify-artifact`, `installer`, `portable`, `packaged-smoke`, `permissions-pre-backup` and `permissions-post-backup` succeeded:

- the installer installed, started and uninstalled the application;
- after uninstalling, the data folder showed **0 differences** compared with before;
- the checks for reinstalling and starting the reinstalled application passed;
- the uninstaller left the empty installation folder behind, which was recorded as a finding, not a failure.

The run's overall result was "failure" only because of a defect in the workflow's own report (an expected-results list), not because of a product check. The V1 installer has not yet been verified by this workflow, because the packaged tests must first be adapted to the V1 ownership behaviour (TBD-4).

## D.4 Manual Testing

The project owner performed a manual restore test on a Windows test computer with disposable data (recorded 6 December 2026, `docs/TESTING_REPORT.md`):

- an encrypted backup was exported;
- two marker records were added after the export;
- the backup was restored;
- after the restore, the health check reported the database as healthy;
- the original records were present and the two marker records were absent;
- a safety copy was created, and exactly one restore audit event was recorded.

The owner also ran the automated suites on Windows 11 during earlier development phases. No manual verification of physical printers, barcode scanners, cameras or two-computer LAN operation has been recorded (TBD-7, TBD-12).

## D.5 Known Limitations of the Verification

- The end-to-end tests drive the unpackaged test build; they do not exercise the installer.
- LAN tests run a host and a client on the same machine; they do not test a physical network, the Windows Firewall or UDP discovery between computers.
- Printing is verified only up to the generation of the receipt and the invoice file; the Windows print dialog and physical printers are not tested.
- Windows behaviour was verified on Windows Server 2022 (CI); Windows 10 and Windows 11 desktop editions were not tested with the V1 build.
