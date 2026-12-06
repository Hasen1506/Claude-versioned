/**
 * Canonical SAP S/4HANA + IBP + PP/DS End-to-End Supply Chain Process Blueprint.
 *
 * Benchmarked directly against SAP Help documentation:
 *   1. Master Data & MRP 1-4 (Material Master, BOM, Routing/PDS, Production Versions, Resources)
 *   2. Demand Planning (Statistical Forecast -> Overrides/Promos -> Consensus Demand + Forecast Error)
 *   3. Inventory Optimization (Safety Stock Policies, Critical Ratio alpha*, Multi-Echelon MEIO)
 *   4. Tactical Supply & Capacity Simulation (pMRP / S&OP HiGHS MILP Optimizer -> Feasible PIR Release)
 *   5. Demand Mgmt, Order Capture & aATP / BOP (Strategy 10/40/20/50/70, Sales Orders, ATP/BOP -> Planning File)
 *   6. Operational MRP Live (MD01N Net-Change Infinite-Capacity Netting & Low-Level Code Explosion -> MD04)
 *   7. Finite Detailed Scheduling (PP/DS) & Execution (DS Heuristics/Optimizer -> Shop-Floor Orders, POs, WMS/TMS)
 */

export interface ProcessStage {
  id: string;
  step: number;
  shortLabel: string;
  title: string;
  sapEquivalent: string;
  target: string;
  pages: string[];
  summary: string;
  inputs: string[];
  processing: string[];
  outputs: string[];
  nextStageId: string | null;
}

export const SAP_PROCESS_STAGES: ProcessStage[] = [
  {
    id: "master",
    step: 1,
    shortLabel: "Master Data & MRP 1–4",
    title: "Master Data, Material Master (MRP 1–4) & PDS",
    sapEquivalent: "MM01/02 · CS01 · CA01 · C223 (PDS)",
    target: "material",
    pages: ["data", "settings", "setup", "readiness", "network", "material", "machines", "connections"],
    summary: "Define sites, products, MRP 1–4 rules, BOMs, routings (Production Versions / PDS), shift calendars, and Advanced Planning (PP/DS) flags.",
    inputs: [
      "Locations, Products, Suppliers & Transport Lanes",
      "MRP 1–4 parameters: Strategy (10/40/20/50/70), Lot Sizing, Lead Times, PP/DS flag",
      "Production Versions / PDS (BOM + Routing steps), Resources & Shift Calendars",
    ],
    processing: [
      "Assigns Low-Level Codes (LLC 0 finished goods → LLC N raw materials)",
      "Validates BOM cycles, missing sourcing rules, calendars & master data completeness",
      "Maps materials marked Advanced Planning to the embedded PP/DS scheduling scope",
    ],
    outputs: [
      "Validated Planning Model & Supply Network Graph",
      "Low-Level Code sequence for MRP Live & PDS routings for PP/DS",
    ],
    nextStageId: "demand",
  },
  {
    id: "demand",
    step: 2,
    shortLabel: "Demand Planning",
    title: "Statistical Forecasting & Consensus Demand",
    sapEquivalent: "SAP IBP for Demand · MD61",
    target: "demand",
    pages: ["demand"],
    summary: "Generate statistical baselines across 19 models, layer promotions/NPI & planner overrides, and align Consensus Demand + Forecast Error.",
    inputs: [
      "52-week demand history per SKU-site & product hierarchy",
      "Promotional lift events, New Product Intro (NPI) curves & sales overrides",
    ],
    processing: [
      "Fits 19 statistical & intermittent models (ETS, Holt-Winters, SARIMA, Croston/SBA)",
      "Reconciles hierarchy (WLS-MinT) & measures Forecast Error (WAPE / CV / σ_D)",
      "Produces unconstrained Consensus Demand prior to supply & capacity checks",
    ],
    outputs: [
      "Consensus Demand stream (feeds Inventory Optimization & pMRP/S&OP)",
      "Empirical Forecast Error σ_D / CV (feeds Safety Stock sizing)",
    ],
    nextStageId: "inventory",
  },
  {
    id: "inventory",
    step: 3,
    shortLabel: "Safety Stock & MEIO",
    title: "Inventory Optimization & Safety Stock Targets",
    sapEquivalent: "SAP IBP for Inventory (IO / MEIO)",
    target: "policy",
    pages: ["policy", "inventory"],
    summary: "Size single-echelon and multi-echelon safety stock buffers using Consensus Demand, σ_D, lead-time σ_L, and Newsvendor Critical Ratio α*.",
    inputs: [
      "Consensus Demand & Forecast Error (σ_D / CV) from Stage 2",
      "Replenishment Lead Time (L), Lead-Time Std Dev (σ_L) & Review Period (R)",
      "Underage stockout margin (C_u) vs. Overage carrying cost (C_o) & BOM echelons",
    ],
    processing: [
      "Computes optimal service level via Critical Ratio α* = C_u / (C_u + C_o) → z-score",
      "Evaluates SS = z · √((L + R)·σ_D² + d̄²·σ_L²) (or Beta Fill-Rate loss function)",
      "Runs multi-echelon MEIO risk pooling across plant, DC, and component buffers",
    ],
    outputs: [
      "Recommended Safety Stock targets per SKU-site (applied BEFORE supply & MRP runs)",
      "Reorder points & decoupling buffer placement across network echelons",
    ],
    nextStageId: "pmrp",
  },
  {
    id: "pmrp",
    step: 4,
    shortLabel: "pMRP & S&OP Opt.",
    title: "Tactical Supply Simulation (pMRP & HiGHS MILP Optimizer)",
    sapEquivalent: "SAP pMRP · IBP S&OP Supply Optimizer",
    target: "sop",
    pages: ["sop", "cycle", "whatif", "versions"],
    summary: "Simulate rough-cut capacities, optimize production/transport/overtime with HiGHS MILP, resolve bottlenecks, and release Feasible PIRs.",
    inputs: [
      "Consensus Demand + Safety Stock targets from Stages 2–3",
      "Rough-cut work center capacities, supplier bounds, overtime costs & carbon caps",
    ],
    processing: [
      "Solves multi-period HiGHS LP/MILP minimizing production, holding, transport, overtime & shortage penalties",
      "Simulates pMRP capacity pre-builds, alternate sourcing & what-if shock scenarios",
      "Generates an executive-agreed, capacity-feasible demand & supply plan",
    ],
    outputs: [
      "Feasible PIRs (Planned Independent Requirements) released to Demand Management",
      "Approved S&OP capacity, overtime, capex & inventory targets",
    ],
    nextStageId: "atp",
  },
  {
    id: "atp",
    step: 5,
    shortLabel: "Orders, aATP & BOP",
    title: "Demand Management, Order Capture & aATP / BOP",
    sapEquivalent: "VA01 · aATP (CO09) · BOP · PPH_DBVM",
    target: "promise",
    pages: ["selling", "promise", "variants"],
    summary: "Apply Strategy 10/40/20/50/70 PIR consumption, promise customer orders via aATP/CTP/BOP, and trigger Net-Change Planning File entries.",
    inputs: [
      "Feasible PIRs from Stage 4 & live Customer Sales Orders (Order Capture)",
      "Available stock, firm receipts, planned supply & customer priority tiers",
    ],
    processing: [
      "Applies Material Master Planning Strategy (10 pure MTS, 40 MTS+Consumption, 20 MTO, 50 ATO)",
      "Runs aATP / CTP availability checks & BOP (Win / Gain / Redistribute) prioritization",
      "Marks affected SKU-sites in the Net-Change Planning File (PPH_DBVM) with Material Availability Dates",
    ],
    outputs: [
      "Confirmed Customer Promise Dates & Backorder allocations",
      "Net-Change Planning File entries triggering Operational MRP Live",
    ],
    nextStageId: "mrp",
  },
  {
    id: "mrp",
    step: 6,
    shortLabel: "MRP Live & MD04",
    title: "Operational MRP Live (MD01N) & Stock/Requirements (MD04)",
    sapEquivalent: "MD01N (MRP Live) · MD04 · CM25",
    target: "plan",
    pages: ["plan", "capacity"],
    summary: "Execute Low-Level Code infinite-capacity net requirements netting, explode multi-level BOMs, and inspect live MD04 exceptions.",
    inputs: [
      "Net-Change Planning File entries, unconsumed PIRs & confirmed Sales Orders",
      "Unrestricted Stock, Fixed Receipts (POs / Prod Orders) & Safety Stock floor",
    ],
    processing: [
      "Processes LLC 0 → LLC N: Net Req = Gross Req + Safety Stock − On-Hand − Fixed Receipts",
      "Applies Lot Sizing (L4L, Fixed, POQ, EOQ, Min-Max), Lead-Time Offsetting & BOM Explosion",
      "Flags MD04 Exception Messages (Stockout 96, Below Safety 05, Past-Due 52, Start-in-Past 10)",
    ],
    outputs: [
      "Planned Orders (in-house make / stock transfers) & Purchase Requisitions",
      "Live MD04 Stock/Requirements List & rough-cut daily capacity overload alerts",
    ],
    nextStageId: "ppds",
  },
  {
    id: "ppds",
    step: 7,
    shortLabel: "PP/DS & Execution",
    title: "Finite Detailed Scheduling (PP/DS), Shop-Floor & Control Tower",
    sapEquivalent: "ePP/DS (/SAPAPO/CDPS0) · CO01 · ME21N · EWM/TM",
    target: "schedule",
    pages: ["schedule", "buying", "outside", "execution", "quality", "warehouse", "transport", "finance", "accounts", "group", "tower", "verticals", "executive", "home", "history", "proof"],
    summary: "Sequence Advanced Planning orders in finite clock time (DS Heuristics & DS Optimizer), commit dates back to MRP, and execute POs, WMS, TMS & Finance.",
    inputs: [
      "Planned & Firm Production Orders from MRP Live (filtered by PP/DS flag)",
      "PDS Routings, Shift Calendars, OEE, Sequence-Dependent Setup Matrix & Component Arrivals",
    ],
    processing: [
      "Sequences operations in finite clock time via DS Heuristics (EDD/SPT/Slack/CR/Campaign/JIT) or DS Optimizer (SA)",
      "Resolves work center overloads & sequence-dependent changeovers while checking parts readiness",
      "Converts approved proposals into Production Orders, POs, QM lots, WMS picks, TMS loads & Invoices",
    ],
    outputs: [
      "Feasible Finite Shop-Floor Schedule (committed back to MRP & aATP)",
      "Executed Supply, Shipped Customer Orders, Cash-to-Cash Finance & Control Tower KPIs",
    ],
    nextStageId: null,
  },
];

export function stageForPage(page: string): ProcessStage | null {
  return SAP_PROCESS_STAGES.find((s) => s.pages.includes(page)) ?? null;
}
