// Where and how much safety stock to hold: every place on its own beside the cheapest placement over the network,
// DDMRP buffers and what pooling stock would save (port of scp/inventory/analysis.py).
import { Refused } from "../refused.ts";
import { memoizeEngine } from "./cache.ts";
import { placeStock, type Placement, type Stage } from "./placement.ts";
import { rollUp } from "./plan/costing.ts";
import { positioned, sizeAll, type Buffer } from "./plan/ddbuffer.ts";
import { canonicalPlanInput } from "./plan/input.ts";
import { leadTimeStdDays, nominalLeadTimeDays } from "./plan/leadtime.ts";
import { nodeKey, nodeLoc, nodeProd, type Data, type Node } from "./plan/model.ts";
import { expectedQty } from "./plan/mrp.ts";
import { buildGraph, type NetworkGraph } from "./plan/network.ts";
import { bucketDays, holdingRate, horizonFlows, nodeRole, policySafetyStock, typicalLotQty, upstreamMix } from "./plan/rates.ts";
import { buffer as sized } from "./plan/safety.ts";
import { normalInv } from "./plan/stats.ts";
import { Buckets, toIso, type Day } from "./plan/time.ts";
import { validateDataset } from "./validate.ts";
import type { Dataset, DdmrpRow, InventoryResult, NodeInventory, PoolingRow, S } from "../types.ts";

const SQRT7 = Math.sqrt(7);
const sum = <T>(v: Iterable<T>, f: (x: T) => number) => { let s = 0; for (const x of v) s += f(x); return s; };

export function runInventory(ds: Dataset): InventoryResult {
  return memoizeEngine("inventory", ds, "", () => analyse(ds));
}

/** With a level, every place aims at it; with `placed`, stock sits where that placement put it. */
function analyse(raw: Dataset, level?: number, placed?: Placement): InventoryResult {
  const ds = canonicalPlanInput(raw);
  const s = ds.settings;
  const { issues } = validateDataset(raw);
  const out: InventoryResult = { ok: false, currency: s.currency, carrying_rate: s.carrying_rate, planning_start: toIso(s.planning_start),
    horizon_days: s.horizon_days, nodes: [], ddmrp: [], pooling: [], totals: null, solver: null, notes: [], issues: [...issues] };
  if (issues.some((i) => i.severity === "error")) return out;
  const g = buildGraph(ds);
  const value = rollUp(ds, g).unitValue;
  const flow = horizonFlows(ds, g);
  const daysPerBucket = bucketDays(ds, new Buckets(s).items.length);
  const customerDays = raw.inventory?.customer_service_days ?? 0;
  const ownLimit = new Map((raw.location_products ?? []).map((lp) => [nodeKey(lp.location, lp.product), lp.max_service_days ?? null]));

  // what each place in the network faces
  const at = new Map(g.order.map((n) => {
    const opt = g.options.get(n)?.[0];
    const lp = ds.locationProductByKey.get(n);
    const mean = flow.mean.get(n)!;
    const unitValue = value.get(n) ?? 0;
    return [n, {
      role: nodeRole(ds, n), mean, variance: flow.var.get(n)!, unitValue, rate: holdingRate(ds, lp),
      lt: (opt && nominalLeadTimeDays(ds, opt)) || 0, ltStd: opt ? leadTimeStdDays(ds, opt) : 0,
      service: level ?? (lp?.safety_stock.service_level || s.default_service_level), review: lp?.safety_stock.review_period_days ?? 0,
      // a fill-rate target is measured against the lot the place orders; null: a cycle service target
      lot: lp?.safety_stock.method === "fill_rate" ? typicalLotQty(ds, g, n, mean, unitValue, daysPerBucket) : null,
    }] as const;
  }));
  const suppliers = new Map(g.order.map((n) =>
    [n, [...new Set(upstreamMix(ds, g, n).map(([u]) => u).filter((u) => at.has(u) && at.get(u)!.role !== "customer"))]]));
  const feedsCustomer = new Set(g.order.filter((n) => at.get(n)!.role === "customer").flatMap((n) => suppliers.get(n)!));
  const facing = new Set(g.order.filter((n) => at.get(n)!.role !== "customer" && ((flow.direct.get(n) ?? 0) > 0 || feedsCustomer.has(n))));

  /** The stock a place's target needs to cover `days` of demand and a lead time that varies by `ltStd` days. */
  const cover = (n: Node, days: number, ltStd: number): number => {
    const x = at.get(n)!;
    const sigma = Math.sqrt(Math.max(0, days) * x.variance + (x.mean * ltStd) ** 2);
    return sized(x.lot !== null, x.service, sigma, x.lot ?? 0);
  };
  const wholeDays = (n: Node) => Math.ceil(at.get(n)!.lt - 1e-9);
  // the placement counts whole days: what rounding a lead time up added is not charged for
  const exposure = (n: Node, tau: number) => Math.max(0, tau - Math.max(0, wholeDays(n) - at.get(n)!.lt));

  const stages: Stage[] = [];
  const limit = new Map<Node, number | null>();
  for (const n of g.order) {
    const x = at.get(n)!;
    if (x.role === "customer") continue;
    let most = ownLimit.get(n) ?? null;
    if (facing.has(n)) most = Math.min(most ?? Infinity, customerDays);
    limit.set(n, most === null ? null : Math.floor(most + 1e-9));
    stages.push({ id: n, leadTime: wholeDays(n), upstream: suppliers.get(n)!, maxService: limit.get(n)!, noStock: x.role === "no_stock",
      holding: (tau) => (tau > 0 ? x.unitValue * x.rate * cover(n, exposure(n, tau) + x.review, 0) : 0) });
  }
  const place = placed ?? placeStock(stages);
  const cumulative = new Map<Node, number>();
  for (const n of [...g.order].reverse()) {
    cumulative.set(n, at.get(n)!.lt + Math.max(0, ...suppliers.get(n)!.map((u) => cumulative.get(u) ?? 0)));
  }

  const effLtStd = new Map<Node, number>();
  for (const n of [...g.order].reverse()) {
    const x = at.get(n)!;
    // Any unbuffered upstream stage (tau <= 0) passes its lead-time variability downstream to the covering stage.
    const upVar = sum(suppliers.get(n)!, (u) => ((place.net.get(u) ?? 0) <= 0 ? (effLtStd.get(u) ?? 0) ** 2 : 0));
    effLtStd.set(n, Math.sqrt(x.ltStd ** 2 + upVar));
  }

  const nodes: NodeInventory[] = g.order.map((n) => {
    const x = at.get(n)!;
    const sd = Math.sqrt(x.variance);
    const now = policySafetyStock(ds, g, n, { meanDaily: x.mean, leadTime: x.lt, leadTimeStd: x.ltStd, unitValue: x.unitValue, daysPerBucket });
    const single = x.role === "stocking" ? cover(n, x.lt + x.review, x.ltStd) : 0;
    const spread = Math.sqrt((x.lt + x.review) * x.variance + (x.mean * x.ltStd) ** 2);
    const tau = place.net.get(n) ?? 0;
    const meio = x.role === "stocking" && tau > 0 ? cover(n, exposure(n, tau) + x.review, effLtStd.get(n)!) : 0;
    const yearly = x.unitValue * x.rate;
    return {
      location: nodeLoc(n), product: nodeProd(n), role: x.role, demand_facing: facing.has(n),
      upstream: suppliers.get(n)!.map((u) => ({ location: nodeLoc(u), product: nodeProd(u) })),
      direct_mean_daily: flow.direct.get(n) ?? 0, mean_daily: x.mean, sd_daily: sd, cv_weekly: x.mean > 0 ? sd / (x.mean * SQRT7) : 0,
      cv_source: flow.cvSource.get(n) as NodeInventory["cv_source"], lead_time_days: x.lt, lead_time_std_days: x.ltStd,
      cumulative_lead_time_days: cumulative.get(n) ?? 0, unit_value: x.unitValue, holding_rate: x.rate, service_level: x.service,
      z: x.lot === null ? normalInv(x.service) : spread > 0 ? single / spread : 0,
      current_method: now.method, current_ss: now.qty, current_cost: now.qty * yearly, single_ss: single, single_cost: single * yearly,
      max_service_days: limit.get(n) ?? null, meio_inbound_days: place.inbound.get(n) ?? 0, meio_service_days: place.service.get(n) ?? 0,
      meio_net_days: tau, meio_ss: meio, meio_cost: meio * yearly,
      decision: x.role !== "stocking" ? x.role : tau > 0 ? "buffer" : "pass_through",
    };
  });

  const stocking = nodes.filter((x) => x.role === "stocking");
  const ddmrp = bufferStatus(ds, g, value, (n) => at.get(n)!.lt);
  const cost = { current: sum(stocking, (x) => x.current_cost), single: sum(stocking, (x) => x.single_cost), meio: sum(stocking, (x) => x.meio_cost) };
  out.nodes = nodes;
  out.ddmrp = ddmrp;
  out.pooling = pooling(nodes, s.default_service_level);
  out.totals = {
    stocking_nodes: stocking.length, buffers_placed: stocking.filter((x) => x.meio_net_days > 0).length,
    ddmrp_positions: ddmrp.filter((d) => d.positioned).length,
    current_ss_value: sum(stocking, (x) => x.current_ss * x.unit_value), single_ss_value: sum(stocking, (x) => x.single_ss * x.unit_value),
    meio_ss_value: sum(stocking, (x) => x.meio_ss * x.unit_value), current_cost: cost.current, single_cost: cost.single, meio_cost: cost.meio,
    saving_vs_single: cost.single - cost.meio, saving_vs_current: cost.current - cost.meio,
  };
  out.solver = { status: place.status, objective: place.objective, variables: place.variables, constraints: place.constraints,
    seconds: place.seconds, message: place.message };
  out.notes = [
    `Demand is averaged over the ${s.horizon_days}-day horizon: the forecast left after orders used it up, plus the orders. ` +
      "Variability flows upstream as independent streams.",
    "A fill-rate target is sized against the lot the place usually orders.",
    `Products with no measured variability use the company's default, ${ds.inventory.default_demand_cv * 100}% of a week's demand.`,
    `Customers are promised delivery within ${customerDays} day${customerDays === 1 ? "" : "s"}, so a place that serves them holds the stock for it.`,
    "The placement is chosen on how demand varies, over whole-day lead times. Lead-time variability is added at each buffered stage, including unbuffered upstream stages.",
    "Holding cost is unit cost × the yearly holding rate.",
  ];
  if (place.status === "time_limit" || place.status === "infeasible") out.notes.push(place.message);
  out.ok = place.status !== "infeasible";
  return out;
}

const zoneOf = (nfp: number, b: Buffer): DdmrpRow["zone"] => (nfp <= b.tor ? "red" : nfp <= b.toy ? "yellow" : nfp <= b.tog ? "green" : "over");

/** Every buffer a place would carry, and where it stands today:
 *  net flow = on hand + orders placed − demand due today or earlier − spikes inside the lead time. */
function bufferStatus(ds: Data, g: NetworkGraph, value: Map<Node, number>, leadTime: (n: Node) => number): DdmrpRow[] {
  const start = ds.settings.planning_start;
  const known = new Set(g.order);
  const kept = new Set(g.order.filter((n) => nodeRole(ds, n) === "stocking"));
  const buffers = sizeAll(ds, g, horizonFlows(ds, g), kept);
  const chosen = positioned(ds);
  const leaves = new Map<Node, [Day, number][]>();
  const leave = (n: Node, day: Day, qty: number) => {
    if (leaves.has(n)) leaves.get(n)!.push([day, qty]);
    else leaves.set(n, [[day, qty]]);
  };
  for (const d of ds.demand) {
    if (d.kind === "forecast") continue;
    const n = nodeKey(d.location, d.product);
    if (!known.has(n) || nodeRole(ds, n) !== "customer") {
      leave(n, d.date, d.qty);
      continue;
    }
    for (const [up, k] of upstreamMix(ds, g, n)) leave(up, d.date - Math.ceil(leadTime(n) - 1e-9), d.qty * k);
  }
  const coming = new Map<Node, number>();
  for (const r of ds.receipts) {
    const n = nodeKey(r.location, r.product);
    coming.set(n, (coming.get(n) ?? 0) + expectedQty(r));
    // what a released order still takes from stock is demand too
    for (const v of r.reservations) if (v.qty > 0) leave(nodeKey(v.location, v.product), v.date, v.qty);
  }
  const rows = g.order.filter((n) => kept.has(n)).map((n): DdmrpRow => {
    const b = buffers.get(n)!;
    const end = start + Math.max(1, Math.ceil(b.dlt - 1e-9));
    const spikeThreshold = ds.inventory.spike_factor * b.tor;
    const futureByDay = new Map<Day, number>();
    let dueNow = 0;
    for (const [day, qty] of leaves.get(n) ?? []) {
      if (day <= start) dueNow += qty;
      else if (day < end) futureByDay.set(day, (futureByDay.get(day) ?? 0) + qty);
    }
    let qualified = dueNow;
    for (const qty of futureByDay.values()) if (qty > spikeThreshold) qualified += qty;
    const on_hand = ds.locationProductByKey.get(n)?.on_hand ?? 0;
    const open_supply = coming.get(n) ?? 0;
    const nfp = on_hand + open_supply - qualified;
    const unit_value = value.get(n) ?? 0;
    const average_on_hand = b.red + b.green / 2;
    return { location: nodeLoc(n), product: nodeProd(n), positioned: chosen.has(n), ...b, on_hand, open_supply, qualified_demand: qualified,
      nfp, zone: zoneOf(nfp, b), priority: b.tog > 0 ? nfp / b.tog : 0, order_qty: nfp <= b.toy ? Math.max(0, b.tog - nfp) : 0,
      unit_value, average_on_hand, average_value: average_on_hand * unit_value };
  });
  return rows.sort((a, b) => Number(b.positioned) - Number(a.positioned) || a.priority - b.priority
    || a.location.localeCompare(b.location) || a.product.localeCompare(b.product));
}

/** What one shared stock would need, against a stock at each place that serves customers. */
function pooling(nodes: NodeInventory[], service: number): PoolingRow[] {
  const by = new Map<string, NodeInventory[]>();
  for (const x of nodes) {
    if (x.role !== "stocking" || !x.demand_facing || x.mean_daily <= 0) continue;
    if (by.has(x.product)) by.get(x.product)!.push(x);
    else by.set(x.product, [x]);
  }
  const rows: PoolingRow[] = [];
  for (const [product, xs] of by) {
    if (xs.length < 2) continue;
    const total = sum(xs, (x) => x.mean_daily);
    const days = sum(xs, (x) => x.lead_time_days * x.mean_daily) / total;
    const varOf = (x: NodeInventory) => x.lead_time_days * x.sd_daily ** 2 + (x.mean_daily * x.lead_time_std_days) ** 2;
    const zOf = (sl: number) => Math.max(0, normalInv(sl));
    const separate = sum(xs, (x) => zOf(x.service_level || service) * Math.sqrt(varOf(x)));
    const pooledService = sum(xs, (x) => (x.service_level || service) * x.mean_daily) / total;
    const pooled = zOf(pooledService) * Math.sqrt(sum(xs, (x) => varOf(x)));
    const unit = sum(xs, (x) => x.unit_value * x.mean_daily) / total;
    rows.push({ product, locations: xs.map((x) => x.location), lead_time_days: days, separate_ss: separate, pooled_ss: pooled,
      saving_qty: separate - pooled, saving_value: (separate - pooled) * unit, saving_pct: separate > 0 ? 1 - pooled / separate : 0, unit_value: unit });
  }
  return rows.sort((a, b) => b.saving_value - a.saving_value);
}

// ---- service against stock -----------------------------------------------------------------------------------------
export interface FrontierPoint { service_level: number; single_ss_value: number; meio_ss_value: number; meio_cost: number }
const SERVICE_STEPS = [0.85, 0.9, 0.92, 0.95, 0.97, 0.98, 0.99, 0.995];

/** The stock the recommended places need at each service level, with every place aiming at that level. */
export function serviceFrontier(ds: Dataset): { points: FrontierPoint[]; currency: string } {
  return memoizeEngine("inventory-frontier", ds, "", () => {
    const now = runInventory(ds);
    const days = (f: (n: NodeInventory) => number) => new Map(now.nodes.map((n) => [nodeKey(n.location, n.product), f(n)]));
    const placed: Placement = { ...now.solver!, status: "optimal", net: days((n) => n.meio_net_days),
      service: days((n) => n.meio_service_days), inbound: days((n) => n.meio_inbound_days) };
    return { currency: now.currency, points: !now.ok ? [] : SERVICE_STEPS.map((level) => {
      const t = analyse(ds, level, placed).totals!;
      return { service_level: level, single_ss_value: t.single_ss_value, meio_ss_value: t.meio_ss_value, meio_cost: t.meio_cost };
    }) };
  });
}

/** Put the recommended stock on the chosen places as a fixed safety stock in whole units, which is what the plan then holds. */
export function applyPlacement(ds: Dataset, keys: string[] | null): { dataset: Dataset; applied: S["PlacementApplied"] } {
  const inv = runInventory(ds);
  if (!inv.ok) throw new Refused("Only a solved placement can be applied. Put right the problems in the data first.");
  const by = new Map(inv.nodes.filter((n) => n.role === "stocking").map((n) => [`${n.location}|${n.product}`, n]));
  const missing = (keys ?? []).filter((k) => !by.has(k));
  if (missing.length) throw new Refused(`These hold no stock of their own: ${missing.map((k) => k.replace("|", " · ")).join(", ")}. Nothing was changed.`);
  const units = (n: NodeInventory) => Math.ceil(n.meio_ss - 1e-9);
  const chosen = keys ? [...new Set(keys)].map((k) => by.get(k)!) : [...by.values()].filter((n) => Math.abs(units(n) - n.current_ss) >= 1);
  const next = structuredClone(ds);
  next.location_products ??= [];
  const changes = chosen.map((n) => {
    const qty = units(n);
    let lp = next.location_products!.find((x) => x.location === n.location && x.product === n.product);
    if (!lp) next.location_products!.push(lp = { location: n.location, product: n.product } as NonNullable<Dataset["location_products"]>[number]);
    const before = lp.safety_stock?.method ?? "none";
    lp.safety_stock = { ...lp.safety_stock!, method: qty > 0 ? "fixed" : "none", qty: qty > 0 ? qty : null };
    return { location: n.location, product: n.product, method_before: before, ss_before: n.current_ss, ss_after: qty,
      value_change: (qty - n.current_ss) * n.unit_value };
  });
  return { dataset: next, applied: { changes, value_change: sum(changes, (c) => c.value_change) } };
}
