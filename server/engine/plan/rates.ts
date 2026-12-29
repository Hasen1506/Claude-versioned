// One demand rate, one typical lot and one safety stock for every part of the planner (port of scp/plan/rates.py).
import { nodeKey, nodeLoc, nodeProd, type Data, type LocationProduct, type Node } from "./model.ts";
import { supplyOptions, type NetworkGraph, type SupplyOption } from "./network.ts";
import { componentFactor, setupCost } from "./costing.ts";
import { byNeed, effectiveDemand, type IndependentReq, type Records, type Unused, type Variants } from "./consumption.ts";
import { locationCalendar } from "./leadtime.ts";
import { eoq } from "./lotsize.ts";
import { statisticalSs } from "./safety.ts";
import type { Day } from "./time.ts";

const SQRT7 = Math.sqrt(7);

export interface Flow {
  direct: Map<Node, number>; // mean daily direct demand
  mean: Map<Node, number>; // mean daily total demand
  var: Map<Node, number>; // variance of daily demand
  cvSource: Map<Node, string>;
}

/** End of the demand time fence from the planning start (null: none). */
export function demandFenceEnd(ds: Data, node: Node, lp: LocationProduct): Day | null {
  if (lp.demand_time_fence_days <= 0) return null;
  const start = ds.settings.planning_start;
  if (ds.settings.working_day_fences) return locationCalendar(ds, nodeLoc(node)).addWorkdays(start, lp.demand_time_fence_days);
  return start + Math.trunc(lp.demand_time_fence_days);
}

/** Customers with orders but no forecast of their own → the place upstream whose forecast stands for them: the nearest
 *  one that has a forecast of the product, by the first choice of supply. Their orders use that forecast up, or the
 *  same sale would be planned twice: once as the place's forecast and once as the customer's order. */
function forecastServing(ds: Data, recs: Map<Node, Records>): Map<Node, Node> {
  const forecast = (n: Node) => (recs.get(n) ?? []).some(([, r]) => r.kind === "forecast");
  const orders = new Set<Node>();
  for (const [node, rs] of recs) if (rs.some(([, r]) => r.kind === "sales_order")) orders.add(node);
  for (const c of ds.closed_orders) if (c.kind === "sales") orders.add(nodeKey(c.location, c.product));
  const out = new Map<Node, Node>();
  for (const node of orders) {
    if (ds.locationType(nodeLoc(node)) !== "customer" || forecast(node) || ds.demandLp(node).strategy === "MTO") continue;
    const seen = new Set<Node>([node]);
    let at: Node | undefined = node;
    while (at) {
      const up: Node | undefined = supplyOptions(ds, at).find((o) => o.kind === "transfer")?.upstream[0];
      if (!up || seen.has(up)) break;
      if (forecast(up)) { out.set(node, up); break; }
      seen.add(up);
      at = up;
    }
  }
  return out;
}

/** Each node's independent requirements as planned, each with the days it spreads over (an order: one), and in `unused`
 *  what its closed weeks have left of their forecast. */
export function independentDemand(ds: Data, ordersConsume = false, unused?: Map<Node, Unused[]>): Map<Node, [IndependentReq, number][]> {
  const recs = new Map<Node, Records>();
  ds.demand.forEach((d, i) => {
    const k = nodeKey(d.location, d.product);
    if (!recs.has(k)) recs.set(k, []);
    recs.get(k)!.push([d.id || `#${i}`, d]);
  });
  // a variant's orders use up its planning material's forecast where they are sold
  const variants = new Map<Node, Variants>();
  for (const node of recs.keys()) {
    const vs = ds.variantsOf.get(nodeProd(node));
    if (vs) {
      variants.set(node, vs.map(([v, f]) => {
        const at = nodeKey(nodeLoc(node), v);
        return [f, at, recs.get(at) ?? []];
      }));
    }
  }
  for (const [node, at] of forecastServing(ds, recs)) {
    variants.set(at, [...(variants.get(at) ?? []), [1, node, recs.get(node) ?? []]]);
  }
  const out = new Map<Node, [IndependentReq, number][]>();
  for (const [node, rs] of recs) {
    const lp = ds.demandLp(node);
    const period = new Map(rs.map(([rid, r]) => [rid, r.period_days || 1]));
    const strategy = ordersConsume && lp.strategy === "MTS" ? "MTS_CONSUME" : lp.strategy;
    const over: Unused[] = [];
    unused?.set(node, over);
    const list: [IndependentReq, number][] = effectiveDemand(rs, strategy, lp.consumption_backward_days,
      lp.consumption_forward_days, ds, node, variants.get(node) ?? [], over)
      .map((r) => [r, r.kind === "forecast" ? period.get(r.source_ref)! : 1]);
    // inside a demand time fence the customer orders are the demand, also under make to stock
    const fence = strategy === "MTS" ? demandFenceEnd(ds, node, lp) : null;
    if (fence !== null) {
      for (const [rid, r] of rs) {
        if (r.kind === "sales_order" && r.date < fence) {
          list.push([{ id: `D:${rid}`, date: r.date, qty: r.qty, kind: "sales_order", priority: r.priority, source_ref: rid, consumed: 0 }, 1]);
        }
      }
      list.sort((a, b) => byNeed(a[0], b[0]));
    }
    out.set(node, list);
  }
  return out;
}

/** Fraction of [start, start + days) inside [lo, hi). */
const overlap = (start: Day, days: number, lo: Day, hi: Day): number =>
  Math.max(0, Math.floor(Math.min(start + days, hi) - Math.max(start, lo))) / days;

function directRates(ds: Data, lo: Day, hi: Day): [Map<Node, number>, Map<Node, number>] {
  const span = Math.max(1, hi - lo);
  const total = new Map<Node, number>();
  const fc = new Map<Node, number>();
  for (const [node, reqs] of independentDemand(ds)) {
    let t = 0;
    let f = 0;
    for (const [r, days] of reqs) {
      const q = r.qty * overlap(r.date, days, lo, hi);
      t += q;
      if (r.kind === "forecast") f += q;
    }
    total.set(node, t / span);
    fc.set(node, f / span);
  }
  return [total, fc];
}

/** [upstream node, units per unit of this node's demand] for the planned sourcing mix. */
export function upstreamMix(ds: Data, g: NetworkGraph, node: Node): [Node, number][] {
  const opts = g.options.get(node) ?? [];
  if (!opts.length) return [];
  const quota = opts.filter((o) => o.quota);
  const total = quota.reduce((s, q) => s + q.quota!, 0);
  const mix: [SupplyOption, number][] = quota.length ? quota.map((o) => [o, o.quota! / total]) : [[opts[0], 1]];
  const out: [Node, number][] = [];
  for (const [o, w] of mix) {
    if (o.kind === "buy") continue;
    if (o.kind === "transfer") out.push([o.upstream[0], w]);
    else for (const up of o.upstream) out.push([up, w * componentFactor(ds, o.source_id, nodeProd(up))]);
  }
  return out;
}

export function demandFlows(ds: Data, g: NetworkGraph, lo: Day, hi: Day): Flow {
  const [direct, forecast] = directRates(ds, lo, hi);
  const f: Flow = { direct, mean: new Map(), var: new Map(), cvSource: new Map() };
  const defaultCv = ds.inventory.default_demand_cv;
  const inMean = new Map<Node, number>();
  const inVar = new Map<Node, number>();
  for (const node of g.order) {
    const cv = ds.locationProductByKey.get(node)?.safety_stock.demand_cv ?? null;
    const own = direct.get(node) ?? 0;
    const fcast = forecast.get(node) ?? 0;
    const isAssembly = fcast > 0 && ds.planningLp(node).strategy === "ASSEMBLY";
    const depMean = inMean.get(node) ?? 0;
    const mean = isAssembly ? own - fcast + Math.max(fcast, depMean) : own + depMean;
    let variance: number;
    let source: string;
    if (cv !== null) {
      variance = (cv * mean * SQRT7) ** 2;
      source = "policy";
    } else {
      const directOwn = isAssembly ? own - fcast + Math.max(0, fcast - depMean) : own;
      variance = (defaultCv * directOwn * SQRT7) ** 2 + (inVar.get(node) ?? 0);
      source = (inVar.get(node) ?? 0) > 0 ? "pooled" : directOwn > 0 ? "default" : "none";
    }
    f.mean.set(node, mean);
    f.var.set(node, variance);
    f.cvSource.set(node, source);
    // Quota splits from the same parent are 100% correlated: aggregate weights per upstream node before squaring.
    const byUp = new Map<Node, number>();
    for (const [up, k] of upstreamMix(ds, g, node)) byUp.set(up, (byUp.get(up) ?? 0) + k);
    for (const [up, k] of byUp) {
      inMean.set(up, (inMean.get(up) ?? 0) + k * mean);
      inVar.set(up, (inVar.get(up) ?? 0) + k * k * variance);
    }
  }
  return f;
}

export const horizonFlows = (ds: Data, g: NetworkGraph): Flow =>
  demandFlows(ds, g, ds.settings.planning_start, ds.settings.planning_start + ds.settings.horizon_days);

export function nodeRole(ds: Data, node: Node): "customer" | "no_stock" | "stocking" {
  if (ds.locationType(nodeLoc(node)) === "customer") return "customer";
  return ds.locationProductByKey.get(node)?.strategy === "MTO" ? "no_stock" : "stocking";
}

/** The fixed cost per order: the lot-sizing entry, else the purchase order or set-up cost. */
export function orderingCost(ds: Data, lp: LocationProduct, opts: SupplyOption[]): number {
  if (lp.lot_sizing.ordering_cost > 0 || !opts.length) return lp.lot_sizing.ordering_cost;
  const o = opts[0];
  if (o.kind === "buy") return ds.purchasingSourceById.get(o.source_id)!.ordering_cost;
  if (o.kind === "make") return setupCost(ds, o.source_id);
  return 0;
}

export const holdingRate = (ds: Data, lp: LocationProduct | undefined): number => lp?.holding_rate ?? ds.settings.carrying_rate;

export function eoqQty(ds: Data, g: NetworkGraph, node: Node, meanDaily: number, unitValue: number): number | null {
  const lp = ds.planningLp(node);
  return eoq(meanDaily * 365, orderingCost(ds, lp, g.options.get(node) ?? []), unitValue, holdingRate(ds, lp));
}

export const bucketDays = (ds: Data, buckets: number): number => ds.settings.horizon_days / Math.max(1, buckets);

/** The order quantity a fill-rate policy is measured against. */
export function typicalLotQty(ds: Data, g: NetworkGraph, node: Node, meanDaily: number, unitValue: number,
  daysPerBucket: number): number {
  const ls = ds.planningLp(node).lot_sizing;
  if (ls.policy === "FIXED" && ls.fixed_qty) return ls.fixed_qty;
  if (ls.policy === "EOQ") {
    const q = eoqQty(ds, g, node, meanDaily, unitValue);
    if (q) return q;
  }
  if (ls.policy === "POQ" && ls.periods) return meanDaily * daysPerBucket * ls.periods;
  return Math.max(meanDaily * daysPerBucket, ls.min_qty);
}

export interface PolicySS { method: string; qty: number; note: string }
const none: PolicySS = { method: "none", qty: 0, note: "none" };

/** The safety stock a node's configured policy holds. */
export function policySafetyStock(ds: Data, g: NetworkGraph, node: Node, x: { meanDaily: number; leadTime: number;
  leadTimeStd: number; unitValue: number; daysPerBucket: number }): PolicySS {
  const lp = ds.locationProductByKey.get(node);
  if (!lp || nodeRole(ds, node) !== "stocking") return none;
  const pol = lp.safety_stock;
  if (pol.method === "none") return none;
  if (pol.method === "fixed") return { method: "fixed", qty: pol.qty ?? 0, note: `fixed ${pol.qty}` };
  if (pol.method === "days_of_supply") {
    const days = pol.days ?? 0;
    return { method: pol.method, qty: x.meanDaily * days, note: `average need over ${days} days` };
  }
  const res = statisticalSs(pol, {
    mean_daily: x.meanDaily, lead_time_days: x.leadTime, lead_time_std_days: x.leadTimeStd,
    service_level: pol.service_level || ds.settings.default_service_level,
    order_qty: typicalLotQty(ds, g, node, x.meanDaily, x.unitValue, x.daysPerBucket),
  });
  return { method: pol.method, qty: res.qty, note: res.explanation };
}
