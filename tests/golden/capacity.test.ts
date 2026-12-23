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
