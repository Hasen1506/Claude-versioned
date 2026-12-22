# End-to-End Read-Only Audit & Independent Falsification Report

**Repository:** `/home/antigravity/Hasen1506/Claude-versioned`  
**Baseline HEAD:** `18c5b3602a7d9f5a9e6183fabbb27f213ee1a7c9` (`feat(industry): add industry profile adapters and adaptive flow ribbon`)  
**Audit Date:** 2026-12-22  
**Mode:** Strictly read-only (zero tracked files edited/created/deleted; no fixes implemented)

---

## Executive Summary & Verification Scorecard

Four parallel domain auditors (`build-tests`, `security-data`, `engine-math`, `frontend-ux`) inspected the repository independently without consulting `docs/END_TO_END_AUDIT.md`. Every P0/P1/P2 finding (and key P3s/GAPs) then underwent an **independent falsification pass** by `@verifier`, re-opening cited `file:line` locations and independently reproducing P0/cross-layer failures in `scratch/verifier/verify_all.mts`. Two severe **cross-layer P0 data-loss bugs** (`BUG-001` and `BUG-002`) were newly uncovered during falsification when correlating frontend callers against server handlers.

### Confirmed Bug Scorecard (Deduplicated)

| Severity | Definition | Count | IDs |
| --- | --- | ---: | --- |
| **P0 — Critical** | Remote crash, auth/authz/tenant bypass, silent data loss, broken core CI/build, wrong money/GL/plan with silent pass | **17** | `BUG-001` – `BUG-017` |
| **P1 — High** | Major workflow, authz, financial truthfulness, solver/invariant, or contract break | **32** | `BUG-018` – `BUG-049` |
| **P2 — Moderate** | Moderate correctness, contract, resilience, timezone, or UX/a11y defect | **42** | `BUG-050` – `BUG-091` |
| **P3 — Low / Hygiene** | Latent fail-open defaults, timing hygiene, config duplication, minor UI defects | **6** | `BUG-092` – `BUG-097` |
| **Total `[BUG][CONFIRMED]`** | | **97** | |

- **Unverified Hypotheses (`[BUG][HYPOTHESIS]`):** 13 (`HYP-001` – `HYP-013`, Section B)
- **Refuted / Downgraded / Scoped Corrections:** 7 entries logged honestly (Section F)
- **Zero-Mutation Proof:**
  ```text
  $ git status --short
  (empty)
  $ git diff
  (empty)
  ```
  (Note: `.scp-data/` created temporarily during `build-tests` test runs was removed before final check.)

### Runtime, Dependency & Baseline Check Status

| Check | Result | Notes |
| --- | --- | --- |
| Runtime | Node `v22.23.5`, npm `12.2.2`, Bun `1.2.14` | CI pins Node `22.23.4`; `firebase@13.4.0` subpackages require `node >=24.12.0` (`EBADENGINE`). |
| `bun install --frozen-lockfile` | **EXIT 1** | `bun.lock:2:22`: `UnknownLockfileVersion: "lockfileVersion": 2`. |
| `npm install --package-lock=false --no-audit --no-fund` | **EXIT 0** | 393 packages installed into gitignored `node_modules/`. npm 12 blocked postinstall scripts for `@firebase/util`, `protobufjs`, `esbuild@0.28.2`, `esbuild@0.25.12`. |
| `npx tsc --noEmit -p tsconfig.server.json` | **EXIT 0** | Excludes `tests/**/*.ts` (scratch NodeNext check found 236 errors in `tests/`). |
| `npm run typecheck --workspace=scp/web` | **EXIT 0** | Passes only via root hoisting because `firebase` is missing from `scp/web/package.json`. |
| `npm run build --workspace=scp/web` | **EXIT 0** | 7.87s (`vendor-firebase` 723.75 kB / gzip 183.90 kB). `vite build --mode pages` exits 0 when hoisted. |
| `npx eslint .` | **EXIT 0** | **Illusion:** `eslint.config.mjs:5` ignores ALL `**/*.{ts,tsx,js,mjs}`; only 3 syntactic rules run on `*.rules`. |
| Full test matrix (29 files, 60s timeout each) | **23 pass / 6 fail** | **375 tests: 369 pass, 6 fail, 0 skip.** `npm test` runs only `server/engine.test.ts` (23/23). |

---

## Scratch Evidence Locations

All raw logs and repro scripts reside outside the repository under `/home/antigravity/.gemini/jetski/brain/v1/default/jetski_remote_agents_3p_devbox/fb00625b-fad4-42bf-8642-1eb91855ccdd/scratch/`:
- `verifier/`: `verify_all.mts`, `verify_out.json` (independent cross-layer, engine P0, security & frontend repros)
- `build-tests/`: `bun_install.log`, `npm_install.log`, `tsc_server.log`, `tsc_web.log`, `build_web.log`, `eslint.log`, `tsc_tests.log`, `tests/matrix.tsv`, `tests/*.log`, `api_contract_diff_v2.json`, `api_diff_v2_summary.txt`, `extract_api_diff.py`, `run_test_matrix.sh`, `live_contract_probe.log`, `live_auth_stub_probe.log`, `node_server_boot.log`
- `security-data/`: `probe.ts`, `probe.log`, `probe-results.json`, `ws-crash-probe.ts`, `ws-crash.log`, `probe-followup.ts`, `probe-followup.log`
- `engine-math/`: `probe_examples_and_conservation.mts`, `examples_out.json`, `probe_lp_solver.mts`, `lp_out.txt`, `probe_finance_currency_cache_edge.mts`, `finance_out.json`, `probe_targeted_round2.mts`, `round2_out.json`
- `frontend-ux/`: `repro.ts`, `repro-ist.txt`, `rg-sweeps.txt`, `pages-sweep.txt`

---

## Section A — Confirmed Bugs (`[BUG][CONFIRMED]`)

### P0 — Critical (17)

#### `BUG-001` — Cross-Layer: `POST /api/companies/:id/merge` ignores `body.patch` → silent data loss on 409 auto-merge + undo wipe
- **Domain:** Cross-Layer (Frontend Store ↔ Governance Engine) — *newly discovered during verification*
- **Locations:** `scp/web/src/state/store.ts:500,530`, `server.ts:1125-1143`, `server/engine/governance.ts:286-303`
- **Trigger:** Any client save receiving HTTP 409 invokes `mergeQuietly()` → `mergeOnServer()` sending `{ patch: makePatch(...), base_revision, clean_only: true }`.
- **Repro:** `npx tsx scratch/verifier/verify_all.mts` (`cross_layer_merge_patch_wipe`)
- **Observed:** HTTP 200 `{ saved: true, report: { summary: "Clean 3-way merge: 0 local and 0 server changes combined without conflicts." }, dataset: { settings: { company_name: "OrigCo" }, location_products: [{ on_hand: 100 }] } }`. Client then executes `adopt(r.dataset, ...)`, clearing undo/redo (`past.length = 0; future.length = 0;`) and discarding `"LocalRenamedCo"` / `on_hand: 777`.
- **Expected:** Server applies `body.patch` onto `base` (or rejects with 409 `{ patch: "unfit" }`, which `store.ts:533` already expects!).
- **Root Cause:** `server.ts` and `governance.ts` never accept or apply `body.patch` and silently default `mineDs = body.dataset ?? c.dataset`, merging server state with itself.
- **Blast Radius:** Complete silent loss of unsaved user edits + undo history on every concurrent-edit conflict.
- **Verified By:** `@verifier` live HTTP probe (`verify_out.json`) + source review.

#### `BUG-002` — Cross-Layer: `POST /api/companies/:id/commands` silently NO-OPs financial/settlement/stock actions while returning `status: "applied"`
- **Domain:** Cross-Layer (Frontend Settlement/Accounts/Stock ↔ Governance Engine) — *newly discovered during verification*
- **Locations:** `scp/web/src/state/settlement.ts:110,184-188`, `scp/web/src/pages/Accounts.tsx:126`, `scp/web/src/pages/ExecutionStock.tsx:22,233`, `scp/web/src/pages/SupplierPaymentInstructions.tsx:74`, `server/engine/governance.ts:588-627`
- **Trigger:** Posting any supplier/customer payment, CAMT.053 import/link/clearing, carrier bill/credit/event, reversal, production WIP cost/settlement, or stock command via `store.postCompanyCommand()` (none send `command.dataset`).
- **Repro:** `npx tsx scratch/verifier/verify_all.mts` (`cross_layer_settlement_cmd_noop`)
- **Observed:** HTTP 200 `{ status: "applied", revision: 2, dataset: <unchanged> }`, `payments_recorded: 0` (company revision stayed `2 -> 2`).
- **Expected:** Server executes `command.kind`/`command.action`/`command.parameters` atomically against `c.dataset` (or returns 400/501 when unsupported).
- **Root Cause:** `runCompanyCommand()` checks only `if (command.dataset && typeof command.dataset === "object")` and otherwise logs and returns `{ status: "applied" }`.
- **Blast Radius:** Entire live payment, bank reconciliation, reversal, WIP settlement, and stock-command UI falsely reports financial postings as applied while persisting nothing.
- **Verified By:** `@verifier` live HTTP probe (`verify_out.json`) + `rg postCompanyCommand` + source review.

#### `BUG-003` — Unauthenticated remote Node process crash via WebSocket malformed cookie or JSON `null` frame (+ HTTP 500)
- **Domain:** Security / Realtime
- **Locations:** `server/realtime.ts:37,137`, `server.ts:199`
- **Trigger:** Unauthenticated WS upgrade with `Cookie: scp_session=%E0%A4%A`, or WS text frame `"null"`; HTTP request with `Cookie: scp_session=%E0%A4%A`.
- **Repro:** `npx tsx scratch/security-data/ws-crash-probe.ts`; `verify_all.mts` (`malformed_http_cookie_status`).
- **Observed:** Both WS cases exit the server process (`EXITED_1` with uncaught `URIError` / `TypeError`); HTTP returns `500 {"detail":"Unexpected server error."}`.
- **Expected:** Reject malformed cookie safely (400 / null token) and ignore non-plain-object WS frames; process stays alive.
- **Root Cause:** Missing `try/catch` around `decodeURIComponent` and missing object-type guard after `JSON.parse` (only `JSON.parse` is inside `try/catch` at `realtime.ts:132-136`).
- **Blast Radius:** Single unauthenticated packet crashes the entire multi-tenant HTTP+WS server.
- **Verified By:** `@security-data` (`ws-crash.log`) + `@verifier` source review + HTTP 500 repro (`verify_out.json`).

#### `BUG-004` — Cross-tenant unauthenticated access to global `versions`, `sop/cycles`, and `tower/items` + `SCP_REQUIRE_SIGNIN=1` unenforced
- **Domain:** Security / Authz
- **Locations:** `server.ts:429-480,827-839,846-918`, `server/state.ts:371,894-978,988-1172`
- **Trigger:** Any anonymous HTTP request when `SCP_REQUIRE_SIGNIN=1`.
- **Repro:** `scratch/security-data/probe.ts` (`require_signin_bypass`); `verify_all.mts` (`anon_plan_under_require_signin`).
- **Observed:** With `SCP_REQUIRE_SIGNIN=1`: anonymous `POST /api/plan` → `200`; `GET/POST /api/sop/cycles` → `200` (and `signed_by` spoofed via `/owner` to `"CFO (spoofed)"`); `signCycleStep` saves company datasets into global `versions` exposed to anon `GET /api/versions` (`[{"company":"Alpha Confidential S&OP"}]`); anon `PATCH /api/tower/items/item-1` → `200` with mass-assigned `{status:"bogus_status",injected_field:"pwn"}`.
- **Expected:** `401` on all routes when `SCP_REQUIRE_SIGNIN=1`, plus tenant-scoped `versions`, `cycles`, and `tower/items`.
- **Root Cause:** `SCP_REQUIRE_SIGNIN` is read only to populate `/api/auth/config` (`state.ts:371,374`); no global auth middleware or tenant key exists on those stores.
- **Blast Radius:** Total cross-tenant confidentiality and integrity compromise of scenarios, S&OP cycles, and Tower worklists.
- **Verified By:** `@security-data` (`probe-results.json`) + `@verifier` source review & HTTP repro (`verify_out.json`).

#### `BUG-005` — 2FA/TOTP completely fake & unenforced + account export/delete skip re-auth + password change keeps old sessions
- **Domain:** Security / Auth
- **Locations:** `server.ts:954-967,1552-1644`, `server/state.ts:411-446,512,528-541,579-595`
- **Trigger:** Enable 2FA via `POST /api/auth/two-step/enable` with `{}`, sign in with password only, disable 2FA / export / delete account with `{}`, or change password without rotating sessions.
- **Repro:** `scratch/security-data/probe.ts` (`auth_2fa_and_account`).
- **Observed:** Enable returns 6 unpersisted recovery codes with zero TOTP verification (`begin` drops secret & ignores password); with both user and company `two_step: true`, `POST /api/auth/signin` returns `200` full session (`second_step: ""`, `needs_two_step: false`); `disable`, `account/export`, and `account/delete` succeed with `{}`; old session remains `200` after password change.
- **Expected:** Real persisted TOTP verification, MFA-gated signin (`second_step`), re-auth on destructive/export actions, and session revocation on password change.
- **Root Cause:** Stubbed auth handlers never persist TOTP secrets/recovery codes or gate signin/account mutations.
- **Blast Radius:** Complete MFA bypass and instant account takeover/deletion from any stolen session.
- **Verified By:** `@security-data` (`probe-results.json`) + `@verifier` source review.

#### `BUG-006` — `SCP_SIGNUP=invite` bypassed + instant pending-invite seat hijacking (including `owner`)
- **Domain:** Security / Auth
- **Locations:** `server/state.ts:386-409`, `server/engine/governance.ts:353`
- **Trigger:** Call `POST /api/auth/signup` when `SCP_SIGNUP=invite`, or register using an invited email before the invitee signs up.
- **Repro:** `scratch/security-data/probe.ts` (`signup_invite_bypass`, `rbac_and_leaks`); `verify_all.mts` (`invite_mode_uninvited_signup_status`).
- **Observed:** With `SCP_SIGNUP=invite`, uninvited signup → `200`; registering `pending-owner@alpha.test` immediately inherits `role: "owner"` on the company with `verified: true`.
- **Expected:** Reject uninvited signups under `invite` mode; bind seats only after email verification and invite token acceptance.
- **Root Cause:** `signUp` checks only `cfg.signup === "closed"` (`state.ts:388`), hardcodes `verified: true` (`:400`), and `c.members` is keyed directly by unverified email.
- **Blast Radius:** Arbitrary unauthorized account creation and instant company owner takeover.
- **Verified By:** `@security-data` (`probe-results.json`) + `@verifier` source review & HTTP repro (`verify_out.json`).

#### `BUG-007` — 4-eyes approval workflow (`c.approval`) bypassed across 6 mutation paths + stale held-change overwrite
- **Domain:** Security / Governance
- **Locations:** `server/state.ts:831`, `server/engine/governance.ts:307,452,498,574,603`, `server/engine/connectors.ts:168,211,252,289,440,768-774`
- **Trigger:** Non-owner planner calls `/merge`, `/commands` (with `dataset`), `/restore`, `/scenarios/:vid/publish`, `/erp/*`, or `/imports/:jid/run` while `c.approval === true`; owner approves an old held change.
- **Repro:** `scratch/security-data/probe.ts` (`approval_bypasses_and_erp`).
- **Observed:** Direct `PUT /api/companies/:id` is held (`saved: false`), yet all 6 alternate paths commit immediately. Approving held change #1 (`base_revision: 1`) at rev 8 silently overwrites company name back to `"Held Edit"`.
- **Expected:** Enforce `c.approval` centrally in `commitCompanyDataset` (or hold all planner mutations) and require CAS `held.base_revision === c.revision` on approval.
- **Root Cause:** Approval gate lives only inside `saveCompany()`; `decideHeldChange()` skips base-revision verification.
- **Blast Radius:** Complete 4-eyes/SoD bypass and silent lost updates on approval.
- **Verified By:** `@security-data` (`probe-results.json`) + `@verifier` source review.

#### `BUG-008` — Cross-Site WebSocket Hijacking (CSWSH) + unauthenticated shared `ds:*` rooms + post-removal WS eavesdropping
- **Domain:** Security / Realtime
- **Locations:** `server/realtime.ts:42-49,104,124-125,139-148,181-194`, `scp/web/src/App.tsx:158`
- **Trigger:** Open `/ws/collab` from `Origin: https://evil.example` with victim cookie; join `ds:<company_name>` anonymously; remove an active member from a company.
- **Repro:** `scratch/security-data/probe.ts` (`ws_and_health`), `probe-followup.ts`.
- **Observed:** Evil-origin WS joins `company:<cid>`; anonymous clients join shared `ds:<company_name>` rooms and spoof `dataset:updated` / `plan:rippled` broadcasts; removed member `b@test.local` still receives `dataset:updated` broadcasts (`removed_member_received_cswsh_spoofed_broadcast: true`) and can still send `cursor:page` (note: dynamic role check at `realtime.ts:199-204` *does* block removed members from *sending* `dataset:updated`).
- **Expected:** Validate `Origin` on WS upgrade, authenticate/isolate `ds:*` rooms, and evict sockets from rooms on member removal/signout/session expiry.
- **Root Cause:** No `verifyClient`/Origin check on `WebSocketServer`; `companyIdFromRoom` returns `null` for `ds:*`; no room revocation hook exists.
- **Blast Radius:** Cross-origin presence/notification hijacking, anonymous spoofing on local twins, and ongoing data-change leaks to ex-members.
- **Verified By:** `@security-data` (`probe-followup.log`, msg #10) + `@verifier` source review.

#### `BUG-009` — Silent GL double-counting + unconverted GR FX + masked TB imbalance + discount inflating Cash `1100`
- **Domain:** Engine / Finance
- **Locations:** `server/engine/commercial.ts:1304-1315,1346,1440,1453,1462,1513,1583`
- **Trigger:** Receive goods (`postActual("receive")`) and call `buildAccountingView()`; post multi-currency supplier invoices with fractional FX rates; record payment with early-payment `discount > 0`.
- **Repro:** `npx tsx scratch/verifier/verify_all.mts` (`engine_gl_double_count`, `engine_fx_tb_masked`, `engine_discount_cash`); `engine-math/finance_out.json`, `round2_out.json`.
- **Observed:**
  - After receiving `10 @ 50` onto `100` on-hand (`on_hand = 110`), Inventory `1400` DR is **`6000`** instead of **`5500`** (opening stock posts post-mutation `on_hand`, then movements replay onto `1400`).
  - `10 × $0.0001 × 83.3333`: DR `2110 = 0.1`, CR `2100 = 0.08`, **`diff = 0.02`**, yet Trial Balance `checks[0].ok === true` (tolerance `<= 0.05` at `:1583`).
  - `amount: 25, discount: 5` at FX `83.3333` credits Cash `1100` **`2500`** instead of **`2083.33`**.
  - `commercial.ts:1346` leaves receipt `docAmt` unconverted while `:1462` FX-converts `lineInvAmt`, creating bogus FX PRD/MAP variances.
- **Expected:** Opening balance excludes movements already replayed; consistent FX conversion and discount account; strict balanced TB check.
- **Root Cause:** Mixed pre-/post-movement balances, missing FX on GR value, `p.amount + p.discount` posted to Cash `1100`, loose `<= 0.05` TB check.
- **Blast Radius:** Corrupted General Ledger, Trial Balance, cash balances, and Tally XML exports.
- **Verified By:** `@engine-math` + `@verifier` independent repro (`verify_out.json`).

#### `BUG-010` — Empty-coefficient infeasible LP row silently dropped → returns `"optimal"`
- **Domain:** Engine / Solver (HiGHS LP)
- **Locations:** `server/engine/lp.ts:184`
- **Trigger:** Add an LP constraint whose coefficient map is empty with violated bounds (e.g., `0 >= 10` or `0 <= -5`).
- **Repro:** `npx tsx scratch/verifier/verify_all.mts` (`engine_lp_empty_row`); `engine-math/lp_out.txt`.
- **Observed:** `{ status: "optimal", objective: 0, x: [0] }`.
- **Expected:** `status: "infeasible"`.
- **Root Cause:** `if (r.coefs.size === 0) continue;` skips feasibility check on constant rows.
- **Blast Radius:** Any degenerate/zero-resource constraint (e.g., CO₂ cap or demand row with no active variables) silently reports fake optimality.
- **Verified By:** `@engine-math` + `@verifier` independent repro (`verify_out.json`).

#### `BUG-011` — MILP `bigM` chokes multi-unit BOM components (60% fake lost sales)
- **Domain:** Engine / S&OP Solver
- **Locations:** `server/engine/sop.ts:338-342,397,449`
- **Trigger:** Enable MILP setups/MOQ on a BOM where component requirement per bucket exceeds `2 * totalHorizonDemand` (e.g., 1,000 FG × 10 RM/FG = 10,000 RM).
- **Repro:** `scratch/engine-math/probe_lp_solver.mts` (`PROBE4_MILP_BIGM_STARVATION` in `lp_out.txt`).
- **Observed:** LP sells `1000` (`fill = 1`), MILP buys only `[2000, 2000]` RM and sells `400` (`lost = 600`, `fill = 0.4`).
- **Expected:** MILP `bigM` scales per item/BOM-explosion upper bound so feasible component purchases are never artificially capped.
- **Root Cause:** Single global `bigM = Math.max(1000, totalFGDemand) * 2` applied to raw-material `buy`/`make` rows.
- **Blast Radius:** Silently under-plans multi-unit BOM industries and fabricates severe lost sales.
- **Verified By:** `@engine-math` (`lp_out.txt`) + `@verifier` source review.

#### `BUG-012` — Payment guards missing + negative/zero amount silently pays FULL invoice
- **Domain:** Engine / Finance
- **Locations:** `server/engine/commercial.ts:636-655,1122-1143`
- **Trigger:** Call `purchasingAction("pay_invoice")` or `salesAction("pay")` with `amount <= 0`, or against cancelled, 3-way-match-blocked, or credit-memo/credit-note documents.
- **Repro:** `npx tsx scratch/verifier/verify_all.mts` (`engine_neg_pay_cancelled`).
- **Observed:** On `cancelled: true, blocked: true` `SINV-1` (`100` INR) with `amount: -100`, returns `{ ok: true, message: "Recorded payment of 100 on SINV-1.", paid_amount: 100 }`. Discounts (`si.discount`/`inv.discount`) are also ignored in `due`.
- **Expected:** Reject negative/zero amounts, cancelled/blocked invoices, and credit documents; deduct invoice discounts from `due`.
- **Root Cause:** Ternary `req.amount != null && req.amount > 0 ? Math.min(due, req.amount) : due` treats non-positive numbers as "pay full due", with no status/kind guards.
- **Blast Radius:** Erroneous full settlement of cancelled/blocked/typo'd payments.
- **Verified By:** `@engine-math` + `@verifier` independent repro (`verify_out.json`).

#### `BUG-013` — Inter-DC transfer outflows dropped in ATP → 2× physical stock double-promised
- **Domain:** Engine / Order Promising (ATP)
- **Locations:** `server/engine/planning.ts:757` (vs `server/engine/core.ts:1561`)
- **Trigger:** `100` units on hand at `PLT`, one SO for `100` at `PLT` and another SO for `100` at downstream `DC` served by transfer from `PLT`.
- **Repro:** `scratch/engine-math/probe_finance_currency_cache_edge.mts` (`atp_transfer_double_count` in `finance_out.json`).
- **Observed:** `total_physical_stock: 100`, **`total_promised_confirmed: 200`**, `total_on_time: 200`.
- **Expected:** Only `100` units promised on time across the network.
- **Root Cause:** `core.ts:1561` creates transfer requirements with `kind: "transfer"`, while `buildAtpLedgers` skips every row where `req.kind !== "dependent"`.
- **Blast Radius:** Systematic double-promising in multi-echelon networks.
- **Verified By:** `@engine-math` (`finance_out.json`) + `@verifier` source review.

#### `BUG-014` — Assembly `scrap_rate` inflates closing good inventory (phantom stock)
- **Domain:** Engine / MRP Core
- **Locations:** `server/engine/core.ts:1376,1618-1619,1668`
- **Trigger:** Production source with `scrap_rate: 0.5`, demand `100` in Bucket 0 and `100` in Bucket 1.
- **Repro:** `npx tsx scratch/verifier/verify_all.mts` (`engine_scrap_phantom`).
- **Observed:** `MO-0001` qty `200`, `b0_closing: 100`, `b1_closing: 0`, **no order planned for Bucket 1**.
- **Expected:** Scrap-adjusted `200` starts yield `100` good units → `b0_closing: 0`, Bucket 1 plans another `200`.
- **Root Cause:** Grossed-up `qty` is added un-discounted directly to `supplies` and `plannedQty`.
- **Blast Radius:** Severe under-planning and hidden stockouts for any manufacturing SKU with `scrap_rate > 0`.
- **Verified By:** `@engine-math` + `@verifier` independent repro (`verify_out.json`).

#### `BUG-015` — Hardcoded 2-decimal currency rounding corrupts JPY (0-dec) & KWD (3-dec) across entire stack
- **Domain:** Cross-Layer / Currency Precision (Server Engine + Connectors + Frontend)
- **Locations:**
  - Server Engine: `server/engine/commercial.ts:35-37,1281,1594,1674,1748,1779`
  - Connectors: `server/engine/connectors.ts:942,949,956` (`pain.001`)
  - Frontend: `scp/web/src/lib/format.ts:34,52-57`, `sodoc.ts:29,58-61,148,151,195`, `icinvoicedoc.ts:23-24`, `msmeModel.ts:225,367-368`, `Accounts.tsx:112-113,146`, `CarrierBillEvents.tsx:48-49,55,110,115,139`, `BuyingPay.tsx:512`, `Selling.tsx:120,144,568,635-640`, `BillingStudio.tsx:154,198,738`, `Group.tsx:203,207`, `SupplierBankWorklist.tsx:172`, `CarrierBankWorklist.tsx:184`
- **Trigger:** Any KWD or JPY invoice, payment, WIP posting, carrier bill, bank statement, or ISO 20022 XML export.
- **Repro:** `verify_all.mts` (`engine_currency_decimals`, `frontend_checks`); `frontend-ux/repro.ts` #5/#6.
- **Observed:** KWD invoice `1.125` → `kwd_sales_total: 1.13`, `kwd_paid_amt: 1.13`; JPY `3 * 105 * 1.1` → `jpy_tax: 31.5`, `jpy_total: 346.5`; `hasMoney(0.0001, "JPY") === true`, `hasMoney(0.0004, "KWD") === true`; `exactMoney(1234567, "USD") === "$12,34,567.00"` (Indian grouping); `Accounts.tsx` (`*100`/`/100`) is 100× wrong for JPY and 10× wrong for KWD; `CarrierBankWorklist.tsx:184` hardcodes `/ 100` and `SupplierBankWorklist.tsx:172` uses company factor instead of `row.currency`.
- **Expected:** Single ISO-4217 minor-unit exponent (`JPY=0`, `USD/EUR/INR=2`, `KWD=3`) and currency-appropriate locale formatting everywhere.
- **Root Cause:** Scattered `round2`, `*100`, `/100`, `.toFixed(2)`, `0.005`, `0.01`, and `en-IN` formatters.
- **Blast Radius:** Systemic monetary rounding corruption and bank-file rejection for non-2-decimal currencies.
- **Verified By:** `@engine-math`, `@frontend-ux`, `@security-data`, and `@verifier` (`verify_out.json`).

#### `BUG-016` — Engine cache mutation poisoning + missing DAG dependencies (`promising`, `events`/`npi`/`overrides`/`family_overrides`)
- **Domain:** Engine / Cache
- **Locations:** `server/engine/cache.ts:42-60,121-127`
- **Trigger:** Mutate any object returned by `runPlan(ds)` (or toggle `ds.promising.*` / add promo `events` and re-run `runPromise` / `runForecast`).
- **Repro:** `npx tsx scratch/verifier/verify_all.mts` (`engine_cache_poison`); `engine-math/round2_out.json`.
- **Observed:** Mutating `p1.kpis.total_cost = 999999` causes subsequent `runPlan(ds)` calls to return `999999` (expected `0.35`). Toggling `promising` flags to `false` returns stale `10` (fresh `0` in `round2_out.json:4-8`).
- **Expected:** Immutable/cloned cache entries and complete dependency slices covering all fields read by each engine namespace.
- **Root Cause:** Cache stores and returns live object references directly; `ENGINE_DEPENDENCIES.promise` omits `promising` and `inventory` omits `events`/`npi`/`overrides`/`family_overrides`.
- **Blast Radius:** Silent cross-request cache poisoning and stale planning/forecasting results.
- **Verified By:** `@engine-math` + `@verifier` independent repro (`verify_out.json`).

#### `BUG-017` — Broken CI workflows, `gen:api`, `playwright.config.ts`, `build_examples.py`, and missing `firebase` in `scp/web/package.json`
- **Domain:** Build / CI / Supply Chain
- **Locations:** `.github/workflows/scp.yml:17-103`, `.github/workflows/pages.yml:36-43`, `scp/web/package.json:11,14-20`, `scp/web/package-lock.json`
- **Trigger:** Run any CI job (`scp.yml`, `pages.yml`), `npm run gen:api --workspace=scp/web`, `python3 scp/examples/build_examples.py`, or `npm ci` inside `scp/web/`.
- **Repro:** `python3 scp/engine/scripts/dump_openapi.py` (ENOENT); `python3 scp/examples/build_examples.py` (`ModuleNotFoundError: No module named 'scp'`).
- **Observed:** `scp/engine/` holds only `requirements*.lock` (no Python code, `pyproject.toml`, `scripts/`, `tests/fixtures/`, or `scp/Dockerfile`). `scp.yml` `paths:` ignores `server.ts`, `server/**`, `tests/**`, `package.json`, `firestore.rules`. `scp/web/package.json` and `scp/web/package-lock.json` do NOT list `firebase`, yet `scp/web/src/lib/firebase.ts:3,11,27` imports it. 52 E2E specs cannot boot; `accounts.spec.ts:485` and `carrier-bank.spec.ts:170,235,308,375` reference deleted `camt053-*.xml` fixtures.
- **Expected:** CI runs Node/TS build, server/web/test typechecks, tests, and Playwright against `node server.ts`; `scp/web` declares all its direct dependencies.
- **Root Cause:** Repository migrated from Python/FastAPI to Node/Express without updating CI, lockfiles, `gen:api`, container build, or E2E config.
- **Blast Radius:** Total CI/CD blindness and broken standalone GitHub Pages builds.
- **Verified By:** `@build-tests` + `@verifier` file inspection (`scp.yml`, `pages.yml`, `scp/web/package.json`).

---

### P1 — High (32)

| ID | Domain | File:Line | Verified Summary & Repro Evidence |
| --- | --- | --- | --- |
| `BUG-018` | Security/CSRF | `server.ts:204-208,296-314,940-967` | `X-CSRF-Token` is issued/sent (`client.ts:152`) but never verified; missing `Origin` passes; dummy `Authorization: NotBearer x` (or dummy `X-API-Key`/`X-Portal-Token`) skips Origin check while `sessionTokenOf` falls back to cookie; login CSRF allowed on `/api/auth/signin` (`probe-results.json`: `csrf_bypass`). |
| `BUG-019` | Security/SSRF | `server/engine/connectors.ts:324-393,699-710` | DNS lookup (`:385`) separate from `fetch()` (`:704`) (no IP pinning / TOCTOU rebinding); `isBlockedIp` misses IPv4-compatible/NAT64/6to4 IPv6 (`http://[::7f00:1]/`, `[64:ff9b::127.0.0.1]`, `[2002:7f00:0001::]` all `ALLOWED`); `clearTimeout(timer)` (`:705`) runs **before** `await resp.text()` (`:707`), leaving body reads unbounded (`probe-results.json`). |
| `BUG-020` | Security/DataLoss | `governance.ts:24-42,276,301`, `server/state.ts:597-612` | `MERGE_LISTS` and `AUDITED_LISTS` omit ~30 collections (`production_sources`, `sales_orders`, `invoices`, `supplier_invoices`, `contracts`, `batches`, `quality_lots`, etc.; both list non-existent `boms`). Editing `production_sources` + `invoices` reports `"0 local and 0 server changes"`, resets both, and logs `fieldChanges = 0` (`probe-followup.log`). `mergeCompany` also trusts caller-supplied `body.base`; `renumbered` always `[]`. |
| `BUG-021` | Security/Persist | `server/state.ts:238,254-350` | `state.json` stores plaintext live session tokens, written with mode `0644` (no `0600`/`0700` or `fsyncSync`); `persistStateNow()` silently catches all errors; `hydrateStateFromDisk()` clears Maps before looping so mid-array corruption returns `false` leaving partial companies (`co1:true, co2:false`) with no log/backup (`probe-results.json`, `probe-followup.log`). |
| `BUG-022` | Security/RBAC | `governance.ts:334,347-349,359-360`, `server.ts:1191,1334,1418,1504`, `state.ts:579-595` | Invalid role `"read_only_invalid"` fails open to `"planner"`; authenticated `viewer` reads pending owner `invite_link` token, mail body `"Secret financials"`, `/keys`, and `/imports`; `places`/`families` scopes unenforced; sole owner deleting account leaves company ownerless with only a `viewer` (`probe-results.json`, `probe-followup.log`). |
| `BUG-023` | Security/ERP | `server/engine/connectors.ts:127-301,423-452` | No `message_id` idempotency; unknown `kind` (`"scrap"`) treated as positive receipt (posting twice turns `on_hand` `10 -> 20`); missing `(loc,prod)` fakes `"applied"`; `acknowledgeErpOrders` marks nonexistent orders `"applied"`; `qty: 1e309` passes `!(qty > 0)` as `Infinity` (`probe-results.json`). |
| `BUG-024` | Security/Payments | `server/engine/connectors.ts:812-866,898-984`, `server.ts:1538` | `pain.001` falls back to hardcoded `DE89370400440532013000` / `NL91ABNA0417164300` / `10000.00`, accepts `1e309` (`<CtrlSum>Infinity`), logs caller-supplied `debtorName` as audit actor, marks `"sent"`; no SMTP client exists yet setting `SMTP_HOST` marks mail `"sent"` (`probe-results.json`). |
| `BUG-025` | Security/Portal | `server/engine/portal.ts:115,273-307,328-350,415-425,430-440,535-559` | Empty `supplier: ""` link exposes orphaned receipts (`RCP-ORPHAN`); unapproved PO hidden in view yet `/api/portal/order?po=PO-UNAPP` returns 200 XML; invalid `parts` (`qty: -5`) returns 200 `"Confirmed 1 order line."` with `confirmations: []`; unbounded over-dispatch (`999999` on 10-unit PO); `cancel_notice` cancels already-received ASN (`probe-results.json`). |
| `BUG-026` | Security/Realtime | `server/realtime.ts:54,149-175,206-214,223`, `server.ts:338` | Unauth `GET /api/health` leaks `realtime.by_room` company IDs; unauth room peer can pre-seed global `seenEvents` to suppress company broadcasts; attacker overwrites victim `clientId` & spoofs `name`/`byName`; same socket rejoining room with new `clientId` leaks ghost peer permanently (`probe-results.json`). |
| `BUG-027` | Security/DoS | `governance.ts:610,622`, `state.ts:834-847`, `connectors.ts:117`, `portal.ts:590` | `c.commands` stores full dataset in BOTH `payload` and `result` × 200 (~400 copies/company); unbounded `heldChanges` (each clones up to 50 MB body); synchronous full-file `persistStateNow()` fires on GET endpoints (`probe-results.json`). |
| `BUG-028` | Contract/Auth | `server.ts:1620-1644`, `client.ts:103,532,594-605`, `Account.tsx:659,692` | `GET /api/auth/sso/start` & `POST /api/auth/reset` return `404`; `sso/link`, `invites/accept`, `adopt`, and `signin/second` return shapes incompatible with `client.ts` (`Account.tsx:692` sets `location.href = undefined`; `:659` reads `m.name` as `undefined`). Verified in `live_auth_stub_probe.log` & `verify_out.json`. |
| `BUG-029` | Build/Tests | `package.json:15`, `tests/phase4_10x.test.ts:251` (+5 others) | `npm test` runs only `server/engine.test.ts`, hiding 6 failing files out of 29: `phase4_10x.test.ts:251` (real regression: `runImportJob` is `async` and unawaited), `phase5_10x.test.ts:53`, `phase7_10x.test.ts:19` (8 vs 12 packs), `phase8_10x.test.ts:57` (15,967ms vs 10s), `sapinaxis_100plus_audit.test.ts:450`, `sapinaxis_s4hana_depth.test.ts:143` (`matrix.tsv`). |
| `BUG-030` | Engine/Analytics | `server/engine/analytics.ts:144-149,485,2362` | `reconciliation.lines` omits `handling_cost`, copies `plan` into `sources`, and hardcodes `difference: 0` & `reconciled: true`. On `kitchenware_network`: `total_plan=72,328,788.39`, `sum_lines_plan=71,800,695.39`, **gap `528,093`**, `reconciled=true` (`verify_out.json`). Scenario proof `:2362` trusts this flag. |
| `BUG-031` | Engine/Finance | `commercial.ts:229,359,713`, `verticals.ts:860-870` | Credit memos (`SINV-CM`) never reduce AP `open_value` and *add* to `spend.spent`; customer credit note `CN1` (`200`) reported as `open_receivables: 200` (`finance_out.json`, `round2_out.json`). |
| `BUG-032` | Engine/Tax | `server/engine/commercial.ts:1725,1801-1803,1817,1851,1885,1891,1894` | GSTR-1 exports cancelled invoices (`INV-CANCEL`); E-Invoice hardcodes `27AABCU9603R1ZM`, PIN `411001`/`400001`, HSN `84818090`, and defaults B2C `buyerStateCode = sellerStateCode` (charging CGST+SGST on inter-state Tamil Nadu sale from Maharashtra). |
| `BUG-033` | Engine/Execution | `execution.ts:41,352-378`, `planning.ts:1898-1899` | `postActual("ship")` never decrements `rec.qty` or checks stock (infinite duplicate shipping of `TR-1`); scrapping `100` from `20` clamps `on_hand=0` while logging `qty=100`; `runActuals` hardcodes `difference=0` (`finance_out.json`). |
| `BUG-034` | Engine/MRP | `server/engine/core.ts:503,956-959` | Cyclic BOM (`A <-> B`) yields `validate_blocking: false`, `issues: []`, hardcoded `cycles: []`, `plan_ok: true`, and silently drops explosion beyond cycle (`finance_out.json`). |
| `BUG-035` | Engine/S&OP | `server/engine/sop.ts:638-645,1035,1103` | 1-day `capacity_changes` outage (`units: 0`) wipes entire month capacity (`~168h -> 0h`); `economics.profit` subtracts virtual `lost_penalty` (`-10,000` on 0 sales) (`lp_out.txt`). |
| `BUG-036` | Engine/LP | `server/engine/lp.ts:351,412` | Equality RHS ranging overrides `{lo: row.lo, hi: newHi}`, converting `=` into a range constraint (`rhsUp: null, rhsDown: 50`); `leRow` gives `49.6` vs `50`; `iterations` is just active variable count (`lp_out.txt`). |
| `BUG-037` | Engine/Schedule | `server/engine/schedule.ts:128-130,275-285,1414-1453,1486-1489` | Simulated Annealing hardcodes `status: "optimal"` and `model_bound = objective * 0.97`; `allowOvertime` compares `kpis.objective` without adding `otCost` (`otCost` only read after winning at `:1451`); 3×8h shifts starting 06:00 clip at midnight (`[6,24]` = 18h); `compSupplyEvents` never decrements across orders (`round2_out.json`). |
| `BUG-038` | Engine/WMS/JW | `server/engine/operations.ts:807,1289,1580,1599-1607` | Pick wave allocates from `stock_type: "blocked"` bin; `getOutsideParts` uses `1 + scrap` (`120` vs `125` at 20% scrap); `back_unused` and `cancel` fail to restore `lp.on_hand` (`finance_out.json`). |
| `BUG-039` | Engine/Risk | `server/engine/risk.ts:263-269,328,413,499` | Skips `applyForecastConsumption` (double-counts forecast + SO: `100 -> 200`); at 0 shocks `baseline.margin=9800` vs `mean=9908.5` (`0.04` vs `0.03` holding factor); all driver shares fake `25%` (`finance_out.json`). |
| `BUG-040` | Engine/QM | `server/engine/quality.ts:342-359,476-493` | `createQmLot(..., qty: 100, add_stock: false)` inflates `on_hand` from `50 -> 100`; rework spawns `RWK-0001` without clearing `blocked_qty` on receipt (`finance_out.json`). |
| `BUG-041` | Engine/CTP | `server/engine/planning.ts:893-907,921` | `getCtpAvailHours` uses `resourceHoursPerDay(r)` ignoring `capacity_changes` (`units: 0` still confirms 500h work on `2027-12-03`), and smears load across weekends then deducts only workdays (`round2_out.json`). |
| `BUG-042` | Engine/MRP | `server/engine/core.ts:1046-1071` | `allocateMakeCapacity` picks alternative resource `ALT` independently per step without accumulating pending `altPick` load (two 3h ops double-book 4h `ALT` at 150%). |
| `BUG-043` | Engine/Data | `server/industryPacks.ts:209-212` | `pharma_cold_chain` movements define `kind: "receipt"` instead of `type: "receipt"`, silently ignored by valuation/GL/WMS (`examples_out.json`). |
| `BUG-044` | Frontend/Truth | `scp/web/src/lib/towerTrends.ts:109-189`, `Tower.tsx:164-188,264-270` | Synthesizes 30-day sine/cosine + hash KPI trend when `kpi.trend` has `<2` real points and displays it as `"30-day historical performance trend"` with zero disclosure (`verify_out.json`: 30 fake points `0.8808..0.9113`). |
| `BUG-045` | Frontend/API | `scp/web/src/pages/ExecutiveBrief.tsx:106-120` | Raw `fetch("/api/risk/simulate")` bypasses `api/client.ts` (`VITE_API_ORIGIN`, auth/CSRF/headers/`clean(ds)`/`unpackRows`) and swallows all errors in empty `catch {}`. Breaks cross-origin Pages deploys silently. *(Deduped across `frontend-ux` & `build-tests`.)* |
| `BUG-046` | Frontend/Tax | `scp/web/src/pages/BillingStudio.tsx:154-160` vs `commercial.ts:1013-1037` | Preview calls `lineRate()` (includes product `tax_rate`) and defaults empty INR `split` to `"cgst_sgst"`, while server ignores product/line `tax_rate` and assigns `"igst"` if either place is missing/different. |
| `BUG-047` | Frontend/Import | `erpWorkbook.ts:22-26,180-189,285,333,345,396,446-455`, `masterClean.ts:105,113,148,165,424,519-540` | Forces MM/DD (`"14/09/2026"` → `"2026-14-09"`, `"05/09/2026"` swapped); `autoHygiene=true` silently injects `price: 1200`, `standard_cost: 450`, median LTs, synthetic lanes; `DEM-${len+1}` collisions; drops alt lane modes; maps `selling_price` as PO cost (fallback `100`); unknown product type → `"FG"`; partial `applyMasterRepairs` JSON-roundtrips unrelated `NaN` → `null` (`repro.ts` #4, #13). |
| `BUG-048` | Frontend/Export | `scp/web/src/lib/tabular.ts:74-83`, `BillingStudio.tsx:269` | `download()` unconditionally prepends UTF-8 BOM (`\uFEFF`) to JSON/XML/HTML downloads, breaking `JSON.parse()` on E-Invoice JSON (`repro.ts` #2). |
| `BUG-049` | Frontend/State | `scp/web/src/state/settlement.ts:201-212,217` | `post()` awaits async SHA-256 `pendingDetails()` before checking `pending()`/`remember()`, allowing double-click to mint two distinct UUIDs; `retry()` runs unguarded `JSON.parse(attempt.details)`. |

---

### P2 — Moderate (42)

| ID | Domain | File:Line | Summary |
| --- | --- | --- | --- |
| `BUG-050` | Security/Contract | `server.ts:856-876`, `state.ts:951-978`, `client.ts:641-658` | `PUT /api/versions/:id`, branch/discard/promote ignore `If-Match` (`"bogus-stale-etag"` → 200) and accept `status: "discarded"` (`live_contract_probe.log`, `probe-followup.log`). *(Deduped.)* |
| `BUG-051` | Security/Gov | `server/engine/governance.ts:559-583,602-604` | `publishScenarioToCompany` ignores `plan_sha256` & reads global `versions`; `runCompanyCommand` bypasses `normalizeDataset()`. |
| `BUG-052` | Security/Valid | `connectors.ts:871`, `server.ts:885,889,899,917,989,1004,1137-1138` | `updateReminderSettings` spreads raw `req.body` onto `c.reminders`; unvalidated dataset routes throw 500 (`POST /api/compare {}` → 500 in `probe-followup.log`). |
| `BUG-053` | Security/HTTP | `server.ts:245-253,281` | `trust proxy: 1` lets direct HTTP clients spoof `X-Forwarded-Proto: https`, flipping cookies to `SameSite=None; Secure; Partitioned` (breaks plain-HTTP persistence). |
| `BUG-054` | Security/Firebase | `firestore.rules:43-45`, `firebase.ts:63-89,233-237`, `SaveStatus.tsx:39` | Rules lack email regex & `data.email == request.auth.token.email` binding (blueprint drift); `handleFirestoreError` logs/throws PII (`userId`, `email`, `providerInfo`); `listCloudCompanies` uses `limit(25)` without `orderBy`; topbar "Save to Cloud" calls `saveCloudCompany` without `existingId` (creates duplicate docs). |
| `BUG-055` | Build/Pages | `scp/web/src/pages/SupplierPortal.tsx:76` | Displays `{location.origin}{API}/api/portal/message`, double-prefixing origin on cross-origin Pages builds (`VITE_API_ORIGIN`). |
| `BUG-056` | Build/Lockfile | `bun.lock:2`, `scp/web/package-lock.json` | `bun.lock` uses `lockfileVersion: 2` (unreadable on Bun 1.2.14); dual-lockfile drift (`@types/react` 18.3.32 vs 18.3.31; `firebase` missing in web lockfile). |
| `BUG-057` | Build/Runtime | `package.json:22`, `npm_install.log` | `firebase@13.4.0` subpackages require `node >=24.12.0` vs VM `v22.23.5` and CI `22.23.4`. |
| `BUG-058` | Engine/MRP | `server/engine/core.ts:1672-1693` | MTO `projected_on_hand` and `holding_cost` frozen at `startOnHand` despite `order_stock` changing (`finance_out.json`). |
| `BUG-059` | Engine/MRP | `server/engine/core.ts:222,1509` | `scrap = 1.0` explodes dependent demand 100× (`10` FG → `1000` RM) (`round2_out.json`). |
| `BUG-060` | Engine/Calendar | `server/engine/core.ts:111-118` | `buildBuckets(..., "month")` uses 30-day chunks (duplicates `"2026-01"`, skips Feb). |
| `BUG-061` | Engine/FX | `server/engine/core.ts:87-95` | `fxRateOf` silently returns `1` for unknown currencies (`KWD` vs `INR` → `1`). |
| `BUG-062` | Engine/ABC | `planning.ts:570`, `forecast.ts:940` | ABC skips `"A"`/`"B"` when #1 SKU > 80% share (`99.9%` SKU tagged `"C"`). |
| `BUG-063` | Engine/Forecast | `forecast.ts:952,1437` | `runValueAdd` fake naive error=0 on period 0; weekly history not bucketed by week (`2026-09-01` & `02` treated as 2 weeks). |
| `BUG-064` | Engine/S&OP | `server/engine/sop.ts:1170-1227` | `releaseSop` double-counts SOs (`40 + 100 = 140`) and writes unread `stock_targets` (0 readers in `server/engine/`). |
| `BUG-065` | Engine/Analytics | `analytics.ts:860-866,952-953` | Control Tower hardcodes `dso=30`, `dpo=30` (ignores `Net 90`/`Net 60`); includes cancelled orders in OTIF denominator. |
| `BUG-066` | Engine/Analytics | `analytics.ts:2248-2251` | Cycle counts report fake `accuracy: 1, difference_value: 0` on adjusted items (`-25` diff). |
| `BUG-067` | Engine/DemandIntel | `demandIntel.ts:264,808-812,906` | Fabricated `estimated_wape_gain_pp: 0.8` / `3.9` on 0 history/delta + hash-based "independent" aggregate forecast. |
| `BUG-068` | Engine/Variants | `variants.ts:573-580` | `commitVariantOrder` creates lane without `modes` → skipped by S&OP; MRP uses default `3d` instead of `2d`. |
| `BUG-069` | Engine/WhatIf | `analytics.ts:1522` | `supplier_out` fails to drop open POs keyed by `PUR-*` source ID. |
| `BUG-070` | Engine/Cycle | `cycle.ts:150,219-223` | Passes `d.location` as `customerId`; synthetic linear `stock_value`; margin rounding drift `-0.01` on `aerospace_mro_spares`. |
| `BUG-071` | Engine/Verticals | `verticals.ts:331,1336` | Expiry fallback multiplies `0.5 * on_hand` per batch (>100%); CO2 factors (`8.5` air / `1.25` truck) ~10× `playbooks.ts`/`sop.ts`. |
| `BUG-072` | Engine/Inventory | `planning.ts:40-53` | `normInvApprox` step function returns `z=0.67` at `SL=0.50` (`single_ss=7` vs `core.ts` `0`). |
| `BUG-073` | Frontend/XLSX | `scp/web/src/lib/tabular.ts:49-63,110-123,131-151` | `sanitizeCsvCell` omits LF (`\n=cmd...` untouched, `verify_out.json`); `readXlsxWorkbook` lacks zip-bomb/XML `<parsererror>`/bounds guards; `/[dy]/i` flags `#,##0 USD`/`JPY` as dates; `colIndex("a1")===32`. |
| `BUG-074` | Frontend/Import | `scp/web/src/lib/importer.ts:184-187,247-251,317` | `scrap %` `"1"` → `1` (100%) while `"2"` → `0.02`; rejects `"1,00,000"`, `"-$500"`, `"(500)"`; Excel serial `"00030"` off-by-1 vs `tabular.ts`. |
| `BUG-075` | Frontend/Docs | `sodoc.ts:11-12,221`, `podoc.ts:8-9`, `challandoc.ts:9-10`, `icinvoicedoc.ts:10-11` | `TZ=Asia/Kolkata` off-by-1 (`2026-05-01` + 7d → `"7 May"` vs `"8 May"` UTC); empty `asOf` throws `RangeError`; full ISO renders `"Invalid Date"`. |
| `BUG-076` | Frontend/Patch | `scp/web/src/lib/patch.ts:108-135` | `set: { "__proto__": { polluted: true } }` pollutes prototype (`verify_out.json`); simultaneous `remove`+`upsert` of same key drops record (`len === 0`). |
| `BUG-077` | Frontend/Realtime | `scp/web/src/lib/realtime.ts:73-89,136,167-176` | Stale `ws1.onclose` lacks `if (this.ws !== ws) return;`; `connect()` doesn't clear `reconnectTimer`; ignores `VITE_API_ORIGIN`. |
| `BUG-078` | Frontend/UX | `scp/web/src/App.tsx:139-140` | Case-sensitive `e.key === "z"` breaks `Ctrl+Shift+Z` and CapsLock Undo/Redo. |
| `BUG-079` | Frontend/Router | `scp/web/src/lib/router.ts:6-9` | Unguarded `decodeURIComponent` crashes router with `URIError` on `#/data/%E0%A4%A`. |
| `BUG-080` | Frontend/Store | `scp/web/src/state/store.ts:435-460,509-511,550,571-574,984-1017,1083-1110,1139` | Missing `SchemaRejected` (422) branch (retries forever); `checkNewer()` updates `role` without toggling `readonly`; `restore()`/`refreshCompany()` drop `approval`/`pending`/`places`/`families`; edits during `restoringSteps`; `adopt()` wipes undo; async `beforeunload`; mixed-rev `planAll()` impact. |
| `BUG-081` | Frontend/API | `scp/web/src/api/client.ts:148,161,430-437` | `api.orderXml` bypasses `call()` (omits auth/CSRF/company/client/pack/timeout); `call()` unguarded `res.json()` on non-JSON 422; drops `init.signal` when `timeoutMs` set. |
| `BUG-082` | Frontend/Security | `BillingStudio.tsx:782-788`, `msmeModel.ts:90-115` | Preview `<iframe>` lacks `sandbox` (unlike `PrintPreviewModal.tsx:112`); plaintext bank A/C, IFSC, UPI in `localStorage` keyed by `companyName.toLowerCase()`/`"default"` (cross-company collision, persists post-logout). |
| `BUG-083` | Frontend/Scan | `scp/web/src/pages/Scan.tsx:44-58,103,106` | Inline `read` in `useEffect` deps restarts `MediaStream` every render; `det.detect` fires after stop; empty qty `""` coerces to `0`. |
| `BUG-084` | Frontend/Races | `Tower.tsx:791`, `Ask.tsx:26`, `WhatIf.tsx:219`, `WhatIfSweep.tsx:69`, `ExecutiveBrief.tsx:94` | Missing `epoch`/sequence/dataset guards permit cross-company and stale async overwrites. |
| `BUG-085` | Frontend/State | `scp/web/src/pages/Material.tsx:546-560,1085-1093` | Unkeyed `SafetyStockEditor` retains stale `cuInput`/`coInput` across SKU switches; invents `price*0.65`, `100`, `cost*1.38`. |
| `BUG-086` | Frontend/UX | `SaveStatus.tsx:158,176,195`, `History.tsx:51`, `App.tsx:504-506,795-798` | Merge errors shown in green `.banner.ok` and `keepMine()` swallows errors; `window.prompt` blocked in iframes; TwinSwitcher/JSON import only log to console and wipe open dataset before validation. |
| `BUG-087` | Frontend/Hooks | `scp/web/src/lib/latest.ts:19` | `useLatest` never clears `value`/`error` when `read` becomes `null`. |
| `BUG-088` | Frontend/Charts | `scp/web/src/components/charts.tsx:58-60,161-172` | `BucketChart` gives negative columns `h=0`, unguarded `marks.map(m=>m.v)`, omits `band.lower` from y-domain. |
| `BUG-089` | Frontend/Math | `safetyMath.ts:112`, `gridpaste.ts:14`, `safe.ts:15`, `importBootstrap.ts:281-282` | `leadTimeDays: 0 -> 7`; `gridpaste` maps `""`/`"-"` → `0`; `overEvery(interval=1) === Infinity`; hardcoded `unit_value: 20, selling_price: 45`. |
| `BUG-090` | Frontend/Finance | `BuyingPay.tsx:131-132,317`, `SupplierPaymentInstructions.tsx:41,60,152,160,163,171`, `SupplierBankWorklist.tsx:172`, `CarrierBankWorklist.tsx:184` | `NaN` on non-numeric input & `order_price===0` → `+Infinity %`; case-sensitive SoD check, in-memory-only idempotency ref, swallowed XML error; bank worklists divide `amount_minor` by company factor (`SupplierBankWorklist`) or hardcoded `/100` (`CarrierBankWorklist`) instead of `row.currency`. |
| `BUG-091` | Frontend/A11y | `CommandPalette.tsx:44`, `ConfirmDialog.tsx:19-27`, `PrintPreviewModal.tsx:39-50` | No focus traps or focus restoration; `CommandPalette` capture-phase `Escape` + `stopPropagation()` hijacks stacked modals; stacked `ConfirmDialog` + `PrintPreviewModal` both close on one `Escape`. |

---

### P3 — Low / Hygiene (6 consolidated items)

- **`BUG-092` [Security/Hygiene]:** Latent fail-open defaults & timing hygiene: `state.ts:501` (`role ?? "owner"`, shielded by caller checks); `state.ts:452` & `portal.ts:512,579` (unparseable `expiresAt` `NaN` never expires); `state.ts:411-418` (`signIn` skips `scryptSync` when user missing; no password max length); `connectors.ts:114` & `portal.ts:576` (`===` instead of `timingSafeEqual` on hashes; API keys never expire); `connectors.ts:513` (`saveImportJob` resets `last_run`/`last_status` on update; accepts arbitrary `:jid`); `governance.ts:377-386` (dead reset link token); `firebase.ts:92-101` (eager unauth `testConnection()` read hitting default-deny on every import); `firebase.ts:267` (900 KB check ignores Firestore encoded doc overhead).
- **`BUG-093` [Build/Config]:** `scp/web/vite.config.ts:23` binds `0.0.0.0:3000` (collides with `.env.example:2` `PORT=3000`) and lacks an `/api` proxy.
- **`BUG-094` [Build/Config]:** Byte-identical duplicate `firebase-applet-config.json` vs `scp/web/src/firebase-applet-config.json`; dev tools (`eslint`, `@firebase/eslint-plugin-security-rules`, `@types/ws`) placed in root `dependencies`; bare `"crypto"` in `server/engine/cache.ts:9`; duplicate route alias `POST /api/plan/strategy-advisor` (`server.ts:367`) vs `strategy-advice` (`:693`).
- **`BUG-095` [Build/Runtime]:** `node server.ts` calls `ensureWebDistBuilt()` synchronously via `execFileSync` when `scp/web/dist/index.html` is missing (`server.ts:1681-1692`, timed out at 5s in `node_server_boot.log`).
- **`BUG-096` [Frontend/Formatting]:** `format.ts:7,14,37,45,53,59-63,110` (`pct(-Infinity)==="∞"`, `humanize("v2.0 API 20.0.1")==="v2 API 20.1"`, unguarded `Infinity`, `setPlanYear` on full ISO); `towerTrends.ts:158-163` (`kpi.direction === "down" ? -pressure : -pressure` dead branch); `dataClean.ts:122` (`guard < 600` truncates daily missing-date checks past ~1.6y).
- **`BUG-097` [Frontend/UI Hygiene]:** `Account.tsx:627,669-672,692` (unvalidated redirect scheme on `ssoLink().url`, clears email on failed `act()`, missing unmount guard); `SupplierPortal.tsx:44,126,155,208` (unhandled `orderXml` rejection, dup React keys, no cancel on token change); `BuyingPortal.tsx:100,204-207`; `ServerSend.tsx:15` (caches failed `authConfig()` forever); `App.tsx:698`/`SaveStatus.tsx:131` (sync `revokeObjectURL`); `Import.tsx:157`/`ErpOnboarding.tsx:126` (file input not reset); `Versions.tsx:52,148-151,236`; `MsmeOnboarding.tsx:104-127`; `SchemaForm.tsx:15`; `BuyingPay.tsx:251`; `WhatIf.tsx:58,172`; `masterDataAudit.ts:341,349-352` & `collections.ts:126,140,153,286` (synthetic BP IDs & hardcoded strings).

---

## Section B — Unverified Hypotheses (`[BUG][HYPOTHESIS]`) & Blockers

| ID | Domain | Location | Hypothesis | How to Confirm / Falsify |
| --- | --- | --- | --- | --- |
| `HYP-001` | Security | `connectors.ts:530,544,551`, `portal.ts:202` | Quadratic regex backtracking (`[\s\S]*?`) on 10–50 MB XML payloads with unmatched tags may stall event loop. | Benchmark synthetic 10 MB XML with 50k unclosed tags in an isolated worker with timeout. |
| `HYP-002` | Security | `server.ts:1681-1692` | `ensureWebDistBuilt()` executes `npm` / local `vite` synchronously; risky only if cwd is attacker-writable. | Check deployment container permissions and read-only FS guarantees. |
| `HYP-003` | Security | `connectors.ts:701` vs `704` | Live DNS rebinding exploit between `assertSafeExternalUrl()` and `fetch()` not triggered over external DNS. | Test with controlled authoritative DNS server flipping A record TTL=0 between lookups. |
| `HYP-004` | Engine | `core.ts:1758` | Pass 3 sorts bottom-up by `rankNode` instead of topological order → delays may fail to propagate across same-tier DC→DC transfers or untyped products (`prodRank=2`). | Construct 2-DC chain with equal `rankNode` and late upstream supply. |
| `HYP-005` | Engine | `core.ts:1846-1848` | Pass 4 uses `so.projected_on_time_qty / so.qty` even when `supDate > r.date` → may count late future-due order as on-time. | Run `runPlan` with supply date strictly after SO date and check `on_time_fill_rate`. |
| `HYP-006` | Engine | `core.ts:1165`, `playbooks.ts:176`, `execution.ts:509`, `schedule.ts:1316` | `|` (and `:`) delimiter splitting corrupts entity IDs containing those characters. | Feed product/location ID `"SKU|A"` and `"OP:1"` through plan/schedule/execution. |
| `HYP-007` | Engine | `execution.ts:418-446,522` | `reverse` posts `adjustment` to `5210` instead of reversing `2110`/`1450`/`5100` or BOM backflushes; `rollForward:522` ignores `movements`. | Run `postActual("reverse")` on GR/GI and inspect GL voucher accounts. |
| `HYP-008` | Engine | `commercial.ts:626,972` | `release_credit` auto-raises `credit_limit` to `110%` of exposure; `release_invoice` lacks SoD check (`entered_by === req.by`). | Probe `salesAction("release_credit")` and `purchasingAction("release_invoice")` as creator. |
| `HYP-009` | Engine | `sop.ts:498,765` | FTL truck dispatch indexes `laneShipCols` by arrival `t` instead of departure `t0`; timed-out MILP incumbent labelled `"optimal (incumbent)"`. | Run FTL S&OP with `lead_buckets >= 1` and verify truck departure bucket; force short time limit. |
| `HYP-010` | Engine | `playbooks.ts:564,592` | `computeBundleOtif` includes `dependent`/`transfer` reqs; `simMargin` double-counts `actionCost`. | Call playbook evaluation on 2-tier BOM with action cost > 0. |
| `HYP-011` | Engine | `operations.ts:1867` | Hardcoded `18%` GST on all IC invoices; `executeTransportAction("settle")` / `executeIntercompanyAction("settle")` lack cancelled/double-settle/negative guards. | Test IC/transport settle on non-INR, cancelled, and negative-amount records. |
| `HYP-012` | Engine | `analytics.ts:962,966-982` | Tower overrides keyed by positional `WI-XXXX` instead of stable `item.key`; `money_at_risk` double-counts `CAPACITY_OVERLOAD` + `DEMAND_AT_RISK`. | Insert higher-priority exception and verify override shifts; inspect `money_at_risk` sum. |
| `HYP-013` | Engine/Cache | `cache.ts:93` | `JSON.stringify` collapses `NaN`, `Infinity`, and `null` to identical hash slices. | Hash dataset with `on_hand: NaN` vs `null` and compare `datasetFingerprint()`. |

*Blocker Note:* Live Firebase Local Emulator tests (`@firebase/rules-unit-testing`) and Playwright E2E runs could not execute because the Python backend/fixtures are deleted and no Firebase emulator/browser suite is wired into the repo.

---

## Section C — Toolchain, Test Matrix, CI & API Contract Gaps (`[GAP]`)

### 1. Complete 29-File Test Matrix (`scratch/build-tests/tests/matrix.tsv`)

| File | Exit | Dur | Pass | Fail | Skip | Failure Root |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| `server/e2e_suite.test.ts` | 0 | 9s | 4 | 0 | 0 | — |
| `server/engine.test.ts` *(only test in `npm test`)* | 0 | 11s | 23 | 0 | 0 | — |
| `tests/features.test.ts` | 0 | 2s | 7 | 0 | 0 | — |
| `tests/firestore.rules.test.ts` *(static substring only!)* | 0 | 1s | 9 | 0 | 0 | — |
| `tests/impact.test.ts` | 0 | 5s | 3 | 0 | 0 | — |
| `tests/industryProfile.test.ts` | 0 | 2s | 6 | 0 | 0 | — |
| `tests/msme_e2e.test.ts` | 0 | 1s | 5 | 0 | 0 | — |
| `tests/phase1_10x.test.ts` | 0 | 5s | 4 | 0 | 0 | — |
| `tests/phase2_10x.test.ts` | 0 | 2s | 3 | 0 | 0 | — |
| `tests/phase3_10x.test.ts` | 0 | 5s | 3 | 0 | 0 | — |
| **`tests/phase4_10x.test.ts`** | **1** | 2s | 2 | **1** | 0 | `:251` unawaited `async runImportJob()` (`Array.isArray(ran) === false`) |
| **`tests/phase5_10x.test.ts`** | **1** | 2s | 2 | **1** | 0 | `:53` expects `"planning policies"` label (renamed to `"Plant Planning (MRP 1–4)"`) |
| `tests/phase6_10x.test.ts` | 0 | 2s | 2 | 0 | 0 | — |
| **`tests/phase7_10x.test.ts`** | **1** | 3s | 2 | **1** | 0 | `:19` expects 8 industry examples, got 12 |
| **`tests/phase8_10x.test.ts`** | **1** | 18s | 2 | **1** | 0 | `:57` 1,000-SKU dual solve took `15967ms` vs `<10000ms` assertion |
| `tests/phase9_10x.test.ts` | 0 | 3s | 3 | 0 | 0 | — |
| `tests/planActions.test.ts` | 0 | 1s | 4 | 0 | 0 | — |
| **`tests/sapinaxis_100plus_audit.test.ts`** | **1** | 29s | 117 | **1** | 0 | `:450` expects JSON-LD `"WebApplication"`, `index.html:25` has `"SoftwareApplication"` |
| `tests/sapinaxis_audit_hardening.test.ts` | 0 | 2s | 10 | 0 | 0 | — |
| `tests/sapinaxis_deep_audit_fixes.test.ts` | 0 | 1s | 12 | 0 | 0 | — |
| `tests/sapinaxis_flow_md04_ppds.test.ts` | 0 | 1s | 5 | 0 | 0 | — |
| `tests/sapinaxis_master_data_audit.test.ts` | 0 | 1s | 6 | 0 | 0 | — |
| `tests/sapinaxis_prod_readiness.test.ts` | 0 | 5s | 6 | 0 | 0 | — |
| `tests/sapinaxis_public_launch_qa.test.ts` | 0 | 5s | 6 | 0 | 0 | — |
| **`tests/sapinaxis_s4hana_depth.test.ts`** | **1** | 2s | 4 | **1** | 0 | `:143` expects `/Net-Change Planning File/`, `Plan.tsx:37` has `"net-change Planning File"` |
| `tests/sapinaxis_sap_scenarios_proof.test.ts` | 0 | 2s | 4 | 0 | 0 | — |
| `tests/sapinaxis_ux_validation_100new.test.ts` | 0 | 4s | 105 | 0 | 0 | — |
| `tests/section5_enterprise.test.ts` | 0 | 1s | 4 | 0 | 0 | — |
| `tests/verticals_100x.test.ts` | 0 | 1s | 6 | 0 | 0 | — |
| **TOTAL (29 files)** | **23/29** | **128s** | **369** | **6** | **0** | `0 cancelled, 0 todo` |

### 2. Route ↔ Client ↔ Schema Contract Diff (`api_contract_diff_v2.json`)

| Metric | Count / Finding |
| --- | --- |
| Express routes registered (`server.ts`) | **187** (171 unique paths) + `ALL /api/{*splat}` (404) + `GET /{*splat}` (SPA) |
| `scp/web/src/api/client.ts` calls | **168** (167 unique method+path) + raw `fetch` in `ExecutiveBrief.tsx:109` & `SupplierPortal.tsx:16,29` |
| `scp/web/src/api/schema.d.ts` `paths` interface | **0** (`export interface components` only; 641 schemas; stale Python header) |
| Missing on server (404) | **2**: `GET /api/auth/sso/start` (`client.ts:103`), `POST /api/auth/reset` (`client.ts:594`) |
| Response-shape contract breaks (200) | **5**: `POST /api/auth/sso/link`, `/invites/accept`, `/adopt`, `/signin/second`, `/email/verify` |
| Ignored client headers on server | `If-Match` (`/api/versions/:id*`), `X-Pack`, `X-Browser-Key`, `X-Client`, `X-Company`, `X-SCP-Session` |
| Genuinely uncalled by `client.ts` | **20** (after filtering regex artifacts/portal): incl. `GET /api/health`, `GET /api/engine/cache`, duplicate `POST /api/plan/strategy-advisor`, `PATCH /api/tower/items/:id`, `POST /api/companies/:id/mail/:seq/retry`, 9 `/api/companies/:id/erp/*` M2M routes |

### 3. Additional Systemic Gaps
- **`GAP-001` (Static-only Firestore tests & blueprint drift):** `tests/firestore.rules.test.ts` uses `rules.includes(...)` only (no Firebase Local Emulator testing the 12 Dirty Dozen payloads in `security_spec.md`). `firebase-blueprint.json` types timestamps as `string`/`date-time` (rules enforce `timestamp`), omits `0..50000` count bounds, and leaves `dataset` map unvalidated. `security_spec.md:9` omits the update rule `createdAt == existing().createdAt`. Deleting `/users/{userId}` (`firestore.rules:106`) orphans subcollection `/companies/*`.
- **`GAP-002` (Firebase key hygiene):** Both `firebase-applet-config.json` files hold client-public Web SDK config (no service-account private keys found in repo). Git history (`4bf92f6`, `9fc4d47`, `6ac7919`) contains two Firebase Web `apiKey` values (redacted: `AIzaSyBaNQ<REDACTED>`, `AIzaSyBXtj<REDACTED>`) — verify HTTP-referrer & API restrictions in GCP Console.
- **`GAP-003` (Typecheck & ESLint coverage holes):** `tsconfig.server.json` excludes `tests/**/*.ts` (236 NodeNext errors, 145 non-extension/implicit-any in `tsc_tests.log`); `package.json:14` `"lint"` never invokes `eslint`; `eslint.config.mjs:5` disables all TS/TSX/JS/MJS linting; `eslint --print-config firestore.rules` crashes in ESLint 10.17.0.
- **`GAP-004` (Operational hardening missing):** Zero rate limiting (auth brute force / `scryptSync` DoS, ERP, portal), no CSP (`frame-ancestors`) or HSTS headers, no `SIGTERM`/`SIGINT` graceful shutdown (`server.ts:1695-1701`).
- **`GAP-005` (Docs/Assets/E2E drift):** `README.md` still documents retired Python/FastAPI quick start. No E2E specs reference `BillingStudio`, `tower-30d`/`kpi-spark`, `ConfirmDialog`, `PrintPreviewModal`, `CommandPalette`, `api/risk/simulate`, or `order-xml`. Unreferenced legacy root assets: `src/assets/images/` (3 MB) and `public/assets/aistudio/` (4 MB).
- **`GAP-006` (Safe sinks verified clean):** `podoc.ts:7`, `sodoc.ts:10`, `challandoc.ts:8`, `icinvoicedoc.ts:9` omit `'` from `esc()` (currently safe in double-quoted/element contexts). `public/S4HANA-Pure-MTS-End-to-End-Masterclass.html` uses `innerHTML` with static literals only. Raw `%2e%2e` and `/../` on `/api/companies/:id/erp/...` return 404. `::ffff:127.0.0.1` fails closed in `connectors.ts:343`.

---

## Section D — Separate Architecture Suggestions & Improvisations (`[ARCH]` / `[IMPROV]`)

*(Strictly separated from bugs above; no code implemented.)*

- **`ARCH-001` — Transactional DB & Centralized Auth/Governance Layer:** Replace single-file sync JSON (`state.json`) with SQLite/Postgres (hashed session tokens, atomic CAS revisions). Centralize `SCP_REQUIRE_SIGNIN`, tenant scoping (`versions`, `cycles`, `tower/items`), RBAC, `places`/`families` row-level filters, and 4-eyes approval in one server command/middleware layer (covers `BUG-002`, `BUG-004`..`BUG-007`, `BUG-020`..`BUG-022`, `BUG-027`). *Trade-off:* Migration/schema effort (L); eliminates entire classes of route-level bypasses.
- **`ARCH-002` — Shared Command Execution & Patch-Merge Protocol:** Define a single typed command contract between `store.ts`/`settlement.ts` and `governance.ts` so `mergeCompany` applies `body.patch` (or returns 409 `{ patch: "unfit" }`) and `runCompanyCommand` dispatches to `commercial.ts`/`execution.ts`/`operations.ts` handlers instead of expecting full datasets. *Effort:* M; resolves `BUG-001` & `BUG-002`.
- **`ARCH-003` — Single ISO-4217 Money, Scrap & Emission Helper Module:** Centralize minor-unit exponents (`JPY=0`, `USD/EUR/INR=2`, `KWD=3`), scrap formula (`1/(1-scrap)`), and CO₂ factors in a shared package imported by server engines, connectors, and `scp/web`. *Effort:* M; eliminates `BUG-015`, `BUG-038`, `BUG-071`.
- **`ARCH-004` — Real Worker-Thread Solver Pool & Bounded LP Ranging:** Replace `scalePool.ts`'s single-thread `setImmediate` queue with `worker_threads`, move HiGHS WASM off the Express event loop, and drop/cap the up-to-240 sync re-solves inside `rangingRowIndices` (`lp.ts:343`). Replace dense `O(n^3)` `solveLinear` in `demandIntel.ts:824` with sparse/bottom-up solves. *Effort:* L; fixes event-loop blocking & 15.9s 1k-SKU solves.
- **`ARCH-005` — Safe Network Fetch & XML Parsing Pipeline:** Pin resolved DNS IPs via custom `undici` Agent dispatcher, enforce streaming byte cap under active `AbortController` timeout, and replace regex XML extraction with a non-DTD XML parser (`connectors.ts`, `portal.ts`). *Effort:* M; eliminates `BUG-019` & `HYP-001`.
- **`ARCH-006` — Single Lockfile, Modern TS CI & Emulator Rule Tests:** Declare `firebase` in `scp/web/package.json`, unify on one package manager & `engines.node`, replace dead Python CI/OpenAPI/Playwright jobs with Node/TS CI (`tsc` server/web/tests, `tsx --test`, real ESLint TS rules, Playwright on `node server.ts` with `SCP_DISABLE_PERSIST=1`), and swap static `firestore.rules.test.ts` checks for Firebase Local Emulator tests. *Effort:* M–L.
- **`ARCH-007` — Unified Frontend API Client & Modal Focus Stack:** Route `ExecutiveBrief.tsx` and `client.ts:orderXml` through `api/client.ts:call()`, and implement a shared focus-trap/focus-restore modal stack for `CommandPalette`, `ConfirmDialog`, and `PrintPreviewModal` where `Escape` pops only the topmost layer. *Effort:* S–M.
- **`IMPROV-001` — Startup & Config Hygiene:** Decouple `ensureWebDistBuilt()` from runtime `server.ts` startup (fail fast with instructions), deduplicate `firebase-applet-config.json`, add temp `SCP_STATE_FILE` isolation to test scripts, and extend `validateDataset` to catch BOM/lane cycles, duplicate IDs, negative stock/LT, `scrap >= 1`, and invalid dates. *Effort:* S.
- **`IMPROV-002` — Honest Connectors & No Fabricated Analytics:** Remove hardcoded IBANs/amounts in `pain.001`, fake `SMTP_HOST` `"sent"` mode, synthetic sine/cosine 30-day Tower trends, and imputed `1200`/`450` defaults unless explicitly confirmed with an unmistakable badge. *Effort:* S–M.

---

## Section E — Drift Check vs `docs/END_TO_END_AUDIT.md`

*(Read strictly AFTER all four raw audits completed and were falsified. `docs/END_TO_END_ROADMAP.md` was checked by headers only: Sections 1–5 cover MSME Mode, Billing/Tally/GSTR-1, Setup Wizard, Honest Live Connectors, and Enterprise Hardening.)*

| Claim in `docs/END_TO_END_AUDIT.md` | Verified Reality in Live Codebase | Status |
| --- | --- | --- |
| `:3` "8 cross-industry digital twins" | 12 industry examples exist (`tests/phase7_10x.test.ts:19` fails: expected 8, got 12). | **Drifted** |
| `:15` "Cash-to-Cash, DIO/DSO/DPO, 20 SAP-grade KPIs" | `dso=30`, `dpo=30` hardcoded (`BUG-065`); Finance omits `handling_cost` (`528,093` gap, `reconciled: true`, `BUG-030`); Tower synthesizes 30-day sine/cosine curves (`BUG-044`). | **Contradicted** |
| `:28` "Zero-Friction Smart Auto-Bootstrapping Imports" | Swaps DD/MM dates, silently imputes `1200`/`450`/median LTs, maps `selling_price` to PO cost (`BUG-047`), turns `"1"` scrap% → 100% (`BUG-074`), hardcodes `20`/`45` (`BUG-089`). | **Regressed / Risky** |
| `:30` "Executive Brief ... 1-click shock simulator" | Raw `fetch("/api/risk/simulate")` bypasses `VITE_API_ORIGIN`/CSRF/auth and swallows all errors (`BUG-045`). | **Broken on auth/Pages** |
| `:47` "19-model ... forecasting" | `demandIntel.ts` fabricates WAPE gains (`0.8 pp`, `3.9 pp`) on empty history/delta (`BUG-067`); `forecast.ts` gives naive error=0 on period 0 (`BUG-063`). | **Contradicted** |
| `:48` "HiGHS WASM MILP S&OP with discrete setup/MOQ binaries, integer FTL trucks..." | Empty infeasible row returns `"optimal"` (`BUG-010`); `bigM` starves multi-unit BOM components (`BUG-011`); 1-day outage wipes entire month (`BUG-035`); `profit` subtracts virtual penalty (`BUG-035`). | **Contradicted** |
| `:49` "correlated Monte Carlo VaR/CVaR Risk Twin" | Double-counts forecast+SO, disagrees with baseline at 0 shocks, fakes 25% driver shares (`BUG-039`). | **Contradicted** |
| `:50` "DAG cache (verified against in-place mutations across all 60 tests)" | Mutating returned `p1.kpis.total_cost` poisons cache (`0.35 -> 999999`); missing `promising`/`events`/`npi`/`overrides` deps return stale answers (`BUG-016`). | **Directly Falsified** |
| `:50` "1,000-SKU scale pool solving in ~350ms" | `scalePool.ts` is an in-process `setImmediate` queue (not workers); 1,000-SKU dual solve took **15,967ms** (`phase8_10x.test.ts:57` fails vs 10s). | **Directly Falsified** |
| `:50` "live multi-room WebSocket collaboration" | Unauth remote crash (`BUG-003`), CSWSH + unauth `ds:*` rooms + removed-member eavesdropping (`BUG-008`), `clientId` hijack + ghost peer + global `seenEvents` (`BUG-026`), client reconnect race (`BUG-077`). | **Severely Vulnerable** |
| `:55` "60 / 60 unit & integration tests passing (`phase1_10x`–`phase9_10x`...)" | **4 of 9 phase tests fail** (`phase4`, `phase5`, `phase7`, `phase8`), plus `sapinaxis_100plus_audit` & `sapinaxis_s4hana_depth` (6/29 fail; `npm test` runs only `server/engine.test.ts`). | **Regressed / False** |
| `:56` "0 TypeScript compilation errors & 0 ESLint errors" | `tsconfig.server.json` excludes `tests/**/*.ts` (236 NodeNext errors); `eslint.config.mjs:5` ignores **all** `*.{ts,tsx,js,mjs}` files. | **Misleading** |
| `:57` "0 runtime console errors" | `firebase.ts:92-101` fires unauthenticated `getDocFromServer(doc(db,"test","connection"))` on every import, hitting default-deny. | **Drifted** |

**Major Blind Spots Completely Absent from `docs/END_TO_END_AUDIT.md`:** Authentication, sessions, 2FA/TOTP, `SCP_SIGNUP=invite`, `SCP_REQUIRE_SIGNIN=1`, RBAC, CSRF, 4-eyes approval, 3-way merge & `patch` data loss (`BUG-001`), `commands` settlement NO-OP (`BUG-002`), persistence security (`state.json`), SSRF, ERP ingestion, Supplier Portal, ISO 20022 `pain.001`, GL/FX/GSTR-1/E-Invoice, JPY/KWD decimals, Firestore rules, CI/Pages/Python-removal drift.

---

## Section F — Refuted / Downgraded / Scoped Corrections (Falsification Ledger)

| Raw Claim | Auditor | Action | Verified Reason |
| --- | --- | --- | --- |
| `victim_received_spoofed_edit` during CSWSH probe | `security-data` (SD-06) | **Nuanced** | In `probe-results.json:231` this was `false` (global `seenEvents` suppression / `clientId` hijack); however `probe-followup.log:10` confirmed `removed_member_received_cswsh_spoofed_broadcast: true`, and `realtime.ts:199-204` *does* block removed members from *sending* `dataset:updated` (they still *receive* and send `cursor:page`). |
| `GET /api/companies/:id/{members,keys,imports,mail/sent}` leak | `security-data` (SD-11) | **Scoped** | `server.ts:317-326` enforces auth + membership on `/api/companies/:id/*` (except `/erp/*`). Confirmed as **low-privilege `viewer` leak**, NOT unauthenticated/cross-tenant. |
| Both bank worklists divide `amount_minor` by company currency factor | `frontend-ux` (#25) | **Corrected** | `SupplierBankWorklist.tsx:172` divides by company `factor` (not `row.currency`), whereas `CarrierBankWorklist.tsx:184` hardcodes `/ 100` (doesn't even use a currency factor). |
| `overtime_cost_when_used` evidence in `round2_out.json` | `engine-math` (#16) | **Verified via code** | `round2_out.json:55-62` showed `used: false, cost: 0`, so the JSON artifact alone didn't reproduce `799,992`; source review of `schedule.ts:1448-1451` independently confirmed `otBest.kpis.objective` is compared without adding `otBest.otCost`. |
| `POST /api/companies/:id/commands` HTTP 409 clears idempotency UUID | `frontend-ux` `[HYP]` | **Refuted (replaced by worse bug `BUG-002`)** | `governance.ts:595-626` replays `existing.result` with HTTP 200 (never 409) up to 200 entries; after eviction past 200 it re-executes. Worse: it never executes `action`/`parameters` at all (`BUG-002`). |
| 5 non-`phase4` failing tests indicate product bugs | `build-tests` | **Calibrated (P1 test-debt, not P0)** | `phase5`, `phase7`, `phase8`, `sapinaxis_100plus_audit`, `sapinaxis_s4hana_depth` are stale label/count/perf assertions; only `phase4_10x.test.ts:251` is a real unawaited-async regression. |
| `state.ts:501` `member?.role ?? "owner"` exploitable | `security-data` (SD-22) | **Kept P3 (latent)** | Currently shielded by caller membership checks (`companyMeta` callers verify `c.members.has(email)`). |

---

## Section G — Open Questions & Prioritized Next Steps

1. **Immediate (P0 Containment — stop data loss, remote crash, & fake money):**
   - Guard `decodeURIComponent` and WS JSON parsing (`BUG-003`), add `Origin` check + room eviction + `ds:*` auth (`BUG-008`).
   - Enforce `SCP_REQUIRE_SIGNIN`, tenant-scope `versions`/`cycles`/`tower/items`, enforce `SCP_SIGNUP=invite`, remove fake 2FA / add re-auth, and centralize `c.approval` + CAS in `commitCompanyDataset` (`BUG-004`..`BUG-007`).
   - Wire `body.patch` in `mergeCompany` (`BUG-001`) and `action`/`parameters` dispatch (or explicit 501) in `runCompanyCommand` (`BUG-002`) before enabling live multi-user/settlement workflows.
   - Fix GL double-counting, FX/TB tolerance, discount cash credit, negative/cancelled payment guards, empty LP row drop, MILP `bigM`, ATP transfer outflows, MRP `scrap_rate`, JPY/KWD minor-unit math, and cache cloning + DAG deps (`BUG-009`..`BUG-016`).
2. **Short-Term (CI, Contracts & High-Severity Integrity):**
   - Add `firebase` to `scp/web/package.json`, replace dead Python CI/OpenAPI/Playwright pipelines with Node/TS CI (`BUG-017`, `BUG-029`), fix `sso/start`, `reset`, and stub auth shapes (`BUG-028`), fix `ExecutiveBrief.tsx` & `SupplierPortal.tsx` `API_ORIGIN` bugs (`BUG-045`, `BUG-055`), and remove BOM from JSON/XML/HTML downloads (`BUG-048`).
   - Close SSRF (`BUG-019`), CSRF (`BUG-018`), `MERGE_LISTS`/`AUDITED_LISTS` gaps (`BUG-020`), `state.json` plaintext tokens/`0644`/partial-hydrate (`BUG-021`), ERP/Portal/`pain.001`/fake-SMTP bugs (`BUG-023`..`BUG-025`), and fabricated KPI trends/reconciliation (`BUG-030`, `BUG-044`).
3. **Open Decisions for Product Owner:**
   - Is `Claude-versioned` keeping Firebase Cloud persistence (`firebase@13.4.0` → upgrade runtime to Node 24 or downgrade Firebase to Node-22-compatible version) and should `firebase-applet-config.json` API keys be restricted in GCP?
   - Should `bun.lock` or `npm` workspaces be the sole canonical package manager/lockfile?
   - For the deleted Python engine & fixtures: remove stale references (`README.md`, `gen:api`, `scp/engine/*.lock`, `camt053-*.xml` E2E refs) or re-implement fixtures in TS?
   - Should `ds:*` anonymous local-draft twins disable WebSocket multiplayer completely until signed into a real company?
