# Supply Chain OS — Master End-to-End Roadmap & Gap Closure Plan

> **History, not a description of the app.** Written by earlier work and left as it was. Several things it calls
> completed were removed or rebuilt because they did not do what it says: see
> [the audit of 23 December 2026](AUDIT_2026-12-23.md).

> **Purpose:** Permanent single source of truth tracking the transformation of this Supply Chain Planning twin into a genuinely end-to-end, MSME-ready Business OS + Enterprise S/4HANA-grade planning platform. Update this file at the end of every milestone so progress is never lost across sessions.

---

## Executive Gap Summary (vs. S/4HANA Supply Chain Guide & MSME Reality)

| Capability Area | Current Baseline | Target End-to-End State | Section |
|---|---|---|---|
| **Core Math Engine** (19-model ML/stat forecast, HiGHS MILP S&OP, MRP/BOM, MEIO/DDMRP, aATP/BOP, PP/DS) | **8.5 / 10** — Mathematically strong & verified | Keep intact; auto-drive silently behind MSME Simple Mode | Section 1 |
| **Non-Technical / MSME UX** | **4 / 10** — 55+ specialist screens with SAP jargon | Dedicated **MSME Mode** (6 plain-English jobs, zero SAP jargon) | Section 1 |
| **Billing, GST & Accounting Exports** | **5 / 10** — Hidden HTML printouts; `/api/accounting/export` returns CSV even when Tally XML is requested | Unified **Billing & Document Studio** (Quick Invoice, PDF/Print, Bank/UPI details, WhatsApp share, **real Tally Prime XML**, **GSTR-1 export**) | Section 2 |
| **Onboarding Speed** | **4.5 / 10** — Complex Setup & Master Data tables | **10-Minute Guided MSME Setup Wizard** (4 plain steps, Excel/CSV paste, sensible auto-defaults) | Section 3 |
| **External Connectors & Email** | **3.5 / 10** — REST API real, but scheduled jobs & outbound email are stubs claiming success | Honest live HTTP/JSON/CSV pull, Tally XML bridge, Shopify mapper, real optional SMTP + honest status badges (zero fake `"sent"`) | Section 4 |
| **Enterprise Edge Cases & Managed DB** | **5 / 10** — Local JSON state; no QM inspection lots or configurable super-BOMs | Quality Management (QM) inspection lots & usage decisions, configurable variant kits, and optional Cloud SQL (PostgreSQL) migration | Section 5 |

---

## Section 1 — MSME Simple Mode ("Business OS")
**Status:** `[x] Completed & Verified`

### Deliverables
- [x] Add `"msme"` persona (`MSME`) to `scp/web/src/lib/workspaceMode.ts` alongside `Exec`, `Guided`, and `Expert` (available in Welcome launcher, rail switcher, and `Cmd+K` palette).
- [x] Streamline MSME navigation rail to **6 plain-English jobs** (zero MRP/PPDS/PIR jargon):
  1. **Today's Actions** (`#/msme`)
  2. **Quotes & Invoices** (`#/msme/billing`)
  3. **Buy & Suppliers** (`#/buying`)
  4. **Make & Stock** (`#/execution`)
  5. **Sales Forecast** (`#/demand`)
  6. **Quick Setup** (`#/msme/onboarding`)
- [x] Create pure decoupled action-feed model `/scp/web/src/lib/msmeModel.ts`:
  - Computes plain-English KPIs: Orders on Time, Cash to Collect (and overdue), Urgent Purchases This Week, Shop Floor Load, Cash Trapped in Excess Stock.
  - Builds prioritized lists: **What to Buy This Week**, **What to Make This Week**, **Customer Orders & Unpaid Invoices**, and **Slow / Excess Stock Warnings**.
- [x] Build `/scp/web/src/pages/MsmeHome.tsx` using clean Swiss-editorial layout (zero pill clutter, tabular numerals, clear primary actions, 1-click jump to Buying, Billing Studio, Stock, or Expert Mode).

### Acceptance Checks
1. Selecting `MSME` mode on Welcome or rail switcher displays the 6-item plain-English sidebar with no SAP jargon.
2. `#/msme` loads live planned buys, production runs, customer billing items, and cash-trapped stock from the active dataset.
3. Unit tests verify `buildMsmeDigest()` calculations on real datasets and empty datasets.

---

## Section 2 — Billing & Document Studio + Real Tally Prime XML & GSTR-1
**Status:** `[x] Completed & Verified`

### Deliverables
- [x] Upgrade `/server/engine/commercial.ts` and `/server.ts` `/api/accounting/export`:
  - `format: "tally"` → Generates **genuine Tally Prime `ENVELOPE` XML** (`<IMPORTDATA>`, `<TALLYMESSAGE>`, `<VOUCHER>`, `<ALLLEDGERENTRIES.LIST>`, proper `ISDEEMEDPOSITIVE` debit/credit signs, party ledgers, narration, company name).
  - `format: "gstr1"` → Generates **Indian GST GSTR-1 B2B Sales Register** (GSTIN, Invoice No, Date, Taxable Value, CGST, SGST, IGST, Invoice Total).
  - `format: "csv"` → Keeps balanced double-entry Journal CSV.
- [x] Enhance `/scp/web/src/lib/sodoc.ts` invoice/confirmation templates with optional **Bank Name, Account/IFSC, UPI ID, and Payment Notes** (stored in browser-safe company branding preferences) so printed PDFs are immediately invoice-ready.
- [x] Build `/scp/web/src/pages/BillingStudio.tsx` (`#/msme/billing`):
  - **Quick Invoice / Order Creator**: select customer, add items with live price & CGST/SGST vs. IGST preview, create tax invoice in one clean flow.
  - **Document Center**: filter Customer Invoices, Order Confirmations, and Purchase Orders with live embedded preview, **Print / Save PDF**, **Download HTML**, **WhatsApp Share text**, **Copy Email**, **Download Tally Prime XML**, and **Download GSTR-1 CSV**.

### Acceptance Checks
1. `exportAccounting(ds, "tally")` produces valid, well-formed Tally Prime `<ENVELOPE>` XML with balanced debit/credit entries per voucher.
2. `exportAccounting(ds, "gstr1")` outputs accurate CGST/SGST vs. IGST tax splits matching customer/company state codes.
3. Creating a quick invoice in Billing Studio updates the live dataset, refreshes sales & invoices, and previews immediately.

---

## Section 3 — 10-Minute Guided MSME Setup Wizard
**Status:** `[x] Completed & Verified`

### Deliverables
- [x] Create pure onboarding transformer `/scp/web/src/lib/msmeOnboarding.ts`:
  - Converts simple MSME inputs (company profile, product/material rows, current stock, weekly sales) into a complete valid `Dataset` with auto-configured defaults (6-day calendar, sensible lead times, `MTS_CONSUME` strategy, safety stock defaults, selling prices, suppliers, customer channel).
  - Supports pasting rows directly from Excel/Google Sheets or loading a 1-click "Starter Factory" template.
- [x] Build `/scp/web/src/pages/MsmeOnboarding.tsx` (`#/msme/onboarding`):
  - **Step 1: Company & GST Details** (Name, Currency, State/Region, GSTIN/Tax ID, GST %).
  - **Step 2: Products & Suppliers** (Simple inline table + Excel paste + 1-click sample factory rows).
  - **Step 3: Stock & Weekly Sales** (Current on-hand stock + average weekly demand).
  - **Step 4: Generate Live Plan** (Applies cleanly to the workspace, triggers `store.planAll()`, and lands directly on Today's Actions with immediate Buy/Make recommendations).

### Acceptance Checks
1. Completing the 4-step wizard produces a valid dataset with 0 blocking validation errors and runs `planAll()` cleanly.
2. Unit tests verify `buildMsmeDataset()` creates valid locations, products, BOM/sources, location_products, history, and demand.

---

## Section 4 — Honest Live Connectors & Outbound Plumbing
**Status:** `[x] Completed & Verified`

### Deliverables
- [x] Upgrade `/server/engine/connectors.ts`:
  - Replace stubbed `runImportJob()` with real **HTTP/HTTPS `fetch()`** execution for `url`/`api` jobs (parses live CSV/JSON/Tally XML, applies rows via existing `ingestErpOrders` / `ingestErpStock` / `ingestErpRecords`, supports true `dryRun` preview, and reports real HTTP/network errors instead of fake `"applied"`).
  - Add real **Tally Prime XML Stock & Voucher Importer** (`parseTallyXmlImport`) so an MSME can either push/pull from Tally HTTP port 9000 or paste/upload a Tally XML export directly.
  - Add **Shopify Orders JSON Normalizer** (`normalizeShopifyOrders`) for real Shopify Admin API order payloads.
  - Upgrade `sendCompanyMail()` / `getMailSetup()` to honestly report `mode: "smtp_configured" | "preview_only"` based on `process.env.SMTP_HOST` (marking unsent messages as `"preview"` rather than falsely claiming `"sent"` when SMTP is not configured, while preserving message log + copy-ready email body).
- [x] Update `/scp/web/src/pages/Connections.tsx` & `/scp/web/src/pages/Accounts.tsx` so Tally XML export, GSTR-1 export, and connector status badges are 100% transparent and accurate.

### Acceptance Checks
1. Unit tests verify Tally XML parsing, Shopify order normalization, live dry-run preview, and honest mail status reporting.
2. `Accounts.tsx` Tally XML download downloads a `.xml` file containing valid Tally Prime `<ENVELOPE>` vouchers, and GSTR-1 downloads a GST filing CSV.

---

## Section 5 — Enterprise Depth & Production Hardening
**Status:** `[x] Core Enterprise Modules Completed & Verified` *(Optional hosted Cloud SQL PostgreSQL available on user confirmation)*

### Deliverables
- [x] **Quality Management (QM) Inspection Lots & Usage Decisions** (Guide Phase 7 §10.3):
  - Pure engine `/server/engine/quality.ts` + API routes (`/api/quality`, `/api/quality/act`).
  - Auto-spawns open QM inspection lots in `postActual` whenever receiving a SKU with `inspect_on_receipt === true`, reflected directly in `runActuals` (`quality`, `blocked`, `unrestricted`, `planning_stock`).
  - Split Usage Decisions (`Pass → Unrestricted`, `Rework → Blocked + auto-spawns firm RWK production order`, `Scrap → writes off stock + scrap movement`, `Return to Vendor → vendor return movement`) with inspection characteristics checklist and defect Pareto.
  - UI Studio `/scp/web/src/pages/Quality.tsx` wired at `#/quality`, `Execution → Quality & QM`, top section tabs, and `Cmd+K`.
- [x] **Configurable Variants / Light Super-BOMs** (Guide Scenario B — ATO/CTO):
  - Pure engine `/server/engine/variants.ts` + API routes (`/api/variants`, `/api/variants/configure`, `/api/variants/commit`).
  - Option-group Super-BOM explosion with live component-level ATP stock check, unit cost, quoted price, gross margin %, lead time, and 1-click **"Book Configured MTO Sales Order"** (materializes concrete SKU, resolved BOM, MTO location-product, and booked sales order).
  - UI Studio `/scp/web/src/pages/Variants.tsx` wired at `#/variants`, `Customer Orders → Variants (ATO/CTO)`, and `Cmd+K`.
- [x] **Indian GST E-Invoice (NIC IRP Schema v1.1 JSON)**:
  - `exportEinvoiceJson()` in `/server/engine/commercial.ts` (`Version: "1.1"`, `TranDtls`, `DocDtls`, `SellerDtls`, `BuyerDtls`, `ItemList`, `ValDtls`) dispatched via `/api/accounting/export?format=einvoice` and 1-click **"E-Invoice JSON"** button in Billing Studio.
- [ ] **Optional Managed Database Migration (Cloud SQL / PostgreSQL)**: Ready to provision on user opt-in when hosted multi-tenant PostgreSQL persistence is requested.
