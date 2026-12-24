// Small companies made up from a seed: the same seed always gives the same company.
import { addDays, computePlanBundle } from "../../server/engine/core.ts";
import { reservationsOf } from "../../server/engine/firm.ts";
import { commit } from "../../server/engine/promise/run.ts";
import { base, buy, dem, lp, res } from "./fixtures.ts";

export function dice(seed: number) {
  let s = (seed * 2654435761) >>> 0 || 1;
  const next = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
  const int = (from: number, to: number) => from + Math.floor(next() * (to - from + 1));
  const pick = <V>(list: V[]): V => list[int(0, list.length - 1)];
  return { int, pick, chance: (p: number) => next() < p };
}
export const shuffled = <V>(list: V[], d: ReturnType<typeof dice>): V[] => {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) { const j = d.int(0, i); [out[i], out[j]] = [out[j], out[i]]; }
  return out;
};

/** One to three products made on one or two machines from bought parts, sold at the plant and at a warehouse. */
export function company(seed: number): any {
  const d = dice(seed), made = ["AX", "BY", "CZ"].slice(0, d.int(1, 3)), parts = ["PQ", "RS"].slice(0, d.int(1, 2)), machines = ["R1", "R2"].slice(0, d.int(1, 2));
  const days = [...Array(20).keys()].map((i) => addDays("2027-01-04", i + 2 * Math.floor(i / 5))); // four working weeks
  return base({
    settings: { capacity_constrained: true, horizon_days: 56, lateness_allowed: true },
    products: [...made.map((id) => ({ id, type: "FG", price: 100 })), ...parts.map((id) => ({ id, type: "RM", price: 5 }))],
    resources: machines.map((id) => res({ id, hours_per_shift: d.pick([8, 8, 16]) })),
    location_products: [
      ...made.flatMap((product) => [lp({ product, on_hand: d.pick([0, 0, 20, 50]), lot_sizing: { policy: d.pick(["L4L", "L4L", "FIXED"]), fixed_qty: 60 } }), lp({ product, location: "DC", on_hand: d.pick([0, 0, 15]), lot_sizing: { policy: d.pick(["L4L", "POQ"]) } })]),
      ...parts.map((product) => lp({ product, on_hand: d.pick([0, 100, 200]), lot_sizing: { policy: "L4L", min_qty: d.pick([0, 0, 100]) } })),
    ],
    production_sources: made.map((product) => ({ id: "MK-" + product, location: "P", product, yield_rate: d.pick([1, 1, 0.8]),
      components: parts.filter(() => d.chance(0.7)).map((id) => ({ product: id, qty: d.int(1, 2) })),
      operations: [{ seq: 10, resource: d.pick(machines), run_hours_per_unit: d.pick([0.1, 0.2, 0.4]), setup_hours: d.pick([0, 0, 1]) }] })),
    purchasing_sources: parts.map((product) => buy({ id: "BUY-" + product, product, lead_time_days: d.pick([3, 7, 14]) })),
    lanes: [{ id: "P-DC", origin: "P", destination: "DC", products: null, modes: [{ mode: "truck", transit_days: d.int(1, 3), cost_per_unit: 1, default: true }] }],
    receipts: parts.filter(() => d.chance(0.4)).map((product, i) => ({ id: "PO-" + (i + 1), kind: "purchase", location: "P", product, qty: d.int(3, 12) * 10, due_date: d.pick(days.slice(0, 8)),
      source: "BUY-" + product, confirmed_date: d.chance(0.5) ? d.pick(days.slice(3, 12)) : null })),
    demand: [...Array(d.int(2, 8)).keys()].map((i) => dem(d.int(1, 12) * 10, d.pick(days), { id: "SO-" + (i + 1), product: d.pick(made), location: d.pick(["P", "P", "DC"]), priority: d.pick([5, 5, 1, 8]) })),
  });
}

/** The same companies with recipes that have no machine step, only a lead time in days; a half-finished product made on the
 *  same machines as what it goes into; and a machine that is shut for a few days. */
export function mixed(seed: number): any {
  const ds = company(seed), d = dice(seed + 5000), [first] = ds.production_sources;
  ds.settings.horizon_days = 84;
  for (const s of ds.production_sources) if (d.chance(0.35)) Object.assign(s, { operations: [], fixed_lead_time_workdays: d.int(1, 5) });
  if (d.chance(0.6)) {
    ds.products.push({ id: "HF", type: "SFG", price: 20 });
    ds.location_products.push(lp({ product: "HF", on_hand: d.pick([0, 0, 40]), lot_sizing: { policy: "L4L" } }));
    ds.production_sources.push({ id: "MK-HF", location: "P", product: "HF", yield_rate: 1, components: [], operations: [{ seq: 10, resource: "R1", run_hours_per_unit: d.pick([0.1, 0.2]) }] });
    first.components.push({ product: "HF", qty: 1 });
  }
  if (d.chance(0.4)) Object.assign(ds, { calendars: [{ id: "SHUT", holidays: ["2027-01-04", "2027-01-05"] }], resources: ds.resources.map((r: any, i: number) => (i ? r : { ...r, calendar: "SHUT" })) });
  return ds;
}

/** The same companies a while in use: shops of their own served from the plant and the warehouse, a forecast beside the orders,
 *  dates promised to customers, and part of what the plan proposed already released: runs, transfers on the road, purchases. */
export function inUse(seed: number): any {
  const ds = mixed(seed), d = dice(seed + 9000), made: string[] = ds.production_sources.map((s: any) => s.product).filter((p: string) => p !== "HF");
  const days = [...Array(20).keys()].map((i) => addDays("2027-01-04", i + 2 * Math.floor(i / 5)));
  ds.locations.push({ id: "C1", type: "customer" }, { id: "C2", type: "customer" });
  const lane = (origin: string, destination: string) => ({ id: `${origin}-${destination}`, origin, destination, products: null, modes: [{ mode: "truck", transit_days: d.int(1, 2), cost_per_unit: 1, default: true }] });
  ds.lanes.push(lane("P", "C1"), lane("DC", "C2"));
  for (const x of ds.demand) if (d.chance(0.5)) x.location = x.location === "DC" ? "C2" : "C1";
  for (let i = 0; i < d.int(1, 3); i++) ds.demand.push(dem(d.int(1, 6) * 10, d.pick(days), { id: "FC-" + (i + 1), kind: "forecast", product: d.pick(made), location: d.pick(["P", "DC", "C1", "C2"]) }));
  const promised = d.chance(0.7) ? commit(ds)[0] as any : ds, { plan, requirements } = computePlanBundle(promised), nth = { make: 0, buy: 0, transfer: 0 };
  const firm = plan.orders.filter((o) => o.start_date <= "2027-01-08" && d.chance(0.5)).map((o) => ({
    id: { make: "WO-", buy: "PO-9", transfer: "STO-" }[o.kind] + ++nth[o.kind], kind: { make: "production", buy: "purchase", transfer: "transfer" }[o.kind], location: o.location, product: o.product,
    qty: o.qty, ordered_qty: o.qty, start_date: o.start_date, due_date: o.due_date, source: o.source_id, reservations: o.kind === "buy" ? [] : reservationsOf(requirements, o.id, (r) => r.date, o.start_date), step_resources: o.step_resources, sales_order: null,
  }));
  return { ...promised, receipts: [...promised.receipts, ...firm] };
}

/** Two or three products of two stages: what is made in between takes the same bought parts as the product it goes into. */
export function twoStages(seed: number): any {
  const d = dice(seed + 20000), made = ["AX", "BY", "CZ"].slice(0, d.int(1, 3)), half = ["HF", "KG"].slice(0, d.int(1, 2)), parts = ["PQ", "RS"].slice(0, d.int(1, 2)), machines = ["R1", "R2", "R3"].slice(0, d.int(1, 3));
  const days = [...Array(20).keys()].map((i) => addDays("2027-01-04", i + 2 * Math.floor(i / 5)));
  const step = () => [{ seq: 10, resource: d.pick(machines), run_hours_per_unit: d.pick([0.05, 0.1, 0.2]), setup_hours: d.pick([0, 0, 1]) }];
  const some = (from: string[]) => { const x = from.filter(() => d.chance(0.6)); return (x.length ? x : [d.pick(from)]).map((product) => ({ product, qty: d.int(1, 2) })); };
  return base({
    settings: { capacity_constrained: true, horizon_days: 84 },
    products: [...made.map((id) => ({ id, type: "FG", price: 100 })), ...half.map((id) => ({ id, type: "SFG", price: 20 })), ...parts.map((id) => ({ id, type: "RM", price: 5 }))],
    resources: machines.map((id) => res({ id })),
    location_products: [...made.map((product) => lp({ product, on_hand: d.pick([0, 0, 20]), lot_sizing: { policy: "L4L" } })), ...half.map((product) => lp({ product, on_hand: d.pick([0, 0, 50]), lot_sizing: { policy: "L4L" } })),
      ...parts.map((product) => lp({ product, on_hand: d.pick([0, 50, 100, 200]), lot_sizing: { policy: "L4L" } }))],
    production_sources: [...half.map((product) => ({ id: "MK-" + product, location: "P", product, yield_rate: 1, components: some(parts), operations: step() })),
      ...made.map((product) => ({ id: "MK-" + product, location: "P", product, yield_rate: 1, components: [...some(half), ...some(parts)], operations: step() }))],
    purchasing_sources: parts.map((product) => buy({ id: "BUY-" + product, product, lead_time_days: d.pick([3, 7, 14]) })),
    receipts: parts.filter(() => d.chance(0.4)).map((product, i) => ({ id: "PO-" + (i + 1), kind: "purchase", location: "P", product, qty: d.int(3, 12) * 10, due_date: d.pick(days.slice(0, 8)), source: "BUY-" + product })),
    demand: [...Array(d.int(2, 7)).keys()].map((i) => dem(d.int(1, 10) * 10, d.pick(days), { id: "SO-" + (i + 1), product: d.pick(made), priority: d.pick([5, 5, 1, 8]) })),
  });
}

/** A small workshop as people really set one up: one or two lines, some products without a machine step (also with "days to make" 0), half-finished
 *  goods, parts on the way late, a line that is shut for days, order rules, urgent orders beside others, and a forecast. */
export function workshop(seed: number): any {
  const d = dice(seed + 40000), made = ["F0", "F1", "F2"].slice(0, d.int(1, 3)), parts = ["R0", "R1", "R2"].slice(0, d.int(1, 3)), half = d.chance(0.6), lines = ["L", "L2"].slice(0, d.int(1, 2));
  const rule = () => d.pick([{ policy: "L4L" }, { policy: "L4L" }, { policy: "L4L" }, { policy: "FIXED", fixed_qty: d.int(4, 12) * 10 }, { policy: "POQ", periods: d.int(1, 3) }, { policy: "L4L", min_qty: 50 }, { policy: "L4L", rounding_qty: 25 }]);
  const safety = () => (d.chance(0.2) ? { safety_stock: { method: "fixed", qty: d.int(1, 3) * 10 } } : {}), day = (n: number) => addDays("2027-01-04", n);
  const some = (from: string[]) => { const x = from.filter(() => d.chance(0.6)); return (x.length ? x : [d.pick(from)]).map((product) => ({ product, qty: d.int(1, 3) })); };
  const work = () => (d.chance(0.25) ? { operations: [], fixed_lead_time_workdays: d.int(0, 2) } : { operations: [{ seq: 10, resource: d.pick(lines), setup_hours: d.pick([0, 0, 1]), run_hours_per_unit: d.pick([0.04, 0.06, 0.1, 0.2]) }], ...(d.chance(0.15) ? { fixed_lead_time_workdays: d.int(0, 1) } : {}) });
  const calendar = d.pick([[0, 1, 2, 3, 4], [0, 1, 2, 3, 4], [0, 1, 2, 3, 4, 5]]);
  return base({
    settings: { capacity_constrained: d.chance(0.85), horizon_days: 70, default_calendar: "WD" }, calendars: [{ id: "WD", workdays: calendar, holidays: [] }],
    products: [...made.map((id) => ({ id, type: "FG", price: 100 })), ...parts.map((id) => ({ id, type: "RM" })), ...(half ? [{ id: "S", type: "SFG" }] : [])],
    resources: lines.map((id) => res({ id, ...(d.chance(0.2) ? { overtime_hours_per_day: 2 } : {}), ...(d.chance(0.3) ? { capacity_changes: [((a) => ({ valid_from: day(a), valid_to: day(a + d.int(1, 4)), units: 0 }))(d.int(0, 20))] } : {}) })),
    location_products: [...made.map((product) => lp({ product, on_hand: d.pick([0, 0, 0, 40]), lot_sizing: rule(), ...safety() })), ...parts.map((product) => lp({ product, on_hand: d.pick([0, 0, 100, 180]), lot_sizing: rule(), ...safety() })),
      ...(half ? [lp({ product: "S", on_hand: d.pick([0, 67]), lot_sizing: { policy: "L4L" } })] : [])],
    production_sources: [...made.map((product) => ({ id: "M-" + product, location: "P", product, components: some([...parts, ...(half ? ["S"] : [])]), ...work() })), ...(half ? [{ id: "M-S", location: "P", product: "S", components: some(parts), ...work() }] : [])],
    purchasing_sources: parts.map((product) => buy({ id: "B-" + product, product, lead_time_days: d.pick([3, 5, 8, 13, 18]), price: 1 })),
    receipts: parts.filter(() => d.chance(0.4)).map((product, i) => ({ id: "PO-" + (i + 1), kind: "purchase", location: "P", product, qty: d.int(3, 34) * 10, due_date: day(d.int(0, 27)), source: "B-" + product })),
    demand: made.flatMap((product) => [...Array(d.int(1, 6)).keys()].flatMap((w) => [
      ...(d.chance(0.85) ? [dem(d.int(3, 22) * 10, day(w * 7 + d.int(1, 6)), { id: `SO-${product}-${w}`, product, priority: d.pick([5, 5, 5, 3, 9, 1]) })] : []),
      ...(d.chance(0.25) ? [dem(d.int(3, 10) * 10, day(w * 7), { id: `FC-${product}-${w}`, kind: "forecast", product, period_days: 7, priority: 5 })] : [])])),
  });
}
