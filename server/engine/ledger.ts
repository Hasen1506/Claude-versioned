/**
 * Cost to serve and the plan's cost reconciliation.
 *
 * Plan cost rolls down the pegging, upstream first. An order's full cost is its own cost plus the full cost of the
 * requirements it created. A requirement carries, for each peg, the pegged share of the supplying order's full cost,
 * or for opening stock and firm receipts the quantity at unit value ("stock" and "firm": already committed, so not
 * plan spend), plus a share of its place's holding cost by quantity x days held. What no demand absorbs (lot-size
 * excess, stock left at the end, inputs to firm orders) is kept as unabsorbed, so in every category
 * served + unabsorbed = plan.
 */
import type { Dataset, FinanceResult, ServeRow } from "../types.ts";
import type { PlanBundle } from "./core.ts";
import { sellingPriceOf } from "./core.ts";
import { canonicalPlanInput } from "./plan/input.ts";
import { mainShare } from "./plan/structure.ts";

export const PLAN_COSTS = ["purchase", "production", "setup", "ordering", "transport", "handling", "holding"] as const;
type Costs = Record<string, number>;
type Requirement = PlanBundle["requirements"][number];
type Peg = PlanBundle["pegs"][number];

const add = (to: Costs, v: Costs, f = 1) => {
  for (const [k, x] of Object.entries(v)) if (x) to[k] = (to[k] ?? 0) + x * f;
};
const total = (v: Costs) => PLAN_COSTS.reduce((s, c) => s + (v[c] ?? 0), 0);
const cent = (n: number) => {
  if (!Number.isFinite(n)) return n;
  const scaled = Math.abs(n) * 100;
  const rounded = (Math.sign(n) * Math.round(scaled + Math.max(Number.EPSILON, scaled * 8 * Number.EPSILON))) / 100;
  return rounded === 0 ? 0 : rounded;
};
const days = (from: string, to: string) => Math.max(1, Math.round((Date.parse(to) - Date.parse(from)) / 86400000));
const push = <K, V>(m: Map<K, V[]>, k: K, v: V) => { const l = m.get(k); if (l) l.push(v); else m.set(k, [v]); };

export function costToServe(ds: Dataset, { plan, requirements, pegs }: PlanBundle):
  { serve: ServeRow[]; reconciliation: NonNullable<FinanceResult["reconciliation"]> } {
  const data = canonicalPlanInput(ds);
  const orders = new Map(plan.orders.map((o) => [o.id, o]));
  const nodes = new Map(plan.nodes.map((n) => [`${n.location}|${n.product}`, n]));
  const receiptDate = new Map(plan.receipts.map((r) => [r.id, r.date]));
  const reqById = new Map(requirements.map((r) => [r.id, r]));
  const start = data.settings.planning_start as unknown as string;
  const begin = plan.buckets[0]?.start ?? start;
  const end = plan.buckets.at(-1)?.end ?? begin;

  const pegsOf = new Map<string, Peg[]>();
  const inputs = new Map<string, Requirement[]>();
  const taken = new Map<string, number>();           // kind|supply(|co-product) -> pegged
  const supplyKey = (p: Peg) => p.supply_kind === "co_product" ? `co_product|${p.supply_id}|${reqById.get(p.requirement_id)!.product}` : `${p.supply_kind}|${p.supply_id}`;
  for (const p of pegs) {
    push(pegsOf, p.requirement_id, p);
    taken.set(supplyKey(p), (taken.get(supplyKey(p)) ?? 0) + p.qty);
  }
  for (const r of requirements) if (r.parent_order) push(inputs, r.parent_order, r);

  /** How a run's cost divides: the main product's share, and for each co-product its share and the quantity made. */
  const split = (id: string) => {
    const o = orders.get(id)!;
    const src = o.kind === "make" ? data.productionSourceById.get(o.source_id) : undefined;
    return { main: src ? mainShare(src) : 1,
      co: new Map((src?.co_products ?? []).map((c) => [c.product, { share: c.cost_share, made: (o.qty * c.qty) / src!.output_qty }])) };
  };

  const unabsorbed: Costs = {};
  const reasons: Costs = {};
  const leave = (v: Costs, reason: string, f = 1) => {
    add(unabsorbed, v, f);
    reasons[reason] = (reasons[reason] ?? 0) + total(v) * f;
  };

  // holding cost goes to what sat in stock: pegs by quantity x days from arrival to need, the rest to the horizon end
  const held = new Map<string, number>();
  const reqsAt = new Map<string, Requirement[]>();
  for (const r of requirements) push(reqsAt, `${r.location}|${r.product}`, r);
  const receiptsAt = new Map<string, typeof plan.receipts>();
  for (const r of plan.receipts) push(receiptsAt, `${r.location}|${r.product}`, r);
  const coProductsAt = new Map<string, [string, string, number, string][]>();
  for (const o of plan.orders) {
    if (o.kind !== "make") continue;
    const src = data.productionSourceById.get(o.source_id);
    for (const c of src?.co_products ?? []) {
      const made = (o.qty * c.qty) / src!.output_qty;
      if (made > 1e-9) push(coProductsAt, `${o.location}|${c.product}`, [o.id, c.product, made, o.available_date]);
    }
  }
  const arrives = (p: Peg) => p.supply_kind === "order" || p.supply_kind === "co_product" ? orders.get(p.supply_id)!.available_date
    : p.supply_kind === "receipt" ? receiptDate.get(p.supply_id) ?? begin : begin;
  for (const [key, n] of nodes) {
    const holding = n.buckets.reduce((s, b) => s + b.holding_cost, 0);
    if (holding <= 0) continue;
    const weights: [string | null, number][] = [];
    for (const r of reqsAt.get(key) ?? []) for (const p of pegsOf.get(r.id) ?? []) weights.push([r.id, p.qty * days(arrives(p), r.date)]);
    const supply: [string, number, string][] = [
      [`on_hand|OH:${n.location}:${n.product}`, n.on_hand, begin],
      ...(receiptsAt.get(key) ?? []).map((r): [string, number, string] => [`receipt|${r.id}`, r.qty, r.date]),
      ...n.order_ids.map((id): [string, number, string] => [`order|${id}`, orders.get(id)!.qty, orders.get(id)!.available_date]),
      ...(coProductsAt.get(key) ?? []).map(([id, prod, made, avail]): [string, number, string] => [`co_product|${id}|${prod}`, made, avail]),
    ];
    for (const [k, qty, from] of supply) {
      const left = pegsLeft(k, qty);
      if (left > 1e-9) weights.push([null, left * days(from, end)]);
    }
    const sum = weights.reduce((s, [, w]) => s + w, 0);
    if (sum <= 0) leave({ holding }, "Stock left at the end of the plan");
    for (const [id, w] of sum > 0 ? weights : []) {
      if (id === null) leave({ holding: (holding * w) / sum }, "Stock left at the end of the plan");
      else held.set(id, (held.get(id) ?? 0) + (holding * w) / sum);
    }
  }
  function pegsLeft(key: string, qty: number) { return qty - (taken.get(key) ?? 0); }

  const full = new Map<string, Costs>();
  const carried = new Map<string, Costs>();
  const orderFull = (id: string): Costs => {
    const known = full.get(id);
    if (known) return known;
    const o = orders.get(id)!;
    const v: Costs = { ...o.costs };
    for (const r of inputs.get(id) ?? []) add(v, requirement(r));
    full.set(id, v);
    const { main, co } = split(id);
    const left = pegsLeft(`order|${id}`, o.qty);
    if (o.qty > 0 && left > 1e-9) leave(v, "Larger batches and safety stock", (main * left) / o.qty);
    for (const [product, { share, made }] of co) {
      const rest = pegsLeft(`co_product|${id}|${product}`, made);
      if (share > 0 && made > 0 && rest > 1e-9) leave(v, "Products made alongside that nothing needs", (share * rest) / made);
    }
    return v;
  };
  function requirement(r: Requirement): Costs {
    const known = carried.get(r.id);
    if (known) return known;
    const v: Costs = {};
    const value = nodes.get(`${r.location}|${r.product}`)?.unit_value ?? 0;
    for (const p of pegsOf.get(r.id) ?? []) {
      if (p.supply_kind === "order") {
        const o = orders.get(p.supply_id)!;
        if (o.qty > 0) add(v, orderFull(o.id), (split(o.id).main * p.qty) / o.qty);
      } else if (p.supply_kind === "co_product") {
        const c = split(p.supply_id).co.get(r.product);
        if (c && c.made > 0) add(v, orderFull(p.supply_id), (c.share * p.qty) / c.made);
      } else add(v, { [p.supply_kind === "receipt" ? "firm" : "stock"]: p.qty * value });
    }
    add(v, { holding: held.get(r.id) ?? 0 });
    carried.set(r.id, v);
    return v;
  }

  // make every order's cost known upstream first, without one deep call chain on long networks
  for (const o of [...plan.orders].sort((a, b) => a.start_date.localeCompare(b.start_date))) orderFull(o.id);
  const demand = new Map((ds.demand ?? []).map((d, i) => [`D:${d.id || `#${i}`}`, d]));
  const rows = new Map<string, ServeRow & { priced: boolean }>();
  for (const r of requirements) {
    const v = requirement(r);
    if (r.kind !== "forecast" && r.kind !== "sales_order") {
      if (!r.parent_order || !orders.has(r.parent_order)) leave(v, "Parts for orders already open");
      continue;
    }
    const key = `${r.location}|${r.product}`;
    let row = rows.get(key);
    if (!row) {
      const loc = data.locationById.get(r.location);
      rows.set(key, row = { location: r.location, location_type: loc?.type ?? "", region: (ds.locations ?? []).find((l) => l.id === r.location)?.region ?? "",
        product: r.product, demand: 0, served: 0, price: sellingPriceOf(ds, r.location, r.product), revenue: 0, costs: {}, plan_cost: 0,
        total_cost: 0, cost_per_unit: 0, margin: null, margin_pct: null, priced: false });
    }
    const served = (pegsOf.get(r.id) ?? []).reduce((s, p) => s + p.qty, 0);
    row.demand += r.qty;
    row.served += served;
    const source = demand.get(r.id) ?? demand.get(r.id.replace(/~[^~]*$/, ""));
    const price = sellingPriceOf(ds, r.location, r.product, source?.price);
    if (price !== null) {
      row.priced = true;
      row.revenue += served * price;
    }
    add(row.costs, v);
  }

  const raw = [...rows.values()];
  const k = plan.kpis;
  const sources: Costs = { holding: plan.nodes.reduce((s, n) => s + n.buckets.reduce((x, b) => x + b.holding_cost, 0), 0) };
  for (const o of plan.orders) add(sources, o.costs);
  const planned: Costs = { purchase: k.purchase_cost, production: k.production_cost, setup: k.setup_cost, ordering: k.ordering_cost,
    transport: k.transport_cost, handling: k.handling_cost, holding: k.holding_cost };
  const tolerance = 1e-6 * Math.max(1, Math.abs(k.total_cost));
  const lines = PLAN_COSTS.map((category) => {
    const served = raw.reduce((s, r) => s + (r.costs[category] ?? 0), 0);
    return { category, plan: planned[category], sources: sources[category] ?? 0, served, unabsorbed: unabsorbed[category] ?? 0,
      difference: planned[category] - served - (unabsorbed[category] ?? 0) };
  });
  const reconciled = lines.every((l) => Math.abs(l.difference) <= tolerance && Math.abs(l.plan - l.sources) <= tolerance)
    && Math.abs(lines.reduce((s, l) => s + l.plan, 0) - k.total_cost) <= tolerance;

  const serve = raw.map(({ priced, ...row }): ServeRow => {
    const planCost = total(row.costs);
    const all = Object.values(row.costs).reduce((s, x) => s + x, 0);
    const price = priced && row.served > 0 ? row.revenue / row.served : row.price;
    const margin = price === null ? null : row.revenue - all;
    return { ...row, price: price === null ? null : cent(price), revenue: cent(row.revenue),
      costs: Object.fromEntries(Object.entries(row.costs).map(([c, x]) => [c, cent(x)])), plan_cost: cent(planCost), total_cost: cent(all),
      cost_per_unit: row.served > 0 ? cent(all / row.served) : 0, margin: margin === null ? null : cent(margin),
      margin_pct: margin !== null && row.revenue > 0 ? Math.round((margin / row.revenue) * 10000) / 10000 : null };
  }).sort((a, b) => (a.region ?? "").localeCompare(b.region ?? "") || a.location.localeCompare(b.location) || a.product.localeCompare(b.product));

  return { serve, reconciliation: {
    lines: lines.map((l) => ({ category: l.category, plan: cent(l.plan), sources: cent(l.sources), served: cent(l.served), unabsorbed: cent(l.unabsorbed), difference: cent(l.difference) })),
    total_plan: cent(k.total_cost), total_served: cent(raw.reduce((s, r) => s + total(r.costs), 0)), total_unabsorbed: cent(total(unabsorbed)),
    reconciled, unabsorbed_reasons: Object.fromEntries(Object.entries(reasons).filter(([, v]) => Math.abs(v) > 1e-9).map(([r, v]) => [r, cent(v)])) } };
}
