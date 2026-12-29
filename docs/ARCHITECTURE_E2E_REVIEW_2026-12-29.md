# Architecture & Real-Setup End-to-End Review — 2026-12-29

- **Tested commit:** `4381e39` (`4381e3927926fa7441a429160d3037fd6bd9e571`, `main`)
- **Prior audit & fix ledger:** [AUDIT_2026-12-26.md](./AUDIT_2026-12-26.md) · [AUDIT_2026-12-26_FIXES.md](./AUDIT_2026-12-26_FIXES.md)
- **Scope:** Read-only architecture evaluation and stateful production-mode end-to-end verification against `node server.ts`, Docker container build/restart, and GitHub Actions CI. No application code was changed.

## Verdict

**Yes, for a single-node SMB deployment** (hundreds of SKUs, small planning team, low-to-moderate concurrent writes), the end-to-end architecture is sound and every real-setup flow tested on `4381e39` passed cleanly.

**No, if you expect a high-concurrency multi-replica ERP out of the box** — the dual mutation flow, whole-dataset-in-RAM persistence, single-process lockfile, and intentional `501` boundaries on outbound mail/SSO/ERP connectors are real seams to plan around.

---

## 1. Real-Setup End-to-End Test Matrix (`4381e39`)

### Stateful Production-Mode Harness — `14 PASS, 3 GAP, 0 FAIL` (exit `0`)

Run via `node server.ts` with real disk `SCP_DATA_DIR`, `SCP_SIGNUP=invite`, `SCP_REQUIRE_SIGNIN=1`, `SCP_SECRET_KEY`, `SCP_TRUST_PROXY=0`, and `SCP_IMPORT_HOSTS=127.0.0.1` against the `kitchenware_network` dataset (`14` products, `14` locations):

| Area | Status | Time | Verified outcome |
| --- | --- | --- | --- |
| Bootstrap & CSP | **PASS** | `32 ms` | `/api/health=200`, CSP `default-src 'self'` + `script-src 'self' 'sha256-...'`, unauth `/api/examples=401`, `/api/plan=401`, `/api/HEALTH=401`, `first_account=true` |
| Auth & Invite | **PASS** | `129 ms` | First-owner bootstrap signup (cookie + CSRF), uninvited 2nd signup `403`, bad CSRF `403` |
| 2FA & WS Auth | **PASS** | `170 ms` | TOTP enabled (`10` recovery codes), unauth WS rejected `HTTP_401`, replayed 30s TOTP rejected `401`, recovery-code login `200` |
| Onboarding | **PASS** | `152 ms` | `kitchenware_network` validated (`issues=0`, `14` products, `14` locations), malformed `/validate` returned structured `blocking: true`, created company `co-d5303551ea5dd1f6` at `rev=1` |
| RBAC & Scoping | **PASS** | `238 ms` | Authenticated WS `join` ok, viewer `PUT=403`, scoped planner cross-lane `PLT-PUNE->DC-BHIWANDI=403`, planner enabled import `403` |
| Planning Chain | **PASS** | `2670 ms` | `forecast=9` series → `plan=621` orders → `promise=9` lines → `promise/bop` → `schedule` → `sop` → `sop/release` all `200` via `$ref` |
| Source-to-Pay | **PASS** | `1615 ms` | Create/approve/send `PO-00001` → supplier portal price tamper `422` → confirm + dispatch → receive → `/commands` `enter_invoice` (`SI-00001`) → replay `duplicate: true`, payload mismatch `409`, revoked link `401` (`rev=7`) |
| Order-to-Cash | **PASS** | `552 ms` | Deliver `2` of `SO-88121` from `DC-BHIWANDI` → `INV-00001` → paid via `/commands` → planner `POST /restore=403` (`rev=10`) |
| Quality (QM) | **PASS** | `53 ms` | `/api/quality=200` (`lots=0`), `/api/quality/act` `toggle_product` `MG-500@PLT-PUNE=200` |
| Accounting & GST Exports | **PASS** | `187 ms` | Trial balance `200` (`25` vouchers), `gstr1=200`, `tally=200` (no BOM), `tally_bank_detail`/`csv_bank_detail` ok, `einvoice` missing-fields `422` + populated copy reconciles `ItemList === ValDtls` (`0.00`, no BOM, `docs=1`), entity filter `KAN=200`, unknown entity `422` |
| Conflict & Merge | **PASS** | `185 ms` | Stale `PUT=409`, 3-way merge ignoring spoofed `base` preserved both `(Owner)` and `(Stale)` edits (`rev=12`) |
| Honest `501` Boundaries | **PASS** | `9 ms` | `mail`, `supplier-payment-instructions/1/export`, `email/verify`, `sso/link` all return `501` |
| ERP Keys & Sealed Imports | **PASS** | `311 ms` | `x-api-key` `erp/purchase-orders=200`, `erp/stock` replay idempotent (`rev=13`), viewer key write `403`, revoked key `401`, authenticated CSV import dry-run `200`, malformed `302` handled safely (`200` with `messages[0].status === "failed"`, server stayed alive), `paging=501`, disk contains `sealed:2:` with zero plaintext token |
| Ops & Durability | **PASS** | `2783 ms` | `.scp.lock` blocks 2nd instance, `SIGTERM` exits `0` and removes `.scp.lock`, restart preserves `rev=13` + decrypts sealed import token, hot-backup restore `rev=13`, unwritable `SCP_DATA_DIR` `/api/health=503`, disk `570 KB` (`company.json=213 KB`) |
| **GAP 1** | **GAP** | — | Unknown `/api/accounting/export?format=gstr1_csv` silently fell back to `200` `journal-2026-12-28.csv` instead of returning `422` ([commercial.ts](../server/engine/commercial.ts)) |
| **GAP 2** | **GAP** | — | Out-of-band links required (no SMTP / SSO / bank payment file export; all return `501`) — invite, reset, and supplier PO links must be copied manually |
| **GAP 3** | **GAP** | — | No native Tally/Zoho/Shopify/Odoo connectors or paginated HTTP imports (`501`) — CSV/URL pull and ERP push API only |

*(Note: QM coverage in this run verified the `/api/quality` view and `toggle_product` action only; lot creation and usage-decision endpoints were not exercised in this harness.)*

### Container Build & Restart (`docker/Dockerfile`) — **PASS**

- Built cleanly with `docker build -f docker/Dockerfile -t scp-e2e-check .` (exit `0`).
- Ran with named volume `/data` and `SCP_SECRET_KEY`: `/api/health=200`, unauth `/api/examples=401`, signup + created company `co-95351a17704c025c`.
- `docker restart` cleanly logged `SIGTERM: stopping`, rebooted healthy (`health=200`), and preserved `rev=1`.

### GitHub Actions CI (`run 52462315115` on `4381e39`)

| Job | Status | Notes |
| --- | --- | --- |
| `browser` | **success** | `06:11:39Z` → `06:17:07Z` |
| `check` | **success** | `06:11:39Z` → `06:20:11Z` |
| `container` | **success** | `06:20:14Z` → `06:20:56Z` |
| `store` | **stalled (`in_progress`)** | Started `06:11:40Z`, still `in_progress` at `12:09Z` (~5h 58m; previous passing run `51969195974` on `1dbf2ea` finished in `36s`). Stuck on `"Storage and security rules, against Google's own Firestore emulator"` in [scp.yml](../.github/workflows/scp.yml). **Not verified green.** |

---

## 2. Architectural Assessment

### What Is Genuinely Right

1. **Single write gate:** Every company state mutation flows through `commitCompanyDataset` in [records.ts](../server/company/records.ts), centralizing RBAC, location scoping, posted locks, approvals, audit logs, and revision checks.
2. **Isolated pure planning engine:** Heavy calcs execute in `worker_threads` via [pool.ts](../server/api/pool.ts) and [worker.ts](../server/api/worker.ts) with timeouts, memory caps, and disconnect aborts.
3. **Bandwidth-smart `$ref` + patch protocol:** `resolveRefs` in [request.ts](../server/api/request.ts) lets signed-in clients reference server-held revisions and return compact patches when small.
4. **Durable idempotency for atomic commands and ERP ingest:** `/api/companies/:id/commands` ([commands.ts](../server/company/commands.ts)) and ERP message intake ([messages.ts](../server/company/messages.ts)) persist evicted IDs in NDJSON logs (`command_ids.ndjson`, `message_ids.ndjson`), keeping replays safe across restarts and window eviction.
5. **Honest boundaries & hardened defaults:** Unimplemented capabilities return `501` instead of faking success; CSP is hashed per inline script; secrets seal as `sealed:2:` on disk; `.scp.lock`, `SIGTERM` drain, and `503` read-only health work cleanly.

### Seams & Trade-Offs (Prioritized)

1. **Dual mutation flow (primary seam):** Only `12` atomic operations live in server-side idempotent `HERE` in [commands.ts](../server/company/commands.ts) (`sales.pay`, 5 `purchasing.*`, 5 `stock.*`, `transport.settle`). Core operational writes — creating/approving/sending/receiving POs, delivering SOs, creating invoices, QM decisions, releasing S&OP — still use a **2-step client-orchestrated flow** (`POST /api/<action>` returning a mutated whole `Dataset` → `PUT /api/companies/:id`), multiplying round-trips, payload sizes, and `409` conflict retries under concurrent use.
2. **Whole-dataset-in-RAM / single-node lock:** Every company lives in `company.json` + `rev/<n>.json.gz` owned by one Node process (`.scp.lock` prevents horizontal replicas). Well suited for SMBs (`213 KB` here), wrong shape for high-transaction multi-plant ERPs needing row-level SQL transactions and multiple instances.
3. **Top-level `$ref` silently drops sibling fields:** In `resolveRefs` ([request.ts](../server/api/request.ts)), `{ $ref: { ... }, extra: 1 }` replaces `req.body` with `ds` and discards `extra`; callers must nest `dataset: { $ref }`.
4. **Silent export format fallback:** `exportAccounting` ([commercial.ts](../server/engine/commercial.ts)) falls through to `exportAccountingCsv` for any unrecognized `format` (e.g., `gstr1_csv`, `einvoice_json`). It should reject unknown formats with `422`.
5. **Main-thread synchronous engine paths:** `commands.ts` and `askedFor` ([mergePostings.ts](../server/company/mergePostings.ts), `BS-17(b)`) still invoke synchronous engine functions (`runPlan`, etc.) on the Express event loop rather than the worker pool.
6. **Container & CI defaults:**
   - [Dockerfile](../docker/Dockerfile) sets legacy `SCP_STATE_FILE=/data/state.json`, omits `SCP_SECRET_KEY` (operators must inject it or import headers fall back to plaintext with warning), omits `SCP_TRUST_PROXY` (must be set behind reverse proxies / Cloud Run), and pins Node `22.23.4` (`RT-8` vs `@firebase/*` `node>=24.12.0`).
   - [scp.yml](../.github/workflows/scp.yml) omits `timeout-minutes` across jobs, allowing the stalled Firestore emulator `store` job to run until GitHub's 6-hour default cap.
7. **Inconsistent API response shapes:** Easy to trip integrations:
   - `POST /api/accounting/export` returns `{ name, text }` (not `{ filename, content }`)
   - `POST /api/companies/:id/imports` and `GET /api/companies/:id/imports` return `{ jobs, ... }` ([messages.ts](../server/company/messages.ts))
   - `POST /api/companies/:id/members` returns the full member array with `invite_link`
   - `POST /api/companies/:id/keys` returns `{ token }`
   - `POST /api/auth/signin` returns `{ second_step }`
8. **Out-of-band & narrow-publish limits:** Manual copy-paste for invites/resets/PO links (no SMTP), no SSO, no bank payment file export, no native ERP connectors or paginated imports, and scenario `publish` ([commands.ts](../server/company/commands.ts)) is restricted strictly to supplier PO confirmations.

---

## 3. Recommended Follow-Ups

1. Diagnose the stalled `store` Firestore emulator job and add explicit `timeout-minutes` to [scp.yml](../.github/workflows/scp.yml).
2. Return `422` for unknown `format` values in `exportAccounting` ([commercial.ts](../server/engine/commercial.ts)), remove legacy `SCP_STATE_FILE` from [Dockerfile](../docker/Dockerfile), and document/tighten top-level `$ref` sibling handling in [request.ts](../server/api/request.ts).
3. Migrate core PO/SO/QM state-changing actions behind idempotent `/api/companies/:id/commands`.
4. Offload `askedFor` (`BS-17(b)`) and command execution paths from the main thread to the worker pool where latency warrants.
