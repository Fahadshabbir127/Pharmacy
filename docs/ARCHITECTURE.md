# Architecture: BrainPharmX (desktop, offline-first, LAN host/client)

Status: approved design (Phase 1). **Implemented through Phase 4**; see §17 for what was built and where it differs from the design. The current system is described in `PROJECT_AUDIT.md`.

| | |
|---|---|
| Product | BrainPharmX (formerly BrainTech Pharmacy AI) |
| App ID | `com.braintech.pharmacy` |
| Installer | `BrainPharmX-<version>-x64-setup.exe` |
| Portable | `BrainPharmX-<version>-x64-portable.exe` |
| Platform | Windows 10/11 x64 (the minimum is set by the Electron version; confirmed in CI) |
| Stack kept | React 19 + Vite UI, Express backend (no rewrite), SQLite file format |
| Changed | sql.js → better-sqlite3; Electron shell added |

## 1. Process model

```
┌──────────────────────── Electron main process ─────────────────────────┐
│ single-instance lock · window mgmt · config.json · logs · supervisor    │
│                                                                         │
│  app://braintech/*  ── protocol.handle ──┬─ static: bundled dist/ UI    │
│                                          └─ /api/* ─► net.fetch HTTPS ──┼──► backend (local or host)
│                                             (pinned cert fingerprint,   │     
│                                              Authorization forwarded)   │
│  ipcMain (allow-listed channels, sender = app://braintech, zod-checked) │
└──────────────┬──────────────────────────────────────────────────────────┘
               │ utilityProcess.fork (standalone / host only)
               ▼
┌──────────── Backend (Express, Electron's bundled Node) ─────────────────┐
│ HTTPS listener (per-install cert) · LAN guard · auth · routes · SSE bus │
│ DB adapter (better-sqlite3, WAL) · migrations · backup engine · cron    │
└──────────────┬──────────────────────────────────────────────────────────┘
               ▼
   %PROGRAMDATA%\BrainTechPharmacyAI\data\pharmacy.sqlite (+ -wal, -shm)
```

- **No Node.js is needed on customer PCs.** The backend bundle `dist-electron/server.cjs` runs inside Electron's own Node via `utilityProcess`.
- **Supervision.** The backend is restarted with exponential backoff (1 s → 30 s) if it exits. After 5 failures in 2 minutes the app shows an error screen with log location and recovery steps; it never silently starts an empty DB.
- **Graceful shutdown.** On quit, main tells the backend to stop. The backend refuses new writes, finishes in-flight transactions, checkpoints WAL and closes the DB, with a 10 s timeout before kill. If a sale is being submitted, the window asks for confirmation before closing.

## 2. Modes

| Mode | Backend | Listens on | DB | UI talks to |
|---|---|---|---|---|
| **Standalone** | local | `127.0.0.1:<free port>` HTTPS | local | local backend |
| **Host** | local | private LAN interfaces + loopback, port default **3747** HTTPS | local (authoritative) | local backend |
| **Client** | **none** | n/a | **none** | host backend over pinned HTTPS |

The mode, host address, pinned fingerprint and port are stored in `%PROGRAMDATA%\BrainTechPharmacyAI\config.json`. Secrets are not stored there.

## 3. Trusted UI and request path

- The renderer **only** loads the UI that ships with the installed app: `app://braintech/index.html`, a privileged and secure custom scheme. It never loads pages served by a host, so a compromised or spoofed host cannot run code that has access to the preload API.
- `src/lib/api.ts` keeps relative `'/api'` URLs, which resolve to `app://braintech/api/...`. Main forwards these to the active backend with `net.fetch`, verifying the backend's certificate against the **pinned SHA-256 fingerprint** via a dedicated session's `setCertificateVerifyProc`.
- **Same origin:** no CORS in the renderer, no TLS logic in the renderer.
- **Downloads** (Excel, `.kmhbackup`, SQL dump) are handled by `session.on('will-download')` with a native save dialog.

## 4. Electron security baseline

| Control | Setting |
|---|---|
| `contextIsolation` | `true` |
| `sandbox` | `true` |
| `nodeIntegration` / `nodeIntegrationInWorker` | `false` |
| `webSecurity` | `true` |
| CSP | `default-src 'self' app:; img-src 'self' data: blob:; media-src mediastream: blob:; connect-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-ancestors 'none'` |
| Navigation | `will-navigate` / `will-redirect`: only `app://braintech/*` |
| New windows | `setWindowOpenHandler`: only `about:blank` (existing print popups), opened with no preload, sandboxed; everything else denied |
| External links | allow-list `https://wa.me/*`, `https://api.whatsapp.com/*`, `sms:`; confirmation dialog, then `shell.openExternal` |
| Permissions | `setPermissionRequestHandler`: `media` (camera) only for `app://braintech`; everything else denied |
| IPC | each `ipcMain.handle` checks that `event.senderFrame.url` starts with `app://braintech/` and validates arguments with zod; unknown channels are rejected |
| Filesystem | renderer never supplies paths; main opens dialogs and keeps the chosen paths internally (backup folder, restore file, legacy DB import, logo image) |
| Devtools | disabled in production builds |
| Updates | manual installer upgrade (same appId keeps data); auto-update is out of scope for v1 and documented |

**Preload API** (`window.braintech`), complete list:
- `getAppInfo()`, `getConnectionState()`, `onConnectionState(cb)`
- `setup.*`: choose mode, discover hosts, pair with host, test connection
- `server.status()` (host only): IPs, port, client count, DB status, last backup, fingerprint, pairing code
- `backup.*`: run now, choose external folder, choose restore file, restore, list history
- `printers.list()`, `print.html({html, printer, paper, silent})`
- `files.importLegacyDatabase()`, `files.chooseLogo()`

## 5. Transport security (HTTPS everywhere)

- On first start in standalone or host mode, the backend generates a per-installation **ECDSA P-256** key and a self-signed certificate.
  - SANs: computer name, `localhost`, `127.0.0.1`, all current private IPv4 addresses.
  - Validity: 5 years.
  - Stored in `certs\`; the key is encrypted at rest with Electron `safeStorage` (DPAPI), and the file ACL is restricted.
- There is **no plaintext HTTP listener**. JWTs, passwords and pharmacy data never cross the network unencrypted.
- **Clients verify by pinned fingerprint, not by hostname.** DHCP IP changes therefore do not break trust, and SAN mismatches do not matter.

### Pairing (client trusts host)

1. The host's Server screen shows an 8-character pairing code (rotates every 10 minutes or on demand) and a short certificate fingerprint.
2. The client enters the host IP and port (or picks one found by discovery) and the code.
3. The client opens TLS **without** trust, reads the presented certificate fingerprint `F`, and sends `clientNonce`.
4. The host answers `HMAC(code, "host" ‖ clientNonce ‖ serverNonce ‖ F_host)`. The client recomputes with its observed `F`. A mismatch means a wrong code or a man in the middle, and pairing is aborted.
5. The client proves its own knowledge of the code with `HMAC(code, "client" ‖ serverNonce ‖ clientNonce)`. The host registers the client (name, first seen) and audits the event.
6. The client pins `F`. Any later certificate mismatch shows a blocking "Host certificate changed, re-pair required" screen; it never silently trusts the new certificate.

### Certificate renewal

An admin on the host chooses **Renew certificate**:
- the new certificate is generated;
- the old one stays accepted for a 14-day grace period on clients that are already paired (the server sends a signed hand-over: the old key signs the new fingerprint);
- clients re-pin automatically through that signed hand-over, or re-pair manually.

Each renewal is audited and documented in `LAN_SETUP_GUIDE.md` and `SECURITY_GUIDE.md`.

## 6. LAN guard, discovery, version check

- **LAN guard middleware** rejects any request whose remote address is not loopback, RFC1918 (10/8, 172.16/12, 192.168/16) or link-local, and in standalone mode anything that is not loopback. Login rate limiting is kept. Connected clients are listed on the host and can be revoked; revoking deletes the pairing and invalidates that client's sessions.
- **Firewall:** in host mode the installer adds a Windows Firewall inbound rule for TCP 3747 and UDP 3748, `profile=private`, `remoteip=localsubnet`, with user consent.
- **Discovery:** UDP broadcast on port **3748** (a request carries a magic string and a nonce; the reply carries name, IPs, port and the short fingerprint). It is a convenience only; **manual IP entry is always available**. Discovery results are untrusted until paired.
- **Version check:** `GET /api/health` returns `{appVersion, apiProtocol, mode, db:{ok}, time}`. A client refuses to operate when `apiProtocol` differs ("Update this computer to version X") and warns on a minor version difference.

## 7. Connection state and disconnected behaviour

`ConnectionManager` in main sends a heartbeat to `/api/health` every 5 s, with a 3 s timeout. States: `CONNECTED`, `DEGRADED` (one miss), `DISCONNECTED`, `CERT_MISMATCH`, `VERSION_MISMATCH`.

- The renderer shows a status chip; when the state is DISCONNECTED it shows a blocking overlay ("Host unreachable, reconnecting… [Retry] [Connection settings]").
- **A client never records sales locally.** There is no local DB in client mode.
- **Sale submission is idempotent.**
  1. The UI creates `client_txn_id` (UUID v4) at checkout and keeps it with the cart, persisted in the draft.
  2. On timeout or network error, the UI shows **SALE NOT CONFIRMED** with two actions: *Retry*, which re-posts with the same `client_txn_id` (the server returns the original result if it already committed), and *Check status*, which calls `GET /api/sales/by-txn/:id`.
  3. A receipt is printed only after the server returns the committed sale.
- Reconnection uses backoff of 1 s, 2 s, 5 s, then every 10 s. After a reconnect the UI re-fetches all data (see §9).

## 8. Database layer

### Adapter (`server/db/adapter.ts`)

```ts
interface Db {
  all<T>(sql: string, params?: Param[]): T[];
  get<T>(sql: string, params?: Param[]): T | undefined;
  run(sql: string, params?: Param[]): { changes: number; lastInsertRowid: number };
  exec(sql: string): void;                       // DDL / multi-statement only
  transaction<T>(fn: () => T): T;                // BEGIN IMMEDIATE … COMMIT / ROLLBACK
  backupTo(path: string): Promise<void>;         // online backup API
  integrityCheck(): string[];                    // [] when ok
  close(): void;
}
type Param = string | number | bigint | Buffer | null;
```

- **Parameter normalisation:** `undefined → null`, `boolean → 0/1`. `Date` becomes an ISO string. Objects and arrays throw, which surfaces call-site bugs that sql.js used to hide. Covered by unit tests.
- **Pragmas:** `journal_mode=WAL`, `synchronous=FULL`, `busy_timeout=5000`, `foreign_keys` (see FK plan), `temp_store=MEMORY`.
- **Prepared statements** are cached by SQL text.
- **Call sites** (~290, inventoried in `PROJECT_AUDIT.md` Appendix A) are migrated **by hand, route group by route group**. Multi-statement writes go into `transaction()`. Re-reads such as `SELECT id … WHERE invoice_number=?` are replaced with `lastInsertRowid`. Characterisation tests are written before migration and must pass after it. sql.js and `saveDatabase()` are removed only when no call sites remain.

### Migrations (`server/db/migrations/NNN_name.ts`)

- The `schema_migrations(version, name, applied_at, app_version, checksum)` table records each applied migration.
- **0001_baseline:** the existing schema, including all historic `ADD COLUMN` variants, applied idempotently. The legacy `users` CHECK-constraint rebuild is preserved.
- Later migrations add: indexes, `client_txn_id` columns, invoice sequences, batches, payments, shifts, returns, soft-void columns, backup history, terminals/pairings.

**Runner sequence:**
1. Open DB.
2. `integrity_check`. If it fails, **stop**.
3. Verified pre-migration backup. If it fails, **stop**.
4. Record row counts for every table.
5. Apply each pending migration in its own transaction.
6. Re-check integrity and the row-count invariants (no table loses rows unless the migration declares it).
7. On any failure: roll back, keep the backup, show a report screen. The app never runs on a half-migrated DB.

**Legacy import (copy only):** the wizard can import an old `khushi_pharmacy.sqlite`. Main opens a file dialog; the backend **copies** the file into the data dir under a new name, checks the copy and migrates the copy. **The original file is never written, moved or renamed.**

### Foreign-key plan

1. `scripts/fk-audit.mjs <db-copy>` runs `PRAGMA foreign_key_check` plus orphan queries for undeclared relationships (`tenant_id`, `customer_ledger.sale_id`, `users.customer_id`).
2. Findings are written to a report. **No rows are deleted.**
3. Fixes need owner approval and are non-destructive, for example:
   - create one placeholder parent per tenant ("[Deleted customer #N]");
   - or set a nullable FK to NULL while keeping the old value in `legacy_<col>`.
4. `PRAGMA foreign_keys=ON` is enabled only when the audit is clean on the migrated copy. Rebuilds that add FK clauses or actions use the SQLite 12-step table-rebuild procedure in one transaction, after a backup.
5. Deletes that would orphan rows (customer, product, tenant) are changed to *archive/deactivate* where history exists. The delete action stays in the UI, with a clear message.

### Data location

```
%PROGRAMDATA%\BrainTechPharmacyAI\
  config.json          mode, host, pinned fingerprint (no secrets)
  data\pharmacy.sqlite (+ -wal/-shm)
  data\jwt.secret      random 64 bytes, DPAPI-protected, ACL restricted
  certs\               server cert + encrypted key (host/standalone)
  backups\             verified encrypted backups (+ optional external copy)
  logs\                rotating app/backend logs (7 × 5 MB)
```

The installer grants `Users:Modify` on this folder. If it is not writable, the app falls back to `%LOCALAPPDATA%\BrainTechPharmacyAI\` and shows a warning. Data is never stored in Program Files. The uninstaller never deletes this folder; data removal is a separate documented procedure that asks for typed confirmation.

## 9. Real-time updates (SSE)

- `GET /api/events` is a `text/event-stream`, **authenticated by the normal `Authorization: Bearer` header**. The renderer reads it with `fetch()` and a `ReadableStream` (not `EventSource`), and main forwards the header over pinned TLS. **No token appears in a URL.**
- On connect and every 60 s the server re-validates the JWT and the user/tenant status. The stream is closed on expiry, disable, suspension, logout or pairing revocation.
- **Payload:** only `{seq, topic, tenantId}` with topic ∈ `inventory | sales | customers | purchases | settings | users | backups`. No business data travels in events; clients re-fetch through authorised endpoints, so authorisation is never bypassed.
- Events are emitted **after commit** only, scoped per tenant, and `seq` is monotonic per server start (with a `bootId`). A client that sees a gap, a new `bootId` or a reconnect performs a full refresh. Duplicate events are harmless because they only trigger a re-fetch.
- **Front end:** `src/lib/liveEvents.ts` (the stream client `LiveEventClient`) and `src/lib/useLiveRefresh.ts` (the screens' hook `useLiveRefresh(topics, refresh, { active })`), wired into App alerts, Billing (products, customers), Inventory, Customers, Sales, Purchases and Reports (see "As built in Phase 8b/8c"). A heartbeat comment every 20 s keeps NAT/Wi-Fi idle timeouts from dropping the stream.

## 10. Inventory model (batch level)

```
products (catalogue; stock = cached SUM of active batches)
  └─ product_batches (batch_number, expiry_date, purchase_price, sale_price, mrp,
                      qty_on_hand, supplier_id, purchase_item_id, status, tenant_id)
sale_items ── sale_item_batches (sale_item_id, batch_id, qty, unit_cost)
purchase_items.batch_id
stock_adjustments.batch_id + reason_code (DAMAGED, EXPIRED, LOST, THEFT, COUNT_CORRECTION, ADD) + note
supplier_returns / supplier_return_items (batch_id, qty, credit)
sales_returns / sales_return_items (sale_item_id, batch_id, qty, restock flag, refund)
```

- **FEFO:** for each sale line the server takes active, non-expired batches with `qty_on_hand > 0`, ordered by `expiry_date ASC, id ASC`, and allocates quantity across them. Expired batches are never sold. The cashier can pin a specific batch.
- **Insufficient stock:** HTTP 409 with the available quantity. The whole sale rolls back.
- **Invariant**, checked in the same transaction and by a periodic health check: `products.stock = SUM(qty_on_hand of non-quarantined batches)`.
- **Migration:** one batch per existing product with `stock > 0`, using its current batch, expiry and prices.

### As built in Phase 6 (differences from the design above)

| Item | Built |
|---|---|
| Tables | `product_batches` (batch_number, mfg_date, expiry_date `YYYY-MM-DD` or NULL, **expiry_raw** = original text, purchase_price, sale_price, qty_received, qty_on_hand `CHECK >= 0`, supplier_id, purchase_item_id, source MIGRATION/OPENING/PURCHASE/ADJUSTMENT/VOID_RESTORE, tenant_id, created_by, archive columns), `sale_item_batches` (quantity `CHECK > 0`, unit_cost), `inventory_migration_issues`; new columns `purchase_items.batch_id/mfg_date/sale_price`, `stock_adjustments.batch_id/reason_code`. No `mrp`, `status`/quarantine, supplier or customer returns yet (later phases). |
| Stock total | `products.stock` is kept by triggers on `product_batches` (insert/update/delete). Guard triggers abort any direct write of `products.stock` (`STOCK_GUARD`), so a forgotten code path fails loudly instead of desynchronising stock. |
| FEFO | `server/inventory/fefo.ts`: non-expired batches with stock, expiry ascending, **undated batches last** (D5), then id. Lines for the same product share one pool. The whole plan is computed and validated before the first write. No cashier batch pinning yet. |
| Expiry rule | `server/inventory/expiry.ts`: sellable up to and including the expiry date (D3); `YYYY-MM` / `MM/YYYY` = last day of that month; ambiguous day/month text is not guessed (kept in `expiry_raw`, reported). "Today" = the host computer's local date. |
| Refusals | 409 `INSUFFICIENT_STOCK` / `EXPIRED_STOCK` with `product_id`, `product_name`, `requested`, `available`, `expired`. 400 for invalid quantity, unknown or archived product. Nothing is written for a refusal. |
| Sale records | `sale_item_batches` rows; `sale_items.batch_number` = the batch numbers used, `expiry_date` = earliest; `cost_price` = weighted batch cost (D6); the price charged is still the POS price (D2, C9 in Phase 7). |
| Void | Still the old hard delete (soft-void is Phase 7); units return to the exact batches; pre-batch sales go into a VOID_RESTORE batch built from the line's batch/expiry text. |
| Invariant check | `inventoryInvariantIssues()` at backend startup (stock = sum of batches, no negative batch, sale line quantity = its allocations). Problems are logged and shown in `/api/local/host-status` → `inventory`; nothing is auto-repaired. No periodic re-check yet. |
| Endpoints | `GET /api/inventory/:id/batches`, `PUT /api/batches/:id` (ADMIN; number, dates, sale price; reason required; audited; never quantity), `GET /api/batches/:id/history`, `GET /api/inventory/expiry-report?days=`. `GET /api/inventory` adds `sellable_stock`, `expired_stock`, `batch_count`, `next_batch_id`, `next_expiry`, `has_undated_stock`; its `batch_number`/`expiry_date` describe the next FEFO batch. |
| Protocol | `API_PROTOCOL` = 2 (D7): a host and a client on different versions get the existing "different versions" screen. |

## 11. POS model

| Concern | Design |
|---|---|
| Idempotency | `client_txn_id TEXT UNIQUE` on sales, sales returns, purchases, customer payments, adjustments, supplier returns; replay returns the stored result |
| Totals | Server recomputes from DB batch prices, discounts and tax config; a mismatch above 0.01 is rejected with the server's figures |
| Payments | `payment_methods` (configurable, active flag, type CASH/CARD/BANK/WALLET/CREDIT) and `sale_payments` (split); header `payment_method` kept as derived CASH/PARTIAL/UDHAR summary for compatibility |
| Tax | Settings: tax label, inclusive/exclusive; rate per product (`gst_rate`) |
| Shifts | `cash_shifts` (terminal, user, opened_at, opening_float, closed_at, counted_cash, expected_cash, variance, notes). Sales and returns are linked to a shift. Setting `require_open_shift`. Daily reconciliation report. |
| Numbering | **Built in Phase 7 Batch 2e (fix R4):** `invoice_sequences(tenant_id, next_value, updated_at)` (migration 0011), advanced inside the sale transaction by `takeInvoiceNumber()` (`server/sales/invoiceNumbers.ts`, an `UPDATE … RETURNING` under the write lock), so a rolled-back sale also rolls back its number. Triggers refuse lowering or deleting a sequence. The format is still `INV-<store>-<n>`; existing invoices keep their numbers; the sequence starts above the highest number found anywhere in the database. A backup restore keeps the higher of the restored and the already-issued sequence. Branch codes, document types and configurable formats are still planned. |
| Templates | Settings: header/footer text, logo, paper 58 mm / 80 mm / A4, field visibility; one shared renderer used for preview, `window.print` fallback and native `webContents.print` |
| Voids | Soft-void (`status`, `voided_at`, `voided_by`, `void_reason`) that restores stock to the original batches and reverses the ledger; reports exclude voided sales |
| Audit | Every financial, stock, security, backup and config action is written to `audit_logs` in the same transaction as the change |

### As built in Phase 8c (live refresh completed; desktop connection)
- **Customers** refreshes on `customers` and `sales`. It keeps the search, the selected customer (by id; a slower answer never overwrites a newer choice) and every open window or form (add, edit, payment, message). It reloads the list, the selected customer's ledger and its account tabs in place, with no loading state.
- **Reports** refreshes on `sales`, `purchases`, `inventory` and `customers`, with the chosen dates and grouping. Both screens get an `active` prop, so a hidden, mounted screen reloads once when shown again.
- **Desktop proxy** (`electron/proxyPolicy.ts`): `GET /api/events` gets its own idle timeout of 45 s. That is more than twice the server's 20 s keep-alive, so one late keep-alive is tolerated and a silent host still ends the stream (the window's client then reconnects). Every other proxied request keeps 30 s.
- **Desktop reconnect** (`electron/reconnect.ts`): when the connection becomes DISCONNECTED while monitoring is on, extra connection checks run after 1 s, 2 s, 5 s, then every 10 s until one succeeds. They stop when the connection is back, monitoring stops or the target changes, and there is never more than one retry timer.
  - **The heartbeat is unchanged:** every 5 s with a 3 s timeout. A check already running is shared, so the heartbeat and a retry never overlap.

### As built in Phase 8b (front-end live updates)
- `src/lib/liveEvents.ts`: `LiveEventClient` reads `GET /api/events` with `fetch` + `ReadableStream`, with the token in the `Authorization` header only. It has its own SSE parser (LF, CRLF or CR line ends, multi-line data, comments, any chunking).
  - **Reconnect:** backoff of 1 s, 2 s, 4 s, 8 s, 16 s, then 30 s. A stream that worked restarts the sequence at 1 s.
  - **Full refresh ("resync"):** after every reconnect, when the boot id changes (server restarted), when a store's sequence number skips (missed events), and on a `backups` event (restore).
  - **Session ends:** 401/403 and the server's `end` reasons LOGGED_OUT, TOKEN_INVALID_OR_EXPIRED, ACCOUNT_INACTIVE, STORE_SUSPENDED and PAIRING_REVOKED stop it for good. SERVER_SHUTDOWN and network drops reconnect.
  - `stop()` aborts the request and all timers.
- `App.tsx` keeps exactly one client per signed-in non-customer user. It is keyed on user id, role and store, and stopped on logout, user change and unmount. Logout first calls the new `api.logout()`, so the host ends the stream at once.
  - **Dispatch:** changes and resyncs go out as one typed window `CustomEvent` (`braintech:live-change`, `{topics: LiveTopic[] | 'all', reason}`). Dashboard alerts and settings refresh after store-data changes and resyncs (debounced).
  - **Session end:** if the host ends the stream for the session, the app checks it with `/api/auth/me`. It signs out if the session is invalid; otherwise it retries the stream after 30 s, never in a tight loop.
- `src/lib/useLiveRefresh.ts` is the screens' hook. It coalesces bursts (a sale reports three topics) into one refresh, never runs two refreshes at once, and keeps the latest callback (no effect loops). A hidden but mounted screen only marks itself stale and refreshes once when shown again.
- **Screens** (each gets an `active` prop; their loaders get a `silent` mode that keeps the current view on screen):

| Screen | Refreshes on | What it reloads |
|---|---|---|
| Billing | inventory, customers | the medicine, category and customer lists only; never the cart, selected customer, discount, payment state or draft |
| Inventory | inventory, purchases | the list, with the current filters |
| Sales Register | sales | the list, with the current period |
| Purchases | purchases, inventory | supplier, medicine and history lists; the purchase being entered keeps its rows and selections |

- **Desktop:** the stream travels through the existing pinned-HTTPS proxy (`electron/connection.ts`) unchanged. Its 30 s idle timeout is reset by the 20 s keep-alive.

### As built in Phase 8a (server event system; desktop and screens follow in 8b/8c)
- `server/events/liveEvents.ts`: `LiveEventHub` with a random `bootId` per server start and one sequence counter per store. A change event is exactly `{seq, topic, tenantId}`; topics are inventory, sales, customers, purchases, settings, users and backups.
- **Emitted only after COMMIT**, from the `afterCommit` hook of `transactionalRoute`, and only for writes that answered below 400. A rolled-back transaction (an exception, or 5xx) emits nothing, and neither do refused or invalid requests. `topicsForWrite()` maps route groups to topics; login, OTP, SMS/e-mail queues, pairing, local administration, setup, the price quote and the super admin's "log in as" emit nothing.
- **Backup restore** emits `backups` (meaning: refresh everything) to every store, then re-checks all open streams against the restored accounts.
- `GET /api/events`:
  - **authentication:** `Authorization: Bearer` only. A query parameter that looks like a credential is refused (400 `TOKEN_IN_URL`). Only ADMIN, STAFF and SUPER_ADMIN may subscribe.
  - **scope:** a store user receives their own store's events; SUPER_ADMIN receives every store's.
  - **framing:** the stream starts with `event: ready` `{bootId, tenantId, seq}` (also sent as the `X-BrainTech-Boot-Id` header). Then `event: change` frames, `: keep-alive` comments every 20 s, and `event: end` `{reason}` when the server closes it.
- **Re-checks:** a stream is re-checked every 60 s and at its token's expiry, using the same rules as every request (`verifyAccessToken`: token, account APPROVED, store not SUSPENDED or DELETED, and pairing not revoked for LAN streams). It is also re-checked at once after any committed `users` change (account or store status). Reasons: `TOKEN_INVALID_OR_EXPIRED`, `ACCOUNT_INACTIVE`, `STORE_SUSPENDED`, `PAIRING_REVOKED`, `CHECK_FAILED`.
- **Closing:** `POST /api/auth/logout` ends that token's streams (`LOGGED_OUT`). Access tokens stay stateless JWTs, so logout does not revoke the token itself. Revoking a paired computer ends its streams after the commit. Shutdown ends every stream before `httpServer.close()` (`SERVER_SHUTDOWN`), so a graceful stop is immediate.
- **Limits:** 5 streams per user, 10 per paired computer, 200 in total (429 `STREAM_LIMIT`).
- **Graceful shutdown over IPC:** the server also accepts `{type: 'shutdown'}` over a Node IPC channel when started with one. Tests use this; on Windows a signal ends the process without running shutdown code. The desktop app keeps using the utilityProcess message.

### As built in Phase 7, Batch 2c (payment screens)
- Advance priority: opening balance → confirmed carried-over balances (oldest first) → oldest invoices (`applyAvailableAdvance`), applied on credit sales, Q1 confirmations and reversals; migration 0010 applied pre-existing advances once. `GET /api/customers/:id/payment-preview?amount=` (read-only) powers the payment preview.
- Screens: POS payment rows (Cash, Card, Bank Transfer, Mobile Wallet EasyPaisa/JazzCash, reference; Full Cash / Partial / Udhar shortcuts; change only from cash; walk-in must pay in full); Customers: Receive Payment with server preview and advance, Open invoices and Payment history tabs, administrator Balance review (Q1); Sales Register: current balance and status, payments, Record payment, administrator reversal with reason; receipt lists each payment, cash received and change.
- `src/lib/usePaymentAttempt.ts`: one transaction id per payment attempt, reused for retries after a lost answer, new only when the user starts a new payment; a second click while saving is ignored; the server result is shown before another payment can start. Used by every payment, reversal and Q1 confirmation window.

### As built in Phase 7, Batch 2b (payment module and APIs)
- `server/payments/service.ts`: validation (amount > 0, 2 decimals; methods CASH / CARD / BANK_TRANSFER / MOBILE_WALLET with EasyPaisa or JazzCash; transaction id required), allocation order **opening balance → confirmed carried-over balances (Q1) → oldest invoices → advance**, P3 advance applied to new credit invoices, reversal (release all allocations, OUT record, balance + ledger ADJUSTMENT). Every function runs inside the route's transaction; database triggers (0008/0009) are the backstop.
- Migration `0009_carried_over_balances`: `customer_carried_over_balances` (append-only, unique per discrepancy and transaction id, amount = confirmed difference), `payment_allocations` rebuilt to allow the `CARRIED_OVER_BALANCE` target (all rows copied, all guards recreated), `customer_ledger.payment_id`, catch-up of anything a 2a build recorded without payment records.
- API (protocol 4): `POST /api/sales` requires `client_txn_id`, accepts `payments: [{method, method_detail, amount, reference}]` (the old `payment_method` + `amount_paid` form still works and becomes one cash record); `POST /api/sales/:id/payments`; `POST /api/customers/:id/payment` (FIFO, advance, transaction id required); `POST /api/payments/:id/reverse` (ADMIN, reason); `GET /api/customers/:id/outstanding`, `GET /api/customers/:id/payments`, `GET /api/payments`; `GET /api/payments/reconciliation` (ADMIN: mismatches, migration issues, walk-in dues, confirmed items); `POST /api/customers/:id/carried-over-balance` (ADMIN, Q1). Every payment write is idempotent through `idempotency_keys`; a transaction id cannot be reused for another operation.
- Interim void (P5): refused (`VOID_HAS_PAYMENTS`) if the invoice received later payments; otherwise the at-sale payments are reversed (never twice) and kept; the customer balance is reduced by exactly what the invoice owed (the legacy clamp at 0 is removed).

### As built in Phase 7, Batch 2a (payment records, database only)
- Migration `0008_payments`: `payments` (IN money / OUT reversals; methods CASH, CARD, BANK_TRANSFER, MOBILE_WALLET, UNSPECIFIED for unmapped history; `client_txn_id` required for everything except carried-over history; one reversal per payment) and `payment_allocations` (APPLY / RELEASE against an invoice or the opening balance), both append-only by trigger. `sales_headers.balance_due` and `settlement_status` are maintained by triggers from the allocations and cannot be set directly; the at-sale columns are an immutable snapshot (trigger). Database triggers refuse allocations beyond the payment, the invoice total or the opening balance.
- History (E9, P2–P4): one CARRIED_OVER_SALE payment per paid sale, one CARRIED_OVER_CUSTOMER payment per ledger payment (method from the stored mode text), replayed in date order: opening balance first, then oldest invoices, leftover = advance applied to the next credit invoice. Stored balances and amounts are never changed; differences go to `payment_migration_issues` and the audit log.
- `server/payments/reconcile.ts`: at startup each customer's stored balance is compared with opening still owed + invoice balances − advance; mismatches, sales without payment records and walk-in sales with money owed are logged and shown in `/api/local/host-status` → `payments`. Nothing is repaired.
- Until Batch 2b the API does not write payment records yet (new sales are reported as "no payment record").

### As built in Phase 7, Batch 1 (server-calculated POS)
- `shared/pricing.ts` is the only pricing formula; the server uses it to charge, the POS uses it only for display. Per line: gross, line discount and GST each rounded to 2 decimals; bill discount after line discounts and not reducing GST (legacy rule kept, E3).
- `POST /api/sales/quote` returns the host's figures (lines, totals, discount status) and checks stock; nothing is written. The payment screen shows these figures and cannot complete until they are confirmed.
- `POST /api/sales` re-validates everything in `prepareSale()` before the first write: products (price and GST rate from the host, E1), quantities, discounts 0–100 %, discount limits, payment method and amounts, FEFO stock plan. A client `grand_total` that differs from the server's by half a paisa or more → 409 `PRICE_MISMATCH` with the server figures. CASH must cover the bill (change returned); PARTIAL cannot exceed it.
- Discounts (E2): settings `pos_staff_max_discount_percent` (default 0) and `pos_admin_max_discount_percent` (default 100), ADMIN-only, validated, changes audited. Above the staff limit: ADMIN sellers give a reason; STAFF need `POST /api/sales/discount-authorization` (an administrator's username and password entered at the counter, a maximum % and a reason) which returns a single-use grant bound to that cashier, valid 10 minutes, held in host memory only (`server/pos/discountAuth.ts`). 5 wrong passwords lock it for 10 minutes. Every such sale writes a `DISCOUNT_OVERRIDE` audit row (cashier, authorizer, percentages, amount, reason).
- `API_PROTOCOL` = 3.

## 12. Backups

- **Engine:** better-sqlite3 `backup()` (online, consistent while writes continue) writes to a temp file. The file is then encrypted (AES-256-GCM; key from scrypt with the default N=2^17, r=8, p=1 and a random 32-byte salt per file, then HKDF; header with format version and app version) and atomically renamed.
- **Verification** for each backup: decrypt to a temp file, open read-only, `integrity_check`, compare table row counts with the source snapshot, then delete the temp file. Results go into `backup_history` (time, type, size, sha256, verified, error).
- **Triggers:** daily at a configurable time (default 13:00, when the PC is likely on); on app close if the last backup is more than 24 h old; manual; pre-migration; **pre-restore** (always).
- **Key:** a *backup recovery password* set in the setup wizard, needed to restore on a new PC. A DPAPI-wrapped copy on the host allows unattended backups. The admin is warned to write the password down; it cannot be recovered.
- **Retention:** configurable (default 14 daily, 8 weekly, 12 monthly), pruned only after a newer verified backup exists.
- **External copy:** optional folder on another drive or USB, copied and verified after each backup. A warning is shown if the drive is missing.
- **Restore:**
  1. choose the file through the native dialog;
  2. decrypt and verify;
  3. safety backup of the current DB;
  4. stop writes;
  5. swap the files;
  6. reopen and run integrity check plus migrations;
  7. on failure, automatically roll back to the safety backup.
- **Legacy formats:** `.kmhbackup` import stays supported (read-only CBC path). The MySQL dump export is kept.
- **UI:** last successful backup time, health chip (OK / STALE > 26 h / FAILED / NO EXTERNAL COPY), history list.

### Implemented so far: Phase 9A.1 (format, key derivation), 9A.2 (safe file operations), 9A.3 (backup engine) and 9A.4 (server runtime integration)
The engine runs inside the server process since 9A.4 (see "Server runtime integration (9A.4)" below), but nothing started an encrypted backup until Module 9 Group A. **Group A (manual backup and restore):** an ADMIN on the host computer sets the backup password (kept encrypted by the Electron main process with safeStorage/DPAPI in `<data root>/backup-password.enc`, sent to the backend only in the in-memory startup message; changing it needs the current password), starts a manual backup (`POST /api/backup/run`, progress through `GET /api/backup/status`), sees the backup history, the last verified backup and a stale warning (> 26 h), and restores a listed backup (`POST /api/backup/restore`) or an uploaded `.btbackup` file (`POST /api/backup/restore-upload`, password in the `X-Backup-Password` header). A restore authenticates and decrypts the file (`server/backup/btbackupRestore.ts`) and then uses the unchanged Phase 9A.4 swap (`performRestore`: own temporary file, validation, safety copy, rollback, startup recovery). There is still no schedule or retention (Group B). Legacy export/import keep their formats, the MySQL export, migrations and pre-migration backups are unchanged; the existing restore route now runs under the shared backup lock and is limited to the host computer. The bullets under the heading "Backups" above are the original design; where they differ (for example the scrypt settings), this section describes what is actually built. A `.btbackup` restore whose header cannot be authenticated answers `RESTORE_UNREADABLE_WITH_PASSWORD`: the password may differ from the one the backup was made with, or the header may be damaged; the program never claims the password is wrong (Phase 9B M-3A).

**Format and keys (9A.1)** — `server/backup/format.ts`, `kdf.ts`, `detect.ts`, `errors.ts`:
- `.btbackup` = `BTBACKUP` magic, u16 version 1, u16 flags 0, u32 header length (2 B – 64 KiB), canonical header JSON, HMAC-SHA256 of all of that; then AES-256-GCM records: a 9-byte frame (type `0x01` DATA / `0x02` FINAL, record index, length), ciphertext, 16-byte tag. Nonce = 8 random bytes per file ‖ index; AAD = SHA-256 of the whole header ‖ the frame. Exactly one FINAL record (the encrypted manifest: record count, size, SHA-256, metadata) ends the file; reordering, removal, insertion, records from another file, truncation and trailing bytes are all detected. Full description at the top of `format.ts`.
- Keys: password → Unicode NFC → scrypt (fresh 32-byte salt per file) → HKDF-SHA256 into separate record and header-MAC keys. **Default `DEFAULT_KDF` = N 2^17, r 8, p 1 (128 MiB)**, approved after the Windows benchmark. Parameters read from a file are bounds-checked before any derivation: N a power of two from 2^15 to 2^20, r 8–16, p 1–4, and at most 256 MiB of scrypt memory (128 × N × r). Because r is at least 8, the memory cap makes **N = 2^18 the effective maximum** (2^19 and 2^20 are always refused).
- The streaming `BackupReader` can be limited with `maxPlaintextBytes` (checked from each frame header before the body is read). Decrypted chunks are only trustworthy after `end()` succeeds, so callers must write to a temporary file and use it only then.
- Detection (first 4 KiB, never decrypts or writes): `btbackup`, `legacy-kmhbackup`, `sqlite`, `sqlite-base64`, `unknown`. Detection is not validation.

**Safe file operations (9A.2)** — `server/backup/paths.ts`, `privateDir.ts`, `fsSafe.ts`, `lock.ts`:
- **Layout:** `<data>/backups/encrypted/` (finished backups) and `<data>/backups/.work/` (in-progress files and the lock), both private folders; existing `backups/*.sqlite` copies and the `backups/` folder itself are untouched. All names are generated and matched against strict patterns (`<kind>-<UTC stamp>-<8 hex>.btbackup`; `<uuid>.<purpose>.tmp` / `<uuid>.btbackup.partial`); `assertNotProtected` refuses the live database, its `-wal`/`-shm`/`-journal` files and anything outside the two folders, comparing real paths (case-insensitively on Windows); a real-path error other than "does not exist" is refused (`PATH_REJECTED`), never ignored.
- **Private folders:** Windows — the access list is set to exactly the process user, SYSTEM and Administrators (full control, inheritance blocked) by fixed PowerShell scripts that use only the PowerShell language and .NET types, no cmdlets, so nothing is loaded from the module path (JSON built by hand with escaping; the child's `PSModulePath` is also pinned to the Windows system modules) (`-EncodedCommand`, path only in an environment variable and used literally, absolute `powershell.exe`, no shell, 15 s timeout), then read back and checked independently (SDDL parsed in TypeScript; owner must be the process user or the token default owner as reported by Windows). If PowerShell is blocked or anything is unexpected: `PERMISSIONS_UNVERIFIED`, nothing plaintext is written (no icacls fallback). Only the Windows account that owns the folder can make backups. POSIX — mode 0700, owned by this user. Symlinks and junctions are refused everywhere. chmod bits are not relied on for Windows.
- **Files:** `createWorkFile` and `publishByHardLink` work only with a currently held `BackupLock` (whose acquisition verified `.work`); anything else is refused with `BACKUP_IN_PROGRESS`, so the sweep can never remove a file in use. Files are created only with `'wx'` (mode 0600); written in full and flushed (`fsync`) before use. Finished backups are **published with a hard link** into `encrypted/`, which is verified as a private folder first (fails if the name exists, so nothing is ever replaced), then the temporary name is removed; a disk without hard links gives `HARDLINK_UNSUPPORTED` (no fallback; on Windows an `EPERM` that outlasts the retries is treated as a lock held by another program, `FS_BUSY`); if only the removal of the temporary name fails, the backup counts as published with `cleanupPending = 1`.
- **Retries** only for `EPERM`, `EBUSY`, `EACCES` (and `ENOTEMPTY` when deleting): 50, 100, 200, 400, 800 ms, then 1.6 s four times (7.95 s), then `FS_BUSY`.
- **Limits:** free space must be at least 2 × (database + WAL) + 256 MiB (unknown free space fails closed); database + WAL at most 4 GiB; a backup file at most 4 GiB plus the format's worst-case overhead (about 1.7 MiB), checked from its size before any byte is read.
- **Lock:** an OS file lock taken through SQLite on `.work/backup.lock` (rollback journal mode checked, busy timeout 0, `BEGIN EXCLUSIVE` held until release). The OS releases it when a process ends in any way, so there are no stale locks and process ids are not used. The lock database is never committed to (it stays 0 bytes); SQLite creates `backup.lock-journal` while the lock is held and deletes it at release; a journal on disk may belong to an active holder and is never deleted by our code (a dead holder's journal is rolled back and removed by SQLite at the next lock). The folder, the lock file and an existing journal must be plain single-name files in the verified `.work` (no symlink, junction or hard link), checked before and after opening.
- **Sweep** (`sweepWorkDir`, needs the held lock): removes only regular files in the verified `.work` whose names match the temporary patterns (including a `.partial` whose second name is a published backup); never the lock files, folders, links, unknown names or anything outside `.work`; never recursive.
- **Known limits:** deleted plaintext can survive on SSDs and in Windows shadow copies (same exposure as the live plaintext database); the live database folder under `C:\ProgramData` keeps its existing (broader) permissions; SMB/network folders are not supported for the lock; better-sqlite3 cannot open with "no-follow", so a link swapped in between the pre-open check and the open could only be placed by someone who already controls the private folder (post-open checks catch it).

**Backup engine (9A.3)** — `server/backup/engine.ts`, `worker.ts`, `workerProtocol.ts`, `snapshot.ts`, `pipeline.ts`:
- **API:** `createBackup({dataDir, dbFile, secret, kind: 'manual' | 'scheduled' | 'prerestore', appVersion, kdf?, chunkSize?, signal?, timeoutMs?, idleTimeoutMs?, onProgress?})` → `{name, path, backupId, createdAt, fileBytes, plaintextBytes, plaintextSha256, dataRecords, schemaVersion, rowCounts, kdf, durationMs, cleanupPending}`; `verifyBackupFile(file, secret)` (full authenticated read, nothing written; reader codes kept); `cleanupStaleArtifacts({dataDir, dbFile})` (sweep of `.work` under the lock, for startup wiring in 9A.4). Decrypting a backup to a database is deferred to restore (9B).
- **Data flow:** validate options → private `.work/` and `encrypted/` → **backup lock held for the whole operation** → sweep crash leftovers → size (≤ 4 GiB) and free space (2 × (database + WAL) + 256 MiB) → empty snapshot file and `.partial` created with `'wx'`/`'wx+'`, **each file's own access rights verified** (Windows: exactly the entries inherited from the private folder; POSIX: 0600, owner, one name) → **one worker thread**: (1) snapshot through its own read-only connection with SQLite's online backup API in **one step** (one read transaction: consistent, writers not blocked in WAL mode, no restarts; an empty result from a locked source is detected and refused), converted to `journal_mode=DELETE` (one self-contained file, no side files), then `integrity_check`, `users`/`products` present, size = page size × page count, row counts, schema version; (2) encryption with the default KDF (N 2^17, r 8, p 1) streamed in 1 MiB chunks into the `.partial` through the file descriptor (awaited writes; never the whole database in memory; fsync); (3) **verification read back from disk** with a new reader (its own key derivation): every tag, the FINAL record and end-of-file rules, decrypted chunks streamed into a hash and zeroed; then size, SHA-256, record count, row counts, schema facts and header fields compared with the facts measured from the snapshot and while encrypting → only after the worker has **fully stopped**: the main thread checks the reported header and the file size on disk, deletes the plaintext snapshot (and any side files) and publishes with a hard link (never replacing anything).
- **Failures:** `DISK_SPACE`, `PERMISSIONS_UNVERIFIED`, `BACKUP_IN_PROGRESS`, `SNAPSHOT_FAILED` (stages `busy`, `copy`, `journal`, `integrity`, `not-pharmacy`, `size`, `sidecar`), `KDF_FAILED` (run-time scrypt failure; invalid parameters stay `KDF_PARAMS_REJECTED`), `WRITE_FAILED`, `VERIFY_FAILED` (stage `verify:<reader code>` or `mismatch`), `HARDLINK_UNSUPPORTED`, `FS_BUSY`, `WORKER_FAILED` (`crash`, `memory`, `exit`, `protocol`, `start`), `TIMEOUT` (`overall` 60 min, `idle` 120 s without a worker message), `CANCELLED`. On every failure the worker is stopped first, then the snapshot, its side files and the unpublished `.partial` are deleted while the lock is still held. If the plaintext snapshot cannot be deleted after a successful verification, the verified backup is still published and `cleanupPending` is reported; the next sweep removes the leftover. A process killed mid-backup leaves files only in `.work`; the next backup (or `cleanupStaleArtifacts`) removes them.
- **Worker:** one per job; strict message validation both ways (exact shapes, known codes, plain stage labels; extra fields such as a leaked password are a protocol violation). The password is copied into the worker once; keys exist only in the worker and are wiped by the writer/reader. Heap limit 256 MB (old generation) + 32 MB (young) — the JavaScript heap only: scrypt's native 128 MiB, SQLite's page cache and streaming buffers come on top (measured: about 190 MB peak RSS increase for a 1 GB database). Cancellation and timeouts stop the worker with `terminate()`; a running single-step snapshot copy is native code and is waited for (D7).
- **Packaging:** `scripts/build-electron.mjs` also builds `dist-electron/backup-worker.cjs`; since 9A.4 `npm run build` also builds `dist/backup-worker.cjs` next to `dist/server.cjs`. The engine finds the worker next to its own bundle (the module's file comes from `import.meta.url`, or `__filename` in the legacy CJS bundle where `import.meta` is empty); development and tests use `worker.ts` through the tsx loader. The worker's file name is fixed and never taken from configuration.
- **Known limits:** while a backup runs the server's WAL cannot be checkpointed past the snapshot and grows; scrypt shares Node's thread pool with file I/O during key derivation (twice per backup).

**Server runtime integration (9A.4)** — `server/backup/runtime.ts`, `stageTimers.ts`, `selftest.ts`; `server.ts`; `electron/backend.ts`:
- **`BackupRuntime`** (one per server process, created after the database is opened): `startupSweep()` removes leftovers of interrupted backups from `.work` under the lock at every start; it never stops startup and logs only counts or an error code (`[BACKUP] startup cleanup: removed N leftover file(s)` / `[BACKUP] startup cleanup skipped (CODE)`). `runBackup()` allows one backup at a time in the process (`BACKUP_IN_PROGRESS`) and none while shutting down (`CANCELLED`); each run has its own AbortController linked to the caller's. `exclusive(fn)` runs the restore while holding the **same** shared `BackupLock` as backups. `shutdown(deadline)` stops accepting work, cancels a running backup and waits for it and any restore to finish, including cleanup and lock release.
- **Timeouts (M1):** `StageTimers` pauses the 120 s idle timeout only while the worker is in a stage that sends no progress (`snapshot`, `inspect`: the single-step native copy and `integrity_check`); any other stage message re-arms it. The 60 min overall timeout is never paused. This removes the 9A.3 limit that a slow disk could hit the idle timeout during a large snapshot.
- **Restore (`POST /api/backup/import`), owner decision "Option 1":** allowed only for an authenticated **ADMIN or SUPER_ADMIN connecting from this computer over loopback TCP**. Host-local is decided from the real socket address (`req.socket.remoteAddress`) and the LAN guard's `pairedClientId`; forwarded headers are never read. Every paired LAN client (any role), every non-loopback caller, and STAFF/CUSTOMER/other roles are refused (403 `RESTORE_HOST_ONLY`, or 403 from the role check). The renderer needs no local token: the host UI already reaches the backend over loopback through the Electron main proxy, so the owner's existing restore screen works unchanged. Legacy import formats and invoice-number continuity are unchanged; the file replacement, safety copy and rollback follow the A + C protocol described under "Restore interruption protection" below.
- **Restore locking (fail closed):** the whole swap (safety copy, file replacement, reopen, rollback) runs inside `exclusive()`. If the lock cannot be taken, nothing is changed and the answer is **409** with `BACKUP_IN_PROGRESS` (a backup or another restore is running) or `RESTORE_LOCK_UNAVAILABLE` (the private folder could not be verified, e.g. a symlink or unverifiable Windows permissions). There is no in-process-only fallback. The lock is released only after the restore has finished.
- **Errors:** restore failures return fixed messages with a code (`RESTORE_FAILED`, `RESTORE_DAMAGED` (only the fixed "not pharmacy data" reason is shown, never SQLite or integrity-check text), `RESTORE_UNSUPPORTED_FILE`, `RESTORE_OPEN_FAILED`, `RESTORE_ROLLED_BACK`, `RESTORE_DISK_SPACE`, `RESTORE_RECOVERY_REQUIRED`, `RESTORE_HOST_ONLY`, `BACKUP_IN_PROGRESS`, `RESTORE_LOCK_UNAVAILABLE`; see "Restore interruption protection" for when each is used). These are the principal codes, not an exhaustive list: fatal responses can also carry other recovery codes, for example `RESTORE_SAFETY_COPY_INVALID`, `RESTORE_ROLLBACK_FAILED`, `RESTORE_ROLLBACK_REOPEN_FAILED`, `RESTORE_PRESERVE_FAILED` or `RESTORE_LIVE_NOT_QUIESCENT`; logs carry codes or error names only, never paths, passwords or stack traces. The legacy `.kmhbackup` import returns the same fixed message and code `RESTORE_FAILED` whether decryption fails or the decrypted data is not an SQLite database (Phase 9B fix: a wrong password occasionally decrypts to non-SQLite data instead of failing, which previously gave a different message without a code).
- **Shutdown:** `gracefulShutdown()`: HTTP close (still bounded by 5 s) and backup cancellation run in parallel, then the database is closed and the process exits. The whole sequence is bounded by **30 s** (`SERVER_SHUTDOWN_DEADLINE_MS`); if the deadline fires during a native snapshot step, the OS releases the lock with the process and the next start's sweep removes the leftovers (nothing partial is ever published). Electron's `BackendSupervisor.stop()` now waits **35 s** before killing the backend (was 8 s), so the server's own deadline always runs first.
- **Test-only trigger (T1):** the environment variable `PHARMACY_TEST_BACKUP_SELFTEST` (JSON `{secret, mode}`) makes the server run one backup at startup (`ok`, `cancel`, `missing-worker`, `crash-worker`) and log `[BACKUP-SELFTEST]` lines with codes only. It exists so tests can prove the worker runs inside Electron's `utilityProcess`. Unset in normal operation, it does nothing; there is no HTTP route. **Production note (unchanged design):** the trigger is part of the production bundles and is activated only by that environment variable (the desktop app passes its environment to the backend). Anyone who can set environment variables for the Windows account can make the backend create one encrypted backup per start with a password of their choice (no restore, no network route, no new access: such a user can already read the database file). Left set, it adds one backup per start (and per automatic backend restart) to `backups/encrypted/` with no retention, so disk use grows. Never set it on pharmacy computers; check Windows user and system environment variables if `[BACKUP-SELFTEST]` lines appear in `logs/backend.log`; backups made this way can be deleted.

**Restore interruption protection (9A.4, owner decision A + C with C3a)** — `server/backup/restoreSwap.ts`, `restoreRecovery.ts`, `restoreMarker.ts`, `restoreStamp.ts`, `restoreAuditPending.ts`; `server.ts`:
- **A — safe replacement** (`performRestore`, inside `BackupRuntime.exclusive()`; the steps are synchronous except the free-space check and opening or reopening a database, which are asynchronous): preflight (an incoming `application_id` in the reserved stamp range → `400 RESTORE_UNSUPPORTED_FILE`; leftover recovery markers, or a live database that is itself stamped → `409 RESTORE_RECOVERY_REQUIRED`; free space < 3 × incoming + 2 × (database + WAL) + 256 MiB → `507 RESTORE_DISK_SPACE`) → marker `PREPARED` → incoming file `<db>.restore-<uuid>.incoming` (`'wx'`, `fsync`, integrity + users/products check, then stamped and checkpointed, size + SHA-256) → invoice sequences read, live database closed (a close failure reopens and aborts) → a non-empty `-wal` or a `-journal` after the close aborts (never deleted) → **verified safety copy** `backups/pre-restore-<stamp>.sqlite` (`'wx'` temp, `fsync`, SHA-256 equal to the closed live file, published with `link()` so nothing is replaced, folder synced) → marker `SAFETY_READY` → **one same-folder `rename()`** over the live file (retries on `EPERM`/`EBUSY`/`EACCES`) → marker `REPLACED` → open + migrations → **one commit transaction**: invoice sequences raised, `BACKUP_RESTORE` audit row whose description starts with `[restoreId=<uuid>] `, original `application_id` restored → marker `FINALIZED` → markers deleted → the new adapter becomes the global `db`. Disk full (`ENOSPC`/`EDQUOT`/`SQLITE_FULL`) or any other failure **before the rename** removes only this run's own files, reopens the old database and answers with a fixed code. The safety copy is always kept (also after a rollback); there is no retention for `pre-restore-*`, `pre-migration-*` or `recovery-displaced-*` files.
- **H1 — replacement boundary:** the `rename()` over the live file is the **last statement** of the pre-replacement block in `performRestore`; a `replaced` flag is set immediately after it succeeds. Only errors raised before that point reach the pre-replacement handler (own files removed, old database reopened, markers deleted, "data unchanged" answer). Everything after the rename and before a durable `REPLACED` marker — the folder sync of the data folder, the step callback, publishing the `REPLACED` marker — runs in a separate post-replacement block: any error there (structured or raw) goes to the A7 rollback below, starting from the durable `SAFETY_READY` marker. That path deletes no markers before the rollback has completed and never opens the restored, stamped file as the live database. A successful rollback after such a failure answers `500 RESTORE_ROLLED_BACK` ("The restore could not be completed. Your previous data was put back from the verified pre-restore copy."), never "unchanged". Limit: the pre-replacement handler assumes that a `rename()` that reported an error did not replace the file; it does not re-check the live file's identity before reopening it (not proven on Windows, where a rename that reports an error after succeeding has not been tested).
- **A7 — the restored database cannot be put into service** (opening/migrating it or the commit transaction fails, or a post-replacement step fails as above): `finishRollback` (below; it only installs the marker-bound, SHA-256-verified safety copy) → the old database is reopened and **assigned to the global `db` explicitly** → markers deleted → the rollback audit row `RESTORE_ROLLED_BACK_AFTER_OPEN_FAILURE` is written into the reopened database from the audit-pending record (if that insert fails, the record is kept and retried at the next start) → `400 RESTORE_OPEN_FAILED` (open/commit failure) or `500 RESTORE_ROLLED_BACK` (post-replacement failure). If marker deletion fails at that point it is only logged; the next start handles the remaining markers (see `rollback-finalized` under "Startup recovery"). If the rollback itself or the reopen fails, the failure is **fatal**: the server answers (`500`, or `507` for `RESTORE_DISK_SPACE`, fixed text) and exits with `process.exit(1)` 100 ms after the response is sent (at the latest after 2 s) instead of running with a closed adapter; the desktop app restarts the backend (at most 5 crashes in 2 minutes; a restart that fails during startup goes straight to the existing "backend failed" state), and startup recovery continues from the durable markers. The fatal response text says the previous data will be put back automatically, but that is not guaranteed: startup recovery can also **stop** for manual recovery (for example `RESTORE_SAFETY_COPY_INVALID`).
- **M1 — closed adapter and marker publication:** `restoreFailureIsFatal(err, activeDbOpen)` (`restoreSwap.ts`) is the rule used by `respondRestoreFailure` (`server.ts`, the only caller is the restore route): if the active global `db` adapter is closed (`DbAdapter.isOpen` is false), the failure is fatal **whatever the error class** (`RestoreFailure` or raw filesystem/SQLite error); otherwise a `RestoreFailure` decides through its `fatal` flag and a raw error is not fatal. A failure to publish the `REPLACED` marker (for example `RESTORE_PUBLISH_CONFLICT`, a read-back failure, or a raw `ENOSPC`) is handled by the post-replacement path above: verified rollback with the old database reopened, or fatal exit. When publishing any marker or pending record fails at `link()`, the temporary file is removed only if it was created by that call, has exactly one name and is **not** the same file (inode/device) as the final name; an existing final file of another inode (`EEXIST`) is never touched, and a temporary name that already became a second name of the published file is left for `resolveTmpNames`.
- **C — markers:** `backups/.work/restore-<uuid>-<NNNN>.marker.json` (private folder, `0600`), write-ahead and append-only: each marker holds the complete state (phase, names without paths, sizes and SHA-256 of the old live file / incoming file / safety copy / preserved files, original `application_id`, invoice floors, actor id; canonical-JSON SHA-256 checksum; strict schema; file-name uuid = content uuid). Written as `<name>.tmp` (`'wx'`, `fsync`, close) → `link(tmp, final)` (an existing name is `RESTORE_PUBLISH_CONFLICT`, never replaced) → `unlink(tmp)` → folder sync (POSIX) → read back and validated. Next sequence = 1 + highest number among all marker names of that restore (valid, invalid, `.tmp`). Deleted in ascending order (the newest, e.g. `ROLLED_BACK`, last). Phases: `PREPARED`, `SAFETY_READY`, `REPLACED`, `FINALIZED`, `RECOVERING`, `PRESERVED`, `ROLLED_BACK`.
- **C1 — stamp:** `application_id` = `0xB7` (top byte) + 24-bit tag from SHA-256 of the restore id (reserved range `0xB7000000`–`0xB7FFFFFF`, signed −1224736768 … −1207959553; SQLite's `magic.txt` registry has no value starting with `0xB7`, checked 2026-11-16 against the raw file and the official check-in manifest). The stamp only signals "restore pending"; the uuid, SHA-256 values, integrity and the audit row decide. **WAL rule:** header bytes 68–71 are authoritative only without a non-empty `-wal`; otherwise the logical value (and `integrity_check`, audit and sequence checks in the same read transaction) is read from a private copy of main + WAL in the OS temp folder (a read-only connection creates `-shm` next to the file it opens, so originals are never opened; source hashes are compared before and after copying; the copy is removed in `finally`).
- **R1–R5 `finishRollback`** (shared by A7 and startup; resumable from any marker): `RECOVERING` → **preservation (C3)** of the current main/WAL/SHM to `backups/recovery-displaced-<uuid>-(a7|startup)-<NNN>.sqlite[-wal|-shm]` (each `'wx'` `.partial`, `fsync`, SHA-256 equal to the source; sources re-hashed unchanged; published with `link()`) → `PRESERVED` (names, sizes, SHA-256; re-verified before use) → side files removed → the **marker-bound, SHA-256-verified safety copy** copied to a temp file, verified, renamed over the live file, verified again → audit-pending record → `ROLLED_BACK`. The caller then deletes the markers (R6) and writes the audit row (R7/R8). Only the safety copy is ever installed automatically; incoming, `recovery-displaced-*` and `pre-migration-*` files never are (a displaced restored database still carries the stamp, so copying it back by hand stops startup).
- **C3a — orphan cleanup:** before a new preservation attempt, files of earlier unfinished attempts of the **same** restore (exact pattern, plain files in `backups/`, not referenced by any valid `PRESERVED` marker) are deleted — they are redundant copies, because nothing is removed before `PRESERVED` exists. A legitimate final/`.partial` pair with one inode (crash between link and unlink) is accepted; any other name starting with that restore's prefix, a symlink, or an unexpected hard link stops recovery (`RESTORE_ORPHAN_AMBIGUOUS`). The next attempt number is 1 + the highest found (final and `.partial`, `a7` and `startup`).
- **Startup recovery** (`recoverAtStartup`, before `initDatabase()` and before HTTP listens): without restore files: a stamped live database → **stop** `RESTORE_DB_STAMPED`; a missing database together with restore artifacts (`<db>.restore-*`, `<db>.rollback-*`, `pre-restore-*`, `recovery-displaced-*`, restore files in `.work`; ordinary encrypted backups and `pre-migration-*` copies do not count) → **stop** `RESTORE_EVIDENCE_WITHOUT_DB`; otherwise nothing. With restore files: the shared lock (no lock → **stop** `RESTORE_LOCK_UNAVAILABLE`, no in-process fallback); temporary names resolved (same-inode pair → only the temp name goes; an unpublished temp goes); markers of two restore ids → **stop** `RESTORE_MARKERS_AMBIGUOUS`; only invalid markers or a malformed marker-like name → **stop** `RESTORE_MARKERS_INVALID`; an invalid pending record of the same restore id → **stop**. Only audit-pending records and no markers (**pending-only**): the database must exist (otherwise **stop** `RESTORE_EVIDENCE_WITHOUT_DB`) and must not be stamped (otherwise **stop** `RESTORE_DB_STAMPED`); startup then continues and the records are processed after `initDatabase()` (see "Audit identity and pending records") — this is the normal state after a rollback whose markers were deleted, and the `rollback-finalized` rule below does not apply to it. Newest valid marker: `ROLLED_BACK` with the live database no longer identical to the old live file (the rollback completed, only its marker cleanup failed, and the database was used since) → **`rollback-finalized`** only when all of these hold: no temporary marker of that restore; every marker file of that restore is valid; the live database exists, is readable (inspected from a private copy), passes `integrity_check` and is not stamped; it contains no `BACKUP_RESTORE` row and at most one rollback row (both rollback event types) for that restore; an existing audit-pending record of that restore is valid; and (F1, owner decision) the database itself contains **exactly one `RESTORE_ROLLED_BACK_AFTER_OPEN_FAILURE` row** for the exact restore id (the row the A7 flow writes into the reopened database), matched with the exact identity rule under "Audit identity and pending records". A valid pending record never substitutes for that database-internal row; a row of another restore id, another event type (including `RESTORE_ROLLED_BACK_AT_STARTUP`), duplicate rollback rows, a stamped or missing database, or invalid evidence do not qualify. Then only the markers and this restore's own temporary leftovers are removed — nothing is reinstalled. If the proof is missing, recovery **stops** with `RESTORE_DB_CONTRADICTION` before deleting anything (markers, pending record and database stay); if the live database cannot be inspected at all (for example it changes while being copied for inspection), recovery stops with `RESTORE_LIVE_NOT_QUIESCENT`, also before any marker is deleted. Consequence: if both the A7 audit insert and the marker cleanup failed **and the database has been used since the rollback**, the next start **stops for manual recovery** rather than accepting the database; if the database is still identical to the old live file, the normal `ROLLED_BACK` cleanup completes without stopping. Other `RECOVERING`/`PRESERVED`/`ROLLED_BACK` states → finish the rollback; complete commit evidence (integrity ok, original `application_id`, exactly one `BACKUP_RESTORE` row with the exact prefix, invoice sequences ≥ the recorded floors, phase ≥ `REPLACED`) → completed; any other audit-row evidence or `FINALIZED` without proof → **stop** `RESTORE_DB_CONTRADICTION`; `PREPARED` + unstamped → cleaned; `SAFETY_READY`/`REPLACED`: missing, unreadable, damaged, stamped by this restore, equal to the incoming file, or the old main file with a foreign non-empty WAL → rollback; exactly the old live file → cleaned (safety copy verified, otherwise **stop**); stamped by another restore → **stop**; an intact foreign database → **stop** `RESTORE_DB_FOREIGN`. A stop never deletes or overwrites anything; the server logs `[RESTORE-RECOVERY] STARTUP STOPPED (<code>) restoreId=<uuid>` and exits.
- **Audit identity and pending records:** restore rows are matched with `action_type IN ('BACKUP_RESTORE','RESTORE_ROLLED_BACK_AT_STARTUP','RESTORE_ROLLED_BACK_AFTER_OPEN_FAILURE') AND substr(description,1,48) = '[restoreId=' || ? || ']'` (lower-case uuid v4 validated before SQL, bound parameter, binary comparison; no `LIKE`, no schema change). A finished rollback writes `.work/restore-<uuid>.audit-pending.json` (strict keys, ≤ 4 KiB, strict UTF-8, event/source pair, UTC time, actor id or null, safe names, checksum; `'wx'` temp + `link()`; read back) **before** `ROLLED_BACK`. After `initDatabase()` (and directly after an A7 rollback) each record is processed independently in one transaction: 0 rows → one insert; 1 row → nothing; then the record is deleted. More than one row → nothing inserted, record kept, `RESTORE_AUDIT_DUPLICATE`. Write failure → record kept, startup continues, never reported as written. Invalid record without a marker of the same id → kept unchanged, `RESTORE_AUDIT_PENDING_INVALID`, startup continues.
- **Availability (no request gate, by design):** while the restore has the database closed (in practice while the restored database is being opened and migrated, and while the previous database is being reopened after a rollback or after a failure before the replacement), other requests — including LAN clients, health (`503`) and live-event rechecks — fail with a definite `500` before writing anything (the closed adapter throws before any statement runs), so nothing is half-applied; the POS shows a definite failure and a retry is safe.
- **Recovery procedure (operator):** when the backend stops with `[RESTORE-RECOVERY] STARTUP STOPPED (<code>)`, nothing was deleted. Do not delete files from the data folder. Copy the whole data folder (including `backups/` and `backups/.work/`) to a safe place, note the code and restore id from `logs/backend.log`, and contact support. The verified pre-restore copy is `backups/pre-restore-<time>.sqlite`; displaced databases are `backups/recovery-displaced-<restoreId>-…`. Typical causes: `RESTORE_DB_STAMPED` (the live file is an unfinished restore whose records were lost), `RESTORE_SAFETY_COPY_INVALID` (the pre-restore copy was moved or changed), `RESTORE_DB_FOREIGN` (the live file was replaced by hand), `RESTORE_LOCK_UNAVAILABLE` (another copy of the program uses the same data folder, or the private folder's access rights cannot be verified), `RESTORE_EVIDENCE_WITHOUT_DB` (the database file is missing while restore files exist; for a deliberate fresh start, move the `backups/` folder aside first).
- **Windows limits (not proven on Linux, manual checks pending):** rename over an existing file on NTFS and its behaviour when another program holds the file open (expected: retries, then a clean refusal with the old database intact); hard-link publication under sharing violations or antivirus/indexer scans; durability of new names after power loss (Windows cannot flush folders; file contents are flushed with `FlushFileBuffers`); `ERROR_DISK_FULL` mapped to `ENOSPC`; read-only inspection creating `-shm` in the temp copy; abrupt termination during the replacement; the Electron failure display after a recovery stop; two-PC LAN restore authorization; Electron's shutdown and restart behaviour after a fatal backend exit. Data folders on FAT32/exFAT or network shares are not supported.
- **Known limits of `rollback-finalized` (F1):** the database-internal rollback row is evidence within the existing trust boundary (someone who can write the data folder could copy such a database), not a cryptographic binding; and recovery does not check that the `ROLLED_BACK` marker's `source` or an existing pending record's event is the A7 one — only that the database holds the A7 row (in practice a startup rollback deletes its markers before the database is opened, so the combination does not arise, but it is not enforced).

### Phase 9 decisions approved by the owner
- **Restore (implemented in 9A.4; supersedes the earlier "SUPER_ADMIN only" decision):** ADMIN or SUPER_ADMIN on the host computer only, through a loopback connection. LAN clients can never restore the whole database, whatever their role.
- **Safety backups** (pre-migration and pre-restore) will be encrypted.
- **Schedule and retention:** custom. The backup time, backup-on-close behaviour and retention periods must be confirmed with the owner before Phase 9 is implemented; the defaults above are not assumed.

## 13. Branding and configuration

- The product name, installer, shortcuts and window titles are "BrainPharmX" (renamed from "BrainTech Pharmacy AI"). Internal identifiers keep the old name so existing installations and paired computers stay compatible: the data folder `BrainTechPharmacyAI`, the Electron app name (it locates the window storage), `appId`, `app://braintech`, `window.braintech`, the `x-braintech-client` header, LAN discovery messages and restore-marker formats.
- Pharmacy identity comes from settings: `store_name`, `store_urdu_name`, address, phone, NTN, logo (stored in the DB as a data URI, max 256 KB) and message templates with `{store_name}` placeholders.
- A fresh install gets neutral defaults entered in the wizard. Existing DBs keep their stored values.

## 14. Logging and errors

- JSON-lines logs: `ts`, `level`, `appVersion`, `mode`, `category` (`db|auth|sale|lan|backup|ipc|print|update`), `op`, `msg`, `errCode`.
- Passwords, tokens, OTPs, SMTP/Twilio secrets, recovery passwords and customer phone or address are **never logged**; a redaction list is applied before writing.
- Handlers for `unhandledRejection` and `uncaughtException` log the error and, in the backend, exit for supervised restart. Clients receive generic errors with a correlation ID rather than stack traces.

## 15. Build and release

- **Scripts:**
  - `build:web` (vite) → `dist/`
  - `build:server` (esbuild, bundle everything except `better-sqlite3`) → `dist-electron/server.cjs`
  - `build:electron` → `dist-electron/main.cjs`, `preload.cjs`
  - `dist:win` (electron-builder)
- **electron-builder:** NSIS (assisted, choose directory, desktop and Start-menu shortcuts, `installer.nsh` for the ProgramData ACL and optional firewall rule) plus portable. `asarUnpack: node_modules/better-sqlite3/**`. Signing through `CSC_LINK` / `CSC_KEY_PASSWORD` when provided; **unsigned otherwise, and stated as such**.
- **CI** (`.github/workflows/windows-build.yml`, `windows-latest`):
  - **Triggers:** `workflow_dispatch` (input `channel: dev|release`), push to the work branch (dev), and tags `v*` (release).
  - **Steps:** `npm ci` → lint → tests → build → NSIS silent install → smoke test (first-run admin via API, login, purchase creating a batch, FEFO sale, app restart, sale persisted) → uninstall (data folder must remain) → portable exe, same smoke → `CHECKSUMS.txt` (SHA-256).
  - **Outputs:** dev builds are versioned `x.y.z-dev.<run>` and uploaded as workflow artifacts only. Release builds create a GitHub Release with the EXEs and checksums.
- **Not testable in CI:** physical printers, scanners, cameras, and multi-PC Wi-Fi or router behaviour. These are documented as manual procedures in `TESTING_REPORT.md`, with status "not executed" until someone performs them.

## 16. Implementation phases

| Phase | Scope | Exit criteria |
|---|---|---|
| 1 | Audit, checklist, architecture (this document) | Owner approves conflicts C1–C11 |
| 2 | Test harness: vitest, legacy fixture generator (original sql.js code), characterisation tests | Tests describe current behaviour and pass on the current code |
| 3 | DB adapter, call-site migration, migration framework, copy-only legacy import, FK audit | All characterisation tests pass; migrated fixtures meet the invariants; **halt and report on any data risk** |
| 4 | Electron shell, `app://`, hardened IPC, utilityProcess supervisor, wizard, first-run admin, branding | App runs standalone under xvfb |
| 5 | HTTPS, pairing, pinning, LAN guard, discovery, version check, connection overlay | Two instances pair; MITM and wrong-code tests fail closed |
| 6 | Batch inventory, FEFO, adjustments, supplier and customer returns, alerts, history | Stock invariants and FEFO tests pass |
| 7 | POS: idempotency, split and configurable payments, tax, shifts, numbering, templates, soft-void, NOT-CONFIRMED, native print | Concurrency (50 parallel sales) and replay tests pass |
| 8 | SSE real-time with live refresh | Cross-instance refresh test passes |
| 9 | Backup engine and UI | Backup/verify/restore round trip and pre-restore safety tests pass |
| 10 | Security pass, logging, dependency cleanup | No secrets in logs (test), redaction tests |
| 11 | Packaging and Windows CI | Green Windows workflow: NSIS + portable smoke, artifacts, checksums |
| 12 | Remaining docs, release notes | All 14 docs present; testing report honest |

Every phase ends with tests, a build check, a regression check against `FEATURE_PRESERVATION_CHECKLIST.md`, doc updates and a commit pushed to `claude/beautiful-einstein-ps972s`.


## 17. As built (after Phase 6) and deviations from the design

| Area | Design said | Built | Why |
|---|---|---|---|
| Electron | (version not fixed) | **Electron 45.2.3** | A currently supported release line |
| SQLite native module | electron-builder rebuild | **better-sqlite3 13.0.3**, whose npm package ships Node-API binaries for all platforms (incl. `win32-x64`) | One binary works in Node (tests) and Electron; no native compiling on build machines; removes a common cause of broken Windows installers |
| Certificate | ECDSA P-256 | **RSA-2048**, self-signed, 5 years, generated with `node-forge` | node-forge (pure JS, no OpenSSL dependency) signs RSA only. Trust is by pinned SHA-256 fingerprint, so the key type does not change the security model. |
| Pinned transport | `net.fetch` + `setCertificateVerifyProc` | Node `tls`/`https` in the main process (`server/lan/pinnedClient.ts`): the fingerprint is checked **on the connected socket before any request byte is sent** | Testable under plain Node (impostor and wrong-pin tests). A bug found during testing showed why this matters: Node skips `checkServerIdentity` for self-signed certificates, so the pin must be enforced explicitly. |
| Private key at rest | DPAPI via `safeStorage` | `safeStorage` async API (`encryptStringAsync`); falls back to an owner-only `key.pem` when encryption is unavailable | The synchronous API is deprecated in Electron 45 |
| Client identity | pairing + pin | pairing + pin + **per-client token** (only its SHA-256 is stored on the host), required by the LAN guard for every non-loopback request; revocable | Lets the host remove a lost laptop without re-keying everyone |
| Certificate renewal | signed hand-over with 14-day grace | **Not built yet.** Renewal = new certificate; clients re-pair (documented in `LAN_SETUP_GUIDE.md` §8). | Deferred; listed as remaining work |
| Discovery | UDP 3748 broadcast | Built (`server/lan/discovery.ts`), answers private-LAN requesters only | Unit-tested over loopback; not testable on a real LAN in this environment |
| JWT secret | random, DPAPI-protected | random 64 bytes in `data/jwt.secret`, owner-only file permissions; the role is always read from the database | DPAPI wrapping of this file is listed for Phase 10 |
| FK enforcement | after approved fixes | **ON** (FK1–FK5, see `FK_AUDIT_REPORT.md`) | n/a |
| Idempotency | `client_txn_id` column on each table | `idempotency_keys` table (key, route, stored result), written in the same transaction as the sale | One mechanism for every route, no table rebuilds; used by sales now, payments/purchases in Phase 7 |
| Real-time updates | SSE | **Built in Phase 8a (server), 8b (front end) and 8c (Customers, Reports, desktop stream timeout and reconnect backoff)**. See "As built in Phase 8a/8b/8c". Billing, Inventory, Customers, Sales Register, Purchases and Reports refresh live; screens outside that list still load fresh data when opened. Physical two-PC verification: PENDING. | Phase order |
| Batch inventory (Phase 6) | §10 | Built as described in §10 "As built in Phase 6". Stock protection is in the database (CHECK + triggers), not only in code. | A missed code path must fail, not silently corrupt stock |
| Stock invariant check | in-transaction + periodic | at startup only, reported, never repaired; the database triggers make a mismatch impossible through normal writes | Periodic check deferred |

### Module map

```
electron/main.ts         lifecycle, single instance, windows, menu, navigation/permission/download policy, IPC handlers
electron/preload.ts      window.braintech (frozen; requires only 'electron'; sandboxed)
electron/connection.ts   app:// protocol: bundled UI + /api proxy over pinned HTTPS, CSP, heartbeat/connection states
electron/backend.ts      utilityProcess supervisor (start, graceful stop, crash restart with backoff, 5-in-2-min stop)
electron/certs.ts        per-installation certificate (generate, encrypted key)
electron/store.ts        data folder selection (ProgramData > LocalAppData; never the install dir), config.json, logs
electron/ipc.ts          channel registry, sender check (app://braintech only), zod argument validation
electron/ui/             setup wizard + Connection & Server Settings (no inline scripts)
server/config.ts         modes, address classification, API protocol version
server/lan/*             tls, pairing, pinnedClient, guard, discovery
server/db/*              adapter, migrations 0001-0011, open (integrity + migrate + FK check), legacy import, transactional routes
server/inventory/*       expiry rules (D3/D5), FEFO planner, batch helpers (guarded take/add, invariant check)
server/seed.ts           optional demo catalogue (no logins); legacy test seed (tests only)
server/security/*        per-install JWT secret
```

### Runtime data layout (as built)

```
<data root>/config.json          mode, host address + pinned fingerprint, encrypted client token
<data root>/data/pharmacy.sqlite (+ -wal/-shm), jwt.secret, backups/ (pre-migration, pre-restore)
<data root>/certs/cert.pem, key.enc (or key.pem)
<data root>/logs/main.log, backend.log
```
