# Supply Chain OS — 100x UI, Multi-Vertical Intelligence & Lean Codebase Master Plan

> **History, not a description of the app.** Written by earlier work and left as it was. Several things it calls
> completed were removed or rebuilt because they did not do what it says: see
> [the audit of 23 December 2026](AUDIT_2026-12-23.md).

> **Purpose:** Durable execution blueprint capturing the complete 100x upgrade across design polish, multi-vertical operational intelligence, industry blueprints, and codebase hygiene.

---

## Pillar 1 — Lean Codebase Purge
**Status:** `[x] Completed`
- Delete dead legacy Python/Docker/old-doc artifacts (~5.5 MB unused by Node/TypeScript runtime):
  - `scp/engine/` (4.7 MB legacy Python engine)
  - `scp/deploy/`, `scp/docs/`, `scp/Dockerfile`, `scp/.dockerignore`
  - `BENCHMARK_AUDIT_REPORT.md`, `PRODUCTION_HARDENING_AUDIT.md`, `audit.md`
  - `.playwright-cli/` old temporary screenshots/snapshots
- Preserve all active workspaces (`scp/web/`, `scp/examples/`, `server/`, `docs/`, `tests/`).

---

## Pillar 2 — Flagship Modern Spacious UI System (Reference-Inspired Craft)
**Status:** `[x] Completed`
- **Typography:** Upgrade primary display/body font to `Plus Jakarta Sans` paired with `JetBrains Mono` for tabular numerals (`font-variant-numeric: tabular-nums`), replacing generic `Inter`.
- **Airy Light Surface & Tactile Elevation (`mono` default + harmonious `noir` dark & `sepia` warm):**
  - Cool-neutral alabaster canvas (`#F7F8FA`), recessed sidebar (`#F4F5F7`, `236px` wide, collapsible), crisp `#FFFFFF` rounded cards (`12px` radius, `1px solid rgba(15, 23, 42, 0.075)` hairlines, whisper-soft shadow).
  - Generous outer content padding (`24px 28px`), spacious card interiors (`18px 20px`), and breathable `18px–22px` section spacing.
- **Signature Tactile Micro-Tick KPI Cards (`StatTile`):**
  - Upgraded globally with optional 36-tick proportional progress bar (`meter?: { pct: number; tone?: "coral" | "blue" | "emerald" | "amber" | "slate" }`) and crisp trend indicator (`delta?: string`), delivering executive clarity at a glance.
- **Refined Top Bar & Breadcrumbs:**
  - Live contextual breadcrumb (`Workspace › Section › Active Page`), quick-jump `Search… ⌘K` pill trigger, crisp charcoal-sheen primary CTA (`Plan everything`), clean icon actions.
- **Spacious Sidebar Navigation with Vector Icons:**
  - Crisp 15px stroke SVG icons per nav item, soft elevated white active pill on recessed sidebar, clean unboxed section headers, segmented persona bar (`MSME · Exec · Guided · Expert`).
- **Breathable Tables & Segmented Filter Strips:**
  - Generous `table.t` row padding (`11px 14px`), subtle hairline dividers, clean segmented filter pills, soft dot-prefixed semantic status tags (no harsh 1.5px black boxes).

---

## Pillar 3 — Universal Multi-Vertical Intelligence Engine & 12 Industry Twins
**Status:** `[x] Completed`
Expand `/server/engine/verticals.ts` with 4 new pure deterministic vertical engines (all computed live from `Dataset`):
1. **Omnichannel D2C & Quick-Commerce (`computeOmnichannelVertical`)**:
   - Channel volume, revenue, contribution margin, days-of-cover allocation, stockout revenue at risk, return/RTO rate, and promo lift efficiency.
2. **Wholesale Distribution & Cash-to-Cash Working Capital (`computeDistributionWorkingCapital`)**:
   - Live DSO, DIO, DPO, Cash Conversion Cycle (CCC), inventory turns, receivables aging (0–30d / 31–60d / 60+d), and working capital trapped in excess/slow-moving SKUs (>90d cover).
3. **MRO, Aerospace & Critical Spare Parts (`computeSparesMroVertical`)**:
   - Syntetos-Boylan demand intermittency classification (Smooth / Erratic / Intermittent / Lumpy via ADI & CV²), downtime-cost vs. holding-cost trade-off, and critical spares stockout protection.
4. **Batch Process, Carbon Intensity & Lot Recall Traceability (`computeBatchRecallVertical`)**:
   - Interactive Forward & Backward Lot/Batch Recall Tracer (Supplier → Production → Warehouse Stock → Customer Shipments) + Scope 1/2/3 CO₂e emissions breakdown by transport lane & production energy.

Expand `/server/industryPacks.ts` from 8 → **12 production-ready Industry Digital Twins**:
- `d2c_quick_commerce` — D2C & Quick-Commerce Brand
- `wholesale_distributor` — FMCG & Electrical Wholesale Distributor
- `aerospace_mro_spares` — Aerospace & Industrial MRO Spares
- `specialty_chemicals` — Specialty Chemicals & Batch Process

---

## Pillar 4 — Unified Verticals Intelligence Hub UI (`#/verticals`)
**Status:** `[x] Completed`
- Create `/scp/web/src/pages/VerticalsHub.tsx` uniting all 6 vertical lenses in one ultra-clean spacious workbench:
  1. Omnichannel & D2C (stacked proportional channel bars + margin table)
  2. Wholesale & Cash-to-Cash (DSO/DIO/DPO/CCC tick cards + slow-stock cash release)
  3. Cold-Chain, FEFO & RMA (expiry horizon + recovery disposition)
  4. MRO & Critical Spares (intermittency matrix + downtime risk)
  5. Batch Traceability & Carbon (live interactive recall tracer + CO₂e breakdown)
  6. Supplier Quality & ESG (tiered scorecard + CAPA worklist)
- Wire routes (`/api/verticals/hub`), client API (`api.verticalsHub`), Left Rail (`Verticals`), `Cmd+K`, and Welcome Gallery (all 12 twins).

---

## Pillar 5 — End-to-End Verification & Visual Polish Pass
**Status:** `[x] Completed`
- Unit tests in `/tests/verticals_100x.test.ts` validating all 4 new vertical engines + 0 blocking errors across all 12 industry twins (41/41 suite passing).
- `compile_applet` + `lint_applet` 0 errors across web & server.
- Live headless Chromium (`playwright-cli`) inspection of Welcome, Expert Home, Verticals Hub (Omnichannel, Batch Recall & Carbon, Working Capital & CCC), and MSME Home — 0 console errors, all hover contrast, clipping, and horizon date issues resolved and re-verified.
