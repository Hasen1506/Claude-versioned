// Unit values and order costs in company currency (port of scp/plan/costing.py).
import { nodeKey, nodeLoc, nodeProd, type Data, type LaneMode, type Node, type ProductionSource } from "./model.ts";
import type { NetworkGraph, SupplyOption } from "./network.ts";
import { planningMode, runHours, supplierLane } from "./leadtime.ts";
import { entering, mainShare, needs, typicalLot, unitNeed } from "./structure.ts";
import type { Day } from "./time.ts";

export function fx(ds: Data, currency: string | null): number {
  if (!currency || currency === ds.settings.currency) return 1;
  return ds.settings.fx_rates[currency] ?? 1;
}

/** The price a contract valid on `on` gives (the lowest when several apply), or null. */
export function contractPrice(ds: Data, supplier: string, location: string, product: string, on: Day,
  currency: string | null): number | null {
  let best: number | null = null;
  for (const k of ds.contracts) {
    if (k.supplier !== supplier || (k.location && k.location !== location) || !(k.valid_from <= on && on <= k.valid_to)) continue;
    if ((k.currency || ds.settings.currency) !== (currency || ds.settings.currency)) continue;
    const line = k.lines.find((x) => x.product === product);
    if (line && (best === null || line.price < best)) best = line.price;
  }
  return best;
}

export function freightPerUnit(ds: Data, mode: LaneMode, product: string): number {
  const p = ds.productById.get(product);
  return mode.cost_per_unit + (p?.weight_kg || 0) * mode.cost_per_kg + (p?.volume_m3 || 0) * mode.cost_per_m3;
}

/** Vehicles needed for one order (at least one). */
export function shipmentsNeeded(ds: Data, mode: LaneMode, product: string, qty: number): number {
  const p = ds.productById.get(product);
  let n = 1;
  if (p && mode.vehicle_capacity_kg && p.weight_kg) n = Math.max(n, (qty * p.weight_kg) / mode.vehicle_capacity_kg);
  if (p && mode.vehicle_capacity_m3 && p.volume_m3) n = Math.max(n, (qty * p.volume_m3) / mode.vehicle_capacity_m3);
  return Math.max(1, Math.ceil(n - 1e-9));
}

export const handling = (ds: Data, loc: string): number => ds.locationById.get(loc)?.handling_cost_per_unit ?? 0;

export function landedUnitCost(ds: Data, srcId: string): number {
  const pu = ds.purchasingSourceById.get(srcId)!;
  const lane = supplierLane(ds, pu.supplier, pu.location, pu.product);
  const freight = lane ? freightPerUnit(ds, planningMode(lane), pu.product) : 0;
  return pu.price * fx(ds, ds.priceCurrency(pu)) * (1 + pu.duty_rate) + freight + handling(ds, pu.location);
}

/** Variable make cost per good unit excluding materials. */
export function conversionUnitCost(ds: Data, srcId: string): number {
  const ps = ds.productionSourceById.get(srcId)!;
  const enter = entering(ps);
  const rate = (id: string | null) => (id ? ds.resourceById.get(id)?.cost_per_hour ?? 0 : 0);
  let total = 0;
  for (const op of ps.operations) {
    const perHour = op.run_hours_per_unit + (op.batch_qty ? op.batch_hours / op.batch_qty : 0);
    let perUnit = op.subcontract ? op.subcontract.cost_per_unit : 0;
    perUnit += perHour * rate(op.resource);
    perUnit += op.labor_hours_per_unit * rate(op.labor_resource);
    for (const t of op.tools) perUnit += perHour * rate(t);
    total += enter.get(op.seq)! * perUnit;
  }
  return total + ps.conversion_cost_per_unit;
}

/** What an hour of overtime costs on top of a normal one. A run's cost has every hour at the machine's normal rate
 *  already, so only the difference is added. */
export const overtimeExtra = (r: { cost_per_hour?: number | null; overtime_cost_per_hour?: number | null } | null | undefined): number =>
  Math.max(0, (r?.overtime_cost_per_hour ?? 0) - (r?.cost_per_hour ?? 0));

export function setupCost(ds: Data, srcId: string): number {
  return ds.productionSourceById.get(srcId)!.operations
    .reduce((s, op) => s + op.setup_hours * (ds.resourceById.get(op.resource ?? "")?.cost_per_hour ?? 0), 0);
}

/** [conversion, setup] for an order's actual quantity and the machines chosen. */
export function productionOrderCost(ds: Data, srcId: string, good: number,
  stepResources: Record<number, string> = {}): [number, number] {
  const ps = ds.productionSourceById.get(srcId)!;
  const enter = entering(ps);
  let conversion = good * ps.conversion_cost_per_unit;
  let setup = 0;
  for (const op of ps.operations) {
    const qty = good * enter.get(op.seq)!;
    if (op.subcontract) conversion += qty * op.subcontract.cost_per_unit;
    const opHours = runHours(op, qty);
    const machine = ds.resourceById.get(stepResources[op.seq] ?? op.resource ?? "");
    if (machine) {
      conversion += opHours * machine.cost_per_hour;
      setup += op.setup_hours * machine.cost_per_hour;
    }
    if (op.labor_resource) conversion += qty * op.labor_hours_per_unit * (ds.resourceById.get(op.labor_resource)?.cost_per_hour ?? 0);
    for (const t of op.tools) conversion += opHours * (ds.resourceById.get(t)?.cost_per_hour ?? 0);
  }
  return [conversion, setup];
}

/** What the job workers of a run charge for it: paid on their bill, when the work is back, not when the run starts. */
export function outsideCharge(ds: Data, srcId: string, good: number): { supplier: string; amount: number } | null {
  const ps = ds.productionSourceById.get(srcId), steps = (ps?.operations ?? []).filter((op) => op.subcontract);
  if (!steps.length) return null;
  const enter = entering(ps!);
  return { supplier: steps[0].subcontract!.supplier, amount: steps.reduce((t, op) => t + good * enter.get(op.seq)! * op.subcontract!.cost_per_unit, 0) };
}

/** What an order costs, planned or firm, by kind of cost: buying it, bringing it, making it, moving it. A firm purchase
 *  is at its own price; a planned one at the contract's or the source's price for the quantity on the day it is ordered. */
export function orderCost(ds: Data, o: { kind: "buy" | "make" | "transfer"; source: string; product: string; qty: number; on: Day; price?: number | null; steps?: Record<number, string> }): { costs: Record<string, number>; shipments: number | null } {
  const { qty } = o;
  if (o.kind === "make") {
    const [production, setup] = productionOrderCost(ds, o.source, qty, o.steps);
    return { costs: { production, setup }, shipments: null };
  }
  const moving = (mode: LaneMode, product: string) => {
    const shipments = shipmentsNeeded(ds, mode, product, qty);
    return { shipments, freight: qty * freightPerUnit(ds, mode, product) + shipments * mode.cost_per_shipment };
  };
  if (o.kind === "transfer") {
    const ln = ds.laneById.get(o.source)!, { shipments, freight } = moving(planningMode(ln), o.product);
    return { costs: { transport: freight, handling: ds.locationById.get(ln.destination)?.type === "customer" ? 0 : qty * handling(ds, ln.destination) }, shipments };
  }
  const pu = ds.purchasingSourceById.get(o.source)!, currency = ds.priceCurrency(pu);
  let base = o.price ?? contractPrice(ds, pu.supplier, pu.location, pu.product, o.on, currency);
  if (base === null) {
    base = pu.price;
    for (const s of pu.price_scales) if (qty + 1e-9 >= s.from_qty) base = s.price;
  }
  const lane = supplierLane(ds, pu.supplier, pu.location, pu.product), way = lane ? moving(planningMode(lane), pu.product) : null;
  return { costs: { purchase: qty * base * fx(ds, currency) * (1 + pu.duty_rate), transport: way?.freight ?? 0, ordering: pu.ordering_cost, handling: qty * handling(ds, pu.location) }, shipments: way?.shipments ?? null };
}

export const componentFactor = (ds: Data, srcId: string, component: string): number =>
  unitNeed(ds, ds.productionSourceById.get(srcId)!, component);

export interface Valuation { unitValue: Map<Node, number>; basis: Map<Node, string> }

const UNKNOWN = "No cost is known";

/** Unit value per node: the node's own, else the product's standard cost, else rolled up from its first source (including co-product producers before consumers). */
export function rollUp(ds: Data, g: NetworkGraph): Valuation {
  const value = new Map<Node, number>();
  const basis = new Map<Node, string>();
  const set = (n: Node, v: number, b: string) => {
    value.set(n, v);
    basis.set(n, b);
  };
  const derived: Node[] = [];
  for (const node of g.order) {
    const lp = ds.locationProductByKey.get(node);
    const p = ds.productById.get(nodeProd(node));
    if (lp && lp.unit_cost !== null) set(node, lp.unit_cost, "Entered for this place");
    else if (p && p.standard_cost !== null) set(node, p.standard_cost, "The product's standard cost");
    else derived.push(node);
  }
  const derivedSet = new Set(derived);
  const indeg = new Map<Node, number>(derived.map((n) => [n, 0]));
  const next = new Map<Node, Set<Node>>();
  const addEdge = (from: Node, to: Node) => {
    if (from === to || !derivedSet.has(from) || !derivedSet.has(to)) return;
    const list = next.get(from) ?? next.set(from, new Set()).get(from)!;
    if (!list.has(to)) {
      list.add(to);
      indeg.set(to, (indeg.get(to) ?? 0) + 1);
    }
  };
  for (const node of derived) {
    const opt = g.options.get(node)?.[0];
    if (!opt) continue;
    for (const up of opt.upstream) if (derivedSet.has(up)) addEdge(up, node);
    if (opt.kind === "make") {
      const ps = ds.productionSourceById.get(opt.source_id)!;
      for (const co of ps.co_products) {
        const cn = nodeKey(nodeLoc(node), co.product);
        if (derivedSet.has(cn) && !g.options.get(cn)?.[0]) addEdge(node, cn);
      }
    }
  }
  const byLlc = (a: Node, b: Node) => g.llc.get(b)! - g.llc.get(a)! || (a < b ? -1 : a > b ? 1 : 0);
  const ready = derived.filter((n) => (indeg.get(n) ?? 0) === 0).sort(byLlc);
  const ordered: Node[] = [];
  const emitted = new Set<Node>();
  while (ready.length) {
    const node = ready.shift()!;
    ordered.push(node);
    emitted.add(node);
    const outs = next.get(node);
    if (!outs) continue;
    let added = false;
    for (const to of outs) {
      const d = (indeg.get(to) ?? 0) - 1;
      indeg.set(to, d);
      if (d === 0) {
        ready.push(to);
        added = true;
      }
    }
    if (added) ready.sort(byLlc);
  }
  for (const node of derived.filter((n) => !emitted.has(n)).sort(byLlc)) ordered.push(node);
  for (const node of ordered) {
    if (value.has(node)) continue; // already valued as a co-product of its producer
    const opt = g.options.get(node)?.[0];
    if (!opt) {
      set(node, 0, UNKNOWN);
      continue;
    }
    set(node, optionUnitCost(ds, opt, value), `Worked out from what it costs to ${opt.kind === "transfer" ? "bring it here" : `${opt.kind} it`}`);
    if (opt.kind !== "make") continue;
    // co-products of the run are valued at their share of its cost, unless valued otherwise
    const ps = ds.productionSourceById.get(opt.source_id)!;
    const run = runCost(ds, ps, value);
    for (const co of ps.co_products) {
      const cn = nodeKey(nodeLoc(node), co.product);
      if (g.llc.has(cn) && (!basis.has(cn) || basis.get(cn) === UNKNOWN)) {
        const per = co.qty / ps.output_qty;
        set(cn, per > 0 ? (run * co.cost_share) / per : 0, "Its share of the run it comes out of");
      }
    }
  }
  return { unitValue: value, basis };
}

function runCost(ds: Data, ps: ProductionSource, value: Map<Node, number>): number {
  const lot = typicalLot(ps);
  const material = needs(ds, ps).reduce((s, n) =>
    s + (value.get(nodeKey(n.location || ps.location, n.product)) ?? 0) * (n.per_unit + n.per_order / lot), 0);
  return material + conversionUnitCost(ds, ps.id);
}

export function optionUnitCost(ds: Data, opt: SupplyOption, value: Map<Node, number>): number {
  if (opt.kind === "buy") return landedUnitCost(ds, opt.source_id);
  const prod = nodeProd(opt.node);
  if (opt.kind === "transfer") {
    const ln = ds.laneById.get(opt.source_id)!;
    return (value.get(nodeKey(ln.origin, prod)) ?? 0) + freightPerUnit(ds, planningMode(ln), prod) + handling(ds, nodeLoc(opt.node));
  }
  const ps = ds.productionSourceById.get(opt.source_id)!;
  return runCost(ds, ps, value) * mainShare(ps);
}

