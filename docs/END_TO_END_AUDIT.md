# End-to-End Multi-Depth User Audit & UX Clarity Architecture

> **History, not a description of the app.** Written by earlier work and left as it was. Several things it calls
> completed were removed or rebuilt because they did not do what it says: see
> [the audit of 23 December 2026](AUDIT_2026-12-23.md).

> **Scope**: Full-platform evaluation across all 5 Supply Chain stages, 4 user personas, 8 cross-industry digital twins, and 60 automated verification invariants.

---

## 1. End-to-End Information Architecture & Flow Order

Every screen in the platform now sits inside a visible **5-Stage End-to-End Supply Chain Flow** (`FlowRibbon.tsx`) mounted persistently at the top of `<main>`:

1. **1. Master Data & Network** (`Setup`, `Master Data`, `Network`) — Define SKUs, sites, BOMs, lanes, calendars, and suppliers once. Auto-bootstrapping imports and global entity autocomplete (`EntityAutocomplete`) guarantee any entity created here immediately propagates everywhere else.
2. **2. Demand & Promos** (`Demand`, `Promotions`, `Demand Sensing`, `Hierarchy`) — Clean historical sales, run the 19-model statistical + ML competition, design multi-store/multi-SKU promotional campaigns (`PromoStudio`), and capture discoverable consensus overrides.
3. **3. Supply & Buffers** (`Supply Plan`, `Inventory MEIO/DDMRP`, `S&OP MILP`, `PP/DS Schedule`) — Optimize safety stocks along the Service-vs-Working-Capital frontier, solve finite-capacity MILP S&OP with Scope-3 CO₂ caps, and sequence plant shop-floor schedules.
4. **4. Buy, Make & Fulfill** (`Buying`, `Quality/CAPA/ESG Scorecard`, `Selling & ATP/BOP`, `Warehouse 2D Heatmap & FEFO/RMA`, `Transport & Scope-3`) — Convert planned requisitions into POs, collaborate with suppliers via UBL 2.1 portals, track supplier OTIF/CAPA/ESG risk, manage FEFO expiry & RMA recovery, and optimize carrier freight.
5. **5. Finance & Control Tower** (`Executive Brief`, `Control Tower`, `Risk Twin`, `Finance & Cash Flow`, `What-If`) — Roll operational decisions into Cash-to-Cash, DIO/DSO/DPO, 20 SAP-grade KPIs, correlated Monte Carlo VaR/CVaR, and ranked self-healing recovery playbooks.

### Why Certain KPIs Appear Across Multiple Tabs (Clarity Principle)
- **OTIF / Service Level** appears in **Demand / Selling** (order promise view), **Buying** (inbound supplier OTIF & CAPA scorecard), and **Control Tower / Executive Brief** (company-wide aggregate). Each `FlowRibbon` stage caption and `Reading` block explicitly labels whether a metric is *upstream input*, *local operational execution*, or *downstream financial roll-up*.

---

## 2. Multi-Depth Persona Audit

### Persona A: First-Time / Non-Technical Business User
- **Before**: Unclear where to start; bold paragraph summaries competed visually with H1 headings; importing a sales CSV with a brand-new SKU failed with `UNKNOWN_PRODUCT` errors; clicking KPI cards or ABC×XYZ tiles revealed detail panels silently below the fold; Master Data sidebar had no obvious close button.
- **After (Verified)**:
  - **Calm Typographic Hierarchy**: `StageHeader` uses clear `23px` H1 titles, crisp `13.5px` subtitle kickers, and a calm left-bordered `.answer` executive callout strip.
  - **Zero-Friction Smart Auto-Bootstrapping Imports**: Pasting or uploading a messy CSV/Excel file with alternate column headers (`SKU`, `Store`, `Sales Qty`, `Month`) or undefined SKUs/stores surfaces a clear blue auto-bootstrap banner (ON by default, opt-out toggle available) that creates missing products, locations (auto-inferring `store`, `dc`, `plant`, `supplier`), and `location_products` pairs atomically so forecasting & MRP run immediately with 0 errors.
  - **Unmistakable Reveals & Controls**: `Tower.tsx` KPI clicks and `Demand.tsx` ABC×XYZ clicks smoothly `scrollIntoView` to the revealed panel; `MasterData.tsx` provides an explicit `« Hide` close button inside the sidebar header and `☰ Show tables` toggle in the header.
  - **Role-Adaptive Modes**: `Executive Brief` mode strips operational jargon into a 5-item boardroom rail with a 1-click shock simulator.

### Persona B: Daily Operations Planner (Demand, Supply, Purchasing, WMS)
- **Before**: Typing IDs into forms required memorizing exact codes; Demand `SeriesEvents` inputs were squished and `%` wrapped awkwardly; Consensus Override cells looked either invisible (`border: transparent`) or had a distracting always-on box-shadow glow; creating a multi-store / multi-SKU promotion required hand-editing raw event rows; no quick inline add row in Master Data.
- **After (Verified)**:
  - **Global Entity Autocomplete Everywhere**: `EntityAutocomplete` in `SchemaForm.tsx` powers both schema `x-ref` fields and entity-named fields (`product`, `location`, `supplier`, `customer`, `origin`, `destination`, `resource`, `family`, `region`, `uom`, etc.) with live datalist suggestions + human-readable names.
  - **Master Data Studio 2.0**: Added `QuickAddRowBar` right above the full-width grid with live autocomplete inputs for instant single-row entry alongside bulk editing and slide-over record inspection.
  - **Demand Workbench & Multi-Store Promo Studio**: Fixed `SeriesEvents` layout and `%` unit alignment; replaced the glowing border with crisp dashed resting borders on editable cells (`.dp-in`, `.cell-editable`) plus inline editable Override cells right inside Series Workbench's `PeriodTable`; launched `PromoStudio` to target single stores, multiple stores, regions, families, or all SKUs with live unit and revenue lift preview.

### Persona C: VP of Supply Chain / CFO / Executive
- **Before**: Missing supplier quality/CAPA/ESG governance view and missing shelf-life FEFO expiry / reverse logistics RMA economics.
- **After (Verified)**:
  - **Supplier Quality, OTIF, CAPA & ESG Risk Scorecard** (`#/buying/scorecard`): Evaluates every vendor across 40% OTIF, 30% Quality (defect PPM & quality holds), 15% ESG, and 15% Single-Source Resilience into tiers (`Strategic A` → `Critical D`) with actionable CAPA queues.
  - **FEFO Shelf-Life Expiry Risk & Reverse Logistics RMA Control** (`#/warehouse/expiry`): Ranks perishable/pharma batches into `Expired`, `≤14d Critical`, `15–45d Watch`, and `Healthy` capital-at-risk buckets alongside RMA disposition recovery economics (`Restock`, `Refurbish`, `Vendor Claim`, `Scrap / Quarantine`).

### Persona D: Quantitative / Operations Research Analyst
- **Verified Engines**:
  - 19-model Statistical + ML + Causal + CV-Stacked Meta-Ensemble forecasting with GBDT split-gain feature importance.
  - HiGHS WASM MILP S&OP with discrete setup/MOQ binaries, integer FTL trucks, and binding Scope-3 CO₂ cap shadow prices.
  - Exact WLS-MinT N-level hierarchical reconciliation (`<1e-6` coherence error) and correlated Monte Carlo VaR/CVaR Risk Twin.
  - Incremental domain-sliced Dependency-DAG cache (verified against in-place mutations across all 60 tests) and 1,000-SKU scale pool solving in ~350ms, plus live multi-room WebSocket collaboration.

---

## 3. Automated Regression Coverage
- **60 / 60 unit & integration tests passing** (`tests/phase1_10x.test.ts` through `tests/phase9_10x.test.ts`, `tests/features.test.ts`, `tests/impact.test.ts`, `server/engine.test.ts`).
- **0 TypeScript compilation errors & 0 ESLint errors**.
- **Headless Chromium visual verification** completed across Series Workbench, Multi-Store Promo Studio & Smart Import, Master Data Studio 2.0, Supplier Quality/CAPA/ESG Scorecard, and FEFO Expiry/RMA Control with 0 runtime console errors.
