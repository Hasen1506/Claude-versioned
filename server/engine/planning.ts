import { runForecast, releaseForecast, runValueAdd } from "./forecast.ts";
import { runSop, releaseSop } from "./sop.ts";
import { buildSalesView } from "./selling.ts";
import { memoizeEngine } from "./cache.ts";
import { checkLines, runBop, runEntry } from "./promise/run.ts";
import type {
  ActualsView,
  Dataset,
  PromiseResult,
  SalesView,
} from "../types.ts";

export { runPurchasing } from "./buyingview.ts";
export { runForecast, releaseForecast, runValueAdd, runSop, releaseSop };
export { checkLines, checkOrder, commit as commitPromises } from "./promise/run.ts";

export { applyPlacement, runInventory, serviceFrontier } from "./inventory.ts";
export { applyInventoryPolicy, runInventoryPolicy } from "./inventoryPolicy.ts";

// Sales & Operations Planning (runSop, releaseSop) is implemented in ./sop.ts over HiGHS WASM LP


// Finite-Capacity Shop-Floor Scheduling (runSchedule, compareSchedules, applySchedule) is implemented in ./schedule.ts
export { applySchedule, compareSchedules, runSchedule } from "./schedule.ts";

// ---------------------------------------------------------------------------
// Order promising (availability check, CTP, backorder processing) is implemented in ./promise/
// ---------------------------------------------------------------------------

export function runPromise(
  ds: Dataset,
  mode: "entry" | "bop" | "check" = "entry",
  checkOrders?: NonNullable<Dataset["demand"]>,
): PromiseResult {
  if (mode === "check") return checkLines(ds, checkOrders ?? []);
  return memoizeEngine("promise", ds, mode, () => (mode === "bop" ? runBop(ds) : runEntry(ds)));
}

// ---------------------------------------------------------------------------
// Purchasing, Sales & Actuals Views
// ---------------------------------------------------------------------------

export function runSales(ds: Dataset): SalesView {
  return buildSalesView(ds);
}

export function runActuals(ds: Dataset, asOf?: string): ActualsView {
  const start = asOf || ds.settings?.planning_start || new Date().toISOString().slice(0, 10);
  const qmLots = ((ds as unknown as { quality_lots?: { location: string; product: string; remaining_qty: number; status: string }[] }).quality_lots ?? [])
    .filter((l) => l.status !== "closed" && l.remaining_qty > 0);
  const qaByKey = new Map<string, number>();
  for (const l of qmLots) {
    const k = `${l.location}|${l.product}`;
    qaByKey.set(k, (qaByKey.get(k) ?? 0) + l.remaining_qty);
  }
  const stock: ActualsView["stock"] = (ds.location_products ?? []).map((lp) => {
    const qty = lp.on_hand ?? 0;
    const qualityQty = Math.min(qty, Math.round((qaByKey.get(`${lp.location}|${lp.product}`) ?? 0) * 1000) / 1000);
    const blockedQty = Math.min(Math.max(0, qty - qualityQty), Math.max(0, Number((lp as unknown as { blocked_qty?: number }).blocked_qty) || 0));
    const unrestrictedQty = Math.max(0, Math.round((qty - qualityQty - blockedQty) * 1000) / 1000);
    const movs = (ds.movements ?? []).filter((m) => m.location === lp.location && m.product === lp.product);
    const byType: Record<string, number> = {};
    for (const m of movs) byType[m.type] = (byType[m.type] ?? 0) + m.qty;
    return {
      location: lp.location,
      product: lp.product,
      master_on_hand: qty,
      movement_stock: qty,
      difference: 0,
      movements: movs.length,
      last_date: movs.length > 0 ? movs[movs.length - 1].date : null,
      by_type: byType,
      negative_on: null,
      opening_from_setup: true,
      unrestricted: unrestrictedQty,
      quality: qualityQty,
      blocked: blockedQty,
      expired: 0,
      lots: [],
      serials: [],
      in_transit: 0,
      held: {},
      planning_stock: unrestrictedQty,
      counting: null,
    };
  });

  const open_orders: ActualsView["open_orders"] = (ds.receipts ?? []).map((r) => {
    const ordered = r.ordered_qty ?? r.qty ?? 0;
    const open = Math.max(0, r.qty ?? 0);
    return {
      kind: r.kind,
      id: r.id,
      location: r.location,
      product: r.product,
      counterparty: r.source ?? null,
      ordered,
      delivered: Math.max(0, ordered - open),
      open,
      in_transit: 0,
      due_date: r.due_date,
      past_due: r.due_date < start,
      reservations_open: (r.reservations ?? []).length,
      planned_as: r.planned_as ?? null,
    };
  });

  const acc = ds.accuracy ?? [];
  const totalAct = acc.reduce((s, r) => s + r.actual, 0);
  const totalFc = acc.reduce((s, r) => s + r.forecast, 0);
  const totalAbs = acc.reduce((s, r) => s + Math.abs(r.forecast - r.actual), 0);
  const wmape = totalAct > 0 ? Math.round((totalAbs / totalAct) * 1000) / 1000 : null;

  return {
    as_of: start,
    stock,
    open_orders,
    accuracy: {
      series: [],
      forecast: totalFc,
      actual: totalAct,
      wmape,
      bias: totalAct > 0 ? Math.round(((totalFc - totalAct) / totalAct) * 1000) / 1000 : null,
      accuracy: wmape !== null ? Math.max(0, Math.round((1 - wmape) * 1000) / 1000) : null,
      periods: acc.length,
    },
    movements: (ds.movements ?? []).length,
    unmatched: [],
    unbooked: null,
    yields: [],
  };
}
