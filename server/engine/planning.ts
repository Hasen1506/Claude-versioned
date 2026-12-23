import { whyOrders } from "./plan/why.ts";
import {
  addDays,
  diffDays,
  runPlan,
  toCompanyCurrency,
  unitValueOf,
} from "./core.ts";
import { runForecast, releaseForecast, runValueAdd } from "./forecast.ts";
import { runSop, releaseSop } from "./sop.ts";
import { buildPayablesAndSpend } from "./commercial.ts";
import { buildSalesView } from "./selling.ts";
import { memoizeEngine } from "./cache.ts";
import { checkLines, runBop, runEntry } from "./promise/run.ts";
import type {
  ActualsView,
  Dataset,
  PromiseResult,
  PurchasingView,
  SalesView,
} from "../types.ts";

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

export function runPurchasing(ds: Dataset): PurchasingView {
  const plan = runPlan(ds, true);
  const start = ds.settings?.planning_start ?? new Date().toISOString().slice(0, 10);
  const purById = new Map((ds.purchasing_sources ?? []).map((p) => [p.id, p]));
  const buyOrders = plan.orders.filter((o) => o.kind === "buy");
  const why = whyOrders(ds, buyOrders, plan.requirements, plan.pegs);

  let dueNow = 0;
  let dueNowVal = 0;
  let lateToOrder = 0;

  const requisitions: PurchasingView["requisitions"] = buyOrders.map((o) => {
    const src = purById.get(o.source_id);
    const price = src?.price ?? o.unit_cost;
    const val = Math.round(toCompanyCurrency(ds, price * o.qty, src?.currency) * 100) / 100;
    const isDueNow = diffDays(start, o.start_date) < 7;
    if (isDueNow) {
      dueNow += 1;
      dueNowVal += val;
    }
    if (o.start_in_past) lateToOrder += 1;
    const choices = (ds.purchasing_sources ?? [])
      .filter((s) => s.product === o.product && s.location === o.location && !s.blocked)
      .map((s) => ({
        source_id: s.id,
        supplier: s.supplier,
        price: s.price ?? price,
        currency: s.currency || plan.currency,
        value: Math.round(toCompanyCurrency(ds, (s.price ?? price) * o.qty, s.currency) * 100) / 100,
        qty: o.qty,
        lead_time_days: s.lead_time_days,
        arrives: addDays(start, s.lead_time_days),
        days_late: Math.max(0, diffDays(o.need_date, addDays(start, s.lead_time_days))),
        fixed: s.fixed ?? false,
        assigned: s.id === o.source_id,
        blocked: "",
        contract: null,
      }));
    return {
      id: o.id,
      location: o.location,
      product: o.product,
      qty: o.qty,
      need_date: o.need_date,
      order_date: o.start_date,
      due_date: o.due_date,
      source_id: o.source_id,
      supplier: o.origin ?? src?.supplier ?? "",
      price,
      currency: src?.currency || plan.currency,
      value: val,
      due_now: isDueNow,
      late: o.start_in_past,
      wanted_order_date: o.wanted_start ?? o.start_date,
      choices,
      open_later: o.open_later,
      why: why.get(o.id),
      contract: null,
      agreement: null,
    };
  });

  // Compute real supplier reliability from ds.closed_orders
  const closedBySup = new Map<string, NonNullable<Dataset["closed_orders"]>>();
  for (const co of ds.closed_orders ?? []) {
    if (co.kind !== "purchase" || !co.counterparty) continue;
    if (!closedBySup.has(co.counterparty)) closedBySup.set(co.counterparty, []);
    closedBySup.get(co.counterparty)!.push(co);
  }

  const suppliers = (ds.locations ?? []).filter((l) => l.type === "supplier");
  const vendors: PurchasingView["vendors"] = suppliers.map((s) => {
    const hist = closedBySup.get(s.id) ?? [];
    const onTimeCnt = hist.filter((h) => (h.last_delivery || h.closed_on) <= h.due_date).length;
    const inFullCnt = hist.filter((h) => h.delivered_qty >= h.ordered_qty).length;
    const avgLate =
      hist.length > 0
        ? Math.round((hist.reduce((acc, h) => acc + Math.max(0, diffDays(h.due_date, h.last_delivery || h.closed_on)), 0) / hist.length) * 10) / 10
        : null;
    const openRecs = (ds.receipts ?? []).filter((r) => r.kind === "purchase" && r.source === s.id);
    return {
      supplier: s.id,
      name: s.name || s.id,
      has_record: true,
      blocked: false,
      block_reason: "",
      confirmation_required: false,
      payment_terms_days: 30,
      terms: "Net 30",
      currency: plan.currency,
      open_lines: openRecs.length,
      open_value: Math.round(openRecs.reduce((acc, r) => acc + r.qty * unitValueOf(ds, r.location, r.product).value, 0)),
      closed_lines: hist.length,
      on_time: hist.length > 0 ? Math.round((onTimeCnt / hist.length) * 1000) / 1000 : null,
      in_full: hist.length > 0 ? Math.round((inFullCnt / hist.length) * 1000) / 1000 : null,
      avg_days_late: avgLate,
      confirmed_late: openRecs.filter((r) => r.confirmed_date && r.confirmed_date > r.due_date).length,
      last_delivery: hist.length > 0 ? hist[hist.length - 1].closed_on : null,
      info_records: [],
    };
  });

  // Build real open Purchase Orders view from ds.purchase_orders + purchase receipts
  const recByPo = new Map<string, NonNullable<Dataset["receipts"]>>();
  const orphanPurch: NonNullable<Dataset["receipts"]> = [];
  for (const r of ds.receipts ?? []) {
    if (r.kind !== "purchase") continue;
    if (r.po) {
      if (!recByPo.has(r.po)) recByPo.set(r.po, []);
      recByPo.get(r.po)!.push(r);
    } else {
      orphanPurch.push(r);
    }
  }

  const orders: PurchasingView["orders"] = [];
  let openValueTotal = 0;
  let awaitingApproval = 0;
  let toSend = 0;

  const buildPoLine = (r: NonNullable<Dataset["receipts"]>[number], cur: string): PurchasingView["orders"][number]["lines"][number] => {
    const ordered = r.ordered_qty ?? r.qty;
    const received = Math.max(0, Math.round((ordered - r.qty) * 1000) / 1000);
    const src = purById.get(r.source ?? "");
    const price = r.price ?? src?.price ?? unitValueOf(ds, r.location, r.product).value;
    const val = Math.round(toCompanyCurrency(ds, r.qty * price, cur) * 100) / 100;
    const expected = r.confirmed_date || r.due_date;
    const daysLate = Math.max(0, diffDays(r.due_date, expected));
    return {
      id: r.id,
      product: r.product,
      ordered,
      received,
      open: r.qty,
      price,
      value: val,
      due_date: r.due_date,
      confirmed_date: r.confirmed_date ?? null,
      confirmed_qty: r.confirmed_qty ?? null,
      expected_date: expected,
      status: r.qty <= 0 ? "received" : r.confirmed_date ? "confirmed" : "open",
      days_late: daysLate,
      closed: r.qty <= 0,
      last_receipt: null,
      source: r.source ?? null,
      confirmations: r.confirmations ?? [],
      contract: r.contract ?? null,
      invoiced: 0,
      returned: 0,
    };
  };

  for (const po of ds.purchase_orders ?? []) {
    const cur = po.currency || plan.currency;
    const poRecs = recByPo.get(po.id) ?? [];
    const lines = poRecs.map((r) => buildPoLine(r, cur));
    const openVal = Math.round(lines.reduce((s, l) => s + l.value, 0) * 100) / 100;
    const totalVal = Math.round(lines.reduce((s, l) => s + toCompanyCurrency(ds, l.ordered * (l.price ?? 0), cur), 0) * 100) / 100;
    openValueTotal += openVal;
    if (!po.approved) awaitingApproval += 1;
    else if (!po.sent_on) toSend += 1;
    const status: PurchasingView["orders"][number]["status"] =
      !po.approved
        ? "awaiting approval"
        : !po.sent_on
          ? "to send"
          : lines.every((l) => l.closed)
            ? "received"
            : lines.some((l) => l.received > 0)
              ? "partly received"
              : lines.some((l) => l.confirmed_date)
                ? "confirmed"
                : "sent";
    orders.push({
      id: po.id,
      header: true,
      supplier: po.supplier,
      location: po.location,
      order_date: po.order_date,
      currency: cur,
      approved: po.approved,
      sent_on: po.sent_on ?? null,
      vendor_reference: po.vendor_reference ?? "",
      note: po.note ?? "",
      status,
      value: totalVal,
      open_value: openVal,
      lines,
      attention: lines.some((l) => l.days_late > 0) ? ["Confirmed late"] : [],
      kind: po.kind ?? "standard",
      approvals: po.approvals ?? [],
      levels_needed: [],
      next_level: null,
      product: po.product ?? null,
      valid_to: po.valid_to ?? null,
      target_qty: po.target_qty ?? null,
      released_qty: lines.reduce((s, l) => s + l.ordered, 0),
    });
  }

  for (const r of orphanPurch) {
    const src = purById.get(r.source ?? "");
    const cur = src?.currency || plan.currency;
    const ln = buildPoLine(r, cur);
    openValueTotal += ln.value;
    orders.push({
      id: r.id,
      header: false,
      supplier: src?.supplier ?? r.source ?? null,
      location: r.location,
      order_date: r.start_date ?? null,
      currency: cur,
      approved: true,
      sent_on: r.start_date ?? null,
      vendor_reference: "",
      note: "",
      status: r.confirmed_date ? "confirmed" : "sent",
      value: ln.value,
      open_value: ln.value,
      lines: [ln],
      attention: ln.days_late > 0 ? ["Confirmed late"] : [],
      kind: "standard",
      approvals: [],
      levels_needed: [],
      next_level: null,
      product: null,
      valid_to: null,
      target_qty: null,
      released_qty: ln.ordered,
    });
  }

  const { payables, spend, blockedCount, payablesOverdue, toInvoiceCount } = buildPayablesAndSpend(
    ds,
    plan,
    orders,
    vendors,
  );

  return {
    ok: plan.ok,
    as_of: start,
    currency: plan.currency,
    approval_limit: ds.purchasing?.approval_limit ?? null,
    totals: {
      requisitions: requisitions.length,
      due_now: dueNow,
      due_now_value: Math.round(dueNowVal * 100) / 100,
      late_to_order: lateToOrder,
      open_orders: orders.length,
      open_value: Math.round(openValueTotal * 100) / 100,
      awaiting_approval: awaitingApproval,
      to_send: toSend,
      confirmations_overdue: 0,
      late_lines: (ds.receipts ?? []).filter((r) => r.kind === "purchase" && r.confirmed_date && r.confirmed_date > r.due_date).length,
      blocked_invoices: blockedCount,
      payables_overdue: payablesOverdue,
      to_invoice: toInvoiceCount,
    },
    requisitions,
    orders,
    vendors,
    payables,
    spend,
    firming_sha256: plan.firming_sha256,
  };
}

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
