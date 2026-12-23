import { buildBuckets, computePlanBundle, requirementPrice, validateDataset } from "./core.ts";
import { runSop } from "./sop.ts";
import type { CycleFigures, Dataset } from "../types.ts";

const MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const SUPPLY_STEPS = new Set(["supply", "pre", "exec"]);

function daysInMonth(year: number, monthIndex0: number): number {
  return new Date(Date.UTC(year, monthIndex0 + 1, 0)).getUTCDate();
}

const cents = (v: number) => Math.round(v * 100) / 100 || 0;
const percent = (v: number) => `${(v * 100).toFixed(1)}%`;

function monthLabel(ym: string): string {
  const [y, m] = ym.split("-").map(Number);
  return `${MONTH_SHORT[(m || 1) - 1] ?? "Jan"} ${y}`;
}

/**
 * Computes schema-accurate Monthly S&OP Cycle figures (`CycleFigures`) for any of the 5 review gates:
 * `data` | `demand` | `supply` | `pre` | `exec`.
 */
export function computeCycleFigures(ds: Dataset, stepRaw: string): CycleFigures {
  const step = ["data", "demand", "supply", "pre", "exec"].includes(stepRaw) ? stepRaw : "data";
  const currency = ds.settings?.currency ?? "USD";
  const planningStart = ds.settings?.planning_start ?? new Date().toISOString().slice(0, 10);
  const horizonDays = ds.settings?.horizon_days ?? 182;

  const val = validateDataset(ds);
  const blocking = val.issues.filter((i) => i.severity === "error").length;
  const warnings = val.issues.filter((i) => i.severity === "warning").length;

  const historyDates = (ds.history ?? []).map((h) => h.date).filter(Boolean).sort();
  const historyTo = historyDates.length ? historyDates[historyDates.length - 1] : null;

  const prodById = new Map((ds.products ?? []).map((p) => [p.id, p]));
  const monthsMeta = buildBuckets(planningStart, horizonDays, "calendar").map((b) => {
    const [y, m] = b.label.split("-").map(Number), days = Number(b.end.slice(8)) - Number(b.start.slice(8)) + 1;
    return { month: b.label, label: monthLabel(b.label), share: Number((days / daysInMonth(y, m - 1)).toFixed(4)) };
  });
  const monthIdx = new Map(monthsMeta.map((m, i) => [m.month, i]));

  const monthRows = monthsMeta.map((m) => ({
    month: m.month,
    label: m.label,
    share: m.share,
    budget_qty: 0,
    budget_revenue: 0,
    demand_qty: 0,
    demand_revenue: 0,
    supply_qty: null as number | null,
    supply_revenue: null as number | null,
    supply_cost: null as number | null,
    supply_margin: null as number | null,
    stock_value: null as number | null,
  }));

  const familyMap = new Map<string, {
    family: string;
    budget_qty: number;
    budget_revenue: number;
    demand_qty: number;
    demand_revenue: number;
    supply_qty: number | null;
    supply_revenue: number | null;
  }>();
  const ensureFamily = (fam: string) => {
    const key = fam || "";
    let f = familyMap.get(key);
    if (!f) {
      f = { family: key, budget_qty: 0, budget_revenue: 0, demand_qty: 0, demand_revenue: 0, supply_qty: null, supply_revenue: null };
      familyMap.set(key, f);
    }
    return f;
  };

  // Budgets (pro-rated by month share inside the planning horizon)
  const budgets = ds.budgets ?? [];
  for (const b of budgets) {
    const ym = String(b.month ?? "").slice(0, 7);
    const idx = monthIdx.get(ym);
    if (idx === undefined) continue;
    const share = monthRows[idx].share;
    const bq = (Number(b.qty ?? 0) || 0) * share;
    const br = (Number(b.revenue ?? 0) || 0) * share;
    monthRows[idx].budget_qty += bq;
    monthRows[idx].budget_revenue += br;
    const fam = ensureFamily(String(b.family ?? ""));
    fam.budget_qty += bq;
    fam.budget_revenue += br;
  }

  // The demand the supply plan works to: forecast after the orders that use it up, and orders still owed from before
  // today, which count in the first month. Every price is the order's own, or the customer's.
  const bundle = blocking ? null : computePlanBundle(ds);
  const unpricedSet = new Set<string>();
  const priceOf = requirementPrice(ds);
  const T = monthRows.length;
  const demanded = new Map<string, { location: string; product: string; qty: number[]; revenue: number[] }>();
  for (const r of bundle?.requirements ?? []) {
    if ((r.kind !== "sales_order" && r.kind !== "forecast") || r.qty <= 0) continue;
    const idx = r.date <= planningStart ? 0 : monthIdx.get(r.date.slice(0, 7));
    if (idx === undefined) continue;
    const price = priceOf(r);
    if (price === null) unpricedSet.add(prodById.get(r.product)?.name || r.product);
    const key = `${r.location}\u0001${r.product}`;
    let node = demanded.get(key);
    if (!node) demanded.set(key, (node = { location: r.location, product: r.product, qty: new Array(T).fill(0), revenue: new Array(T).fill(0) }));
    const revenue = r.qty * (price ?? 0);
    node.qty[idx] += r.qty;
    node.revenue[idx] += revenue;
    monthRows[idx].demand_qty += r.qty;
    monthRows[idx].demand_revenue += revenue;
    const fam = ensureFamily(prodById.get(r.product)?.family || "");
    fam.demand_qty += r.qty;
    fam.demand_revenue += revenue;
  }

  let fillRate: number | null = null;
  const limits: string[] = [];
  const notes: string[] = [];

  const sop = SUPPLY_STEPS.has(step) && bundle ? runSop(ds, true) : null;
  if (sop?.ok && sop.kpis) {
    fillRate = sop.kpis.fill_rate;
    for (const b of (sop.binding ?? []).slice(0, 4)) {
      const label = b.label || b.id || b.kind;
      if (label && !limits.includes(label)) limits.push(label);
    }
    // what leaves for the customer each month, at the price of the demand it covers
    const supplied = monthRows.map(() => ({ qty: 0, revenue: 0 }));
    for (const line of sop.demand) {
      const node = demanded.get(`${line.location}\u0001${line.product}`);
      const all = node ? node.qty.reduce((a, b) => a + b, 0) : 0;
      const usual = all > 0 ? node!.revenue.reduce((a, b) => a + b, 0) / all : line.price ?? 0;
      const fam = ensureFamily(prodById.get(line.product)?.family || "");
      line.sales.forEach((q, t) => {
        const revenue = q * (node && node.qty[t] > 0 ? node.revenue[t] / node.qty[t] : usual);
        supplied[t].qty += q;
        supplied[t].revenue += revenue;
        fam.supply_qty = (fam.supply_qty ?? 0) + q;
        fam.supply_revenue = (fam.supply_revenue ?? 0) + revenue;
      });
    }
    monthRows.forEach((m, t) => {
      m.supply_qty = cents(supplied[t].qty);
      m.supply_revenue = cents(supplied[t].revenue);
      m.supply_cost = cents(sop.money[t].cost);
      m.supply_margin = cents(supplied[t].revenue - sop.money[t].cost);
      m.stock_value = cents(sop.money[t].stock_value);
    });
    for (const fam of familyMap.values()) {
      fam.supply_qty = cents(fam.supply_qty ?? 0);
      fam.supply_revenue = cents(fam.supply_revenue ?? 0);
    }
    if (sop.kpis.on_time_rate < fillRate - 1e-4) notes.push(`${percent(sop.kpis.on_time_rate)} of demand leaves in the month it was asked for; the rest follows later.`);
    const factor = ds.sop?.demand_factor ?? 1;
    if (Math.abs(factor - 1) > 1e-9) notes.push(`The capacity plan is set to ${percent(factor)} of the demand, so supply is worked out for that.`);
    // a month can have room while one of its weeks has none
    const peak = (r: NonNullable<typeof bundle>["plan"]["resources"][number]) => r.buckets.reduce((a, b) => Math.max(a, b.utilization), 0);
    const over = bundle!.plan.resources.filter((r) => peak(r) > 1.0001).sort((a, b) => peak(b) - peak(a))[0];
    if (over) notes.push(`${(ds.resources ?? []).find((r) => r.id === over.resource)?.name || over.resource} is asked for ${Math.round(peak(over) * 100)}% of its hours in its busiest ${ds.settings?.bucket === "day" ? "day" : ds.settings?.bucket === "month" ? "period" : "week"} of the supply plan. Counted by month that is not a limit; Load levelling shows what to move.`);
  }

  if (budgets.length === 0) {
    notes.push("No budget lines entered yet; add monthly budgets under Master data → Budgets to measure plan variance against budget.");
  }

  return {
    step,
    currency,
    planning_start: planningStart,
    months: monthRows.map((m) => ({
      ...m,
      budget_qty: Math.round(m.budget_qty * 100) / 100,
      budget_revenue: Math.round(m.budget_revenue * 100) / 100,
      demand_qty: Math.round(m.demand_qty * 100) / 100,
      demand_revenue: Math.round(m.demand_revenue * 100) / 100,
    })),
    families: [...familyMap.values()].sort((a, b) => b.demand_revenue - a.demand_revenue || a.family.localeCompare(b.family)),
    blocking,
    warnings,
    history_to: historyTo,
    fill_rate: fillRate,
    limits,
    unpriced: [...unpricedSet].sort(),
    budgets: budgets.length,
    notes,
  };
}
