import crypto from "node:crypto";
import { memoizeEngine } from "./cache.ts";
import { validateDataset } from "./validate.ts";
import { canonicalPlanInput, HOLDING_SPREAD } from "./plan/input.ts";
import { levelPreview } from "./plan/level.ts";
import { planData, type Coverage } from "./plan/mrp.ts";
import { trace } from "./plan/trace.ts";
import type {
  BucketOut,
  Dataset,
  LevelPreview,
  NetEdge,
  NetLocation,
  NetNode,
  NetOption,
  NetworkView,
  Peg,
  PlanResult,
  PlanTrace,
  Requirement,
} from "../types.ts";

const EPS = 1e-9;

export { validateDataset };

export function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return iso;
  d.setUTCDate(d.getUTCDate() + Math.round(days));
  return d.toISOString().slice(0, 10);
}

export function diffDays(a: string, b: string): number {
  const da = new Date(`${a}T00:00:00Z`).getTime();
  const db = new Date(`${b}T00:00:00Z`).getTime();
  if (Number.isNaN(da) || Number.isNaN(db)) return 0;
  return Math.round((db - da) / 86_400_000);
}

export function weekdayMon0(iso: string): number {
  const d = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return 0;
  return (d.getUTCDay() + 6) % 7; // Mon=0 .. Sun=6
}

export function isWorkday(ds: Dataset, calId: string | null | undefined, iso: string): boolean {
  const cid = calId || ds.settings?.default_calendar;
  const cal = (ds.calendars ?? []).find((c) => c.id === cid);
  if (!cal) {
    const wd = weekdayMon0(iso);
    return wd < 5;
  }
  if ((cal.holidays ?? []).includes(iso)) return false;
  const wds = cal.workdays && cal.workdays.length > 0 ? cal.workdays : [0, 1, 2, 3, 4];
  return wds.includes(weekdayMon0(iso));
}

export function addWorkdays(ds: Dataset, calId: string | null | undefined, iso: string, workdays: number): string {
  const steps = Math.max(0, Math.round(workdays));
  let cur = iso;
  let done = 0;
  let guard = 0;
  while (done < steps && guard < steps * 7 + 365) {
    cur = addDays(cur, 1);
    guard += 1;
    if (isWorkday(ds, calId, cur)) done += 1;
  }
  return cur;
}

export function subWorkdays(ds: Dataset, calId: string | null | undefined, iso: string, workdays: number): string {
  const steps = Math.max(0, Math.round(workdays));
  let cur = iso;
  let done = 0;
  let guard = 0;
  while (done < steps && guard < steps * 7 + 365) {
    cur = addDays(cur, -1);
    guard += 1;
    if (isWorkday(ds, calId, cur)) done += 1;
  }
  return cur;
}

export function fxRateOf(ds: Dataset, currency: string | null | undefined): number {
  const base = (ds.settings?.currency ?? "INR").toUpperCase();
  const c = (currency || base).toUpperCase();
  if (c === base) return 1;
  const rates = ds.settings?.fx_rates ?? {};
  const direct = rates[c] ?? rates[c.toLowerCase()];
  if (direct && direct > 0) return direct;
  return 1;
}

export function toCompanyCurrency(ds: Dataset, amount: number, currency: string | null | undefined): number {
  return amount * fxRateOf(ds, currency);
}

/** What one unit sells for: the order's own price, else the customer's, else the product's, less the customer's
 *  discounts (null = no price). */
export function sellingPriceOf(ds: Dataset, location: string, product: string, orderPrice: number | null = null): number | null {
  if (orderPrice !== null) return orderPrice;
  const all = (ds.customers ?? []).find((c) => c.customer === location)?.discount ?? 0;
  const own = (ds.customer_prices ?? []).find((c) => c.customer === location && c.product === product);
  const list = own?.price || (ds.products ?? []).find((p) => p.id === product)?.price;
  if (!list) return null;
  return Math.round(list * (1 - (own?.price ? own.discount ?? 0 : 0)) * (1 - all) * 1e6) / 1e6;
}

export function buildBuckets(start: string, horizonDays: number, size: "day" | "week" | "month" = "week"): BucketOut[] {
  const step = size === "day" ? 1 : size === "month" ? 30 : 7;
  const count = Math.max(1, Math.ceil(Math.max(1, horizonDays) / step));
  const out: BucketOut[] = [];
  for (let i = 0; i < count; i++) {
    const s = addDays(start, i * step);
    const e = addDays(start, Math.min(horizonDays, (i + 1) * step) - 1);
    const label = size === "day" ? s : size === "month" ? s.slice(0, 7) : `W${i + 1} (${s.slice(5)})`;
    out.push({ index: i, start: s, end: e, label });
  }
  return out;
}

export function bucketIndexFor(date: string, start: string, buckets: BucketOut[]): number {
  const diff = diffDays(start, date);
  if (diff <= 0) return 0;
  for (let i = 0; i < buckets.length; i++) {
    if (date >= buckets[i].start && date <= buckets[i].end) return i;
  }
  return buckets.length - 1;
}

export function carryingRate(ds: Dataset): number {
  return (ds.settings?.wacc ?? 0.12) + (ds.settings?.holding_spread ?? HOLDING_SPREAD);
}

export function resourceHoursPerDay(r: NonNullable<Dataset["resources"]>[number]): number {
  if (r.shifts && r.shifts.length > 0) {
    let total = 0;
    for (const s of r.shifts) {
      const [sh, sm] = s.start.split(":").map(Number);
      const [eh, em] = s.end.split(":").map(Number);
      let mins = (eh * 60 + em) - (sh * 60 + sm);
      if (mins <= 0) mins += 24 * 60;
      total += Math.max(0, (mins - (s.break_minutes ?? 0)) / 60);
    }
    return total * (r.units ?? 1) * (r.efficiency ?? 1);
  }
  return (r.shifts_per_day ?? 1) * (r.hours_per_shift ?? 8) * (r.units ?? 1) * (r.efficiency ?? 1);
}

export function unitValueOf(ds: Dataset, locId: string, prodId: string): { value: number; basis: string } {
  const lp = (ds.location_products ?? []).find((x) => x.location === locId && x.product === prodId);
  if (lp?.unit_cost && lp.unit_cost > 0) return { value: lp.unit_cost, basis: "location_cost" };
  const prod = (ds.products ?? []).find((p) => p.id === prodId);
  const pur = (ds.purchasing_sources ?? []).find((s) => s.product === prodId && (!s.location || s.location === locId) && !s.blocked)
    ?? (ds.purchasing_sources ?? []).find((s) => s.product === prodId && (!s.location || s.location === locId));
  if (pur?.price && pur.price > 0) {
    return {
      value: Math.round(toCompanyCurrency(ds, pur.price * (1 + (pur.duty_rate ?? 0)), pur.currency) * 100) / 100,
      basis: "purchase_price",
    };
  }
  const ps = (ds.production_sources ?? []).find((s) => s.product === prodId && s.location === locId)
    ?? (ds.production_sources ?? []).find((s) => s.product === prodId);
  if (ps) {
    let bomCost = 0;
    const outQty = Math.max(1e-9, ps.output_qty ?? 1);
    for (const line of ps.components ?? []) {
      const compPur = (ds.purchasing_sources ?? []).find((x) => x.product === line.product && !x.blocked)
        ?? (ds.purchasing_sources ?? []).find((x) => x.product === line.product);
      const compProd = (ds.products ?? []).find((p) => p.id === line.product);
      const compUnit = compPur?.price
        ? toCompanyCurrency(ds, compPur.price * (1 + (compPur.duty_rate ?? 0)), compPur.currency)
        : compProd?.price
          ? compProd.price * 0.5
          : 10;
      bomCost += (compUnit * (line.qty ?? 1)) / Math.max(0.01, 1 - (line.scrap ?? 0)) / outQty;
    }
    const resById = new Map((ds.resources ?? []).map((r) => [r.id, r]));
    const runCost =
      (ps.operations ?? []).reduce((sum, r) => {
        const resObj = r.resource ? resById.get(r.resource) : undefined;
        return sum + (r.run_hours_per_unit ?? 0) * (resObj?.cost_per_hour ?? 350);
      }, 0) + (ps.conversion_cost_per_unit ?? 0);
    if (bomCost + runCost > 0) return { value: Math.round((bomCost + runCost) * 100) / 100, basis: "bom_rollup" };
  }
  if (prod?.price && prod.price > 0) return { value: Math.round(prod.price * 0.6 * 100) / 100, basis: "price_margin" };
  return { value: 10, basis: "default" };
}

export function buildNetworkView(ds: Dataset): NetworkView {
  const layerMap: Record<string, number> = {
    supplier: 0,
    plant: 1,
    dc: 2,
    warehouse: 2,
    store: 3,
    customer: 4,
  };

  const locById = new Map((ds.locations ?? []).map((l) => [l.id, l]));
  const prodsByLoc = new Map<string, Set<string>>();
  const addLocProd = (loc: string, prod: string) => {
    if (!prodsByLoc.has(loc)) prodsByLoc.set(loc, new Set());
    prodsByLoc.get(loc)!.add(prod);
  };

  for (const lp of ds.location_products ?? []) addLocProd(lp.location, lp.product);
  for (const ps of ds.production_sources ?? []) {
    addLocProd(ps.location, ps.product);
    for (const b of ps.components ?? []) addLocProd(ps.location, b.product);
  }
  for (const pu of ds.purchasing_sources ?? []) {
    addLocProd(pu.location, pu.product);
    addLocProd(pu.supplier, pu.product);
  }
  for (const d of ds.demand ?? []) addLocProd(d.location, d.product);

  const locations: NetLocation[] = (ds.locations ?? []).map((l) => ({
    id: l.id,
    name: l.name || l.id,
    type: l.type,
    region: l.region ?? "",
    lat: l.lat ?? null,
    lon: l.lon ?? null,
    layer: layerMap[l.type] ?? 2,
    products: [...(prodsByLoc.get(l.id) ?? [])].sort(),
    resources: (ds.resources ?? []).filter((r) => r.location === l.id).map((r) => r.id),
    production_sources: (ds.production_sources ?? []).filter((p) => p.location === l.id).map((p) => p.id),
  }));

  const edges: NetEdge[] = [];
  const laneGroups = new Map<string, { origin: string; destination: string; ids: string[]; products: Set<string>; allProducts: boolean; modes: Set<string>; transit: number | null }>();

  for (const ln of ds.lanes ?? []) {
    const k = `${ln.origin}->${ln.destination}`;
    let g = laneGroups.get(k);
    if (!g) {
      g = { origin: ln.origin, destination: ln.destination, ids: [], products: new Set(), allProducts: false, modes: new Set(), transit: null };
      laneGroups.set(k, g);
    }
    g.ids.push(ln.id);
    if (!ln.products || ln.products.length === 0) g.allProducts = true;
    else ln.products.forEach((p) => g!.products.add(p));
    for (const m of ln.modes ?? []) {
      g.modes.add(m.mode);
      if (g.transit === null || m.transit_days < g.transit) g.transit = m.transit_days;
    }
  }

  for (const g of laneGroups.values()) {
    edges.push({
      origin: g.origin,
      destination: g.destination,
      kind: "lane",
      ids: g.ids,
      products: g.allProducts ? null : [...g.products].sort(),
      modes: [...g.modes].sort(),
      transit_days: g.transit,
    });
  }

  const supGroups = new Map<string, { origin: string; destination: string; ids: string[]; products: Set<string>; transit: number | null }>();
  for (const pu of ds.purchasing_sources ?? []) {
    const k = `${pu.supplier}->${pu.location}`;
    let g = supGroups.get(k);
    if (!g) {
      g = { origin: pu.supplier, destination: pu.location, ids: [], products: new Set(), transit: null };
      supGroups.set(k, g);
    }
    g.ids.push(pu.id);
    g.products.add(pu.product);
    if (g.transit === null || pu.lead_time_days < g.transit) g.transit = pu.lead_time_days;
  }
  for (const g of supGroups.values()) {
    edges.push({
      origin: g.origin,
      destination: g.destination,
      kind: "purchase",
      ids: g.ids,
      products: [...g.products].sort(),
      modes: [],
      transit_days: g.transit,
    });
  }

  const nodeKeys = new Set<string>();
  for (const [loc, set] of prodsByLoc) {
    for (const prod of set) nodeKeys.add(`${loc}|${prod}`);
  }

  const nodes: NetNode[] = [];
  for (const nk of [...nodeKeys].sort()) {
    const [loc, prod] = nk.split("|");
    const options: NetOption[] = [];
    for (const ps of (ds.production_sources ?? []).filter((p) => p.location === loc && p.product === prod)) {
      options.push({
        kind: "make",
        source_id: ps.id,
        upstream: (ps.components ?? []).map((b) => [loc, b.product] as [string, string]),
      });
    }
    for (const pu of (ds.purchasing_sources ?? []).filter((p) => p.location === loc && p.product === prod && !p.blocked)) {
      options.push({
        kind: "buy",
        source_id: pu.id,
        upstream: [],
      });
    }
    for (const ln of (ds.lanes ?? []).filter(
      (l) =>
        l.destination === loc &&
        locById.get(l.origin)?.type !== "supplier" &&
        (!l.products || l.products.length === 0 || l.products.includes(prod)),
    )) {
      options.push({
        kind: "transfer",
        source_id: ln.id,
        upstream: [[ln.origin, prod]],
      });
    }
    const locObj = locById.get(loc);
    const prodObj = (ds.products ?? []).find((p) => p.id === prod);
    const baseLlc = prodObj?.type === "RM" ? 2 : prodObj?.type === "SFG" ? 1 : 0;
    const locOffset = locObj?.type === "plant" ? 1 : 0;
    nodes.push({
      location: loc,
      product: prod,
      llc: baseLlc + locOffset,
      options,
    });
  }

  return { locations, edges, nodes, cycles: [] };
}

/**
 * SAP Forecast Consumption (Strategies 10/20/40/50):
 * - MTS: forecast only (sales orders ignored for planning)
 * - MTO: sales orders only (forecast ignored)
 * - MTS_CONSUME / ATO: sales orders consume forecast backward first (within backward_consumption_days),
 *   then forward (within forward_consumption_days), so total demand is never double-counted.
 */
export function applyForecastConsumption(
  records: NonNullable<Dataset["demand"]>,
  strategy: string,
  backDays: number,
  fwdDays: number,
  mode: string | number = "backward_first",
): {
  id: string;
  kind: "forecast" | "sales_order";
  location: string;
  product: string;
  date: string;
  qty: number;
  priority: number;
  consumed_forecast: number;
}[] {
  const usedIds = new Set<string>();
  const uniqId = (base: string) => {
    let cand = base;
    let n = 2;
    while (usedIds.has(cand)) cand = `${base}#${n++}`;
    usedIds.add(cand);
    return cand;
  };
  const fcs = records
    .filter((r) => r.kind === "forecast" && (r.qty ?? 0) > EPS)
    .map((r, i) => ({
      id: uniqId(r.id || `FC:${r.location}:${r.product}:${r.date}:${i + 1}`),
      location: r.location,
      product: r.product,
      date: r.date,
      span: Math.max(1, r.period_days ?? 7),
      qty: r.qty,
      remaining: r.qty,
      consumed: 0,
      priority: r.priority ?? 5,
    }))
    .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));

  const sos = records
    .filter((r) => r.kind === "sales_order" && (r.qty ?? 0) > EPS)
    .map((r, i) => ({
      id: uniqId(r.id || `SO:${r.location}:${r.product}:${r.date}:${i + 1}`),
      location: r.location,
      product: r.product,
      date: r.date,
      qty: r.qty,
      priority: r.priority ?? 1,
    }))
    .sort((a, b) => a.date.localeCompare(b.date) || a.priority - b.priority || a.id.localeCompare(b.id));

  if (strategy === "MTO") {
    return sos.map((s) => ({
      id: s.id,
      kind: "sales_order" as const,
      location: s.location,
      product: s.product,
      date: s.date,
      qty: s.qty,
      priority: s.priority,
      consumed_forecast: 0,
    }));
  }

  if (strategy === "MTS") {
    // Pure MTS (SAP Strategy 10): forecast drives supply; however if there is NO forecast at all for this node,
    // keep sales orders so order-only nodes aren't dropped silently.
    if (fcs.length > 0) {
      return fcs.map((f) => ({
        id: f.id,
        kind: "forecast" as const,
        location: f.location,
        product: f.product,
        date: f.date,
        qty: f.qty,
        priority: f.priority,
        consumed_forecast: 0,
      }));
    }
    return sos.map((s) => ({
      id: s.id,
      kind: "sales_order" as const,
      location: s.location,
      product: s.product,
      date: s.date,
      qty: s.qty,
      priority: s.priority,
      consumed_forecast: 0,
    }));
  }

  // MTS_CONSUME (SAP 40) or ATO (SAP 50): sales orders consume forecasts per SAP VRMOD (1=back, 2=back/fwd, 3=fwd, 4=fwd/back)
  const normMode = String(mode ?? "backward_first").toLowerCase();
  const isBackOnly = normMode === "1" || normMode === "backward_only" || normMode === "backward";
  const isFwdOnly = normMode === "3" || normMode === "forward_only" || normMode === "forward";
  const isFwdFirst = normMode === "4" || normMode === "forward_first" || normMode === "forward_backward";

  for (const so of sos) {
    let need = so.qty;
    const lo = addDays(so.date, -Math.max(0, backDays));
    const hi = addDays(so.date, Math.max(0, fwdDays));

    let orderedCandidates: typeof fcs;
    if (isBackOnly) {
      orderedCandidates = [...fcs]
        .reverse()
        .filter((f) => f.date <= so.date && addDays(f.date, f.span - 1) >= lo);
    } else if (isFwdOnly) {
      orderedCandidates = fcs.filter((f) => f.date >= so.date && f.date <= hi);
    } else if (isFwdFirst) {
      const fwd = fcs.filter((f) => f.date >= so.date && f.date <= hi);
      const bwd = [...fcs]
        .reverse()
        .filter((f) => f.date < so.date && addDays(f.date, f.span - 1) >= lo);
      orderedCandidates = [...fwd, ...bwd];
    } else {
      const backward = [...fcs]
        .reverse()
        .filter((f) => f.date <= so.date && addDays(f.date, f.span - 1) >= lo);
      const forward = fcs.filter((f) => f.date > so.date && f.date <= hi);
      orderedCandidates = [...backward, ...forward];
    }

    for (const f of orderedCandidates) {
      if (need <= EPS) break;
      const take = Math.min(need, f.remaining);
      if (take > EPS) {
        f.remaining -= take;
        f.consumed += take;
        need -= take;
      }
    }
  }

  const out: {
    id: string;
    kind: "forecast" | "sales_order";
    location: string;
    product: string;
    date: string;
    qty: number;
    priority: number;
    consumed_forecast: number;
  }[] = [];

  for (const f of fcs) {
    if (f.remaining > EPS) {
      out.push({
        id: f.id,
        kind: "forecast",
        location: f.location,
        product: f.product,
        date: f.date,
        qty: Math.round(f.remaining * 1000) / 1000,
        priority: f.priority,
        consumed_forecast: Math.round(f.consumed * 1000) / 1000,
      });
    }
  }
  for (const s of sos) {
    out.push({
      id: s.id,
      kind: "sales_order",
      location: s.location,
      product: s.product,
      date: s.date,
      qty: s.qty,
      priority: s.priority,
      consumed_forecast: 0,
    });
  }

  return out.sort((a, b) => a.date.localeCompare(b.date) || (a.kind === "sales_order" ? 0 : 1) - (b.kind === "sales_order" ? 0 : 1));
}

export type ReqCoverage = Coverage;

export interface PlanBundle {
  plan: PlanResult;
  requirements: Requirement[];
  pegs: Peg[];
  reqCoverage: Map<string, ReqCoverage>;
}

function emptyPlan(ds: Dataset): PlanResult {
  return {
    ok: false, currency: ds.settings?.currency ?? "INR", carrying_rate: carryingRate(ds), buckets: [], nodes: [], orders: [],
    requirements: [], receipts: [], pegs: [], resources: [], exceptions: [], issues: [], planned_again: null,
    firming_sha256: null,
    kpis: { purchase_cost: 0, production_cost: 0, setup_cost: 0, ordering_cost: 0, transport_cost: 0, handling_cost: 0,
      holding_cost: 0, total_cost: 0, inventory_value_start: 0, inventory_value_end: 0, inventory_value_avg: 0,
      orders_make: 0, orders_buy: 0, orders_transfer: 0, independent_demand: 0, on_time_qty: 0, on_time_fill_rate: 1,
      max_utilization: 0 },
  };
}

export function computePlanBundle(ds: Dataset): PlanBundle {
  return memoizeEngine("planBundle", ds, "", () => {
    const val = validateDataset(ds);
    if (val.blocking) return { plan: { ...emptyPlan(ds), issues: val.issues }, requirements: [], pegs: [], reqCoverage: new Map() };
    const { plan, coverage } = planData(canonicalPlanInput(ds));
    plan.issues = val.issues;
    // what a planner reviewed when firming: planned orders' numbers, quantities and dates
    plan.firming_sha256 = crypto.createHash("sha256")
      .update(JSON.stringify(plan.orders.map((o) => [o.id, o.qty, o.start_date, o.due_date]))).digest("hex").slice(0, 16);
    const { requirements, pegs } = plan;
    return { plan: { ...plan, requirements: [], pegs: [] }, requirements, pegs, reqCoverage: coverage() };
  }, true);
}

export function runPlan(ds: Dataset, includePegging = false): PlanResult {
  const b = computePlanBundle(ds);
  return structuredClone(includePegging ? { ...b.plan, requirements: b.requirements, pegs: b.pegs } : b.plan);
}

export function runPlanTrace(ds: Dataset, what: { order?: string; location?: string; product?: string }): PlanTrace {
  const b = computePlanBundle(ds);
  return trace(b.requirements, b.pegs, what);
}

export function runLevelPreview(ds: Dataset): LevelPreview {
  return levelPreview(ds, runPlan);
}
