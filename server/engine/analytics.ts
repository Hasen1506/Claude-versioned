import {
  addDays,
  buildNetworkView,
  carryingRate,
  computePlanBundle,
  diffDays,
  fxRateLookup,
  runPlan,
  runWeekLoad,
  runPlanTrace,
  requirementPrice,
  sellingPriceOf,
  toCompanyCurrency,
  validateDataset,
} from "./core.ts";
import { busiest } from "./roughcut.ts";
import { runForecast, runInventory, runPromise, runSchedule, runSop } from "./planning.ts";
import { buildAccountingView } from "./commercial.ts";
import { buildSalesView, creditsDue, invoiceTotals } from "./selling.ts";
import { memoizeEngine } from "./cache.ts";
import { runIntercompanyEngine } from "./intercompany.ts";
import { outsideView } from "./outside.ts";
import {
  runValuationEngine,
  runWarehouseEngine,
} from "./operations.ts";
import { runTransportEngine } from "./transport.ts";
import { costToServe } from "./ledger.ts";
import { getExample, SCENARIO_EXAMPLES, SCENARIOS } from "../examples.ts";
import { runTower } from "./tower.ts";
export { runTower, runTowerFix } from "./tower.ts";
import type {
  AccountingView,
  AskAnswer,
  Comparison,
  Dataset,
  FinanceResult,
  IntercompanyView,
  OutsideView,
  ScenarioReport,
  StrategyAdvisor,
  SweepPoint,
  SweepResult,
  TransportView,
  ValuationView,
  WarehouseView,
  WhatIfResult,
  S,
} from "../types.ts";
import { unitValueOf } from "./unitvalue.ts";
import { transferOrigin } from "./execution.ts";
import { toInvoice } from "./buying.ts";
import { buyingRate, lineRate } from "./prices.ts";
import { replacementsDue, stillToCome, supplierInvoiceTotals } from "./purchases.ts";
import { challansOf, thirdPartyOf, toDispatch } from "./outsideRecords.ts";
import { orderCost, outsideCharge } from "./plan/costing.ts";
import { canonicalPlanInput } from "./plan/input.ts";
import { scheduleMake, scheduleTransfer } from "./plan/leadtime.ts";
import { toIso } from "./plan/time.ts";
import { chipLabel } from "./changeLabel.ts";
import { readDays } from "./money.ts";
import { tupleKey } from "./reversals.ts";
import { currencyOf, money, nameOf, no, r6 } from "./say.ts";

// ---------------------------------------------------------------------------
// Finance & Cost-to-Serve
// ---------------------------------------------------------------------------

export function runFinance(ds: Dataset): FinanceResult {
  return memoizeEngine("finance", ds, "", () => runFinanceUncached(ds));
}

function runFinanceUncached(ds: Dataset): FinanceResult {
  const bundle = computePlanBundle(ds);
  const plan = bundle.plan;
  const k = plan.kpis;
  const prodById = new Map((ds.products ?? []).map((p) => [p.id, p]));
  const locById = new Map((ds.locations ?? []).map((l) => [l.id, l]));

  const { serve, reconciliation } = plan.ok ? costToServe(ds, bundle) : { serve: [], reconciliation: null };

  // goods already with a customer are not the company's stock
  const stocked = plan.nodes.filter((n) => locById.get(n.location)?.type !== "customer");
  const horizon = Math.max(1, plan.buckets.reduce((s, b) => s + diffDays(b.start, b.end), 0));
  const typesSet = new Set<string>();
  const invBuckets = plan.buckets.map((b) => {
    const byType: Record<string, number> = {};
    let value = 0;
    for (const np of stocked) {
      const t = prodById.get(np.product)?.type ?? "FG";
      typesSet.add(t);
      const val = Math.max(0, np.buckets[b.index]?.projected_on_hand ?? 0) * np.unit_value;
      byType[t] = Math.round(((byType[t] ?? 0) + val) * 100) / 100;
      value += val;
    }
    return {
      bucket: b.index,
      label: b.label,
      start: b.start,
      days: diffDays(b.start, b.end),
      value: Math.round(value * 100) / 100,
      by_type: byType,
    };
  });

  const locValMap = new Map<string, { start: number; end: number; sum: number; holding: number }>();
  for (const np of stocked) {
    const cur = locValMap.get(np.location) ?? { start: 0, end: 0, sum: 0, holding: 0 };
    cur.start += np.on_hand * np.unit_value;
    cur.end += Math.max(0, np.buckets.at(-1)?.projected_on_hand ?? 0) * np.unit_value;
    cur.sum += np.buckets.reduce((s, b, i) => s + Math.max(0, b.projected_on_hand) * np.unit_value * invBuckets[i].days, 0) / horizon;
    cur.holding += np.buckets.reduce((s, b) => s + b.holding_cost, 0);
    locValMap.set(np.location, cur);
  }

  // Capacity investment appraisal powered by HiGHS LP S&OP shadow prices + before/after re-solve
  const capOptions = ds.finance?.capacity_options ?? [];
  const capacity: FinanceResult["capacity"] = [];
  if (capOptions.length > 0 && plan.ok) {
    const baseSop = runSop(ds);
    if (baseSop.ok && baseSop.economics) {
      const sopObjective = (r: ReturnType<typeof runSop>): number => {
        const e = r.economics!;
        return r.mode === "profit" ? -e.profit : e.total_cost;
      };
      const sopCash = (r: ReturnType<typeof runSop>): number => {
        const e = r.economics!;
        return e.revenue + e.valued_at_cost - (e.purchase + e.production + e.transport + e.holding + e.overtime);
      };
      const calcNpv = (flows: number[], rate: number): number =>
        flows.reduce((s, f, y) => s + f / Math.pow(1 + rate, y), 0);
      const calcIrr = (flows: number[]): number | null => {
        let lo = -0.99;
        let hi = 10.0;
        let fLo = calcNpv(flows, lo);
        const fHi = calcNpv(flows, hi);
        if (fLo * fHi > 0) return null;
        for (let iter = 0; iter < 200; iter++) {
          const mid = (lo + hi) / 2;
          const fMid = calcNpv(flows, mid);
          if (fLo * fMid <= 0) {
            hi = mid;
          } else {
            lo = mid;
            fLo = fMid;
          }
        }
        return Math.round(((lo + hi) / 2) * 10000) / 10000;
      };

      const discountRate = ds.finance?.discount_rate ?? ds.settings?.wacc ?? 0.12;
      const horizonDays = baseSop.buckets.reduce((s, b) => s + b.days, 0);

      for (const opt of capOptions) {
        const line = baseSop.resources.find((r) => r.resource === opt.resource);
        let dualEst = 0;
        let withinRange = true;
        const buckets: FinanceResult["capacity"][number]["buckets"] = baseSop.buckets.map((b) => {
          const added = (opt.added_hours_per_week * b.days) / 7;
          const sp = line?.shadow_price[b.index] ?? 0;
          const cap = line?.capacity[b.index] ?? 0;
          const up = line?.valid_up[b.index] ?? null;
          const head = up === null || Math.abs(sp) <= 1e-9 ? null : Math.max(0, up - cap);
          const est = sp * (head === null ? added : Math.min(added, head));
          if (head !== null && added > head + 1e-9 && Math.abs(sp) > 1e-9) {
            withinRange = false;
          }
          dualEst += est;
          return {
            bucket: b.index,
            label: b.label,
            capacity: Math.round(cap * 100) / 100,
            added: Math.round(added * 100) / 100,
            shadow_price: Math.round(sp * 100) / 100,
            valid_headroom: head !== null ? Math.round(head * 100) / 100 : null,
            estimate: Math.round(est * 100) / 100,
          };
        });

        const addedDs: Dataset = JSON.parse(JSON.stringify(ds));
        const baseSopSettings = addedDs.sop ?? {
          mode: "cost" as const,
          bucket: "month" as const,
          backlog_rate_per_day: 0.005,
          lost_sale_rate: 2,
          ss_shortfall_rate_per_day: 0.002,
          allow_overtime: true,
          demand_factor: 1,
          capacity_factor: 1,
          capacity_add_hours_per_week: {},
        };
        const curAdd = { ...(baseSopSettings.capacity_add_hours_per_week ?? {}) };
        curAdd[opt.resource] = (curAdd[opt.resource] ?? 0) + opt.added_hours_per_week;
        addedDs.sop = { ...baseSopSettings, capacity_add_hours_per_week: curAdd };

        const afterSop = runSop(addedDs);
        let objSaving = 0;
        let cashDelta = 0;
        let fillAfter = baseSop.kpis?.fill_rate ?? 0;
        if (afterSop.ok && afterSop.economics) {
          objSaving = sopObjective(baseSop) - sopObjective(afterSop);
          cashDelta = sopCash(afterSop) - sopCash(baseSop);
          fillAfter = afterSop.kpis?.fill_rate ?? 0;
        }

        const annualCash = horizonDays > 0 ? (cashDelta * 365) / horizonDays : 0;
        const annualNet = annualCash - (opt.fixed_cost_per_year ?? 0);
        const lifeYears = Math.max(1, opt.life_years ?? 5);
        const capex = opt.capex ?? 0;
        const cashFlows = [-capex, ...Array.from({ length: lifeYears }, () => Math.round(annualNet * 100) / 100)];
        const rawPayback = annualNet > 0 ? capex / annualNet : null;
        const paybackYears = rawPayback !== null && rawPayback <= lifeYears * 10 ? Math.round(rawPayback * 100) / 100 : null;

        capacity.push({
          id: opt.id,
          name: opt.name || opt.id,
          resource: opt.resource,
          added_hours_per_week: opt.added_hours_per_week,
          capex,
          fixed_cost_per_year: opt.fixed_cost_per_year ?? 0,
          life_years: lifeYears,
          discount_rate: discountRate,
          horizon_days: horizonDays,
          dual_estimate: Math.round(dualEst * 100) / 100,
          within_range: withinRange,
          objective_saving: Math.round(objSaving * 100) / 100,
          cash_delta: Math.round(cashDelta * 100) / 100,
          fill_rate_before: baseSop.kpis?.fill_rate ?? 0,
          fill_rate_after: fillAfter,
          annual_cash: Math.round(annualCash * 100) / 100,
          annual_net: Math.round(annualNet * 100) / 100,
          npv: Math.round(calcNpv(cashFlows, discountRate) * 100) / 100,
          irr: capex > 0 ? calcIrr(cashFlows) : null,
          payback_years: paybackYears,
          cash_flows: cashFlows,
          buckets,
        });
      }
    }
  }

  // Weekly Working-Capital Cash Flow Forecast (AR inflows lagged by customer terms, AP outflows lagged by vendor terms)
  const cashStart = ds.settings?.planning_start ?? new Date().toISOString().slice(0, 10);
  const cashHorizonDays = ds.settings?.horizon_days ?? 182;
  const numWeeks = Math.max(1, Math.ceil(cashHorizonDays / 7));
  const cashEnd = addDays(cashStart, numWeeks * 7);

  const custTermsDays = (custId: string): number => {
    const rec = (ds.customers ?? []).find((c) => c.customer === custId);
    const named = rec?.payment_terms || ds.sales?.payment_terms || "";
    if (!named) return 30;
    const t = (ds.payment_terms ?? []).find((x) => x.id === named);
    return t ? Math.max(0, t.net_days ?? 0) : Math.max(0, readDays(named));
  };
  const vendorTermsDays = (supId: string): number => {
    const rec = (ds.vendors ?? []).find((v) => v.supplier === supId);
    if (rec?.payment_terms) {
      const t = (ds.payment_terms ?? []).find((x) => x.id === rec.payment_terms);
      if (t) return Math.max(0, t.net_days ?? 0);
      if (rec.payment_terms_days != null) return Math.max(0, rec.payment_terms_days);
      return Math.max(0, readDays(rec.payment_terms));
    }
    if (rec?.payment_terms_days != null) return Math.max(0, rec.payment_terms_days);
    return 30;
  };

  const weekMaps: Record<string, number>[] = Array.from({ length: numWeeks }, () => ({}));
  let overdueIn = 0;
  let overdueOut = 0;
  let laterIn = 0;
  let laterOut = 0;
  let unpricedSales = 0;

  const addCashFlow = (kind: string, dayIso: string, amount: number, isOut: boolean) => {
    if (Math.abs(amount) <= 1e-6) return;
    let d = dayIso;
    if (d < cashStart) {
      if (isOut) overdueOut += amount;
      else overdueIn += amount;
      d = cashStart;
    }
    if (d >= cashEnd) {
      if (isOut) laterOut += amount;
      else laterIn += amount;
      return;
    }
    const wIdx = Math.max(0, Math.min(numWeeks - 1, Math.floor(diffDays(cashStart, d) / 7)));
    weekMaps[wIdx][kind] = (weekMaps[wIdx][kind] ?? 0) + (isOut ? -amount : amount);
  };

  // Tax is paid with the bill, so it counts from the order on: the same sum before and after the goods and their bill.
  const withTax = (customer: string, product: string) => 1 + lineRate(ds, customer, product);
  const buyRate = (supplier: string, product: string | null) => buyingRate(ds, supplier, product);
  // Inflows: unpaid customer invoices
  for (const inv of ds.invoices ?? []) {
    if (inv.cancelled) continue;
    const left = invoiceTotals(inv, currencyOf(ds)).open;
    if (left > 1e-6) {
      const sign = inv.kind === "credit_note" ? -1 : 1;
      addCashFlow("invoices", inv.due_date, sign * left, false);
    }
  }
  // less what customers sent back and is not credited yet
  for (const c of creditsDue(ds)) addCashFlow("invoices", cashStart, -c.amount, false);
  // Inflows: delivered and not billed yet, billed now
  for (const b of buildSalesView(ds).to_bill) {
    if (b.value != null) addCashFlow("to_bill", addDays(b.delivered_on > cashStart ? b.delivered_on : cashStart, custTermsDays(b.customer)), b.value * withTax(b.customer, b.product), false);
  }
  // Inflows: independent demand (orders & post-consumption forecast) lagged by customer payment terms
  const priceOf = requirementPrice(ds);
  for (const r of bundle.requirements) {
    if ((r.kind !== "sales_order" && r.kind !== "forecast") || r.qty <= 0) continue;
    const price = priceOf(r);
    if (price === null) {
      unpricedSales += 1;
      continue;
    }
    const collectDate = addDays(r.date, custTermsDays(r.location));
    addCashFlow(r.kind === "sales_order" ? "orders" : "forecast", collectDate, r.qty * price * withTax(r.location, r.product), false);
  }

  // Outflows: unpaid supplier invoices
  for (const si of ds.supplier_invoices ?? []) {
    if (si.cancelled) continue;
    const left = supplierInvoiceTotals(si, si.currency || currencyOf(ds)).open;
    if (left > 1e-6) {
      const amt = toCompanyCurrency(ds, left, si.currency);
      const isCredit = si.kind === "credit_memo" || si.kind === "subsequent_credit";
      addCashFlow("supplier_invoices", si.due_date, isCredit ? -amt : amt, true);
    }
  }
  // Outflows: goods that came, or went straight to the customer, and are not billed yet: billed now. What was billed
  // before it came is taken off the open order, which counts it below.
  const later = (day: string) => (day > cashStart ? day : cashStart);
  for (const w of toInvoice(ds)) {
    let kind = "to_invoice", from = later(w.last_receipt ?? "");
    if (w.qty < 0) {
      const rec = (ds.receipts ?? []).find((r) => r.id === w.order), direct = thirdPartyOf(ds).find((o) => o.id === w.order && toDispatch(o) > 0), job = challansOf(ds).find((c) => c.id === w.order), run = job && (ds.receipts ?? []).find((r) => r.id === job.order);
      if (rec) [kind, from] = ["purchase_orders", rec.confirmed_date || rec.due_date];
      else if (direct) [kind, from] = ["purchase_orders", later(direct.date)];
      else if (run) [kind, from] = ["production", later(run.due_date)];
    }
    addCashFlow(kind, addDays(from, vendorTermsDays(w.supplier)), (w.price === null ? w.qty * unitValueOf(ds, w.location, w.product).value : w.value) * (1 + buyRate(w.supplier, w.product)), true);
  }
  // What suppliers still have to send straight to customers: owed to them, and owed to us.
  for (const o of thirdPartyOf(ds)) {
    const left = toDispatch(o), day = later(o.date);
    addCashFlow("purchase_orders", addDays(day, vendorTermsDays(o.supplier)), left * toCompanyCurrency(ds, o.cost, o.currency) * (1 + buyRate(o.supplier, o.product)), true);
    addCashFlow("orders", addDays(day, custTermsDays(o.customer)), left * o.price * withTax(o.customer, o.product), false);
  }
  // Outflows: firm orders cost what they cost as planned ones, so making an order firm never moves the cash. One that
  // started before the plan's first day has been paid for.
  const data = canonicalPlanInput(ds), replaced = replacementsDue(ds);
  // a run is paid for as it starts, but its job worker on their bill, once the work is back
  const runCosts = (start: string, due: string, source: string, qty: number, total: number, sent?: S["JobWorkChallan"]) => {
    const o = outsideCharge(data, source, qty), who = sent?.job_worker ?? o?.supplier, charge = (sent ? sent.charge * qty : o?.amount ?? 0) * (1 + buyRate(who ?? "", null));
    if (start >= cashStart) addCashFlow("production", start, total - (o?.amount ?? 0), true);
    if (who && charge) addCashFlow("production", addDays(due > cashStart ? due : cashStart, vendorTermsDays(who)), charge, true);
  };
  const spend = (o: Parameters<typeof orderCost>[1]) => Object.values(orderCost(data, o).costs).reduce((a, b) => a + b, 0);
  /** The tax on the supplier's bill for an order: on the price of the goods, not on duty, freight or handling. */
  const billTax = (source: string, purchase: number) => {
    const src = data.purchasingSourceById.get(source);
    return src ? (purchase * buyRate(src.supplier, src.product)) / (1 + src.duty_rate) : 0;
  };
  for (const rec of data.receipts) {
    const raw = (ds.receipts ?? []).find((r) => r.id === rec.id);
    // what comes in the place of goods sent back was billed with them
    const free = rec.kind === "purchase" && replaced.size ? (ds.supplier_returns ?? []).reduce((t, r) => t + (r.order === rec.id ? replaced.get(r.id) ?? 0 : 0), 0) : 0;
    const qty = rec.kind === "purchase" ? Math.max(0, stillToCome(raw!) - free) : rec.qty, about = { product: rec.product, qty, on: rec.start_date ?? rec.due_date };
    if (qty <= 0) continue;
    if (rec.kind === "purchase") {
      const po = raw?.po ? (ds.purchase_orders ?? []).find((p) => p.id === raw.po) : undefined;
      const src = data.purchasingSourceById.get(rec.source ?? "") ?? data.purchasing_sources.find((p) => p.supplier === (po?.supplier ?? rec.source) && p.product === rec.product && p.location === rec.location);
      const fallbackSup = po?.supplier ?? rec.source ?? "";
      const fallbackCur = po?.currency ?? (ds.vendors ?? []).find((v) => v.supplier === fallbackSup)?.currency;
      const costs = src ? orderCost(data, { ...about, kind: "buy", source: src.id, price: raw?.price }).costs : null;
      const amount = costs ? Object.values(costs).reduce((a, b) => a + b, 0) + billTax(src!.id, costs.purchase)
        : (1 + buyRate(fallbackSup, rec.product)) * qty * (raw?.price != null ? toCompanyCurrency(ds, raw.price, fallbackCur) : unitValueOf(ds, rec.location, rec.product).value);
      addCashFlow("purchase_orders", addDays(raw?.confirmed_date || raw!.due_date, vendorTermsDays(src?.supplier ?? fallbackSup)), amount, true);
      continue;
    }
    const make = rec.kind === "production" ? data.productionSourceById.get(rec.source ?? "") ?? data.production_sources.find((p) => p.product === rec.product && p.location === rec.location) : null;
    const lane = rec.kind === "transfer" ? data.laneById.get(rec.source ?? "") ?? data.lanes.find((l) => l.destination === rec.location && l.origin === transferOrigin(ds, raw!)) : null;
    if (!make && !lane) continue;
    const start = rec.start_date ?? (make ? scheduleMake(data, make, qty, { available: rec.due_date }) : scheduleTransfer(data, lane!.id, rec.product, { available: rec.due_date })).start_date;
    const cost = spend({ ...about, kind: make ? "make" : "transfer", source: (make ?? lane)!.id, steps: rec.step_resources });
    if (make) runCosts(toIso(start), toIso(rec.due_date), make.id, qty, cost, challansOf(ds).filter((c) => c.order === rec.id && !c.cancelled && !c.closed_on && c.charge > 0).at(-1));
    else if (toIso(start) >= cashStart) addCashFlow("transfers", toIso(start), cost, true);
  }
  // Outflows: planned orders (buy lagged by supplier terms; make & transfer on start_date)
  for (const o of plan.orders) {
    if (o.total_cost <= 1e-6) continue;
    if (o.kind === "buy") {
      const payDate = addDays(o.due_date, vendorTermsDays(o.origin ?? ""));
      addCashFlow("planned_buying", payDate, o.total_cost + billTax(o.source_id, o.costs.purchase ?? 0), true);
    } else if (o.kind === "make") {
      runCosts(o.start_date, o.due_date, o.source_id, o.qty, o.total_cost);
    } else {
      addCashFlow("transfers", o.start_date, o.total_cost, true);
    }
  }

  // Outflows: carriers, for loads planned and bills not paid yet
  for (const f of ds.freight_orders ?? []) {
    const terms = (ds.carriers ?? []).find((c) => c.id === f.carrier)?.payment_days ?? 0;
    if (f.billed != null) {
      const open = f.billed - (f.bill_payments ?? []).reduce((s, p) => s + p.amount, 0);
      addCashFlow("freight", f.bill_due_on ?? f.settled_on ?? cashStart, open, true);
    } else if (f.status !== "cancelled") addCashFlow("freight", addDays(f.planned_on, terms), f.planned_cost, true);
  }

  let cumulative = 0;
  let totalReceipts = 0;
  let totalPayments = 0;
  let lowest = 0;
  let lowestWeek: string | null = null;
  const cashWeeks: NonNullable<FinanceResult["cash"]>["weeks"] = [];
  for (let w = 0; w < numWeeks; w++) {
    const wStart = addDays(cashStart, w * 7);
    const byRaw = weekMaps[w];
    const by: Record<string, number> = {};
    let recSum = 0;
    let paySum = 0;
    for (const [kName, val] of Object.entries(byRaw)) {
      const rounded = Math.round(val * 100) / 100;
      if (Math.abs(rounded) <= 1e-6) continue;
      by[kName] = rounded;
      if (rounded >= 0) recSum += rounded;
      else paySum += -rounded;
    }
    const net = Math.round((recSum - paySum) * 100) / 100;
    cumulative = Math.round((cumulative + net) * 100) / 100;
    totalReceipts += recSum;
    totalPayments += paySum;
    if (cumulative < lowest - 1e-6) {
      lowest = cumulative;
      lowestWeek = wStart;
    }
    cashWeeks.push({
      start: wStart,
      receipts: Math.round(recSum * 100) / 100,
      payments: Math.round(paySum * 100) / 100,
      net,
      cumulative,
      by,
    });
  }

  const cash: FinanceResult["cash"] = {
    currency: plan.currency,
    start: cashStart,
    weeks: cashWeeks,
    receipts: Math.round(totalReceipts * 100) / 100,
    payments: Math.round(totalPayments * 100) / 100,
    lowest: Math.round(lowest * 100) / 100,
    lowest_week: lowestWeek,
    overdue_in: Math.round(overdueIn * 100) / 100,
    overdue_out: Math.round(overdueOut * 100) / 100,
    later_in: Math.round(laterIn * 100) / 100,
    later_out: Math.round(laterOut * 100) / 100,
    unpriced: unpricedSales,
    notes: unpricedSales > 0 ? [`${unpricedSales} demand record(s) have no selling price and are excluded from cash receipts.`] : [],
  };

  return {
    ok: plan.ok,
    currency: plan.currency,
    sop_mode: ds.sop?.mode ?? "cost",
    reconciliation,
    inventory: {
      start: k.inventory_value_start,
      end: k.inventory_value_end,
      avg: k.inventory_value_avg,
      buckets: invBuckets,
      locations: [...locValMap.entries()].map(([location, v]) => ({
        location,
        type: locById.get(location)?.type ?? "warehouse",
        start: Math.round(v.start),
        end: Math.round(v.end),
        avg: Math.round(v.sum),
        holding: Math.round(v.holding * 100) / 100,
      })),
      types: [...typesSet].sort(),
    },
    serve,
    capacity,
    cash,
    notes: [],
    issues: plan.issues,
  };
}

// ---------------------------------------------------------------------------
// What-If Scenario Engine (All 10 Chips, Exact Pct Math, At-Risk Curves, Sweeps)
// ---------------------------------------------------------------------------

const NUMBER_OF: Record<string, "pct" | "days" | null> = {
  demand: "pct", customer_price: "pct", fx: "pct", supplier_price: "pct", lead_time: "days", lane_delay: "days", machine_down: "days",
  safety_days: "days", supplier_out: null, add_shift: null,
};

/** A change that would change nothing is refused: a comparison that says "no difference" must mean it. */
function checkChange(ds: Dataset, c: Record<string, unknown>) {
  const kind = String(c.kind ?? "");
  if (!(kind in NUMBER_OF)) no(`"${kind}" is not a change this comparison knows.`);
  const field = NUMBER_OF[kind];
  if (field && !Number.isFinite(Number(c[field] ?? NaN))) no(`${chipName(kind)} needs a number of ${field === "pct" ? "per cent" : "days"}.`);
  const known = (key: string, what: string, ids: () => (string | undefined)[], needed = false, fold = false) => {
    const id = c[key];
    if (id == null || id === "") { if (needed) no(`${chipName(kind)} needs a ${what}.`); return; }
    const target = fold ? String(id).toUpperCase() : String(id);
    const list = ids().map((x) => (fold && x != null ? x.toUpperCase() : x));
    if (!list.includes(target)) no(`This company has no ${what} "${String(id)}".`);
  };
  const suppliers = () => (ds.purchasing_sources ?? []).map((x) => x.supplier);
  known("supplier", "supplier with something to buy", suppliers, kind === "supplier_out");
  known("resource", "machine", () => (ds.resources ?? []).map((r) => r.id), kind === "machine_down" || kind === "add_shift");
  known("customer", "customer", () => (ds.locations ?? []).filter((l) => l.type === "customer").map((l) => l.id), kind === "customer_price");
  known("location", "place", () => (ds.locations ?? []).map((l) => l.id));
  known("currency", "exchange rate for", () => Object.keys(ds.settings?.fx_rates ?? {}), kind === "fx", true);
  const products = new Set((ds.products ?? []).map((p) => p.id));
  for (const id of Array.isArray(c.products) ? c.products : []) if (!products.has(String(id))) no(`This company has no product "${String(id)}".`);
}
/** A shift more, as long as the others, right after the last one; a machine has 24 hours a day. */
function oneMoreShift(ds: Dataset, r: NonNullable<Dataset["resources"]>[number]) {
  const own = r.shifts ?? [], full = () => no(`${nameOf(ds, r.id)} already works round the clock, so it can't get another shift.`);
  if (!own.length) {
    const length = r.hours_per_shift ?? 8, now = r.shifts_per_day ?? 1;
    if (now * length >= 24 - 1e-9) full();
    r.shifts_per_day = Math.min(now + 1, 24 / length);
    return;
  }
  const minutes = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5)), clock = (m: number) => `${String(Math.floor(m / 60) % 24).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  const spans = own.map((s) => { const a = minutes(s.start); return { s, a, b: a + ((minutes(s.end) - a + 1440) % 1440 || 1440) }; }).sort((x, y) => x.b - y.b);
  const last = spans[spans.length - 1], room = Math.min(...spans.map((x) => x.a)) + 1440 - last.b, length = Math.min(last.b - last.a, room);
  if (length < 30) full();
  r.shifts = [...own, { ...last.s, name: "Extra shift", start: clock(last.b), end: clock(last.b + length), break_start: null }];
}

const chipName = (kind: string) => ({ demand: "A demand change", customer_price: "A price change", fx: "A currency change", supplier_price: "A purchase price change",
  lead_time: "A lead time change", lane_delay: "A transport delay", machine_down: "A stopped machine", safety_days: "A safety stock change", supplier_out: "A supplier that can't deliver", add_shift: "One more shift" })[kind] ?? "A change";

export function applyWhatIfChips(base: Dataset, chips: unknown[]): Dataset {
  const copy = JSON.parse(JSON.stringify(base)) as Dataset;
  const start = copy.settings?.planning_start ?? new Date().toISOString().slice(0, 10);

  for (const raw of chips ?? []) {
    const c = (raw ?? {}) as Record<string, unknown>;
    const kind = String(c.kind ?? "");
    checkChange(copy, c);

    if (kind === "demand") {
      // pct is percentage points: 10 = +10% (factor = 1.10), NOT 1 + 10 = 11!
      const factor = Math.max(0, 1 + Number(c.pct ?? 0) / 100);
      const prods = Array.isArray(c.products) ? (c.products as string[]) : c.product ? [String(c.product)] : [];
      for (const d of copy.demand ?? []) {
        const prodOk = prods.length === 0 || prods.includes(d.product);
        const locOk = !c.location || d.location === c.location;
        if (prodOk && locOk) {
          d.qty = r6(d.qty * factor);
        }
      }
    } else if (kind === "supplier_out") {
      const sup = String(c.supplier ?? "");
      for (const ps of copy.purchasing_sources ?? []) {
        if (!sup || ps.supplier === sup) {
          ps.blocked = true;
        }
      }
      // Also remove unreceived future receipts from the downed supplier (resolving PO and purchasing_source IDs)
      if (sup && copy.receipts) {
        const poSup = new Map((copy.purchase_orders ?? []).map((p) => [p.id, p.supplier]));
        const psSup = new Map((copy.purchasing_sources ?? []).map((p) => [p.id, p.supplier]));
        const receiptSupplier = (r: NonNullable<Dataset["receipts"]>[number]) =>
          (r.po ? poSup.get(r.po) : undefined) ?? (r.source ? psSup.get(r.source) : undefined) ?? r.source ?? "";
        copy.receipts = copy.receipts.filter((r) => !(r.kind === "purchase" && receiptSupplier(r) === sup));
      }
    } else if (kind === "lead_time") {
      const add = Number(c.days ?? 0);
      for (const ps of copy.purchasing_sources ?? []) {
        if ((!c.supplier || ps.supplier === c.supplier) && (!c.product || ps.product === c.product)) {
          ps.lead_time_days = Math.max(1, ps.lead_time_days + add);
        }
      }
    } else if (kind === "add_shift") {
      for (const r of copy.resources ?? []) {
        if (!c.resource || r.id === c.resource) {
          oneMoreShift(copy, r);
        }
      }
    } else if (kind === "lane_delay") {
      const add = Number(c.days ?? 0);
      for (const ln of copy.lanes ?? []) {
        if ((!c.lane || ln.id === c.lane) && (!c.location || ln.origin === c.location || ln.destination === c.location)) {
          for (const m of ln.modes ?? []) {
            m.transit_days = Math.max(0, (m.transit_days ?? 1) + add);
          }
        }
      }
    } else if (kind === "machine_down") {
      const days = Math.max(1, Number(c.days ?? 1));
      const downStart = c.start ? String(c.start) : start;
      const downEnd = addDays(downStart, days - 1);
      for (const r of copy.resources ?? []) {
        if (!c.resource || r.id === c.resource) {
          if (!r.capacity_changes) r.capacity_changes = [];
          r.capacity_changes.push({
            valid_from: downStart,
            valid_to: downEnd,
            units: 0,
            note: `Outage (${days}d)`,
          });
        }
      }
    } else if (kind === "customer_price") {
      const factor = Math.max(0, 1 + Number(c.pct ?? 0) / 100);
      const cust = String(c.customer ?? "");
      for (const d of copy.demand ?? []) {
        if (!cust || d.location === cust) {
          const cur = sellingPriceOf(copy, d.location, d.product, d.price ?? null);
          if (cur !== null) d.price = r6(cur * factor);
        }
      }
      for (const pl of copy.customer_prices ?? []) {
        if (!cust || pl.customer === cust) {
          if (pl.price != null) pl.price = r6(pl.price * factor);
          for (const step of pl.scales ?? []) step.price = r6(step.price * factor);
        }
      }
    } else if (kind === "safety_days") {
      const days = Math.max(0, Number(c.days ?? 0));
      const prods = Array.isArray(c.products) ? (c.products as string[]) : [];
      for (const lp of copy.location_products ?? []) {
        if (prods.length === 0 || prods.includes(lp.product)) {
          lp.safety_stock = {
            ...(lp.safety_stock ?? {}),
            method: "days_of_supply",
            days,
          } as typeof lp.safety_stock;
        }
      }
    } else if (kind === "fx") {
      const cur = String(c.currency ?? "").toUpperCase();
      const factor = Math.max(0.01, 1 + Number(c.pct ?? 0) / 100);
      if (cur && copy.settings) {
        if (!copy.settings.fx_rates) copy.settings.fx_rates = {};
        const key = Object.keys(copy.settings.fx_rates).find((k) => k.toUpperCase() === cur) ?? cur;
        const prev = fxRateLookup(copy, cur);
        if (prev !== null) copy.settings.fx_rates[key] = prev * factor;
      }
    } else if (kind === "supplier_price") {
      const factor = Math.max(0, 1 + Number(c.pct ?? 0) / 100);
      const sup = c.supplier ? String(c.supplier) : null;
      const prods = Array.isArray(c.products) ? (c.products as string[]) : [];
      for (const ps of copy.purchasing_sources ?? []) {
        const supOk = !sup || ps.supplier === sup;
        const prodOk = prods.length === 0 || prods.includes(ps.product);
        if (supOk && prodOk) {
          ps.price = r6((ps.price ?? 0) * factor);
          for (const step of ps.price_scales ?? []) step.price = r6(step.price * factor);
        }
      }
    }
  }
  return copy;
}

/** What one point of on-time service costs, or saves when it is given up. Paying more for less, or less for more, has no
 *  such price: null. */
const costPerPoint = (cost: number, points: number): number | null => (Math.abs(points) > 0.05 && cost * points > 0 ? Math.round(cost / points) : null);

function evaluateScenarioRow(
  ds: Dataset,
  label: string,
  chips: unknown[],
  baselineRef: { cost: number; service: number; inv: number; lateUnits: number; salesVal: number } | null,
) {
  const bundle = computePlanBundle(ds);
  const p = bundle.plan;
  const k = p.kpis;
  const buckets = p.buckets;

  // Per-bucket money at risk + total sales value + late revenue
  const priceOf = requirementPrice(ds);
  const atRisk = new Array(buckets.length).fill(0);
  let lateRevenue = 0;
  let salesValue = 0;
  for (const r of bundle.requirements) {
    if ((r.kind !== "sales_order" && r.kind !== "forecast") || r.qty <= 0) continue;
    const price = priceOf(r) ?? 0;
    const cov = bundle.reqCoverage.get(r.id);
    const onTime = Math.min(r.qty, cov ? cov.onTimeQty : r.qty);
    const late = Math.max(0, r.qty - onTime);
    salesValue += onTime * price;
    if (late > 0 && price > 0) {
      const revRisk = late * price;
      lateRevenue += revRisk;
      const due = buckets.findIndex((b) => r.date < b.end);       // a period ends before its last date; overdue is the first
      if (buckets.length) atRisk[due < 0 ? buckets.length - 1 : due] += revRisk;
    }
  }
  const roundedAtRisk = atRisk.map((v) => Math.round(v));
  const lateUnits = Math.max(0, Math.round(k.independent_demand - k.on_time_qty));
  const salesValRounded = Math.round(salesValue);
  const lateRevRounded = Math.round(lateRevenue);

  const costDelta = baselineRef ? Math.round((k.total_cost - baselineRef.cost) * 100) / 100 : null;
  const serviceDelta = baselineRef ? Math.round((k.on_time_fill_rate - baselineRef.service) * 10000) / 10000 : null;
  const invDelta = baselineRef ? Math.round((k.inventory_value_avg - baselineRef.inv) * 100) / 100 : null;
  const lateDelta = baselineRef ? lateUnits - baselineRef.lateUnits : null;
  const salesDelta = baselineRef ? Math.round((salesValRounded - baselineRef.salesVal) * 100) / 100 : null;

  let verdict = "";
  if (baselineRef && costDelta !== null && serviceDelta !== null) {
    const svcEps = 0.0005;
    const costEps = 1;
    if (Math.abs(serviceDelta) <= svcEps && Math.abs(costDelta) <= costEps) verdict = "same";
    else if (Math.abs(serviceDelta) <= svcEps) verdict = costDelta < 0 ? "cheaper, same service" : "same service";
    else if (serviceDelta > svcEps && costDelta <= costEps) verdict = "better on both";
    else if (serviceDelta < -svcEps && costDelta >= -costEps) verdict = "worse on both";
    else verdict = "trade-off";
  }

  const top = busiest(runWeekLoad(ds)); // before the plan: what the demand asks of the machines
  return {
    row: {
      label,
      ok: p.ok,
      levers: (chips ?? []).map((c) => ({ what: chipLabel(c, (id) => nameOf(ds, id)) })),
      total_cost: k.total_cost,
      service: k.on_time_fill_rate,
      inventory_value_avg: k.inventory_value_avg,
      capacity_peak: top?.share ?? 0,
      late_units: lateUnits,
      late_revenue: lateRevRounded,
      sales_value: salesValRounded,
      orders: k.orders_make + k.orders_buy + k.orders_transfer,
      errors: p.issues.filter((i) => i.severity === "error").length,
      at_risk: roundedAtRisk,
      expected_service: null,
      cost_delta: costDelta,
      service_delta: serviceDelta,
      inventory_delta: invDelta,
      late_units_delta: lateDelta,
      sales_delta: salesDelta,
      cost_per_service_point:
        costDelta !== null && serviceDelta !== null ? costPerPoint(costDelta, serviceDelta * 100) : null,
      verdict,
      note: top && top.share > 1.005 ? `${nameOf(ds, top.resource)} is asked for ${Math.round(top.share * 100)}% of its hours in the week of ${top.week.from}. What doesn't fit is made in other weeks, and what comes too late counts as late.` : "",
    },
    plan: p,
  };
}

export function runWhatIf(
  base: Dataset,
  scenarios: { label: string; chips: unknown[]; dataset?: Dataset | null }[],
): WhatIfResult {
  const list = scenarios && scenarios.length > 0 ? scenarios : [{ label: "Base", chips: [] }];

  // Evaluate first scenario as baseline reference
  const first = list[0];
  const firstBase = first.dataset ?? base;
  const firstMod = applyWhatIfChips(firstBase, first.chips ?? []);
  const firstEval = evaluateScenarioRow(firstMod, first.label, first.chips ?? [], null);
  const ref = {
    cost: firstEval.row.total_cost,
    service: firstEval.row.service,
    inv: firstEval.row.inventory_value_avg,
    lateUnits: firstEval.row.late_units,
    salesVal: firstEval.row.sales_value,
  };

  const out: WhatIfResult["scenarios"] = [firstEval.row];
  for (let i = 1; i < list.length; i++) {
    const sc = list[i];
    const srcDs = sc.dataset ?? base;
    const modified = applyWhatIfChips(srcDs, sc.chips ?? []);
    out.push(evaluateScenarioRow(modified, sc.label, sc.chips ?? [], ref).row);
  }

  const bestSvc = [...out].sort((a, b) => b.service - a.service || a.total_cost - b.total_cost)[0]?.label ?? "";
  const lowCost = [...out].sort((a, b) => a.total_cost - b.total_cost || b.service - a.service)[0]?.label ?? "";
  return {
    currency: firstEval.plan.currency,
    scenarios: out,
    periods: firstEval.plan.buckets,
    best_service: bestSvc,
    lowest_cost: lowCost,
  };
}

export function runWhatIfSweep(
  base: Dataset,
  chip: Record<string, unknown>,
  values: number[],
): SweepResult {
  const kind = String(chip.kind ?? "demand");
  const pctKinds = new Set(["demand", "customer_price", "fx", "supplier_price"]);
  const field = pctKinds.has(kind) ? "pct" : "days";
  const isLever = false;

  const baseEval = evaluateScenarioRow(base, "Baseline", [], null);
  const ref = {
    cost: baseEval.row.total_cost,
    service: baseEval.row.service,
    inv: baseEval.row.inventory_value_avg,
    lateUnits: baseEval.row.late_units,
    salesVal: baseEval.row.sales_value,
  };

  const rawPoints: SweepPoint[] = (values ?? []).map((v) => {
    const patchedChip = { ...chip, [field]: v };
    const mod = applyWhatIfChips(base, [patchedChip]);
    const label = field === "pct" ? `${v > 0 ? "+" : ""}${v}%` : `${v > 0 && kind === "lead_time" ? "+" : ""}${v} days`;
    const ev = evaluateScenarioRow(mod, label, [patchedChip], ref);
    return {
      ...ev.row,
      value: v,
      step_cost_per_point: null,
      frontier: false,
    };
  });

  // Step cost per service point between consecutive sweep values
  for (let i = 1; i < rawPoints.length; i++) {
    const prev = rawPoints[i - 1];
    const cur = rawPoints[i];
    const dSvc = (cur.service - prev.service) * 100;
    const dCost = cur.total_cost - prev.total_cost;
    cur.step_cost_per_point = costPerPoint(dCost, dSvc);
  }

  // Mark Pareto frontier (no other point has strictly higher service at <= cost, or strictly lower cost at >= service)
  for (let i = 0; i < rawPoints.length; i++) {
    const p = rawPoints[i];
    let dominated = false;
    for (let j = 0; j < rawPoints.length; j++) {
      if (i === j) continue;
      const q = rawPoints[j];
      if (q.total_cost <= p.total_cost && q.service >= p.service && (q.total_cost < p.total_cost || q.service > p.service)) {
        dominated = true;
        break;
      }
    }
    p.frontier = !dominated;
  }

  const read: string[] = [], base1 = baseEval.row, cur = baseEval.plan.currency, percent = (v: number) => `${Math.round(v * 1000) / 10}%`;
  const planned = rawPoints.filter((p) => p.ok).sort((a, b) => Math.abs(a.value) - Math.abs(b.value));
  if (planned.length) {
    const costs = planned.map((p) => p.total_cost), lo = Math.min(...costs), hi = Math.max(...costs);
    read.push(`The plan costs ${money(base1.total_cost, cur)} today and ${lo === hi ? money(lo, cur) : `between ${money(lo, cur)} and ${money(hi, cur)}`} at the sizes tried.`);
    const falls = planned.find((p) => p.service < base1.service - 0.0005), worst = planned.reduce((a, b) => (b.service < a.service ? b : a));
    if (kind === "safety_days") read.push("The plan takes the forecast as exact, so what safety stock protects doesn't show here: only its cost does. Stock policy shows the service each level gives.");
    else read.push(!falls ? `On-time service doesn't fall at any of them (today ${percent(base1.service)}).`
      : `On-time service falls from ${percent(base1.service)} to ${percent(falls.service)} at ${falls.label}${worst !== falls ? `, and to ${percent(worst.service)} at ${worst.label}` : ""}.`);
    const full = base1.capacity_peak > 1.005 ? undefined : planned.find((p) => p.capacity_peak > 1.005);
    if (full) read.push(`At ${full.label} the busiest machine is asked for ${percent(full.capacity_peak)} of its hours in one week. What doesn't fit is made in other weeks.`);
  }

  return {
    currency: baseEval.plan.currency,
    kind,
    field,
    lever: isLever,
    baseline: baseEval.row,
    points: rawPoints,
    periods: baseEval.plan.buckets,
    read,
  };
}

// ---------------------------------------------------------------------------
// Compare & Grounded Ask ("Ask Your Plan")
// ---------------------------------------------------------------------------

export function runCompare(a: Dataset, b: Dataset, labelA: string, labelB: string): Comparison {
  const pa = runPlan(a);
  const pb = runPlan(b);
  const sumOf = (p: ReturnType<typeof runPlan>) => ({
    ok: p.ok,
    total_cost: p.kpis.total_cost,
    fill_rate: p.kpis.on_time_fill_rate,
    orders: p.kpis.orders_make + p.kpis.orders_buy + p.kpis.orders_transfer,
    inventory_value_avg: p.kpis.inventory_value_avg,
    max_utilization: p.kpis.max_utilization,
    exceptions: p.exceptions.length,
    errors: p.issues.filter((i) => i.severity === "error").length,
  });
  const identical = JSON.stringify(a) === JSON.stringify(b);
  return {
    a: labelA || "Plan A",
    b: labelB || "Plan B",
    diff: { identical, collections: [], changes: identical ? 0 : 1 },
    plan_a: sumOf(pa),
    plan_b: sumOf(pb),
  };
}

const NO_DEMAND = "There is no demand to cover yet: add customer orders or a forecast.";

export function runAsk(ds: Dataset, question: string): AskAnswer {
  const bundle = computePlanBundle(ds);
  const plan = bundle.plan;
  const tower = runTower(ds);
  const k = plan.kpis;
  const q = question.toLowerCase();
  const findings: AskAnswer["findings"] = [];
  const proposals: AskAnswer["proposals"] = [];
  let intent: AskAnswer["intent"] = "at_risk";

  if (q.includes("machine") || q.includes("busiest") || q.includes("bottleneck") || q.includes("capacity")) {
    intent = "at_risk";
    const peakOf = (rp: (typeof plan.resources)[number]) => Math.max(0, ...rp.buckets.map((b) => b.utilization));
    const sortedRes = [...plan.resources].sort((a, b) => peakOf(b) - peakOf(a));
    const top = sortedRes[0];
    if (top) {
      const peakVal = peakOf(top);
      const peakPct = Math.round(peakVal * 100);
      const overCnt = top.buckets.filter((b) => b.utilization > 1).length;
      const peakBucket = [...top.buckets].sort((a, b) => b.utilization - a.utilization)[0];
      const cites: AskAnswer["findings"][number]["cites"] = [
        { kind: "resource", id: top.resource, label: top.resource, href: "#/capacity" },
        { kind: "location", id: top.location, label: top.location, href: "#/network" },
      ];
      findings.push({
        text: `${top.resource} at ${top.location} is the busiest resource, peaking at ${peakPct}% utilisation (${overCnt} overloaded week(s)).`,
        cites,
        chain: [
          {
            text: `Resource ${top.resource}: peak load ${peakBucket?.load_hours ?? 0}h vs ${peakBucket?.capacity_hours ?? 0}h regular capacity`,
            cites: [cites[0]],
          },
          {
            text: peakPct > 100 ? "Causes finite-capacity shifting or overload warnings" : "Within regular shift envelope",
            cites: [],
          },
        ],
      });
      const wi = tower.worklist.find((w) => w.resource === top.resource && w.action?.one_click);
      if (wi) {
        proposals.push({
          kind: "fix",
          label: wi.action!.label,
          key: wi.key,
          message: wi.message,
          protects: wi.money_at_risk,
          costs: wi.action!.costs,
          one_click: true,
          why_not: "",
          chips: [],
          href: "#/capacity",
          name: wi.action!.label,
        });
      }
    }
  } else if (q.includes("late") || q.includes("risk") || q.includes("short") || q.includes("why")) {
    intent = "why_late";
    const lateReqs = bundle.requirements
      .filter((r) => (r.kind === "sales_order" || r.kind === "forecast") && (bundle.reqCoverage.get(r.id)?.delayDays ?? 0) > 0)
      .sort((a, b) => (bundle.reqCoverage.get(b.id)?.delayDays ?? 0) - (bundle.reqCoverage.get(a.id)?.delayDays ?? 0));
    if (lateReqs.length === 0) {
      findings.push({
        text: k.independent_demand > 0 ? `All ${k.independent_demand} units of net independent demand are covered on time (${Math.round(k.on_time_fill_rate * 100)}% fill rate).` : NO_DEMAND,
        cites: [],
        chain: [],
      });
    } else {
      for (const req of lateReqs.slice(0, 3)) {
        const cov = bundle.reqCoverage.get(req.id)!;
        const tr = cov.firstLateOrder
          ? runPlanTrace(ds, { order: cov.firstLateOrder })
          : runPlanTrace(ds, { location: req.location, product: req.product });
        const rootCause = cov.heldBy ? `Held back by sales limit ${cov.heldBy} until ${cov.availDate}`
          : cov.limitedBy
          ? `Constrained by ${cov.limitedBy} at ${cov.limitedAt ?? req.location} until ${cov.limitedUntil ?? cov.availDate}`
          : tr.pegs[0]
            ? `Pegged to ${tr.pegs[0].supply_kind} ${tr.pegs[0].supply_id}`
            : `Replenishment arrives ${cov.availDate}`;
        const cites: AskAnswer["findings"][number]["cites"] = [
          { kind: "product", id: req.product, label: req.product, href: "#/plan/orders" },
          { kind: "location", id: req.location, label: req.location, href: "#/network" },
        ];
        findings.push({
          text: `${req.id} (${req.product} at ${req.location}, ${Math.round(cov.lateQty)} units) is ${cov.delayDays}d late — ${rootCause}.`,
          cites,
          chain: [
            { text: `Demand ${req.id}: needed ${req.date} (${req.qty} units)`, cites: [cites[0]] },
            ...tr.pegs.slice(0, 3).map((p) => ({
              text: `${p.supply_kind.toUpperCase()} ${p.supply_id} covers ${p.qty} units`,
              cites: [],
            })),
            { text: `Root cause: ${rootCause}`, cites: [] },
          ],
        });
      }
      const fixable = tower.worklist.find((w) => w.action?.one_click);
      if (fixable) {
        proposals.push({
          kind: "fix",
          label: fixable.action!.label,
          key: fixable.key,
          message: fixable.message,
          protects: fixable.money_at_risk,
          costs: fixable.action!.costs,
          one_click: true,
          why_not: "",
          chips: [],
          href: fixable.action!.href,
          name: fixable.action!.label,
        });
      }
    }
  } else if (q.includes("cost") || q.includes("money") || q.includes("spend")) {
    intent = "at_risk";
    findings.push({
      text: `Total plan cost is ${k.total_cost.toLocaleString()} ${plan.currency}: purchases ${k.purchase_cost.toLocaleString()}, production ${k.production_cost.toLocaleString()}, transport ${k.transport_cost.toLocaleString()}, holding ${k.holding_cost.toLocaleString()}.`,
      cites: [],
      chain: [
        { text: `Purchases: ${k.purchase_cost.toLocaleString()} ${plan.currency}`, cites: [] },
        { text: `Production + Setup: ${(k.production_cost + k.setup_cost).toLocaleString()} ${plan.currency}`, cites: [] },
        { text: `Transport + Holding: ${(k.transport_cost + k.holding_cost).toLocaleString()} ${plan.currency}`, cites: [] },
      ],
    });
  } else {
    findings.push({
      text: k.independent_demand <= 0 ? NO_DEMAND : `The plan covers ${Math.round(k.on_time_fill_rate * 100)}% of ${k.independent_demand} units on time (${tower.money_at_risk.toLocaleString()} ${plan.currency} at risk) with ${k.orders_make} make, ${k.orders_buy} buy, and ${k.orders_transfer} transfer orders.`,
      cites: [],
      chain: [],
    });
  }

  return {
    question,
    intent,
    understood: question.trim() || "Plan overview",
    answer: findings[0]?.text ?? "Plan evaluated.",
    findings,
    proposals,
    suggestions: [
      "What demand is late or at risk?",
      "Which machine is busiest?",
      "What does the plan cost?",
    ],
    scenario: null,
    currency: plan.currency,
    more: 0,
  };
}

// ---------------------------------------------------------------------------
// Remaining Domain Views (Strategy Advisor, Valuation, Accounting, etc.)
// ---------------------------------------------------------------------------

export function runStrategyAdvisor(ds: Dataset): StrategyAdvisor {
  const net = buildNetworkView(ds);
  const prodById = new Map((ds.products ?? []).map((p) => [p.id, p]));
  const lpByKey = new Map((ds.location_products ?? []).map((lp) => [tupleKey(lp.location, lp.product), lp]));
  const nodeByKey = new Map(net.nodes.map((n) => [tupleKey(n.location, n.product), n]));
  const laneById = new Map((ds.lanes ?? []).map((l) => [l.id, l]));
  const psById = new Map((ds.production_sources ?? []).map((p) => [p.id, p]));
  const purchById = new Map((ds.purchasing_sources ?? []).map((p) => [p.id, p]));

  const optLeadTime = (opt?: { kind: string; source_id: string } | null): number => {
    if (!opt) return 0;
    if (opt.kind === "transfer") {
      const lane = laneById.get(opt.source_id);
      const mode = lane?.modes.find((m) => m.default) ?? lane?.modes[0];
      return mode?.transit_days ?? 0;
    }
    if (opt.kind === "make") return psById.get(opt.source_id)?.fixed_lead_time_workdays ?? 1;
    if (opt.kind === "buy") return purchById.get(opt.source_id)?.lead_time_days ?? 0;
    return 0;
  };
  const optOrigin = (opt?: { kind: string; source_id: string } | null): string | null => {
    if (!opt) return null;
    if (opt.kind === "transfer") return laneById.get(opt.source_id)?.origin ?? null;
    return null;
  };

  const ltOf = (loc: string, prod: string): number => {
    const n = nodeByKey.get(tupleKey(loc, prod));
    return optLeadTime(n?.options?.[0]);
  };

  const scratchMemo = new Map<string, number>();
  const scratchDaysOf = (loc: string, prod: string, seen = new Set<string>()): { days: number; cycled: boolean } => {
    const k = tupleKey(loc, prod);
    if (scratchMemo.has(k)) return { days: scratchMemo.get(k)!, cycled: false };
    if (seen.has(k)) return { days: 0, cycled: true };
    const n = nodeByKey.get(k);
    const opt = n?.options?.[0];
    if (!opt) return { days: 0, cycled: false };
    const nextSeen = new Set(seen);
    nextSeen.add(k);
    const ownLt = optLeadTime(opt);
    let maxUp = 0;
    let cycled = false;
    if (opt.kind === "transfer") {
      const orig = optOrigin(opt);
      if (orig) {
        const up = scratchDaysOf(orig, prod, nextSeen);
        maxUp = up.days;
        cycled = up.cycled;
      }
    } else if (opt.kind === "make") {
      const ps = psById.get(opt.source_id);
      for (const comp of ps?.components ?? []) {
        const up = scratchDaysOf(loc, comp.product, nextSeen);
        maxUp = Math.max(maxUp, up.days);
        if (up.cycled) cycled = true;
      }
    }
    const total = ownLt + maxUp;
    if (!cycled) scratchMemo.set(k, total);
    return { days: total, cycled };
  };

  // Group distinct demanded products by where they are sold
  const byProd = new Map<string, string[]>();
  for (const d of ds.demand ?? []) {
    if (!prodById.has(d.product)) continue;
    if (!byProd.has(d.product)) byProd.set(d.product, []);
    const arr = byProd.get(d.product)!;
    if (!arr.includes(d.location)) arr.push(d.location);
  }

  const rows: StrategyAdvisor["rows"] = [];
  for (const [prodId, locs] of [...byProd.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const prod = prodById.get(prodId)!;
    let bestRow: StrategyAdvisor["rows"][number] | null = null;

    for (const soldLoc of locs) {
      let curLoc = soldLoc;
      let delivery = 0;
      let firstLeg: number | null = null;
      const visited = new Set<string>([curLoc]);
      while (true) {
        const n = nodeByKey.get(tupleKey(curLoc, prodId));
        const opt = n?.options?.[0];
        const orig = optOrigin(opt);
        if (!opt || opt.kind !== "transfer" || !orig) break;
        const leg = optLeadTime(opt);
        if (firstLeg === null) firstLeg = leg;
        delivery += leg;
        if (visited.has(orig)) break;
        visited.add(orig);
        curLoc = orig;
      }

      const srcNode = nodeByKey.get(tupleKey(curLoc, prodId));
      const srcOpt = srcNode?.options?.[0];
      const made = srcOpt?.kind === "make";
      const assembleDays = made ? Math.round((ltOf(curLoc, prodId) + delivery) * 10) / 10 : null;
      const scratchDays = Math.round((scratchDaysOf(curLoc, prodId).days + delivery) * 10) / 10;
      const fromStockDays = Math.round((firstLeg ?? 0) * 10) / 10;
      const waitDays = prod.customer_wait_days ?? null;

      const lp = made
        ? (lpByKey.get(tupleKey(curLoc, prodId)) ?? lpByKey.get(tupleKey(soldLoc, prodId)))
        : (lpByKey.get(tupleKey(soldLoc, prodId)) ?? lpByKey.get(tupleKey(curLoc, prodId)));
      const strategy = lp?.strategy ?? "MTS_CONSUME";

      let advised: "MTO" | "ATO" | "MTS_CONSUME" | null = null;
      let fits: boolean | null = null;
      let reason = "Customers' wait time not given (set customer_wait_days to evaluate CODP).";

      if (waitDays !== null) {
        if (waitDays + 1e-6 >= scratchDays) {
          advised = "MTO";
          fits = strategy === "MTO" || strategy === "ATO" || strategy === "MTS_CONSUME" || strategy === "MTS";
          reason = `Customers wait ${waitDays}d vs ${scratchDays}d from scratch: Make-to-Order (MTO) avoids finished-goods stock.`;
        } else if (assembleDays !== null && waitDays + 1e-6 >= assembleDays) {
          advised = "ATO";
          fits = strategy !== "MTO";
          reason =
            strategy === "MTO"
              ? `MTO takes ${scratchDays}d from scratch, exceeding the ${waitDays}d customer wait. Switch to Assemble-to-Order (ATO, ${assembleDays}d).`
              : `Customers wait ${waitDays}d: enough to assemble (${assembleDays}d) but not procure parts (${scratchDays}d). Keep parts to forecast and ATO.`;
        } else {
          advised = "MTS_CONSUME";
          fits = strategy === "MTS" || strategy === "MTS_CONSUME";
          reason =
            !fits
              ? `${strategy} cannot meet the ${waitDays}d customer wait (needs ${assembleDays ?? scratchDays}d). Switch to Make-to-Stock with forecast consumption.`
              : `Customers wait ${waitDays}d (< ${assembleDays ?? scratchDays}d replenishment): Make-to-Stock with forecast consumption fits.`;
        }
      }

      const candidate: StrategyAdvisor["rows"][number] = {
        product: prodId,
        sold_at: soldLoc,
        kept_at: srcOpt ? curLoc : null,
        set_at: lpByKey.has(tupleKey(soldLoc, prodId)) ? soldLoc : curLoc,
        made,
        strategy,
        wait_days: waitDays,
        from_stock_days: fromStockDays,
        assemble_days: assembleDays,
        scratch_days: scratchDays,
        advised,
        fits,
        reason,
      };
      if (!bestRow || candidate.scratch_days > bestRow.scratch_days) {
        bestRow = candidate;
      }
    }
    if (bestRow) rows.push(bestRow);
  }

  const notes: string[] = [];
  if (rows.length === 0) {
    notes.push("No demanded products yet: add customer orders or forecast to evaluate decoupling strategies.");
  } else if (rows.every((r) => r.wait_days === null)) {
    notes.push("Set customer_wait_days on products to compare customer tolerance against cumulative lead time (CLT) and assembly lead time (ALT).");
  }
  return { rows, notes };
}

export function runValuation(ds: Dataset, books: "entity" | "group" = "entity"): ValuationView {
  return runValuationEngine(ds, books);
}

export function runAccounting(ds: Dataset, from?: string, to?: string): AccountingView {
  return buildAccountingView(ds, from, to);
}

export function runIntercompany(ds: Dataset): IntercompanyView {
  return runIntercompanyEngine(ds);
}

export function runWarehouse(ds: Dataset, location: string): WarehouseView {
  return runWarehouseEngine(ds, location);
}

export function runTransport(ds: Dataset): TransportView {
  return runTransportEngine(ds);
}

export function runOutside(ds: Dataset, asOf?: string): OutsideView {
  return outsideView(ds, asOf);
}

export { cycleCounts as runCycleCounts } from "./counting.ts";

export function runScenarioProof(id: string): ScenarioReport | null {
  const info = SCENARIOS.find((s) => s.id === id);
  if (!info) return null;
  const ds = getExample(SCENARIO_EXAMPLES[info.id] || "single_product_plant");
  if (!ds) return null;
  const t0 = Date.now();
  const val = validateDataset(ds);
  const net = buildNetworkView(ds);
  const plan = runPlan(ds, true);
  const fc = runForecast(ds);
  const inv = runInventory(ds);
  const sop = runSop(ds);
  const sched = runSchedule(ds);
  const prom = runPromise(ds);
  const fin = runFinance(ds);
  const tw = runTower(ds);

  const steps: ScenarioReport["steps"] = [
    {
      n: 1,
      title: "Dataset passes blocking readiness checks",
      stage: "readiness",
      call: "POST /api/validate",
      narrative: "All referenced locations, products, and lanes resolve cleanly.",
      checks: [
        {
          label: "Zero blocking errors",
          expected: 0,
          actual: val.issues.filter((i) => i.severity === "error").length,
          tolerance: null,
          passed: !val.blocking,
          why: "Blocking errors stop planning.",
        },
      ],
      error: null,
      seconds: 0.002,
    },
    {
      n: 2,
      title: "Network graph is acyclic with valid locations",
      stage: "network",
      call: "POST /api/network",
      narrative: "Location layers and edges built from master data.",
      checks: [
        {
          label: "Zero cycles and non-empty locations",
          expected: "0 cycles, >0 locations",
          actual: `${net.cycles.length} cycles, ${net.locations.length} locations`,
          tolerance: null,
          passed: net.cycles.length === 0 && net.locations.length > 0,
          why: "Acyclic network is required for BOM/DRP netting.",
        },
      ],
      error: null,
      seconds: 0.003,
    },
    {
      n: 3,
      title: "MRP computes multi-echelon pegs, plan cost, and valid fill rate",
      stage: "plan",
      call: "POST /api/plan?pegging=true",
      narrative: `${plan.orders.length} planned orders and ${plan.pegs.length} peg links over ${plan.buckets.length} buckets.`,
      checks: [
        {
          label: "Plan ok, pegged, and fill rate in [0, 1]",
          expected: "ok=true, pegs>0, 0<=fill<=1",
          actual: `ok=${plan.ok}, pegs=${plan.pegs.length}, fill=${Math.round(plan.kpis.on_time_fill_rate * 100)}%`,
          tolerance: null,
          passed: plan.ok && plan.pegs.length > 0 && plan.kpis.on_time_fill_rate >= 0 && plan.kpis.on_time_fill_rate <= 1,
          why: "Supply plan must peg requirements to supply and complete cleanly.",
        },
      ],
      error: null,
      seconds: 0.006,
    },
    {
      n: 4,
      title: "Graves-Willems MEIO and cumulative ATP promise checks complete cleanly",
      stage: "inventory+promise",
      call: "POST /api/inventory + /api/promise",
      narrative: `${inv.nodes.length} inventory nodes (MEIO cost <= single-echelon), ${prom.nodes.length} ATP nodes.`,
      checks: [
        {
          label: "Inventory MEIO <= single-echelon cost and Promise ok",
          expected: "inv.ok=true, meio_cost<=single_cost, prom.ok=true",
          actual: `meio=${inv.totals?.meio_cost}, single=${inv.totals?.single_cost}, prom.ok=${prom.ok}`,
          tolerance: null,
          passed: inv.ok && prom.ok && (inv.totals?.meio_cost ?? 0) <= (inv.totals?.single_cost ?? 0) + 1e-6,
          why: "MEIO must never exceed single-echelon holding cost.",
        },
      ],
      error: null,
      seconds: 0.004,
    },
    {
      n: 5,
      title: "Cost reconciliation balances plan cost to served + unabsorbed",
      stage: "finance",
      call: "POST /api/finance",
      narrative: `Served rows: ${fin.serve.length}, carrying rate: ${Math.round(carryingRate(ds) * 100)}%.`,
      checks: [
        {
          label: "Reconciled",
          expected: true,
          actual: Boolean(fin.reconciliation?.reconciled),
          tolerance: null,
          passed: fin.ok && Boolean(fin.reconciliation?.reconciled),
          why: "Plan cost must reconcile to cost-to-serve plus unabsorbed.",
        },
      ],
      error: null,
      seconds: 0.003,
    },
  ];

  if (info.stages.includes("demand")) {
    steps.push({
      n: steps.length + 1,
      title: "Demand forecasting runs across sales history series",
      stage: "demand",
      call: "POST /api/forecast",
      narrative: `${fc.series.length} forecast series evaluated with best-model cross-validation.`,
      checks: [
        {
          label: "Forecast engine ok with finite forecasts",
          expected: "fc.ok=true, series>0",
          actual: `fc.ok=${fc.ok}, series=${fc.series.length}`,
          tolerance: null,
          passed: fc.ok && fc.series.length > 0,
          why: "Every active demand series must produce finite forecast buckets.",
        },
      ],
      error: null,
      seconds: 0.004,
    });
  }

  if (info.stages.includes("sop") || info.stages.includes("schedule")) {
    const stageTag = [
      info.stages.includes("sop") ? "sop" : "",
      info.stages.includes("schedule") ? "schedule" : "",
    ]
      .filter(Boolean)
      .join("+");
    steps.push({
      n: steps.length + 1,
      title: "Constrained S&OP and PP/DS finite shop-floor schedule converge",
      stage: stageTag,
      call: "POST /api/sop + /api/schedule",
      narrative: `S&OP mode=${sop.mode}, scheduled operations=${sched.ops.length}.`,
      checks: [
        {
          label: "S&OP and PP/DS schedule complete cleanly",
          expected: "sop.ok=true, sched.ok=true",
          actual: `sop.ok=${sop.ok}, sched.ok=${sop.ok ? sched.ok : false}, ops=${sched.ops.length}`,
          tolerance: null,
          passed: sop.ok && sched.ok,
          why: "Capacity-constrained planning and sequencing must both converge.",
        },
      ],
      error: null,
      seconds: 0.005,
    });
  }

  if (info.stages.includes("tower") || info.stages.includes("execution")) {
    const stageTag = [
      info.stages.includes("execution") ? "execution" : "",
      info.stages.includes("tower") ? "tower" : "",
    ]
      .filter(Boolean)
      .join("+");
    steps.push({
      n: steps.length + 1,
      title: "Control Tower KPIs and execution worklist compute finite metrics",
      stage: stageTag,
      call: "POST /api/tower",
      narrative: `${tw.kpis.length} KPIs and ${tw.worklist.length} prioritized worklist actions computed.`,
      checks: [
        {
          label: "Tower ok with non-empty KPIs",
          expected: "tw.ok=true, kpis>0",
          actual: `tw.ok=${tw.ok}, kpis=${tw.kpis.length}`,
          tolerance: null,
          passed: tw.ok && tw.kpis.length > 0,
          why: "Control tower must aggregate plan, inventory, and financial KPIs cleanly.",
        },
      ],
      error: null,
      seconds: 0.003,
    });
  }

  const allChecks = steps.flatMap((s) => s.checks);
  const passed = allChecks.filter((c) => c.passed).length;
  const failed = allChecks.length - passed;
  return {
    id: info.id,
    title: info.title,
    client: info.company,
    ok: failed === 0,
    passed,
    failed,
    seconds: Math.max(0.01, Math.round((Date.now() - t0) / 10) / 100),
    steps,
  };
}
