/**
 * Pure, unit-tested view-model builders for:
 *  1. SAP MD04 Stock/Requirements List (SAP element codes, running available qty,
 *     net vs safety stock, SAP-aligned exception codes, and projected stock sawtooth curve).
 *  2. SAP PP/DS Detailed Scheduling Resource Load Histogram (daily run + setup hours vs
 *     shift window available capacity) and Order Due-vs-Finish Product View timeline.
 */
import type { Dataset, PlanResult, Requirement, ScheduleResult } from "../api/types";

export type Md04ElementCode =
  | "Stock"
  | "PIR"
  | "CustOrd"
  | "DepReq"
  | "StTrf"
  | "PlndOrd"
  | "PurReq"
  | "PO"
  | "ProdOrd"
  | "CoProd"
  | "Exp";

export interface Md04Row {
  id: string;
  date: string;
  kind: "stock" | "in" | "out";
  elementCode: Md04ElementCode;
  elementLabel: string;
  dataText: string;
  detail?: string;
  qty: number;
  availableAfter: number;
  netVsSafety: number;
  exceptionCode?: string;
  exceptionText?: string;
  exceptionSeverity?: "error" | "warning" | "info";
  link?: string[];
  held?: string;
}

export interface Md04ChartPoint {
  date: string;
  available: number;
  safetyStock: number;
  shortage: boolean;
  belowSafety: boolean;
}

export interface Md04Summary {
  onHand: number;
  safetyStock: number;
  leadTimeDays: number | null;
  avgDailyDemand: number;
  daysOfSupply: number | null;
  totalReceipts: number;
  totalRequirements: number;
  minAvailable: number;
  firstStockoutDate: string | null;
  firstSafetyBreachDate: string | null;
  exceptionCount: number;
  rows: Md04Row[];
  heldSegments: Map<string, Md04Row[]>;
  chartPoints: Md04ChartPoint[];
}

const EPS = 1e-6;

export function buildMd04Timeline(
  ds: Dataset,
  plan: PlanResult,
  reqs: Requirement[],
  prod: string,
  loc: string,
  names: { prod: (id: string) => string; loc: (id: string) => string },
): Md04Summary {
  const node = plan.nodes.find((n) => n.location === loc && n.product === prod);
  const start = ds.settings.planning_start;
  const safetyStock = node?.buckets[0]?.safety_stock ?? 0;
  const onHand = node?.on_hand ?? 0;
  const leadTimeDays = node?.lead_time_days ?? null;

  const lp = (ds.location_products ?? []).find((x) => x.location === loc && x.product === prod);
  const heldStock = (lp?.order_stock ?? []).filter((h) => h.qty > 1e-9);
  const forOrder = new Map(
    (ds.receipts ?? [])
      .filter((x) => x.sales_order && x.location === loc && x.product === prod)
      .map((x) => [x.id, x.sales_order as string]),
  );
  const segments = new Set([...heldStock.map((h) => h.order), ...forOrder.values()]);

  interface RawEl {
    id: string;
    date: string;
    kind: "stock" | "in" | "out";
    elementCode: Md04ElementCode;
    elementLabel: string;
    dataText: string;
    detail?: string;
    qty: number;
    pastDue?: boolean;
    startInPast?: boolean;
    link?: string[];
    held?: string;
  }

  const raw: RawEl[] = [];

  // Always show Stock line first (standard SAP MD04 behavior even when stock = 0)
  raw.push({
    id: `stock-${start}`,
    date: start,
    kind: "stock",
    elementCode: "Stock",
    elementLabel: "Free stock",
    dataText: "On hand",
    qty: onHand,
  });

  for (const h of heldStock) {
    raw.push({
      id: `held-${h.order}`,
      date: start,
      kind: "stock",
      elementCode: "Stock",
      elementLabel: "Stock kept for an order",
      dataText: `For ${h.order}`,
      qty: h.qty,
      held: h.order,
    });
  }

  for (const r of plan.receipts) {
    if (r.location !== loc || r.product !== prod) continue;
    const isMake = r.kind === "make";
    const isTransfer = r.kind === "transfer";
    raw.push({
      id: `rec-${r.id}`,
      date: r.date,
      kind: "in",
      elementCode: isMake ? "ProdOrd" : isTransfer ? "StTrf" : "PO",
      elementLabel: isMake ? "Production order" : isTransfer ? "Transfer in" : "Purchase order",
      dataText: r.id,
      qty: r.qty,
      held: forOrder.get(r.id),
    });
  }

  const byId = new Map(plan.orders.map((o) => [o.id, o]));
  for (const o of plan.orders) {
    if (o.location === loc && o.product === prod) {
      const from =
        (o.kind === "transfer" || o.kind === "buy") && o.origin ? ` from ${names.loc(o.origin)}` : "";
      const code: Md04ElementCode =
        o.kind === "buy" ? "PurReq" : o.kind === "transfer" ? "StTrf" : "PlndOrd";
      const label =
        o.kind === "buy"
          ? "Purchase to place"
          : o.kind === "transfer"
            ? "Transfer to place"
            : o.convertible === false
              ? "Production, too late to start"
              : "Production to place";
      raw.push({
        id: `ord-${o.id}`,
        date: o.available_date,
        kind: "in",
        elementCode: code,
        elementLabel: label,
        dataText: `${o.id}${from}`,
        detail: `Start ${o.start_date}${o.sales_order ? ` · for ${o.sales_order}` : ""}`,
        qty: o.qty,
        startInPast: Boolean(o.start_in_past),
        link: ["plan", "orders", o.id],
        held: o.sales_order && segments.has(o.sales_order) ? o.sales_order : undefined,
      });
    }
    if (o.kind === "make" && o.location === loc && o.product !== prod) {
      const ps = (ds.production_sources ?? []).find((x) => x.id === o.source_id);
      const co = ps?.co_products?.find((c) => c.product === prod);
      if (ps && co) {
        raw.push({
          id: `co-${o.id}-${prod}`,
          date: o.available_date,
          kind: "in",
          elementCode: "CoProd",
          elementLabel: co.cost_share ? "Made alongside" : "By-product",
          dataText: `From ${o.id} (${names.prod(o.product)})`,
          qty: (o.qty * co.qty) / (ps.output_qty ?? 1),
          link: ["plan", "orders", o.id],
        });
      }
    }
  }

  for (const r of reqs) {
    if (r.location !== loc || r.product !== prod) continue;
    const parent = r.parent_order ? byId.get(r.parent_order) : undefined;
    const so = r.kind === "sales_order" ? r.id.replace(/^D:/, "").split("~")[0] : undefined;
    let code: Md04ElementCode = "PIR";
    let label = "Forecast";
    let dataText = r.id;
    if (r.kind === "sales_order") {
      code = "CustOrd";
      label = "Sales order";
      dataText = so || r.id;
    } else if (r.kind === "dependent") {
      code = "DepReq";
      label = "Needed as a part";
      dataText = parent ? `For ${names.prod(parent.product)} (${parent.id})` : (r.parent_order ?? r.id);
    } else if (r.kind === "transfer") {
      code = "StTrf";
      label = "Transfer out";
      dataText = parent ? `To ${names.loc(parent.location)} (${parent.id})` : (r.parent_order ?? r.id);
    } else if (r.kind === "expiry") {
      code = "Exp";
      label = "Expires";
      dataText = `Batch ${r.id.split(":").pop()} expires`;
    } else {
      code = "PIR";
      label = "Forecast";
      dataText = r.id.replace(/^D:/, "");
    }
    raw.push({
      id: `req-${r.id}-${r.date}`,
      date: r.date,
      kind: "out",
      elementCode: code,
      elementLabel: label,
      dataText,
      detail: r.asked ? (r.past_due ? `Was due ${r.asked}, before the plan starts` : `Asked for ${r.asked}, ${r.kind === "forecast" ? "planned for when it can come without breaking a promise" : "promised for later"}`) : r.past_due ? "Was due before the plan starts" : undefined,
      qty: -r.qty,
      pastDue: Boolean(r.past_due),
      link: parent ? ["plan", "orders", parent.id] : undefined,
      held: so && segments.has(so) ? so : undefined,
    });
  }

  // what comes or goes in parts is a line for each part, on its day
  const bits = new Map<string, { date: string; qty: number }[]>([...plan.receipts.map((r) => [`rec-${r.id}`, r.parts ?? []] as const), ...plan.orders.map((o) => [`ord-${o.id}`, o.parts ?? []] as const),
    ...reqs.map((r) => [`req-${r.id}-${r.date}`, (r.parts ?? []).map((p) => ({ date: p.date, qty: -p.qty }))] as const)]);
  for (const o of plan.orders) for (const c of o.parts?.length ? (ds.production_sources ?? []).find((x) => x.id === o.source_id)?.co_products ?? [] : []) // comes as the run does
    if (c.product === prod) bits.set(`co-${o.id}-${prod}`, o.parts!.map((p) => ({ date: p.date, qty: (p.qty * (raw.find((e) => e.id === `co-${o.id}-${prod}`)?.qty ?? 0)) / o.qty })));
  const lines = raw.flatMap((e) => {
    const parts = bits.get(e.id) ?? [];
    return parts.length ? parts.map((p, i) => ({ ...e, id: i ? `${e.id}-${i + 1}` : e.id, date: p.date, qty: p.qty, dataText: parts.length > 1 ? `${e.dataText}, part ${i + 1} of ${parts.length}` : e.dataText })) : [e];
  });

  const rank = { stock: 0, in: 1, out: 2 };
  lines.sort((a, b) => {
    const aStock = a.kind === "stock" ? 0 : 1;
    const bStock = b.kind === "stock" ? 0 : 1;
    if (aStock !== bStock) return aStock - bStock;
    return a.date.localeCompare(b.date) || rank[a.kind] - rank[b.kind] || a.id.localeCompare(b.id);
  });

  let bal = 0;
  let totalReceipts = 0;
  let totalRequirements = 0;
  let minAvailable = onHand;
  let firstStockoutDate: string | null = null;
  let firstSafetyBreachDate: string | null = null;
  let exceptionCount = 0;
  const rows: Md04Row[] = [];

  for (const e of lines) {
    if (e.held) continue;
    bal += e.qty;
    if (e.kind === "in") totalReceipts += e.qty;
    if (e.kind === "out") totalRequirements += Math.abs(e.qty);
    if (bal < minAvailable) minAvailable = bal;

    const netVsSafety = bal - safetyStock;
    let exceptionCode: string | undefined;
    let exceptionText: string | undefined;
    let exceptionSeverity: "error" | "warning" | "info" | undefined;

    if (bal < -EPS) {
      if (!firstStockoutDate) firstStockoutDate = e.date;
      exceptionCode = "96";
      exceptionText = "Not enough stock";
      exceptionSeverity = "error";
    } else if (e.pastDue) {
      exceptionCode = "07";
      exceptionText = "Its date has passed";
      exceptionSeverity = "error";
    } else if (e.startInPast) {
      exceptionCode = "06";
      exceptionText = "Should have started already";
      exceptionSeverity = "warning";
    } else if (safetyStock > EPS && bal < safetyStock - EPS) {
      if (!firstSafetyBreachDate) firstSafetyBreachDate = e.date;
      exceptionCode = "96";
      exceptionText = e.kind === "stock" ? "Starts below safety stock" : "Falls below safety stock";
      exceptionSeverity = "warning";
    }

    if (exceptionCode) exceptionCount += 1;

    rows.push({
      id: e.id,
      date: e.date,
      kind: e.kind,
      elementCode: e.elementCode,
      elementLabel: e.elementLabel,
      dataText: e.dataText,
      detail: e.detail,
      qty: e.qty,
      availableAfter: bal,
      netVsSafety,
      exceptionCode,
      exceptionText,
      exceptionSeverity,
      link: e.link,
    });
  }

  // Held sales-order individual stock segments (SAP MTO / CustSt)
  const heldSegments = new Map<string, Md04Row[]>();
  for (const e of raw) {
    if (!e.held) continue;
    const arr = heldSegments.get(e.held) ?? [];
    const prevBal = arr.length ? arr[arr.length - 1].availableAfter : 0;
    const nextBal = prevBal + e.qty;
    arr.push({
      id: e.id,
      date: e.date,
      kind: e.kind,
      elementCode: e.elementCode,
      elementLabel: e.elementLabel,
      dataText: e.dataText,
      detail: e.detail,
      qty: e.qty,
      availableAfter: nextBal,
      netVsSafety: nextBal,
      exceptionCode: nextBal < -EPS ? "96" : e.startInPast ? "10" : undefined,
      exceptionText: nextBal < -EPS ? "Not enough for this order" : e.startInPast ? "Should have started already" : undefined,
      exceptionSeverity: nextBal < -EPS ? "error" : e.startInPast ? "warning" : undefined,
      link: e.link,
      held: e.held,
    });
    heldSegments.set(e.held, arr);
  }

  // Collapse rows by date for the Projected Available Stock Sawtooth Curve (end-of-day balance)
  const byDate = new Map<string, number>();
  for (const r of rows) byDate.set(r.date, r.availableAfter);
  const chartPoints: Md04ChartPoint[] = [...byDate.entries()].map(([date, available]) => ({
    date,
    available,
    safetyStock,
    shortage: available < -EPS,
    belowSafety: safetyStock > EPS && available < safetyStock - EPS,
  }));

  const horizonDays = Math.max(7, (node?.buckets.length ?? 12) * 7);
  const avgDailyDemand = totalRequirements / horizonDays;
  const daysOfSupply = avgDailyDemand > EPS ? Math.round((onHand / avgDailyDemand) * 10) / 10 : null;

  return {
    onHand,
    safetyStock,
    leadTimeDays,
    avgDailyDemand,
    daysOfSupply,
    totalReceipts,
    totalRequirements,
    minAvailable,
    firstStockoutDate,
    firstSafetyBreachDate,
    exceptionCount,
    rows,
    heldSegments,
    chartPoints,
  };
}

// ------------------------------------------------------------------------------------------------
// PP/DS Detailed Scheduling Chart Builders (Synchronized Resource Load Histogram & Order View)
// ------------------------------------------------------------------------------------------------

export interface ResourceDailyLoad {
  dayIndex: number;
  dateLabel: string;
  isoDate: string;
  availableHours: number;
  runHours: number;
  setupHours: number;
  totalLoadHours: number;
  utilizationPct: number;
  overload: boolean;
}

function overlapHours(a: number, b: number, winStart: number, winEnd: number): number {
  const lo = Math.max(a, winStart);
  const hi = Math.min(b, winEnd);
  return hi > lo ? hi - lo : 0;
}

/**
 * Compute exact daily Run Hours, Setup Hours, and Available Shift Capacity per resource
 * by intersecting operation clock intervals with working shift windows per 24-hour day.
 */
export function buildResourceDailyLoad(
  res: ScheduleResult,
  resourceId: string,
  maxDays = 28,
): ResourceDailyLoad[] {
  const resource = res.resources.find((r) => r.id === resourceId);
  if (!resource || !res.origin) return [];
  const totalDays = Math.min(maxDays, Math.max(1, Math.ceil(res.span_hours / 24)));
  const ops = res.ops.filter((o) => o.resource === resourceId);
  const originMs = Date.parse(`${res.origin.slice(0, 10)}T00:00:00Z`);
  const units = Math.max(1, resource.units || 1);

  const out: ResourceDailyLoad[] = [];
  for (let d = 0; d < totalDays; d++) {
    const dayStart = d * 24;
    const dayEnd = (d + 1) * 24;

    // Available capacity in this day = sum of shift windows overlapping [dayStart, dayEnd) * units
    let availSingle = 0;
    const dayWins: [number, number][] = [];
    for (const [ws, we] of resource.windows) {
      const ov = overlapHours(ws, we, dayStart, dayEnd);
      if (ov > EPS) {
        availSingle += ov;
        dayWins.push([Math.max(ws, dayStart), Math.min(we, dayEnd)]);
      }
    }
    const availableHours = availSingle * units;

    let setupHours = 0;
    let runHours = 0;
    for (const op of ops) {
      if (op.end <= dayStart || op.setup_start >= dayEnd) continue;
      for (const [ws, we] of dayWins) {
        setupHours += overlapHours(op.setup_start, op.run_start, ws, we);
        runHours += overlapHours(op.run_start, op.end, ws, we);
      }
    }

    const totalLoadHours = setupHours + runHours;
    const utilizationPct = availableHours > EPS ? (totalLoadHours / availableHours) * 100 : totalLoadHours > EPS ? 100 : 0;
    const dt = new Date(originMs + dayStart * 3600_000);
    const isoDate = dt.toISOString().slice(0, 10);
    const dateLabel = dt.toLocaleDateString("en-GB", { day: "2-digit", month: "short", timeZone: "UTC" });

    out.push({
      dayIndex: d,
      dateLabel,
      isoDate,
      availableHours: Math.round(availableHours * 10) / 10,
      runHours: Math.round(runHours * 10) / 10,
      setupHours: Math.round(setupHours * 10) / 10,
      totalLoadHours: Math.round(totalLoadHours * 10) / 10,
      utilizationPct: Math.round(utilizationPct),
      overload: utilizationPct > 100.5,
    });
  }

  return out;
}

export interface OrderTimelineStat {
  id: string;
  product: string;
  qty: number;
  firm: boolean;
  releaseHour: number;
  startHour: number;
  finishHour: number;
  dueHour: number;
  setupHours: number;
  runHours: number;
  latenessHours: number;
  tardy: boolean;
  heldForParts: number;
  primaryResource: string;
}

/**
 * Summarize every production order's finite PP/DS schedule vs MRP due date,
 * ordered by worst lateness first so planners see critical bottlenecks immediately.
 */
export function buildOrderTimelineStats(res: ScheduleResult): OrderTimelineStat[] {
  return res.orders
    .map((o) => {
      const ops = res.ops.filter((x) => x.order === o.id);
      const startHour = ops.length ? Math.min(...ops.map((x) => x.setup_start)) : o.release;
      const setupHours = ops.reduce((s, x) => s + x.setup_hours, 0);
      const runHours = ops.reduce((s, x) => s + x.run_hours, 0);
      const primaryResource = ops[0]?.resource ?? "";
      return {
        id: o.id,
        product: o.product,
        qty: o.qty,
        firm: o.firm,
        releaseHour: o.release,
        startHour,
        finishHour: o.completion,
        dueHour: o.due,
        setupHours: Math.round(setupHours * 10) / 10,
        runHours: Math.round(runHours * 10) / 10,
        latenessHours: o.lateness_hours,
        tardy: o.tardy,
        heldForParts: o.held_for_parts,
        primaryResource,
      };
    })
    .sort((a, b) => b.latenessHours - a.latenessHours || a.dueHour - b.dueHour);
}
