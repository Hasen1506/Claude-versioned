import type {
  Dataset,
  FinanceResult,
  InventoryResult,
  PlanResult,
  PromiseResult,
  ScheduledOp,
  ScheduleResult,
  TowerResult,
} from "../api/types";

export interface PlanMetricsSnapshot {
  currency: string;
  revision: number;
  at: string;
  servicePct: number | null;
  totalCost: number | null;
  lateOrders: number | null;
  totalOrders: number | null;
  inventoryValue: number | null;
  minCash: number | null;
  exceptionsCount: number | null;
  offTargetKpis: number | null;
}

export interface ImpactMetricDelta {
  id: "service" | "cost" | "late" | "inventory" | "cash";
  label: string;
  before: number | null;
  after: number | null;
  delta: number | null;
  unit: "pct" | "money" | "count";
  polarity: "good" | "bad" | "neutral";
  changed: boolean;
  href: string;
}

export interface ImpactDelta {
  at: string;
  currency: string;
  triggerParts: string[];
  triggerLabel: string;
  metrics: ImpactMetricDelta[];
  hasChanges: boolean;
}

export interface RunsSlice {
  plan?: { data: PlanResult | null };
  schedule?: { data: ScheduleResult | null };
  finance?: { data: FinanceResult | null };
  inventory?: { data: InventoryResult | null };
  promise?: { data: PromiseResult | null };
  tower?: { data: TowerResult | null };
}

const PART_LABELS: Record<string, string> = {
  demand: "Demand",
  sales_history: "Sales history",
  forecast_overrides: "Forecast overrides",
  promotions: "Promotions",
  products: "Products",
  locations: "Locations",
  location_products: "Stock & policies",
  purchasing_sources: "Suppliers",
  production_sources: "Production & BOMs",
  lanes: "Transport lanes",
  resources: "Machines & labour",
  scheduling: "Shop-floor settings",
  changeovers: "Changeover matrix",
  receipts: "Open orders",
  movements: "Stock movements",
  purchase_orders: "Purchase orders",
  deliveries: "Deliveries",
  invoices: "Customer invoices",
  vendor_invoices: "Vendor invoices",
  settings: "Settings",
};

export function describeChangedParts(parts: string[]): string {
  const uniq = [...new Set(parts.filter((p) => p && p !== "*"))];
  if (!uniq.length) return "Plan recalculated";
  const mapped = uniq.map((p) => PART_LABELS[p] ?? p.replace(/_/g, " "));
  if (mapped.length <= 3) return `Edited ${mapped.join(", ")}`;
  return `Edited ${mapped.slice(0, 2).join(", ")} + ${mapped.length - 2} more`;
}

export function capturePlanMetrics(
  runs: RunsSlice,
  ds: Dataset | null,
  revision: number,
): PlanMetricsSnapshot | null {
  const plan = runs.plan?.data ?? null;
  const sched = runs.schedule?.data ?? null;
  const fin = runs.finance?.data ?? null;
  const inv = runs.inventory?.data ?? null;
  const prom = runs.promise?.data ?? null;
  const tower = runs.tower?.data ?? null;

  if (!plan && !sched && !fin && !prom && !tower) return null;

  const currency = ds?.settings?.currency || fin?.currency || plan?.currency || "INR";

  // Service %: prefer promise on-time qty rate, fallback to tower fill_rate KPI
  let servicePct: number | null = null;
  if (prom?.kpis && prom.kpis.qty > 0) {
    servicePct = Math.round((prom.kpis.on_time_qty / prom.kpis.qty) * 1000) / 10;
  } else {
    const fillKpi = tower?.kpis.find((k) => k.id === "fill_rate" || k.id === "otif_confirmed");
    if (fillKpi && typeof fillKpi.value === "number") {
      servicePct = Math.round(fillKpi.value * 1000) / 10;
    }
  }

  // Total Cost: prefer finance total_plan or plan.kpis.total_cost
  let totalCost: number | null = null;
  if (fin?.reconciliation && typeof fin.reconciliation.total_plan === "number") {
    totalCost = Math.round(fin.reconciliation.total_plan);
  } else if (plan?.kpis && typeof plan.kpis.total_cost === "number") {
    totalCost = Math.round(plan.kpis.total_cost);
  }

  // Late Orders: prefer PP/DS late_orders, fallback to promise non-on-time orders
  let lateOrders: number | null = null;
  let totalOrders: number | null = null;
  if (sched?.kpis && typeof sched.kpis.late_orders === "number") {
    lateOrders = sched.kpis.late_orders;
    totalOrders = sched.kpis.orders;
  } else if (prom?.kpis) {
    lateOrders = Math.max(0, prom.kpis.orders - prom.kpis.on_time_orders);
    totalOrders = prom.kpis.orders;
  }

  // Average / Total Inventory Value
  let inventoryValue: number | null = null;
  if (plan?.kpis && typeof plan.kpis.inventory_value_avg === "number") {
    inventoryValue = Math.round(plan.kpis.inventory_value_avg);
  } else if (inv?.totals && typeof inv.totals.current_cost === "number") {
    inventoryValue = Math.round(inv.totals.current_cost);
  }

  // Minimum projected cumulative cash balance from weekly cash flow
  let minCash: number | null = null;
  if (fin?.cash?.weeks && fin.cash.weeks.length > 0) {
    minCash = Math.round(Math.min(...fin.cash.weeks.map((w) => w.cumulative)));
  }

  const exceptionsCount = plan ? plan.exceptions.length : null;
  const offTargetKpis = tower ? tower.kpis.filter((k) => k.status === "critical").length : null;

  return {
    currency,
    revision,
    at: new Date().toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" }),
    servicePct,
    totalCost,
    lateOrders,
    totalOrders,
    inventoryValue,
    minCash,
    exceptionsCount,
    offTargetKpis,
  };
}

function makeMetric(
  id: ImpactMetricDelta["id"],
  label: string,
  before: number | null,
  after: number | null,
  unit: ImpactMetricDelta["unit"],
  higherIsBetter: boolean,
  threshold: number,
  href: string,
): ImpactMetricDelta {
  if (before === null || after === null) {
    return { id, label, before, after, delta: null, unit, polarity: "neutral", changed: false, href };
  }
  const delta = Math.round((after - before) * 10) / 10;
  const changed = Math.abs(delta) >= threshold;
  let polarity: ImpactMetricDelta["polarity"] = "neutral";
  if (changed) {
    polarity = (delta > 0) === higherIsBetter ? "good" : "bad";
  }
  return { id, label, before, after, delta, unit, polarity, changed, href };
}

export function computeImpactDelta(
  before: PlanMetricsSnapshot | null,
  after: PlanMetricsSnapshot | null,
  triggerParts: string[],
): ImpactDelta | null {
  if (!before || !after) return null;
  const metrics: ImpactMetricDelta[] = [
    makeMetric("service", "Service", before.servicePct, after.servicePct, "pct", true, 0.05, "#/promise"),
    makeMetric("cost", "Plan cost", before.totalCost, after.totalCost, "money", false, 1, "#/finance"),
    makeMetric("late", "Late jobs", before.lateOrders, after.lateOrders, "count", false, 1, "#/schedule"),
    makeMetric("inventory", "Avg stock", before.inventoryValue, after.inventoryValue, "money", false, 1, "#/inventory"),
    makeMetric("cash", "Min cash", before.minCash, after.minCash, "money", true, 1, "#/finance/cash"),
  ];
  const hasChanges = metrics.some((m) => m.changed);
  return {
    at: after.at,
    currency: after.currency,
    triggerParts: [...new Set(triggerParts)],
    triggerLabel: describeChangedParts(triggerParts),
    metrics,
    hasChanges,
  };
}

// ------------------------------------------------------------------------------------------------
// PP/DS Planning Board filtering & multi-operation precedence routing links
// ------------------------------------------------------------------------------------------------
export interface ScheduleBoardFilter {
  lateOnly: boolean;
  bottleneckOnly: boolean;
  query: string;
  bottleneckThreshold?: number; // default 0.35
}

export interface RoutingLink {
  orderId: string;
  fromOpId: string;
  toOpId: string;
  fromResource: string;
  fromUnit: number;
  fromEnd: number;
  toResource: string;
  toUnit: number;
  toStart: number;
  waitHours: number;
  tardy: boolean;
}

export interface FilteredBoardData {
  visibleResourceIds: Set<string>;
  matchingOrderIds: Set<string>;
  routingLinks: RoutingLink[];
  lateCount: number;
  bottleneckResourceIds: Set<string>;
}

export function filterScheduleBoard(
  res: ScheduleResult,
  filter: ScheduleBoardFilter,
  productNames?: Record<string, string>,
): FilteredBoardData {
  const thresh = filter.bottleneckThreshold ?? 0.35;
  const q = filter.query.trim().toLowerCase();
  const maxUtil = Math.max(0, ...res.resources.map((r) => r.utilization));
  const effectiveThresh = Math.min(thresh, maxUtil > 0 ? maxUtil * 0.75 : thresh);

  const bottleneckResourceIds = new Set(
    res.resources
      .filter((r) => r.utilization >= effectiveThresh && r.utilization > 0)
      .map((r) => r.id),
  );
  if (bottleneckResourceIds.size === 0 && res.resources.length > 0) {
    const top = [...res.resources].sort((a, b) => b.utilization - a.utilization)[0];
    if (top) bottleneckResourceIds.add(top.id);
  }

  const orderById = new Map(res.orders.map((o) => [o.id, o]));
  const lateCount = res.orders.filter((o) => o.tardy).length;

  const matchingOrderIds = new Set<string>();
  for (const o of res.orders) {
    if (filter.lateOnly && !o.tardy) continue;
    if (q) {
      const pName = (productNames?.[o.product] ?? "").toLowerCase();
      const hit =
        o.id.toLowerCase().includes(q) ||
        o.product.toLowerCase().includes(q) ||
        pName.includes(q) ||
        o.location.toLowerCase().includes(q);
      if (!hit) continue;
    }
    matchingOrderIds.add(o.id);
  }

  let visibleResourceIds = new Set(res.resources.map((r) => r.id));
  if (filter.bottleneckOnly) {
    visibleResourceIds = new Set([...visibleResourceIds].filter((id) => bottleneckResourceIds.has(id)));
  }
  if (filter.lateOnly || q) {
    const usedByMatches = new Set(
      res.ops.filter((op) => matchingOrderIds.has(op.order)).map((op) => op.resource),
    );
    const narrowed = new Set([...visibleResourceIds].filter((id) => usedByMatches.has(id)));
    if (narrowed.size > 0) visibleResourceIds = narrowed;
  }

  // Build directed routing precedence links (step seq_i -> step seq_{i+1}) per order
  const opsByOrder = new Map<string, ScheduledOp[]>();
  for (const op of res.ops) {
    if (!matchingOrderIds.has(op.order)) continue;
    if (!opsByOrder.has(op.order)) opsByOrder.set(op.order, []);
    opsByOrder.get(op.order)!.push(op);
  }

  const routingLinks: RoutingLink[] = [];
  for (const [orderId, ops] of opsByOrder.entries()) {
    // Collapse sublots by seq: take latest end of step k -> earliest setup_start of step k+1
    const bySeq = new Map<number, ScheduledOp[]>();
    for (const op of ops) {
      if (!bySeq.has(op.seq)) bySeq.set(op.seq, []);
      bySeq.get(op.seq)!.push(op);
    }
    const seqs = [...bySeq.keys()].sort((a, b) => a - b);
    const ord = orderById.get(orderId);
    for (let i = 0; i < seqs.length - 1; i++) {
      const prevOps = bySeq.get(seqs[i])!;
      const nextOps = bySeq.get(seqs[i + 1])!;
      const prev = prevOps.reduce((a, b) => (b.end > a.end ? b : a), prevOps[0]);
      const next = nextOps.reduce((a, b) => (b.setup_start < a.setup_start ? b : a), nextOps[0]);
      if (!visibleResourceIds.has(prev.resource) || !visibleResourceIds.has(next.resource)) continue;
      routingLinks.push({
        orderId,
        fromOpId: prev.id,
        toOpId: next.id,
        fromResource: prev.resource,
        fromUnit: prev.unit,
        fromEnd: prev.end,
        toResource: next.resource,
        toUnit: next.unit,
        toStart: next.setup_start,
        waitHours: Math.max(0, Math.round((next.setup_start - prev.end) * 10) / 10),
        tardy: !!ord?.tardy,
      });
    }
  }

  return {
    visibleResourceIds,
    matchingOrderIds,
    routingLinks,
    lateCount,
    bottleneckResourceIds,
  };
}

// ------------------------------------------------------------------------------------------------
// Control Tower KPI One-Click Causal Drill-Down
// ------------------------------------------------------------------------------------------------
export interface KpiCauseItem {
  label: string;
  detail: string;
  severity: "error" | "warning" | "info";
  href: string;
}

export interface KpiCausalTrace {
  summary: string;
  causes: KpiCauseItem[];
  actions: { label: string; href: string }[];
}

export function buildKpiCausalTrace(
  kpiId: string,
  runs: RunsSlice,
): KpiCausalTrace {
  const tower = runs.tower?.data ?? null;
  const plan = runs.plan?.data ?? null;
  const sched = runs.schedule?.data ?? null;
  const prom = runs.promise?.data ?? null;
  const fin = runs.finance?.data ?? null;

  const causes: KpiCauseItem[] = [];
  const work = (tower?.worklist ?? []).filter((w) => w.status !== "resolved");

  // Service / OTIF / Fill Rate / Cycle Time / Confirmation
  if (["otif_confirmed", "otif_requested", "perfect_order", "fill_rate", "confirmation_rate", "order_cycle_time"].includes(kpiId)) {
    const latePromises = (prom?.orders ?? [])
      .filter((o) => o.status === "late" || o.status === "unconfirmed" || o.status === "partial")
      .sort((a, b) => (b.unconfirmed + (b.qty - b.on_time)) - (a.unconfirmed + (a.qty - a.on_time)))
      .slice(0, 4);
    for (const o of latePromises) {
      const lastDate = o.lines.length ? o.lines[o.lines.length - 1].date : "—";
      causes.push({
        label: `${o.order} (${o.product} @ ${o.location})`,
        detail: o.status === "unconfirmed"
          ? `Unconfirmed — shortfall ${Math.max(0, o.unconfirmed)} units`
          : `Promised ${lastDate} vs requested ${o.requested} (${o.on_time}/${o.qty} on time)`,
        severity: o.status === "unconfirmed" ? "error" : "warning",
        href: "#/promise",
      });
    }
    const lateShop = (sched?.orders ?? []).filter((o) => o.tardy).sort((a, b) => b.lateness_hours - a.lateness_hours).slice(0, 2);
    for (const o of lateShop) {
      causes.push({
        label: `Shop-floor MO ${o.id} (${o.product})`,
        detail: `Finishes ${(o.lateness_hours / 24).toFixed(1)}d past due${o.held_for_parts > 0 ? ` · held ${o.held_for_parts.toFixed(0)}h waiting for parts` : ""}`,
        severity: "error",
        href: `#/schedule/board/${encodeURIComponent(o.id)}`,
      });
    }
    const summary = latePromises.length > 0
      ? `${latePromises.length} customer order(s) are late or short, driven by upstream replenishment lead times and finite shop-floor capacity.`
      : lateShop.length > 0
      ? `${sched?.kpis.late_orders ?? lateShop.length} production order(s) finish late on the shop floor, putting customer deliveries at risk.`
      : "Customer service variance comes from closed historical deliveries vs. original requested dates.";
    return {
      summary,
      causes: causes.slice(0, 5),
      actions: [
        { label: "Review Order Promises", href: "#/promise" },
        { label: "Inspect Late Jobs on Gantt", href: "#/schedule/board" },
        { label: "Open Guided Fixes", href: "#/tower/inbox" },
      ],
    };
  }

  // Schedule Adherence / Supplier Reliability
  if (["schedule_adherence", "supplier_reliability"].includes(kpiId)) {
    const lateShop = (sched?.orders ?? []).filter((o) => o.tardy).sort((a, b) => b.lateness_hours - a.lateness_hours).slice(0, 4);
    for (const o of lateShop) {
      causes.push({
        label: `${o.id} · ${o.product}`,
        detail: `Late by ${(o.lateness_hours / 24).toFixed(1)}d · MRP due ${o.mrp_due_date}`,
        severity: "error",
        href: `#/schedule/board/${encodeURIComponent(o.id)}`,
      });
    }
    const overloaded = (sched?.resources ?? []).filter((r) => r.utilization >= 0.45).sort((a, b) => b.utilization - a.utilization).slice(0, 2);
    for (const r of overloaded) {
      causes.push({
        label: `Bottleneck: ${r.name || r.id}`,
        detail: `${Math.round(r.utilization * 100)}% shift utilization · ${r.changeovers} changeovers (${r.setup_hours.toFixed(1)}h)`,
        severity: "warning",
        href: "#/schedule/resources",
      });
    }
    return {
      summary: lateShop.length
        ? `${sched?.kpis.late_orders ?? lateShop.length} of ${sched?.kpis.orders ?? 0} scheduled production orders miss due dates; re-sequencing or adding overtime reduces tardiness.`
        : "Production and supplier delivery timing are within tolerance.",
      causes: causes.slice(0, 5),
      actions: [
        { label: "Open Shop-Floor Gantt", href: "#/schedule/board" },
        { label: "Compare Sequencing Rules", href: "#/schedule/methods" },
        { label: "Check Capacity Levelling", href: "#/capacity" },
      ],
    };
  }

  // Working Capital / Inventory / Cash / Cost
  if (["days_of_supply", "excess_obsolete", "inventory_turns", "dio", "dso", "dpo", "cash_to_cash", "cost_to_serve"].includes(kpiId)) {
    const minWeek = fin?.cash?.weeks?.length
      ? fin.cash.weeks.reduce((a, b) => (b.cumulative < a.cumulative ? b : a), fin.cash.weeks[0])
      : null;
    if (minWeek) {
      causes.push({
        label: `Cash trough: Week of ${minWeek.start}`,
        detail: `Projected cumulative cash ${Math.round(minWeek.cumulative).toLocaleString()} (receipts ${Math.round(minWeek.receipts).toLocaleString()} vs payments ${Math.round(minWeek.payments).toLocaleString()})`,
        severity: minWeek.cumulative < 0 ? "error" : "info",
        href: "#/finance/cash",
      });
    }
    const topWork = work
      .filter((w) => ["inventory", "payables", "receivables", "coverage"].includes(w.category))
      .sort((a, b) => b.money_at_risk - a.money_at_risk)
      .slice(0, 4);
    for (const w of topWork) {
      causes.push({
        label: w.product ? `${w.product}${w.location ? ` @ ${w.location}` : ""}` : w.code,
        detail: w.message,
        severity: w.severity === "error" ? "error" : "warning",
        href: w.action?.href || "#/tower/inbox",
      });
    }
    return {
      summary: "Working capital and unit cost are governed by safety-stock buffers, order lot sizes, and AR/AP payment terms.",
      causes: causes.slice(0, 5),
      actions: [
        { label: "Inspect 13-Week Cash Flow", href: "#/finance/cash" },
        { label: "Optimize MEIO Safety Stock", href: "#/inventory" },
        { label: "Review Inventory Policy", href: "#/policy" },
      ],
    };
  }

  // Forecast Accuracy / Bias / Plan Stability / Exception Ageing (default)
  const topExceptions = (plan?.exceptions ?? []).slice(0, 3);
  for (const ex of topExceptions) {
    causes.push({
      label: `${ex.code.replace(/_/g, " ")}${ex.product ? ` · ${ex.product}` : ""}`,
      detail: ex.message,
      severity: ex.severity === "error" ? "error" : "warning",
      href: "#/plan/exceptions",
    });
  }
  for (const w of work.slice(0, 2)) {
    causes.push({
      label: w.code.replace(/_/g, " "),
      detail: `${w.message} (${w.age_days}d open)`,
      severity: w.breached ? "error" : "warning",
      href: "#/tower/inbox",
    });
  }

  return {
    summary: kpiId.startsWith("forecast")
      ? "Forecast accuracy & bias reflect statistical model fit plus manual overrides against historical actuals."
      : `${work.length} open control-tower exception(s) and ${plan?.exceptions.length ?? 0} MRP exception(s) drive planning stability.`,
    causes: causes.slice(0, 5),
    actions: [
      { label: "Open Demand Workbench", href: "#/demand" },
      { label: "Inspect Supply Exceptions", href: "#/plan/exceptions" },
      { label: "Open Guided Fixes", href: "#/tower/inbox" },
    ],
  };
}
