// What a change does to the plan, worked out by hand. P plans from Monday 2027-01-04 in weeks; one unit sells for 100.
import { applyWhatIfChips, runWhatIf } from "../../server/engine/analytics.ts";
import { runPlan } from "../../server/engine/core.ts";
import { T, base, buy, dem, lp, res, route, std } from "./fixtures.ts";

const row = (ds: any, chips: any[] = []) => runWhatIf(ds, [{ label: "today", chips: [] }, { label: "changed", chips }]).scenarios[1];
const capacity = (ds: any, chips: any[]) => (runPlan(applyWhatIfChips(ds, chips)) as any).resources[0].buckets[0].capacity_hours;
const buys = (ds: any, chips: any[]) => Math.round((runPlan(applyWhatIfChips(ds, chips)) as any).kpis.purchase_cost * 100) / 100;
const refused = (ds: any, chip: any) => { try { applyWhatIfChips(ds, [chip]); return false; } catch (e: any) { return e.status === 422; } };
// nothing supplies customer C, so everything asked for there is late
const owed = (rows: any[]) => base({ demand: rows.map((d) => ({ ...d, location: "C" })) });
const machine = (over: any = {}) => base({ resources: [res(over)], location_products: [lp()], production_sources: [route()], demand: [dem(10, "2027-01-18")] });

// 10 units × 100 = 1,000 at risk; 10 % dearer for this customer: 1,100
T("WHAT-01 a customer's price change reaches the sales value", 1100, () => row(owed([dem(10, "2027-01-18")]), [{ kind: "customer_price", customer: "C", pct: 10 }]).late_revenue);
// the order was taken at 80: 10 × 80 = 800
T("WHAT-02 an order counts at its own price", 800, () => row(owed([dem(10, "2027-01-18", { id: "S1", price: 80 })])).late_revenue);
// weeks start 4, 11, 18 and 25 January: what is due on Monday the 18th belongs to the third
T("WHAT-03 what is due on a Monday belongs to the week it starts", [0, 0, 1000, 0], () => row(owed([dem(10, "2027-01-18")])).at_risk);
// 3 orders of 2 units, 20 % more: 3 × 2.4 = 7.2 units × 100 = 720 (rounding each order to whole units changed nothing)
T("WHAT-04 small orders grow too", 720, () => row(owed([1, 2, 3].map((i) => dem(2, "2027-01-18", { id: `S${i}` }))), [{ kind: "demand", pct: 20, products: [] }]).late_revenue);
// 1,000 screws at 0.04 = 40; 5 % dearer 0.042 = 42
T("WHAT-05 a small purchase price moves", 42, () => buys(std({ purchasing_sources: [buy({ price: 0.04 })], demand: [dem(1000, "2027-01-18")] }), [{ kind: "supplier_price", pct: 5, products: [] }]));
// from 100 units on each costs 8 instead of 10: 100 × 8 = 800; 10 % dearer 880
T("WHAT-06 the price for larger quantities moves with it", [800, 880], () => [0, 10].map((pct) => buys(std({ purchasing_sources: [buy({ price: 10, price_scales: [{ from_qty: 100, price: 8 }] })], demand: [dem(100, "2027-01-18")] }), [{ kind: "supplier_price", pct, products: [] }])));
// 1,000 units at 1 USD, a dollar is 0.0113 of ours: 11.30; 10 % dearer 0.01243 each: 12.43
T("WHAT-07 a small exchange rate moves by the whole change", 12.43, () => buys(std({ settings: { fx_rates: { USD: 0.0113 } }, purchasing_sources: [buy({ price: 1, currency: "USD" })], demand: [dem(1000, "2027-01-18")] }), [{ kind: "fx", currency: "USD", pct: 10 }]));
// one shift from 06:00 to 14:00, five days: 40 h a week; a second one after it: 80 h
T("WHAT-08 another shift on a machine with its own hours", [40, 80], () => [[], [{ kind: "add_shift", resource: "R1" }]].map((c) => capacity(machine({ shifts: [{ name: "Early", start: "06:00", end: "14:00" }] }), c)));
// three shifts of eight hours are the whole day
T("WHAT-09 nobody gets a fourth shift of eight hours", [true, true], () => [
  machine({ shifts_per_day: 3, hours_per_shift: 8 }), machine({ shifts: [["06:00", "14:00"], ["14:00", "22:00"], ["22:00", "06:00"]].map(([start, end], i) => ({ name: `S${i}`, start, end })) }),
].map((ds) => refused(ds, { kind: "add_shift", resource: "R1" })));
// a comparison that says "no difference" has to mean it
T("WHAT-10 a change of something that isn't there is refused", [true, true, true, true, true], () => [
  { kind: "demand_pct", pct: 25 }, { kind: "supplier_out", supplier: "NOBODY" }, { kind: "machine_down", resource: "R9", days: 3 }, { kind: "demand", pct: "lots" }, { kind: "fx", currency: "XYZ", pct: 5 },
].map((c) => refused(machine(), c)));
