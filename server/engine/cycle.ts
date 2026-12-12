import { addDays, applyForecastConsumption, runPlan, validateDataset } from "./core.ts";
import { runSop } from "./planning.ts";
import { runFinance } from "./analytics.ts";
import type { CycleFigures, Dataset } from "../types.ts";

const MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const SUPPLY_STEPS = new Set(["supply", "pre", "exec"]);

function daysInMonth(year: number, monthIndex0: number): number {
  return new Date(Date.UTC(year, monthIndex0 + 1, 0)).getUTCDate();
}

function monthLabel(ym: string): string {
  const [y, m] = ym.split("-").map(Number);
  return `${MONTH_SHORT[(m || 1) - 1] ?? "Jan"} ${y}`;
}

function listHorizonMonths(startIso: string, horizonDays: number): { month: string; label: string; share: number; days: number }[] {
  const totalDays = Math.max(1, Math.round(horizonDays || 90));
  const counts = new Map<string, number>();
  for (let i = 0; i < totalDays; i++) {
    const d = addDays(startIso, i);
    const ym = d.slice(0, 7);
    counts.set(ym, (counts.get(ym) ?? 0) + 1);
  }
  const out: { month: string; label: string; share: number; days: number }[] = [];
  for (const [ym, dCount] of counts.entries()) {
    const [y, m] = ym.split("-").map(Number);
    const dim = daysInMonth(y, (m || 1) - 1);
    const share = Math.min(1, Number((dCount / dim).toFixed(4)));
    out.push({ month: ym, label: monthLabel(ym), share, days: dCount });
  }
  return out;
}

function sellingPriceOf(ds: Dataset, productId: string, customerId?: string | null): number | null {
  if (customerId) {
    const cp = (ds.customer_prices ?? []).find((x) => x.customer === customerId && x.product === productId);
    if (cp && typeof cp.price === "number" && cp.price > 0) return cp.price;
  }
  const p = (ds.products ?? []).find((x) => x.id === productId);
  if (p && typeof p.price === "number" && p.price > 0) return p.price;
  return null;
}

/**
 * Computes schema-accurate Monthly S&OP Cycle figures (`CycleFigures`) for any of the 5 review gates:
 * `data` | `demand` | `supply` | `pre` | `exec`.
 */
export function computeCycleFigures(ds: Dataset, stepRaw: string): CycleFigures {
  const step = ["data", "demand", "supply", "pre", "exec"].includes(stepRaw) ? stepRaw : "data";
  const currency = ds.settings?.currency ?? "USD";
  const planningStart = ds.settings?.planning_start ?? new Date().toISOString().slice(0, 10);
  const horizonDays = ds.settings?.horizon_days ?? 90;
  const horizonEnd = addDays(planningStart, horizonDays - 1);

  const val = validateDataset(ds);
  const blocking = val.issues.filter((i) => i.severity === "error").length;
  const warnings = val.issues.filter((i) => i.severity === "warning").length;

  const historyDates = (ds.history ?? []).map((h) => h.date).filter(Boolean).sort();
  const historyTo = historyDates.length ? historyDates[historyDates.length - 1] : null;

  const prodById = new Map((ds.products ?? []).map((p) => [p.id, p]));
  const monthsMeta = listHorizonMonths(planningStart, horizonDays);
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

  // Independent demand inside horizon (applying SAP forecast consumption per node so SOs never double-count PIRs)
  const unpricedSet = new Set<string>();
  const lpByKey = new Map((ds.location_products ?? []).map((lp) => [`${lp.location}|${lp.product}`, lp]));
  const rawByNode = new Map<string, NonNullable<Dataset["demand"]>>();
  for (const d of ds.demand ?? []) {
    const dt = d.date ?? "";
    if (dt < planningStart || dt > horizonEnd || (d.qty ?? 0) <= 0) continue;
    const nk = `${d.location}|${d.product}`;
    if (!rawByNode.has(nk)) rawByNode.set(nk, []);
    rawByNode.get(nk)!.push(d);
  }
  const priceByRecId = new Map<string, number>();
  for (const d of ds.demand ?? []) {
    if (d.id && typeof d.price === "number" && d.price > 0) priceByRecId.set(d.id, d.price);
  }

  let totalDemandQty = 0;
  for (const [nk, list] of rawByNode) {
    const lp = lpByKey.get(nk);
    const hasSo = list.some((x) => x.kind === "sales_order");
    const hasFc = list.some((x) => x.kind === "forecast");
    const strat = lp?.strategy ?? (hasSo && hasFc ? "MTS_CONSUME" : "MTS");
    const backDays = lp?.consumption_backward_days ?? 14;
    const fwdDays = lp?.consumption_forward_days ?? 14;
    const eff = applyForecastConsumption(list, strat, backDays, fwdDays);
    for (const d of eff) {
      const ym = d.date.slice(0, 7);
      const idx = monthIdx.get(ym);
      if (idx === undefined) continue;
      const q = Number(d.qty ?? 0);
      totalDemandQty += q;
      const orderPrice = priceByRecId.get(d.id);
      const price = orderPrice !== undefined ? orderPrice : sellingPriceOf(ds, d.product, d.location);
      const rev = price !== null ? q * price : 0;
      if (price === null) {
        unpricedSet.add(prodById.get(d.product)?.name || d.product);
      }
      monthRows[idx].demand_qty += q;
      monthRows[idx].demand_revenue += rev;
      const fam = ensureFamily(prodById.get(d.product)?.family || "");
      fam.demand_qty += q;
      fam.demand_revenue += rev;
    }
  }

  let fillRate: number | null = null;
  const limits: string[] = [];
  const notes: string[] = [];

  if (SUPPLY_STEPS.has(step)) {
    const sop = runSop(ds);
    const plan = runPlan(ds);
    const fin = runFinance(ds);

    const sopFill = sop.kpis?.fill_rate ?? plan.kpis.on_time_fill_rate;
    fillRate = Number.isFinite(sopFill) ? sopFill : plan.kpis.on_time_fill_rate;

    // Binding capacity / supply constraints
    for (const b of (sop.binding ?? []).slice(0, 4)) {
      const label = b.label || b.id || b.kind;
      if (label && !limits.includes(label)) limits.push(label);
    }
    if (limits.length === 0 && plan.kpis.max_utilization >= 0.95) {
      const peakOf = (r: (typeof plan.resources)[number]) =>
        r.buckets.reduce((mx, bk) => Math.max(mx, bk.utilization), 0);
      const hottest = [...plan.resources].sort((a, b) => peakOf(b) - peakOf(a))[0];
      if (hottest) limits.push(`${hottest.resource} (${Math.round(peakOf(hottest) * 100)}% peak)`);
    }

    // Monthly supply, revenue, cost, margin & ending stock
    const totalCost = plan.kpis.total_cost;
    const avgInvVal = plan.kpis.inventory_value_avg;
    const totalDemandRev = monthRows.reduce((s, r) => s + r.demand_revenue, 0);

    // Map monthly fill ratio from S&OP buckets aligned with sop.buckets[].start
    const sopByMonth = new Map<string, { demand: number; supplied: number }>();
    const sopBuckets = sop.buckets ?? [];
    for (const dl of sop.demand ?? []) {
      const len = Math.min(sopBuckets.length, dl.demand?.length ?? 0);
      for (let bi = 0; bi < len; bi++) {
        const ym = String(sopBuckets[bi]?.start ?? "").slice(0, 7);
        if (!ym) continue;
        const cur = sopByMonth.get(ym) ?? { demand: 0, supplied: 0 };
        cur.demand += Number(dl.demand[bi] ?? 0);
        cur.supplied += Number(dl.sales?.[bi] ?? 0);
        sopByMonth.set(ym, cur);
      }
    }

    const totalFinRev = fin.serve.reduce((s, r) => s + r.revenue, 0);
    const totalDays = monthsMeta.reduce((s, m) => s + m.days, 0) || 1;

    monthRows.forEach((m, i) => {
      const sb = sopByMonth.get(m.month);
      const ratio = sb && sb.demand > 0 ? Math.min(1, sb.supplied / sb.demand) : fillRate!;
      const sq = m.demand_qty * ratio;
      const sr = totalDemandRev > 0
        ? m.demand_revenue * ratio
        : totalFinRev * (monthsMeta[i].days / totalDays);
      const weight = totalDemandQty > 0 ? m.demand_qty / totalDemandQty : monthsMeta[i].days / totalDays;
      const sc = totalCost * weight;
      m.supply_qty = Math.round(sq * 100) / 100;
      m.supply_revenue = Math.round(sr * 100) / 100;
      m.supply_cost = Math.round(sc * 100) / 100;
      m.supply_margin = Math.round((sr - sc) * 100) / 100;
      m.stock_value = Math.round(avgInvVal * (0.92 + 0.16 * (1 - i / Math.max(1, monthRows.length))) * 100) / 100;
    });

    for (const fam of familyMap.values()) {
      fam.supply_qty = Math.round(fam.demand_qty * fillRate * 100) / 100;
      fam.supply_revenue = Math.round(fam.demand_revenue * fillRate * 100) / 100;
    }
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
