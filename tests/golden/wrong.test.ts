// Figures main has wrong too: one case for each fault of group B of the final list (90 to 96, 104, 116, 117, 122). Every expected value is worked out by hand
// in the comment above it. 4 January 2027 is a Monday, the first day of the plan.
import test from "node:test";
import assert from "node:assert/strict";
import { T, base, buy, dem, lp, res, route } from "./fixtures.ts";
import { answers, examples, lateInPlan, promises, saved } from "./cases.ts";
import { computePlanBundle } from "../../server/engine/core.ts";
import { postActual } from "../../server/engine/execution.ts";
import { commit, runEntry } from "../../server/engine/promise/run.ts";
import { firmOrders } from "../../server/engine/orders.ts";
import { buildSalesView, salesAction } from "../../server/engine/selling.ts";
import { lenient, validateDataset } from "../../server/engine/validate.ts";

// ---- 90: the 100 motors come on Mon 18 Jan, and the firm run was to start with them on Tue 5 Jan. A firm run keeps its date in the books, but
// it is not there before its parts: two days from the 18th it is ready on the 20th, and the customer, a day away, has it on the 21st. The plan warns that all 100 motors are late.
const partsLate = (ds: any) => computePlanBundle(ds).plan.exceptions.filter((e) => e.code === "FIRM_PARTS_LATE").map((e) => [e.order_id, e.severity, e.message.split(". ")[0]]);
T("WRONG-90 a firm run whose parts come late is warned about, and the customer gets the true date", [{ SO1: [0, "2027-01-21"] }, [["WO-1", "warning", "WO-1: 100.0 of MOTOR it needs come only on 2027-01-18"]]],
  () => { const ds = saved("firm-run-part-late"); return [answers(ds), partsLate(ds)]; });
// 60 of them were drawn from stock already: 40 are still to come.
T("WRONG-90-DRAWN what it has drawn already is not late", [["WO-1", "warning", "WO-1: 40.0 of MOTOR it needs come only on 2027-01-18"]], () => {
  const ds = saved("firm-run-part-late");
  ds.receipts[0].qty = ds.receipts[0].ordered_qty = ds.receipts[1].reservations[0].qty = 40;
  return partsLate(ds);
});
// All of them there on the morning it starts: nothing to warn about.
T("WRONG-90-THERE and nothing is said when they are there", [], () => { const ds = saved("firm-run-part-late"); ds.receipts[0].confirmed_date = "2027-01-05"; return partsLate(ds); });

// ---- 92: SO-2 wants 100. Promised, and saved: 20 from the depot and 80 from the factory, both leaving on Tue 5 Jan. SO-1 has the other 80 of the depot.
const list = (ds: any) => buildSalesView(ds).to_deliver.map((t) => [t.order, t.ship_from, t.qty, t.available, t.ship_date]);
T("WRONG-92 an order promised from two places is listed at both", [["SO-1", "DEPOT", 80, 80, "2027-01-05"], ["SO-2", "DEPOT", 20, 20, "2027-01-05"], ["SO-2", "PLANT", 80, 80, "2027-01-05"]],
  () => list(saved("split-promise")).sort((a, b) => String(a).localeCompare(String(b))));
// A delivery is made for each place. When the factory's 80 have left, the 20 of the depot are still to go, and from the depot.
T("WRONG-92-SHIP and shipped from both", [[["DEPOT", 80], ["DEPOT", 20], ["PLANT", 80]], [["SO-1", "DEPOT", 80], ["SO-2", "DEPOT", 20]]], () => {
  const ds = salesAction(saved("split-promise"), { action: "create_deliveries" }).dataset;
  const gone = postActual(saved("split-promise"), { action: "deliver", order: "SO-2", ship_from: "PLANT", qty: 80, date: "2027-01-04" }).dataset;
  return [ds.deliveries!.flatMap((d) => d.lines.map((l) => [d.ship_from, l.qty])).sort((a, b) => String(a[0]).localeCompare(String(b[0])) || Number(b[1]) - Number(a[1])), list(gone).map((x) => x.slice(0, 3))];
});

// ---- 94: nothing is promised yet. SO-2 is wanted on Sat 9 Jan, four days on the road: it leaves on Tue 5 Jan. SO-1 is wanted on Thu 7 Jan, a day away: it
// leaves on Wed 6 Jan. Both within three days of today, the 4th.
T("WRONG-94 without a saved promise an order leaves in time for the day it is wanted", [["SO-2", "P", 20, 20, "2027-01-05"], ["SO-1", "P", 10, 10, "2027-01-06"]], () => list(saved("shipping-list")));

// ---- 93: the motors have an order rule without its number of periods. There are 100 in stock and one order of 100 fans: all on time, nothing to buy.
// That goes for what the server plans, and for the company the page sends after the data check left out what isn't finished.
const page = (ds: any) => { // as the client does: what the check sets aside as a whole is not sent
  const aside = validateDataset(ds).set_aside.filter((a) => !a.rule);
  return { ...ds, location_products: ds.location_products.filter((_: any, i: number) => !aside.some((a) => a.collection === "location_products" && a.index === i)) };
};
T("WRONG-93 an order rule without its number costs the rule, not the stock", [{ SO1: [100, "2027-01-08"] }, [], ["lot_sizing.periods"]], () => {
  const ds = page(saved("order-rule-no-periods"));
  return [answers(lenient(ds).clean), computePlanBundle(ds).plan.orders.filter((o) => o.kind === "buy").map((o) => o.qty), validateDataset(ds).set_aside.map((a) => a.field)];
});

// ---- 122: 50 are wanted on Thu 14 Jan and 50 on Thu 21 Jan, bought in 3 days. The second purchase is made firm as planned, for the 21st. The first 50 are
// still to be ordered: a new order can be there on the 14th, and hoping that the firm one comes a week early leaves the customer waiting.
T("WRONG-122 a firm order is not counted on early when a new one can be in time", [{ S1: [50, "2027-01-14"], S2: [50, "2027-01-21"] }, 50], () => {
  const ds = base({ location_products: [lp()], purchasing_sources: [buy({ lead_time_days: 3 })], demand: [dem(50, "2027-01-14", { id: "S1" }), dem(50, "2027-01-21", { id: "S2" })],
    receipts: [{ id: "PO", kind: "purchase", location: "P", product: "FG", qty: 50, due_date: "2027-01-21", source: "PU" }] });
  return [answers(ds), computePlanBundle(ds).plan.orders.reduce((t, o) => t + o.qty, 0)];
});
// The machine makes 8 a day, and the depot is a day away. There a customer wants 8 B on Wed 6 Jan, at priority 7: they leave on
// Tuesday morning and have to be made today. The firm transfer takes 8 A on Tuesday to the depot, which has 8 and wants 16 in reserve. B goes first, and the
// reserve comes a day later.
T("WRONG-122-TURN new work for a firm order is only as urgent as what it is for", { SB: [8, "2027-01-06"] }, () => answers(base({
  products: ["A", "B"].map((id) => ({ id, type: "FG", price: 100 })), resources: [res()], settings: { capacity_constrained: true },
  production_sources: ["A", "B"].map((product) => route({ id: "M" + product, product })), lanes: [{ id: "L", origin: "P", destination: "DC", modes: [{ mode: "truck", transit_days: 1 }] }],
  location_products: [lp({ product: "A" }), lp({ product: "B" }), lp({ location: "DC", product: "A", on_hand: 8, safety_stock: { method: "fixed", qty: 16 } }), lp({ location: "DC", product: "B" })],
  receipts: [{ id: "TO", kind: "transfer", location: "DC", product: "A", qty: 8, start_date: "2027-01-05", due_date: "2027-01-06", source: "L", reservations: [{ location: "P", product: "A", date: "2027-01-05", qty: 8 }] }],
  demand: [dem(8, "2027-01-06", { id: "SB", location: "DC", product: "B", priority: 7 })] })));
// The two examples of the list: one planned transfer made firm just as it was planned makes nobody late who was in time.
for (const [name, id] of [["cpg_fresh_dairy", "TO-0001-01"], ["auto_tier1_ev", "TO-0002-02"]] as const) test(`WRONG-122 ${name}: ${id} made firm as planned makes nobody late`, () => {
  const ds = examples().find(([n]) => n === name)![1], plan = computePlanBundle(ds).plan;
  assert.ok(lateInPlan(firmOrders(ds, { ids: [id], plan_sha256: plan.firming_sha256 }).dataset!) <= lateInPlan(ds) + 1e-6);
});

// ---- A promise that is saved is kept. 50 in stock and parts for 100, made at 0.4 h each: 20 a day, 100 by Fri 8 Jan. It is made in runs of 60. 60 are wanted on the 14th and 120 on the 15th:
// the first run is for the 60, the 50 in stock are for the 120. The second run needs 120 parts, 80 are left, and a whole run is not begun without its parts: more come on Mon 18 Jan. 20 that day,
// 20 on the 19th, 20 on the 20th, and 10 of the third run on the 21st. Once these dates are saved the plan brings the same.
T("WRONG-KEPT the plan after saving the promises brings what was promised", [["S1 60@2027-01-14", "S2 50@2027-01-15 20@2027-01-18 20@2027-01-19 20@2027-01-20 10@2027-01-21"], []], () => {
  const ds = base({ settings: { capacity_constrained: true, horizon_days: 56 }, products: [{ id: "FG", type: "FG", price: 100 }, { id: "RM", type: "RM", price: 5 }], resources: [res()],
    location_products: [lp({ on_hand: 50, lot_sizing: { policy: "FIXED", fixed_qty: 60 } }), lp({ product: "RM", on_hand: 200 })], purchasing_sources: [buy({ id: "B", product: "RM", lead_time_days: 14 })],
    production_sources: [{ id: "MK", location: "P", product: "FG", components: [{ product: "RM", qty: 2 }], operations: [{ seq: 10, resource: "R1", run_hours_per_unit: 0.4 }] }],
    demand: [dem(120, "2027-01-15", { id: "S2", priority: 5 }), dem(60, "2027-01-14", { id: "S1", priority: 1 })] });
  const told = runEntry(ds).orders.map((o) => `${o.order} ${o.lines.map((l) => `${l.qty}@${l.ship_date}`).join(" ")}`).sort();
  return [told, runEntry(commit(ds)[0]).orders.filter((o) => o.at_risk).map((o) => o.order)];
});
