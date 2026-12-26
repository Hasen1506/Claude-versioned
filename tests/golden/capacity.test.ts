// The capacity plan's CO₂ and the machine page's hours: only what the company entered counts. Worked by hand.
import { runSop } from "../../server/engine/sop.ts";
import { runPlan } from "../../server/engine/core.ts";
import { COLLECTIONS } from "../../scp/web/src/model/collections.ts";
import { T, base, buy, dem, lp, res, route } from "./fixtures.ts";

// Bought at P, sold at DC: 100 units must travel P to DC once. 28 days, one period.
const trip = (mode: any = {}, sop: any = {}) => base({
  purchasing_sources: [buy({ lead_time_days: 1 })], location_products: [lp({ on_hand: 100 }), lp({ location: "DC" })],
  lanes: [{ id: "P-DC", origin: "P", destination: "DC", products: null, modes: [{ mode: "truck_ftl", transit_days: 1, cost_per_unit: 1, default: true, ...mode }] }],
  demand: [dem(100, "2027-01-18", { location: "DC" })], sop,
});
const co2 = (ds: any) => (runSop(ds) as any).milp;

// 100 units × 0.4 kg = 40 kg. Nothing is added for making or buying, which nobody gave a figure for.
T("CAP-01 CO₂ is the units moved times the route's own figure", 40, () => co2(trip({ co2_kg_per_unit: 0.4 })).total_co2_kg);
T("CAP-02 without a figure on any route there is no CO₂ figure, not a guess", null, () => co2(trip()).total_co2_kg);
// A limit of 20 kg lets 20 ÷ 0.4 = 50 of the 100 units travel.
T("CAP-03 a CO₂ limit holds back what the limit allows no room for", 50, () => {
  const r: any = runSop(trip({ co2_kg_per_unit: 0.4 }, { co2_cap_kg: 20 }));
  return Math.round(r.demand[0].sales.reduce((a: number, b: number) => a + b, 0));
});

// One machine, one shift of 8 hours, no efficiency entered: 8 hours a day on the list and 8 in the plan, not 6.8.
T("CAP-04 the machine list shows the hours the plan uses", [8, 8], () => {
  const machine = res(), ds = base({ location_products: [lp()], resources: [machine], production_sources: [route()], demand: [dem(8, "2027-01-20")] });
  const col = COLLECTIONS.find((c) => c.key === "resources")!.columns.find((c) => c.label.startsWith("Capacity"))!;
  // the week of Mon 11 Jan has five working days
  return [col.get(machine as any), (runPlan(ds) as any).resources[0].buckets[1].capacity_hours / 5];
});

// Two products on one 8 h machine, an hour a unit, start Mon 4 Jan. A1: 80 units for Mon 18 Jan. B1: 8 units for Mon 11 Jan.
// The machine has ten days, 80 h, before the 18th and 88 h are asked for, so one of them runs into the 18th. Counted back
// from the 18th, A1's ten days begin on Tue 5 Jan. B1 is needed first, so it goes before them: made on Mon 4 Jan, the day Orders and the Schedule show. A1's
// last 8 units are finished on Mon 18, the day they are wanted, and go out that day. (Handed out by name, A1 took the first
// ten days and B1 was finished on the 18th, a week late.)
const two = (o: any = {}) => base({ settings: { capacity_constrained: true }, products: ["A1", "B1"].map((id) => ({ id, type: "FG" })),
  location_products: ["A1", "B1"].map((product) => lp({ product })), resources: [res()],
  production_sources: ["A1", "B1"].map((product) => route({ id: "MK-" + product, product })),
  demand: [dem(80, "2027-01-18", { product: "A1" }), dem(8, "2027-01-11", { product: "B1" })], ...o });
const ready = (ds: any) => ["A1", "B1"].map((id) => (runPlan(ds) as any).orders.find((o: any) => o.product === id && o.kind === "make").available_date);
T("CAP-05 machine hours go to what is needed first, not to the first name", ["2027-01-18", "2027-01-04"], () => ready(two()));
// The same, but B1 is sold at DC, one day away, on Tue 12 Jan: it leaves P on Mon 11, so it is needed there the same day as before and made the same day.
T("CAP-06 a product sold through a warehouse has the same claim on the machine", ["2027-01-18", "2027-01-04"], () => ready(two({
  location_products: [lp({ product: "A1" }), lp({ product: "B1" }), lp({ product: "B1", location: "DC" })],
  lanes: [{ id: "P-DC", origin: "P", destination: "DC", products: null, modes: [{ mode: "truck_ftl", transit_days: 1, cost_per_unit: 1, default: true }] }],
  demand: [dem(80, "2027-01-18", { product: "A1" }), dem(8, "2027-01-12", { product: "B1", location: "DC" })] })));
// Both are wanted today, Mon 4 Jan: 40 units of A1 as reserve, 8 of B1 for a customer. The customer's go first: made on Mon 4 and
// out the same day. The reserve takes Tue 5, Wed 6, Thu 7, Fri 8 and Mon 11: done that day.
T("CAP-07 on the same day an order goes before reserve stock", ["2027-01-11", "2027-01-04"], () => ready(two({
  location_products: [lp({ product: "A1", safety_stock: { method: "fixed", qty: 40 } }), lp({ product: "B1" })],
  demand: [dem(8, "2027-01-04", { product: "B1" })] })));
