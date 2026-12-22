/**
 * Phase 5 — Role-Adaptive Workspace Mode & Executive Digest / Command Palette Pure Logic
 * Supports three end-user personas:
 *   - "executive": Non-technical leadership (CEO / VP Ops / CFO) — plain-English boardroom KPIs,
 *                  1-click shock simulator, 6-item simplified navigation.
 *   - "guided":    Day-to-day Ops / Buyers / Managers — task-oriented guidance & streamlined rail.
 *   - "expert":    Full SAP IBP / Kinaxis power-user workbench (all 30+ modules).
 */
import { useEffect, useState } from "react";
import type { Dataset, FinanceResult, PlanResult, PromiseResult, TowerResult } from "../api/types";
import type { NavGroup } from "./nav";
import { safeDiv, safePct } from "./safeMath";
import { COLLECTIONS } from "../model/collections";

export type WorkspaceMode = "msme" | "executive" | "guided" | "expert";

const STORAGE_KEY = "scp.workspace_mode.v1";

export const MODE_META: Record<WorkspaceMode, { label: string; short: string; audience: string; summary: string }> = {
  msme: {
    label: "MSME Simple",
    short: "MSME",
    audience: "Factory Owners, Distributors & SMB Teams",
    summary: "6 plain-English screens: Today's Actions, GST Billing & Tally XML, Buy, Make, Forecast, and 10-Min Setup.",
  },
  executive: {
    label: "Executive Brief",
    short: "Exec",
    audience: "Leadership, VP Ops & Finance",
    summary: "Plain-English service, cash & risk overview with 1-click scenario testing — zero MRP jargon.",
  },
  guided: {
    label: "Guided Ops",
    short: "Guided",
    audience: "Buyers, Ops Managers & New Users",
    summary: "Daily workflow organized around plain-English jobs: orders, buying, stock, and data hygiene.",
  },
  expert: {
    label: "Expert Planner",
    short: "Expert",
    audience: "Supply Chain & S&OP Planners",
    summary: "Full multi-echelon workbench: MILP S&OP, PP/DS scheduling, WLS-MinT, DDMRP, and Master Data Studio.",
  },
};

const listeners = new Set<(m: WorkspaceMode) => void>();

export function getWorkspaceMode(): WorkspaceMode {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === "msme" || raw === "executive" || raw === "guided" || raw === "expert") return raw;
  } catch {
    /* ignore storage errors */
  }
  return "expert";
}

export function setWorkspaceMode(mode: WorkspaceMode) {
  try {
    localStorage.setItem(STORAGE_KEY, mode);
  } catch {
    /* ignore */
  }
  listeners.forEach((fn) => fn(mode));
}

export function useWorkspaceMode(): [WorkspaceMode, (m: WorkspaceMode) => void] {
  const [mode, setMode] = useState<WorkspaceMode>(() => getWorkspaceMode());
  useEffect(() => {
    const onChange = (next: WorkspaceMode) => setMode(next);
    listeners.add(onChange);
    return () => {
      listeners.delete(onChange);
    };
  }, []);
  return [mode, setWorkspaceMode];
}

/** Streamlines the navigation rail cleanly based on the active persona without removing underlying routes. */
export function filterNavForMode(nav: NavGroup[], mode: WorkspaceMode): NavGroup[] {
  if (mode === "expert") return nav;
  if (mode === "msme") {
    return [
      {
        label: "Daily Business",
        items: [
          { id: "msme", label: "Today's Actions", question: "What to buy, make, ship, and collect this week in plain English", run: "plan" },
          { id: "msme/billing", label: "Quotes & Invoices", question: "Issue GST invoices, print PDFs, WhatsApp customers, export Tally XML & GSTR-1", run: "sales" },
          { id: "buying", label: "Buy & Suppliers", question: "Create and send purchase orders to suppliers", run: "purchasing" },
          { id: "execution", label: "Make & Stock", question: "Post production output, stock receipts, and warehouse counts", run: "actuals" },
        ],
      },
      {
        label: "Forecast & Verticals",
        items: [
          { id: "demand", label: "Sales Forecast", question: "Check upcoming weekly sales demand by product", run: "forecast" },
          { id: "verticals", label: "Verticals Hub", question: "D2C channels, working capital CCC, FEFO expiry, spares & carbon traceability" },
          { id: "msme/onboarding", label: "Quick Setup", question: "10-minute plain-English company, product, stock & supplier setup" },
        ],
      },
    ];
  }
  if (mode === "executive") {
    return [
      {
        label: "",
        items: [
          { id: "home", label: "Executive Brief", question: "Service, cash, risk & urgent decisions in plain English" },
        ],
      },
      {
        label: "Boardroom views",
        items: [
          { id: "demand", label: "Demand Outlook", question: "Customer demand forecast and accuracy", run: "forecast" },
          { id: "tower", label: "Risk & Actions", question: "Alerts, root causes, and self-healing playbooks", run: "tower" },
          { id: "verticals", label: "Verticals Hub", question: "Industry KPIs: omnichannel, cash-to-cash, spares, lot recall & Scope-3 carbon" },
          { id: "finance", label: "Financial Impact", question: "Revenue, margin, working capital, and cash flow", run: "finance" },
          { id: "network", label: "Supply Chain Map", question: "Interactive map of plants, warehouses, suppliers, and flows" },
          { id: "whatif", label: "Scenario Lab", question: "Test what-if shocks and stochastic disruption risk" },
        ],
      },
      {
        label: "Data & onboarding",
        items: [
          { id: "setup", label: "Setup & Hygiene", question: "Upload ERP spreadsheets and check data health" },
        ],
      },
    ];
  }
  // Guided Ops: keep core operational sections with clear plain-English labels
  const keepIds = new Set(["home", "demand", "plan", "whatif", "selling", "buying", "execution", "finance", "tower", "verticals", "setup"]);
  return nav
    .map((g) => ({
      ...g,
      items: g.items.filter((it) => keepIds.has(it.id)),
    }))
    .filter((g) => g.items.length > 0);
}

export interface ExecutiveActionItem {
  id: string;
  severity: "critical" | "warning" | "ok";
  headline: string;
  detail: string;
  route: string;
  cta: string;
}

export interface ExecutiveDigest {
  otif: number | null;
  lateOrders: number;
  totalOrders: number;
  inventoryValue: number | null;
  revenue: number | null;
  marginPct: number | null;
  totalCost: number | null;
  workingCapitalDays: number | null;
  criticalAlerts: number;
  bottleneckName: string | null;
  bottleneckUtil: number | null;
  actions: ExecutiveActionItem[];
}

export function buildExecutiveDigest(
  ds: Dataset,
  plan: PlanResult | null,
  finance: FinanceResult | null,
  tower: TowerResult | null,
  promise?: PromiseResult | null,
): ExecutiveDigest {
  const locMap = new Map((ds.locations ?? []).map((l) => [l.id, l.name || l.id]));
  const prodMap = new Map((ds.products ?? []).map((p) => [p.id, p.name || p.id]));

  const otif = plan?.ok ? safePct(plan.kpis.on_time_fill_rate, 1, 0, true) : null;

  // Reconcile lateOrders vs totalOrders strictly from customer demand/promise lines so lateOrders <= totalOrders ALWAYS holds.
  let totalOrders = 0;
  let lateOrders = 0;
  if (promise?.ok && (promise.orders?.length ?? 0) > 0) {
    totalOrders = promise.orders.length;
    lateOrders = promise.orders.filter((o) => {
      const status = String((o as { status?: string }).status ?? "").toLowerCase();
      const lateDays = Number((o as { late_days?: number; delay_days?: number }).late_days ?? (o as { delay_days?: number }).delay_days ?? 0);
      const shortQty = Number((o as { short_qty?: number; unconfirmed_qty?: number }).short_qty ?? (o as { unconfirmed_qty?: number }).unconfirmed_qty ?? 0);
      return lateDays > 0 || shortQty > 0 || status === "late" || status === "short" || status === "unconfirmed";
    }).length;
  } else {
    const salesOrders = (ds.demand ?? []).filter((d) => d.kind === "sales_order");
    const demandPool = salesOrders.length > 0 ? salesOrders : (ds.demand ?? []);
    totalOrders = demandPool.length;
    if (plan?.ok && totalOrders > 0) {
      const lateKeys = new Set(
        plan.exceptions
          .filter((e) => e.severity === "error" || /LATE|SHORT|DELAY/i.test(e.code))
          .map((e) => `${e.location ?? ""}|${e.product ?? ""}`),
      );
      const affected = demandPool.filter((d) => lateKeys.has(`${d.location}|${d.product}`)).length;
      lateOrders = Math.min(totalOrders, affected);
    }
  }
  lateOrders = Math.max(0, Math.min(lateOrders, totalOrders));

  const invBuckets = finance?.ok ? (finance.inventory?.buckets ?? []) : [];
  const inventoryValue =
    invBuckets.length > 0
      ? safeDiv(invBuckets.reduce((acc, b) => acc + (b.value ?? 0), 0), invBuckets.length, 0)
      : plan?.ok
        ? plan.kpis.inventory_value_avg
        : null;

  const revenue =
    finance?.ok && (finance.serve?.length ?? 0) > 0
      ? finance.serve.reduce((acc, r) => acc + (r.revenue ?? 0), 0)
      : null;
  const servedCost =
    finance?.ok && (finance.serve?.length ?? 0) > 0
      ? finance.serve.reduce((acc, r) => acc + (r.plan_cost ?? r.total_cost ?? 0), 0)
      : null;
  const totalCost = servedCost ?? (plan?.ok ? plan.kpis.total_cost : null);
  const marginPct =
    revenue !== null && revenue > 0 && totalCost !== null
      ? safeDiv(revenue - totalCost, revenue, 0)
      : null;

  const dioKpi = tower?.ok ? tower.kpis.find((k) => k.id === "dio" || k.name.toLowerCase().includes("days of inventory")) : null;
  const workingCapitalDays = dioKpi?.value ?? null;

  const criticalAlerts = tower?.ok ? tower.kpis.filter((k) => k.status === "critical").length : 0;

  let bottleneckName: string | null = null;
  let bottleneckUtil: number | null = null;
  if (plan?.ok && plan.resources?.length) {
    const peakOf = (r: (typeof plan.resources)[number]) =>
      Math.max(0, ...(r.buckets ?? []).map((b) => b.utilization ?? 0));
    const worst = [...plan.resources].sort((a, b) => peakOf(b) - peakOf(a))[0];
    const peak = worst ? peakOf(worst) : 0;
    if (worst && peak > 0.85) {
      bottleneckName = `${worst.resource} at ${locMap.get(worst.location) ?? worst.location}`;
      bottleneckUtil = peak;
    }
  }

  const actions: ExecutiveActionItem[] = [];

  if (lateOrders > 0) {
    actions.push({
      id: "late-orders",
      severity: "critical",
      headline: `${lateOrders} delivery ${lateOrders === 1 ? "risk is" : "risks are"} projected across the horizon`,
      detail: "Run the Self-Healing Playbook solver to compare overtime, expedited shipping, and stock rebalancing with exact margin ROI.",
      route: "#/tower/playbooks",
      cta: "Compare recovery options",
    });
  }

  if (bottleneckName && bottleneckUtil !== null && bottleneckUtil >= 0.95) {
    actions.push({
      id: "bottleneck",
      severity: "warning",
      headline: `${bottleneckName} is running at ${Math.round(bottleneckUtil * 100)}% peak load`,
      detail: "A single breakdown or demand spike here will cascade into missed deliveries. Test adding an extra shift below.",
      route: "#/sop",
      cta: "Inspect capacity plan",
    });
  }

  const shortEx = plan?.ok ? plan.exceptions.find((e) => /SHORT|STOCKOUT/i.test(e.code) || e.severity === "error") : null;
  if (shortEx) {
    const pName = shortEx.product ? prodMap.get(shortEx.product) ?? shortEx.product : "key material";
    const lName = shortEx.location ? locMap.get(shortEx.location) ?? shortEx.location : "network";
    actions.push({
      id: "shortage",
      severity: "critical",
      headline: `Material shortage detected for ${pName} at ${lName}`,
      detail: shortEx.message || "Check supplier lead times or reallocate stock from another warehouse.",
      route: "#/plan",
      cta: "Open supply plan",
    });
  }

  if (actions.length === 0) {
    actions.push({
      id: "healthy",
      severity: "ok",
      headline: "Operations are running on schedule across all planned locations",
      detail: "Use the stress-test simulator below to verify how resilient your margin and service are against supplier or demand shocks.",
      route: "#/whatif",
      cta: "Open Risk Twin",
    });
  }

  return {
    otif,
    lateOrders,
    totalOrders,
    inventoryValue,
    revenue,
    marginPct,
    totalCost,
    workingCapitalDays,
    criticalAlerts,
    bottleneckName,
    bottleneckUtil,
    actions,
  };
}

export interface CommandItem {
  id: string;
  group: "Quick Actions" | "Workbenches" | "Master Data" | "Products" | "Locations";
  title: string;
  subtitle: string;
  keywords: string;
  route?: string;
  action?: "plan_all" | "mode_msme" | "mode_executive" | "mode_guided" | "mode_expert";
}

export function buildCommandItems(ds: Dataset | null, mode: WorkspaceMode): CommandItem[] {
  const items: CommandItem[] = [
    {
      id: "act-msme",
      group: "Quick Actions",
      title: "Switch to MSME Simple mode",
      subtitle: mode === "msme" ? "Currently active" : "6 plain-English screens: Today's Actions, GST Invoices, Tally XML & 10-Min Setup",
      keywords: "msme smb simple owner factory plain english billing gst tally mode",
      action: "mode_msme",
    },
    {
      id: "act-exec",
      group: "Quick Actions",
      title: "Switch to Executive Brief mode",
      subtitle: mode === "executive" ? "Currently active" : "Plain-English boardroom KPIs & shock simulator",
      keywords: "executive ceo vp manager simple non technical boardroom mode",
      action: "mode_executive",
    },
    {
      id: "act-guided",
      group: "Quick Actions",
      title: "Switch to Guided Ops mode",
      subtitle: mode === "guided" ? "Currently active" : "Daily buyer & operations manager workflow",
      keywords: "guided ops buyer manager workflow mode",
      action: "mode_guided",
    },
    {
      id: "act-expert",
      group: "Quick Actions",
      title: "Switch to Expert Planner mode",
      subtitle: mode === "expert" ? "Currently active" : "Full multi-echelon workbench with all engines",
      keywords: "expert planner full advanced ibp sap kinaxis mode",
      action: "mode_expert",
    },
    {
      id: "nav-msme-home",
      group: "Workbenches",
      title: "MSME Today's Actions",
      subtitle: "Plain-English daily dashboard: what to buy, make, ship, and collect",
      keywords: "msme home actions buy make ship collect simple",
      route: "msme",
    },
    {
      id: "nav-msme-billing",
      group: "Workbenches",
      title: "Billing & Document Studio (GST, PDF, Tally XML, GSTR-1)",
      subtitle: "1-click GST invoice creator, live print/PDF preview, UPI details, WhatsApp share, Tally & GSTR-1",
      keywords: "billing invoice gst pdf print tally xml gstr1 whatsapp upi studio",
      route: "msme/billing",
    },
    {
      id: "nav-msme-onboarding",
      group: "Workbenches",
      title: "10-Minute MSME Quick Setup Wizard",
      subtitle: "4-step guided factory setup with Excel/CSV paste and starter template",
      keywords: "onboarding setup wizard msme quick start excel paste",
      route: "msme/onboarding",
    },
    {
      id: "nav-quality",
      group: "Workbenches",
      title: "Quality Management (QM) Inspection Lots",
      subtitle: "Inspection lots, pass/rework/scrap/return usage decisions, and receipt QA gates",
      keywords: "quality qm inspection lot usage decision rework scrap pass qa defect",
      route: "quality",
    },
    {
      id: "nav-variants",
      group: "Workbenches",
      title: "Configurable Product Variants (ATO/CTO Super-BOM)",
      subtitle: "Option-driven Super-BOM explosion, component ATP check, margin pricing, and MTO booking",
      keywords: "variants configurator super bom ato cto mto options build custom",
      route: "variants",
    },
    {
      id: "nav-verticals",
      group: "Workbenches",
      title: "Verticals Intelligence Hub (All 6 Industries)",
      subtitle: "Omnichannel D2C, Wholesale Cash-to-Cash CCC, Cold-Chain FEFO, MRO Spares, Lot Recall & Scope-3 Carbon, Supplier ESG",
      keywords: "verticals industry d2c omnichannel wholesale ccc working capital fefo expiry rma mro spares recall carbon esg",
      route: "verticals",
    },
    {
      id: "act-plan",
      group: "Quick Actions",
      title: "Plan everything now",
      subtitle: "Recalculate forecast, MRP supply, schedule, finance, and alerts",
      keywords: "plan run calculate recalculate mrp solve",
      action: "plan_all",
    },
    {
      id: "nav-exec",
      group: "Workbenches",
      title: "Executive Brief",
      subtitle: "Boardroom KPIs, 1-click shock simulator & priority digest",
      keywords: "executive brief summary dashboard ceo",
      route: "executive",
    },
    {
      id: "nav-tower-pb",
      group: "Workbenches",
      title: "Self-Healing Control Tower Playbooks",
      subtitle: "Compare counterfactual recovery actions with exact OTIF/Margin ROI",
      keywords: "tower playbooks recovery exceptions self healing alerts",
      route: "tower/playbooks",
    },
    {
      id: "nav-demand-intel",
      group: "Workbenches",
      title: "Demand Intelligence (Sensing, Causal & WLS-MinT)",
      subtitle: "Short-term demand sensing, price/promo elasticity, N-level reconciliation",
      keywords: "demand sensing elasticity cannibalization hierarchy mint forecast",
      route: "demand/intelligence",
    },
    {
      id: "nav-risk",
      group: "Workbenches",
      title: "Monte Carlo Stochastic Risk Twin",
      subtitle: "Correlated disruption simulation, VaR 95%, CVaR & SKU stockout probabilities",
      keywords: "risk twin monte carlo var cvar stochastic disruption whatif",
      route: "whatif",
    },
    {
      id: "nav-sop",
      group: "Workbenches",
      title: "MILP S&OP Optimizer & Scope-3 Carbon Cap",
      subtitle: "Discrete setup/MOQ/FTL integer optimization and carbon shadow pricing",
      keywords: "sop milp optimizer carbon co2 capacity linear program",
      route: "sop",
    },
    {
      id: "nav-schedule",
      group: "Workbenches",
      title: "PP/DS Metaheuristic Factory Schedule",
      subtitle: "Simulated Annealing finite-capacity shop floor Gantt",
      keywords: "schedule ppds gantt factory simulated annealing changeover",
      route: "schedule",
    },
    {
      id: "nav-hygiene",
      group: "Workbenches",
      title: "Full-Network Master Data Hygiene",
      subtitle: "Audit 8 master domains and 1-click atomic repair",
      keywords: "hygiene clean data audit repair health score setup",
      route: "setup/hygiene",
    },
    {
      id: "nav-erp",
      group: "Workbenches",
      title: "Universal Multi-Sheet ERP Onboarding",
      subtitle: "Upload Excel (.xlsx) or CSV batch with auto-mapping & auto-heal",
      keywords: "erp import onboarding excel xlsx csv upload wizard",
      route: "setup/erp-import",
    },
    {
      id: "nav-network",
      group: "Workbenches",
      title: "Supply Chain Network Map",
      subtitle: "Interactive topology of suppliers, plants, DCs, and customer flows",
      keywords: "network map topology graph lanes flows",
      route: "network",
    },
    {
      id: "nav-buying",
      group: "Workbenches",
      title: "Buying & Supplier Portal Links",
      subtitle: "Purchase orders, supplier collaboration links, UBL XML & payments",
      keywords: "buying procurement purchase orders supplier portal ubl",
      route: "buying",
    },
    {
      id: "nav-connections",
      group: "Workbenches",
      title: "Enterprise Connections (API Keys, ERP, Mail)",
      subtitle: "Scoped API keys, bidirectional ERP REST sync, scheduled imports",
      keywords: "connections erp api keys webhooks scheduled imports mail",
      route: "connections",
    },
    {
      id: "nav-finance",
      group: "Workbenches",
      title: "Finance & Working Capital",
      subtitle: "Revenue, COGS, gross margin, inventory valuation, and cash flow",
      keywords: "finance money cash margin working capital budget",
      route: "finance",
    },
  ];

  // Master data tables
  for (const col of COLLECTIONS) {
    const count = ds ? ((ds[col.key as keyof Dataset] as unknown[] | undefined)?.length ?? 0) : 0;
    items.push({
      id: `md-${col.key}`,
      group: "Master Data",
      title: `Master Data · ${col.label}`,
      subtitle: `${count} records — ${col.blurb.slice(0, 72)}`,
      keywords: `master data table ${col.key} ${col.label} ${col.group}`,
      route: `data/${col.key}`,
    });
  }

  // Live Products & Locations from current dataset
  if (ds) {
    for (const p of (ds.products ?? []).slice(0, 80)) {
      items.push({
        id: `prod-${p.id}`,
        group: "Products",
        title: p.name || p.id,
        subtitle: `${p.id} · ${p.type}${p.family ? ` · ${p.family}` : ""}`,
        keywords: `product sku ${p.id} ${p.name ?? ""} ${p.family ?? ""} ${p.type}`,
        route: `data/products/${p.id}`,
      });
    }
    for (const l of (ds.locations ?? []).slice(0, 60)) {
      items.push({
        id: `loc-${l.id}`,
        group: "Locations",
        title: l.name || l.id,
        subtitle: `${l.id} · ${l.type}${l.region ? ` · ${l.region}` : ""}`,
        keywords: `location plant warehouse dc supplier customer ${l.id} ${l.name ?? ""} ${l.region ?? ""} ${l.type}`,
        route: `network/${l.id}`,
      });
    }
  }

  return items;
}

export function searchCommandItems(items: CommandItem[], query: string, limit = 14): CommandItem[] {
  const q = query.trim().toLowerCase();
  if (!q) {
    return items.filter((i) => i.group === "Workbenches" || i.group === "Quick Actions").slice(0, limit);
  }
  const tokens = q.split(/\s+/).filter(Boolean);
  const scored: { item: CommandItem; score: number }[] = [];
  for (const item of items) {
    const titleL = item.title.toLowerCase();
    const hay = `${titleL} ${item.subtitle.toLowerCase()} ${item.keywords.toLowerCase()}`;
    if (!tokens.every((t) => hay.includes(t))) continue;
    let score = 10;
    if (titleL === q) score += 100;
    else if (titleL.startsWith(q)) score += 60;
    else if (titleL.includes(q)) score += 35;
    if (item.group === "Workbenches" || item.group === "Quick Actions") score += 8;
    scored.push({ item, score });
  }
  scored.sort((a, b) => b.score - a.score || a.item.title.localeCompare(b.item.title));
  return scored.slice(0, limit).map((x) => x.item);
}
