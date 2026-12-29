import crypto from "node:crypto";
import { memoizeEngine } from "./cache.ts";
import { validateDataset } from "./validate.ts";
import { canonicalPlanInput, HOLDING_SPREAD } from "./plan/input.ts";
import { weekLoad } from "./roughcut.ts";
import { type Placed, planData, type Coverage } from "./plan/mrp.ts";
import { trace } from "./plan/trace.ts";
import { tupleKey } from "./reversals.ts";
import { kept } from "./prices.ts";
import type {
  BucketOut,
  Dataset,
  WeekLoad,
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

const calendarOf = (ds: Dataset, calId: string | null | undefined) => (ds.calendars ?? []).find((c) => c.id === (calId || ds.settings?.default_calendar));

/** Is this day of the week (Monday = 0) worked, holidays aside? */
export function isWorkingWeekday(ds: Dataset, calId: string | null | undefined, weekday: number): boolean {
  const days = calendarOf(ds, calId)?.workdays;
  return (days?.length ? days : [0, 1, 2, 3, 4]).includes(weekday);
}

export function isWorkday(ds: Dataset, calId: string | null | undefined, iso: string): boolean {
  if ((calendarOf(ds, calId)?.holidays ?? []).includes(iso)) return false;
  return isWorkingWeekday(ds, calId, weekdayMon0(iso));
}

/** The share of a quantity for the `days` from `from` that belongs to [a, b): by working days, as the plan spreads it. One
 *  with no working day in its period falls whole on its first day. */
export function shareOfPeriod(ds: Dataset, location: string, from: string, days: number, a: string, b: string): number {
  const cal = (ds.locations ?? []).find((l) => l.id === location)?.calendar;
  let all = 0, mine = 0;
  for (let k = 0; k < days; k++) {
    const d = addDays(from, k);
    if (!isWorkday(ds, cal, d)) continue;
    all += 1;
    if (d >= a && d < b) mine += 1;
  }
  return all ? mine / all : from >= a && from < b ? 1 : 0;
}

/** What is left of a forecast whose period has begun, to the last decimal: the record keeps three places of it, and a
 *  thousandth more than is wanted would buy another pack. A quantity somebody has changed since stays theirs. */
export function leftOfForecast(ds: Dataset, d: { location: string; date: string; qty: number; period_days?: number | null; original_date?: string | null; original_period_days?: number | null; original_qty?: number | null }): number {
  if (!d.original_date || d.original_qty == null || d.original_date >= d.date) return d.qty;
  const days = Math.max(1, d.original_period_days ?? 1), left = d.original_qty * shareOfPeriod(ds, d.location, d.original_date, days, d.date, addDays(d.original_date, days));
  return Math.abs(left - d.qty) < 0.002 ? left : d.qty;
}

/** Case-insensitive FX lookup: returns 1 for base currency, positive finite rate if configured, null if missing, and throws RangeError if an explicit rate is non-positive or non-finite. */
export function fxRateLookup(ds: Dataset, currency: string | null | undefined): number | null {
  const base = (ds.settings?.currency ?? "INR").toUpperCase();
  const c = (currency || base).toUpperCase();
  if (c === base) return 1;
  const rates = ds.settings?.fx_rates ?? {};
  const entry = Object.entries(rates).find(([k]) => k.toUpperCase() === c);
  if (!entry) return null;
  const direct = entry[1];
  if (typeof direct !== "number" || !Number.isFinite(direct) || direct <= 0) {
    throw new RangeError(`Invalid exchange rate for ${c}: ${String(direct)}`);
  }
  return direct;
}

/** Strict FX lookup that never falls back to 1 when a foreign currency rate is missing or invalid. */
export function requireFxRate(ds: Dataset, currency: string | null | undefined): number {
  const base = (ds.settings?.currency ?? "INR").toUpperCase();
  const c = (currency || base).toUpperCase();
  const rate = fxRateLookup(ds, c);
  if (rate === null) throw new RangeError(`Missing exchange rate for ${c}`);
  return rate;
}

/**
 * FX rate to company currency. Throws RangeError on explicit non-positive/non-finite entries.
 * TODO(ED-41 Wave 2): purchases.ts:rateKnown() currently calls `fxRateOf(ds, c) !== 1` on missing rates
 * (tests BUY-21, BOOKS-82b); once Wave 2 migrates callers to `fxRateLookup`/`requireFxRate`, delegate directly to `requireFxRate`.
 */
export function fxRateOf(ds: Dataset, currency: string | null | undefined): number {
  return fxRateLookup(ds, currency) ?? 1;
}

export function toCompanyCurrency(ds: Dataset, amount: number, currency: string | null | undefined): number {
  return amount * fxRateOf(ds, currency);
}

/** The rate a document was booked at. One kept before rates were recorded, or in the company's own currency, takes today's. */
export function bookedRate(ds: Dataset, doc: { currency?: string | null; fx_rate?: number | null }): number {
  const own = !doc.currency || doc.currency.toUpperCase() === (ds.settings?.currency ?? "INR").toUpperCase();
  return !own && doc.fx_rate && doc.fx_rate > 0 ? doc.fx_rate : fxRateOf(ds, doc.currency);
}

/** What one unit sells for: the order's own price, else the customer's, else the product's, less the customer's
 *  discounts (null = no price). A 0 on the order is free; a 0 on the product or the customer is no price (prices.ts). */
export function sellingPriceOf(ds: Dataset, location: string, product: string, orderPrice: number | null = null): number | null {
  if (orderPrice != null) return orderPrice;
  const all = (ds.customers ?? []).find((c) => c.customer === location)?.discount ?? 0;
  const own = (ds.customer_prices ?? []).find((c) => c.customer === location && c.product === product);
  const list = kept(own?.price) ?? kept((ds.products ?? []).find((p) => p.id === product)?.price);
  if (list === null) return null;
  return Math.round(list * (1 - (own?.discount ?? 0)) * (1 - all) * 1e6) / 1e6;
}

/** The price of what the plan has to deliver: its own order's price first. A part of an order ("D:SO-1~2") and a line
 *  without a number ("D:#3") belong to their line all the same. */
export function requirementPrice(ds: Dataset): (r: { id: string; location: string; product: string }) => number | null {
  const own = new Map((ds.demand ?? []).map((d, i) => [d.id || `#${i}`, d.price]));
  return (r) => sellingPriceOf(ds, r.location, r.product, own.get(r.id.replace(/^D:/, "")) ?? own.get(r.id.replace(/^D:/, "").replace(/~\d+$/, "")) ?? null);
}

const dayMonth = (d: string) => `${Number(d.slice(8))} ${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][Number(d.slice(5, 7)) - 1]}`;

/** "month" is 30 days from the plan's first day, so it is named by its dates; "calendar" is the months of the year. */
export function buildBuckets(start: string, horizonDays: number, size: "day" | "week" | "month" | "calendar" = "week"): BucketOut[] {
  if (size === "calendar") {
    const end = addDays(start, Math.max(1, horizonDays) - 1), months: BucketOut[] = [];
    for (let s = start; s <= end;) {
      const next = `${addDays(`${s.slice(0, 7)}-28`, 4).slice(0, 7)}-01`, e = addDays(next, -1);
      months.push({ index: months.length, start: s, end: e < end ? e : end, label: s.slice(0, 7) });
      s = next;
    }
    return months;
  }
  const step = size === "day" ? 1 : size === "month" ? 30 : 7;
  const count = Math.max(1, Math.ceil(Math.max(1, horizonDays) / step));
  const out: BucketOut[] = [];
  for (let i = 0; i < count; i++) {
    const s = addDays(start, i * step);
    const e = addDays(start, Math.min(horizonDays, (i + 1) * step) - 1);
    const label = size === "day" ? s : size === "month" ? `${dayMonth(s)}–${dayMonth(e)}` : `W${i + 1} (${s.slice(5)})`;
    out.push({ index: i, start: s, end: e, label });
  }
  return out;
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

  const nodeMap = new Map<string, [string, string]>();
  for (const [loc, set] of prodsByLoc) {
    for (const prod of set) nodeMap.set(tupleKey(loc, prod), [loc, prod]);
  }
  const sortedNodes = [...nodeMap.entries()].sort((a, b) => a[1][0].localeCompare(b[1][0]) || a[1][1].localeCompare(b[1][1]));

  const nodes: NetNode[] = [];
  for (const [, [loc, prod]] of sortedNodes) {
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

  // Iterative Tarjan SCC over node option.upstream edges (matches validate/network.ts cycle definition).
  const adj = new Map<string, string[]>();
  for (const n of nodes) {
    const k = tupleKey(n.location, n.product);
    const seenEdge = new Set<string>();
    const ups: string[] = [];
    for (const o of n.options) {
      for (const [ul, up] of o.upstream) {
        const uk = tupleKey(ul, up);
        if (nodeMap.has(uk) && !seenEdge.has(uk)) {
          seenEdge.add(uk);
          ups.push(uk);
        }
      }
    }
    adj.set(k, ups);
  }
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const cycles: [string, string][][] = [];
  let nextIdx = 0;
  for (const [start] of sortedNodes) {
    if (index.has(start)) continue;
    const frames: { v: string; i: number }[] = [{ v: start, i: 0 }];
    index.set(start, nextIdx);
    low.set(start, nextIdx);
    nextIdx += 1;
    stack.push(start);
    onStack.add(start);
    while (frames.length) {
      const f = frames[frames.length - 1];
      const ups = adj.get(f.v) ?? [];
      if (f.i < ups.length) {
        const w = ups[f.i++];
        if (!index.has(w)) {
          index.set(w, nextIdx);
          low.set(w, nextIdx);
          nextIdx += 1;
          stack.push(w);
          onStack.add(w);
          frames.push({ v: w, i: 0 });
        } else if (onStack.has(w)) {
          low.set(f.v, Math.min(low.get(f.v)!, index.get(w)!));
        }
      } else {
        frames.pop();
        if (frames.length) {
          const parent = frames[frames.length - 1].v;
          low.set(parent, Math.min(low.get(parent)!, low.get(f.v)!));
        }
        if (low.get(f.v) === index.get(f.v)) {
          const comp: string[] = [];
          while (true) {
            const w = stack.pop()!;
            onStack.delete(w);
            comp.push(w);
            if (w === f.v) break;
          }
          if (comp.length > 1 || (adj.get(f.v) ?? []).includes(f.v)) {
            cycles.push(
              comp
                .map((k) => nodeMap.get(k)!)
                .sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1])),
            );
          }
        }
      }
    }
  }

  return { locations, edges, nodes, cycles };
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
  placed: Map<string, Placed>;
  deliveries: Map<string, { date: string; qty: number }[]>;
}

function emptyPlan(ds: Dataset): PlanResult {
  return {
    ok: false, currency: ds.settings?.currency ?? "INR", carrying_rate: carryingRate(ds), buckets: [], nodes: [], orders: [],
    requirements: [], receipts: [], pegs: [], resources: [], exceptions: [], issues: [],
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
    if (val.blocking) return { plan: { ...emptyPlan(ds), issues: val.issues }, requirements: [], pegs: [], reqCoverage: new Map(), placed: new Map(), deliveries: new Map() };
    const { plan, coverage, placed, deliveries } = planData(canonicalPlanInput(ds));
    plan.issues = val.issues;
    // what a planner reviewed when firming: planned orders' numbers, quantities and dates
    plan.firming_sha256 = crypto.createHash("sha256")
      .update(JSON.stringify(plan.orders.map((o) => [o.id, o.qty, o.start_date, o.due_date]))).digest("hex").slice(0, 16);
    const { requirements, pegs } = plan;
    return { plan: { ...plan, requirements: [], pegs: [] }, requirements, pegs, reqCoverage: coverage(), placed, deliveries };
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

/** The weekly load of the machines before the plan: what the demand asks of them, against their hours. */
export function runWeekLoad(ds: Dataset): WeekLoad {
  const val = validateDataset(ds);
  return val.blocking ? { ok: false, machines: [], issues: val.issues } : memoizeEngine("weekLoad", ds, "", () => weekLoad(ds));
}
