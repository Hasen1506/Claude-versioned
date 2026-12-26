// Small companies made up from a seed: the same seed always gives the same company.
import { addDays } from "../../server/engine/core.ts";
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
