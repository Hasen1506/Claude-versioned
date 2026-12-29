// The third list of faults, 33 to 44: what is short goes where it helps, a run starts when it can, and a promise says what the plan does.
import assert from "node:assert/strict";
import test from "node:test";
import { addDays, computePlanBundle, runPlan } from "../../server/engine/core.ts";
import { runSchedule } from "../../server/engine/schedule.ts";
import { runPromise } from "../../server/engine/planning.ts";
import { salesOrder } from "../../server/engine/orders.ts";
import { answers, before, examples, lateInPlan, lateOnPromise, promises, saved } from "./cases.ts";
import { T, base, buy, dem, lp, res, route } from "./fixtures.ts";

// ---- 33: 80 in stock, 50 of them on their way out to the depot: 30 are free. The firm run of 60 is due on Tue 5 Jan, but its motors come on
// Thu 14 Jan and it takes until the 15th. SO-1005 was promised 70 for the 12th, a day on the road: it has the 30 then and the other 40 on the 16th, and the plan says why.
T("MORE-33 a promise saved before a transfer was made firm is still planned, as far as there are goods", [[30, "2027-01-16"], true], () => {
  const ds = saved("crash-small");
  return [answers(ds)["SO-1005/10"], computePlanBundle(ds).plan.exceptions.some((e) => e.code === "FIRM_PARTS_LATE" && e.order_id === "WO-0002")];
});

// ---- 34: 100 F a day, each of one S. 450 S are there, W makes 100 a day from Monday. F uses 100 S a day, so the first 50 made on
// Monday are wanted on Friday: the run can start on Monday and all 500 are ready on Friday.
T("MORE-34 a run doesn't wait for the parts of its last day", { SO1: [500, "2027-01-01"] }, () => answers(saved("parts-in-stock")));
T("MORE-34-ONE nor for one part, when 499 are there", { SO1: [500, "2027-01-01"] }, () => { const ds = saved("parts-in-stock"); ds.location_products[1].on_hand = 499; return answers(ds); });
// Schedule says the same: the 50 S are wanted on Friday morning and made on Monday.
T("MORE-34-SCHEDULE and on Schedule those parts are wanted on its last day", { F: [0, "2027-01-01"], S: [0, "2026-12-28"] },
  () => Object.fromEntries(runSchedule(saved("parts-in-stock")).orders.map((o) => [o.product, [o.late_qty, o.finish_date]])));
// L makes G and F, W makes X and S, each at 100 a day. L: 1,900 G are 19 days, wanted Mon 25 Jan, the 21st working day; 150 F are a day and a
// half, wanted on the 26th, the 22nd: 20.5 days of work in 22. F has a lead time of two days, so its work has to begin sooner than two runs back to back would say. F needs
// 150 S, 100 are there, and the other 50 are half a day on W beside the 15 days for X, wanted on 18 Jan, the 16th working day. All of it fits.
T("MORE-34-WEEKS a run split over a gap is not a month long again", { SO1: 1500, SO2: 1900, SO3: 150 }, () => Object.fromEntries(Object.entries(answers(saved("weeks-late"))).map(([id, [onTime]]) => [id, onTime])));
T("MORE-34-FANS the fan factory is on time", 0, () => Math.round(lateInPlan(saved("fan-factory"))));
/** An order for 200 large fans in three days, before everyone else. */
const rush = () => { const ds = saved("fan-factory"); ds.demand.push(dem(200, "2027-01-07", { id: "RUSH", location: "CUS-N", product: "FAN-L", priority: 1 })); return ds; };
// 200 for the 7th. The depot has 130 and the orders before it take 30 + 25 + 35: 40 are left. 30 are at the factory, and the rotors there make 150 by Thu 31 Dec
// (MORE-35): 220. Two days on the road to the depot and one to the customer: all 200 are there on the 7th.
T("MORE-34-RUSH the rush order is in time", [200, "2027-01-07"], () => answers(rush()).RUSH);

// ---- 35: with the rush order 365 large fans are to be made, two rotors each: 0.2 h a fan is 40 a day and 80 rotors. 300 rotors are
// there and the winding line makes 100 a day, so the run can start on the first morning and never waits: half an hour to set up
// and the 150 fans they make are 30 hours: 30.5 hours are three days and 6.5 hours of Thu 31 Dec. The rest is a run of its own, when
// its rotors are wound. Before, the line stood still until 12 Jan and the run waited behind twelve of lower priority until 8 Feb.
T("MORE-35 the big urgent run goes first and the line does not wait", ["FAN-L", 150, "2026-12-28", "2026-12-31"], () => {
  const { ops, orders } = runSchedule(rush()), first = ops.filter((o) => o.resource === "ASM").sort((a, b) => a.setup_start - b.setup_start)[0];
  return [first.product, first.qty, addDays("2026-12-28", Math.floor(first.setup_start / 24)), orders.find((o) => o.id === first.order)!.finish_date];
});
// One machine, two products of 1 h a unit and one S each. 8 S are there on Mon 4 Jan, 8 more come on Mon 11 Jan. A's 8 are wanted on the 12th,
// B's 8 on the 5th. B goes first and takes the 8 that are there: B is done on the 4th and A, with the other 8, on the 11th.
T("MORE-35-PARTS the run that goes first uses what is there first", { A: ["2027-01-11", 0], B: ["2027-01-04", 0] }, () => Object.fromEntries(runSchedule(base({ settings: { capacity_constrained: true, horizon_days: 56 },
  products: [...["A", "B"].map((id) => ({ id, type: "FG", price: 100 })), { id: "RM", type: "RM", price: 10 }], resources: [res()], location_products: [lp({ product: "A" }), lp({ product: "B" }), lp({ product: "RM", on_hand: 8 })],
  purchasing_sources: [buy({ id: "PR", product: "RM", lead_time_days: 28 })], receipts: [{ id: "PO", kind: "purchase", location: "P", product: "RM", qty: 8, due_date: "2027-01-11", source: "PR" }],
  production_sources: ["A", "B"].map((product) => route({ id: "M" + product, product, components: [{ product: "RM", qty: 1 }] })), demand: [dem(8, "2027-01-12", { id: "SA", product: "A" }), dem(8, "2027-01-05", { id: "SB", product: "B" })],
})).orders.map((o) => [o.product, [o.finish_date, o.late_qty]])));

// ---- 36: a finished product needs one part and one half product, and the half product two of the same part: three in all. 170 parts are
// there and more take 14 days. 80 are wanted on Fri 8 Jan. Shared evenly the parts make 56 (168 parts); 24 are late. If the
// finished product takes its 80 first, 90 are left: 45 half products, and 45 on time.
const halves = (shifts: number) => base({ settings: { capacity_constrained: true, horizon_days: 56 }, products: [{ id: "FG", type: "FG", price: 100 }, { id: "HF", type: "SFG", price: 20 }, { id: "RM", type: "RM", price: 10 }],
  resources: [res({ shifts_per_day: shifts }), res({ id: "R2", shifts_per_day: shifts })], location_products: [lp(), lp({ product: "HF" }), lp({ product: "RM", on_hand: 170 })],
  purchasing_sources: [buy({ id: "PR", product: "RM", lead_time_days: 14 })], demand: [dem(80, "2027-01-08", { id: "A" })],
  production_sources: [route({ components: [{ product: "HF", qty: 1 }, { product: "RM", qty: 1 }], operations: [{ seq: 10, resource: "R1", run_hours_per_unit: 0.1 }] }),
    route({ id: "MH", product: "HF", components: [{ product: "RM", qty: 2 }], operations: [{ seq: 10, resource: "R2", run_hours_per_unit: 0.1 }] })] });
T("MORE-36 a product leaves its half product the parts it needs first", [56, 56], () => [1, 2].map((shifts) => answers(halves(shifts)).A[0]));
// 50 in stock, 50 more in 14 days. TRUCK's 50 are wanted today and are two days on the road, HERE's 50 are wanted here tomorrow. Scarce goods go by the date
// they are wanted, whoever is late: TRUCK has the stock, there on the 6th, and HERE waits for the 18th. Who should gain instead is said with the backorder segments.
T("MORE-36-ROAD scarce goods go by the date they are wanted, not by who could still be in time", { TRUCK: [0, "2027-01-06"], HERE: [0, "2027-01-18"] }, () => answers(base({ settings: { horizon_days: 56 },
  location_products: [lp({ on_hand: 50 }), lp({ location: "DC" })], purchasing_sources: [buy({ lead_time_days: 14 })], lanes: [{ id: "L", origin: "P", destination: "DC", products: ["FG"], modes: [{ mode: "truck", transit_days: 2 }] }],
  demand: [dem(50, "2027-01-04", { id: "TRUCK", location: "DC" }), dem(50, "2027-01-05", { id: "HERE" })] })));
// But not at any price: 100 come on 14 Jan. A wanted them on the 5th, B wants 100 on the 20th, and the next take until the 25th. If A
// waits, B is on time and A 11 days later still; A was first, gets them on the 14th, and B waits five days.
T("MORE-36-FIRST who is late already is not put off for weeks to save another a few days", { A: [0, "2027-01-14"], B: [0, "2027-01-25"] }, () => answers(saved("two-orders")));

// ---- 37: 100 in stock, bought in 21 days. B, an order, wants 100 on the 6th; a forecast wants 20 a day from the 4th. An order goes before a
// forecast, so B has its 100 on the 6th, whichever row comes first in the file and whether it was promised before or not.
T("MORE-37 an order goes before a forecast, saved or not and in any order of rows", [[100, "2027-01-06"], ["2027-01-06", 100], [100, "2027-01-06"], ["2027-01-06", 100]],
  () => ["order-then-99", "order-in-file"].flatMap((n) => [answers(saved(n)).B, promises(saved(n)).B[0]]));

// ---- 38: Promise dates says what the plan does. two-orders: as at MORE-36-FIRST.
// one-shortage: 80 at the depot, 100 at the plant a day away. B leaves the depot on Sun 10 or Fri 8 for the 11th and wants 120: 80 and 40 of the 100.
// The other 60 go to A by the 9th; its last 30 are bought today, 21 days: there on the 25th, at the depot on the 26th. 30 late is the least
// possible: 180 are there and 210 wanted.
T("MORE-38 two orders for one delivery are promised as they are planned", { A: [["2027-01-14", 100]], B: [["2027-01-25", 100]] }, () => promises(saved("two-orders")));
T("MORE-38-ONE one shortage is late once", { A: [["2027-01-09", 60], ["2027-01-26", 30]], B: [["2027-01-11", 120]] }, () => promises(saved("one-shortage")));
T("MORE-38-PLAN and so it is in the plan", [60, 120], () => { const a = answers(saved("one-shortage")); return [a.A[0], a.B[0]]; });

// ---- 39: 110 good until the 9th. S0 takes 60 on the spot on the 4th. S1 is two days to the depot and two more to the customer: 50 leave on the 4th and
// are there on the 8th, a day late and good for one more. S2 wants 10 on the 12th: they are gone by then, and nothing can be bought.
T("MORE-39 goods past their last day are nobody's", { S0: [["2027-01-04", 60]], S1: [["2027-01-08", 50]], S2: [] }, () => promises(saved("expired-door")));
// 200 good until the 12th, two days to the depot. E wants 100 there on the 11th: on time. L wants 100 on the 13th: a day too late for these goods, and there
// are no others. (Before, L was "on time" with goods a day past their last.)
T("MORE-39-EARLY only the order the goods are still good for gets them", [[["2027-01-11", 100]], []], () => { const p = promises(saved("early-order")); return [p.E, p.L]; });
T("MORE-39-EARLY-PLAN in the plan too", [100, 0], () => { const a = answers(saved("early-order")); return [a.E[0], a.L[0]]; });
// 200 good until the 11th. DEPOT wants 100 on the 11th: on time. FAR wants 100 on the 12th: the goods are no longer good. Bought today they are there on the
// 25th, two days to the depot and two to the customer: the 29th.
T("MORE-39-BUY and new goods are bought for the other", { DEPOT: [["2027-01-11", 100]], FAR: [["2027-01-29", 100]] }, () => promises(saved("expired-supplier")));
T("MORE-39-BUY-PLAN in the plan too", { DEPOT: [100, "2027-01-11"], FAR: [0, "2027-01-29"] }, () => answers(saved("expired-supplier")));

// ---- 40: OLD's 350 at 0.1 h are 35 h: five working days, Mon 4 to Fri 8 Jan and the 11th to spare. A forecast for 270 of another product wants the machine at once.
// OLD was promised for the 11th and keeps its hours.
T("MORE-40 a saved promise keeps its machine hours before a forecast", [[350, "2027-01-11"], [["2027-01-11", 350]], false],
  () => { const ds = saved("machine-promise"); return [answers(ds).OLD, promises(ds).OLD, runPromise(ds).orders[0].at_risk]; });

// ---- 41: 50 in stock, 50 more on order for the 14th, three days to buy. OLD has 50 promised for the 12th, NEW wants 50 on the 8th. Bought by the 5th another 50
// are there on the 8th: both on time, and the delivery of the 14th is not hoped for a few days sooner.
const both41 = () => { const ds = saved("old-promise"); return salesOrder(ds, { action: "accept", order: { id: "NEW", location: "P", product: "FG", qty: 50, date: "2027-01-08", priority: 5, kind: "sales_order" } } as any); };
T("MORE-41 a new order does not take what an older one was promised", { OLD: [50, "2027-01-12"], NEW: [50, "2027-01-08"] }, () => answers(both41().dataset));
T("MORE-41-BUY 50 more are bought for it", 50, () => runPlan(both41().dataset as any, true).orders.filter((o) => o.kind === "buy").reduce((t, o) => t + o.qty, 0));
T("MORE-41-NONE and there is nothing to warn of", [0, false], () => [runPromise(saved("old-promise"), "check", [{ id: "", location: "P", product: "FG", qty: 50, date: "2027-01-08", priority: 5, kind: "sales_order" }] as any).breaks.length, /makes/.test(both41().report.message)]);

// ---- 42: 30 in stock, wanted on 5 Jan, still not sent when the week of the 11th starts. It can go out on the 11th: 0 of 30 on time, six days late.
T("MORE-42 an order past its date is late in the plan as on Promise dates", { plan: [0, "2027-01-11"], late: 30, days: 6, home: [0, 30], promise: "late" }, () => {
  const ds = saved("past-order"), b = computePlanBundle(ds), c = b.reqCoverage.get("D:S")!, k = b.plan.kpis;
  return { plan: answers(ds).S, late: c.lateQty, days: c.delayDays, home: [k.on_time_qty, k.independent_demand], promise: runPromise(ds).orders[0].status };
});

// ---- 43: whole units only. After ED-49 replaced Math.max(5, ...) artifact orders in aerospace_mro_spares with realistic sparse demand,
// Dallas has 6 turbine blades (SO-BLADE-HPT-S2-1 wants 2 on May 6) and 3 actuators (SO-ACT-HYD-900-1 wants 1 on May 6), and Frankfurt has
// 14 sensors (SO-SENS-EGT-PRO-1 wants 2 on May 6, SO-SENS-EGT-PRO-2 wants 2 on May 13), all promised whole and on time.
// A synthetic fixture (MORE-43-SPLIT) preserves the original split-shortage whole-unit case (3 on hand, 5 wanted, 42-day lead time -> 3 now, 2 whole later).
const aero = () => examples().find(([n]) => n === "aerospace_mro_spares")![1];
T("MORE-43 the aerospace orders are promised in whole parts", [[["2026-05-06", 2]], [["2026-05-06", 1]], [["2026-05-13", 2]]],
  () => { const p = promises(aero()); return [p["SO-BLADE-HPT-S2-1"], p["SO-ACT-HYD-900-1"], p["SO-SENS-EGT-PRO-2"]]; });
T("MORE-43-SPLIT a short order for whole units splits into whole parts only", [["2026-05-06", 3], ["2026-06-15", 2]], () => {
  const ds = base({ settings: { planning_start: "2026-05-04", horizon_days: 63 }, products: [{ id: "ACT", type: "FG", base_uom: "EA", price: 100 }],
    location_products: [lp({ product: "ACT", on_hand: 3 })], purchasing_sources: [buy({ product: "ACT", lead_time_days: 42, moq: 2 })],
    demand: [dem(5, "2026-05-06", { id: "SO-ACT", product: "ACT" })] });
  return promises(ds)["SO-ACT"];
});
test("MORE-43-ALL in no example is part of a piece promised", () => {
  const pieces = new Set(["EA", "PCS", "NOS", "UNIT"]), parts: unknown[] = [];
  for (const [n, ds] of examples()) for (const [o, lines] of Object.entries(promises(ds))) {
    const uom = ds.products.find((p: any) => p.id === ds.demand.find((d: any) => d.id === o).product).base_uom?.toUpperCase();
    if (pieces.has(uom)) parts.push(...lines.filter(([, q]) => Math.abs(q - Math.round(q)) > 1e-6).map((l) => [n, o, l]));
  }
  assert.deepEqual(parts, []);
});

// ---- 44: 60 on the road to the depot, good until 24 Dec, there on the 26th: of no use to anybody. 60 wanted there on the 25th. Bought today (Mon 21) they are at the
// plant on the 24th and at the depot on the 26th: 60 to buy, a day late.
T("MORE-44 goods that are too old when they come are not counted on", { buy: 60, S1: [0, "2026-12-26"], promise: [["2026-12-26", 60]] }, () => { const ds = saved("road-too-late");
  return { buy: runPlan(ds, true).orders.filter((o) => o.kind === "buy").reduce((t, o) => t + o.qty, 0), S1: answers(ds).S1, promise: promises(ds).S1 }; });
// Good until the 26th they can be sold that day, so nothing is bought: they come a day late. The same as when they keep for weeks.
T("MORE-44-JUST what is good on the day it comes is", { buy: 0, S1: [0, "2026-12-26"] }, () => { const ds = saved("road-too-late"); ds.batches[0].expires_on = "2026-12-26";
  return { buy: runPlan(ds, true).orders.filter((o) => o.kind === "buy").reduce((t, o) => t + o.qty, 0), S1: answers(ds).S1 }; });

// ---- No case and no example has more late than before the planner was changed. `right` are those where the answer of before was
// wrong, worked out by hand at the test named.
const right: Record<string, string> = { "early-order": "MORE-39-EARLY", "expired-supplier": "MORE-39-BUY", "past-order": "MORE-42" };
// Kitchenware: the online shop's sales limit is 1,500 until 1 Nov, 900 of it are ordered for 9 Oct, so of the 800 for 20 Oct only 600 may go. The
// other 200 are late, which was not counted before.
const held: Record<string, number> = { kitchenware_network: 200 };
test("MORE-BEFORE no case and no example is later in the plan than it was", () => {
  const all = [...Object.keys(before.named).filter((n) => !examples().some(([e]) => e === n)).map((n): [string, any] => [n, saved(n)]), ...examples()];
  assert.equal(all.length, 30);
  const worse = all.filter(([n]) => !right[n]).map(([n, ds]) => [n, before.named[n][0] + (held[n] ?? 0), lateInPlan(ds)] as const).filter(([, was, now]) => now > was + 1); // whole units: a part of one rounds up
  assert.deepEqual(worse, []);
});
test("MORE-BEFORE-PROMISE nor on Promise dates", () => {
  const all = [...Object.keys(before.named).filter((n) => !examples().some(([e]) => e === n)).map((n): [string, any] => [n, saved(n)]), ...examples()];
  const worse = all.filter(([n]) => !right[n]).map(([n, ds]) => [n, before.named[n][1], lateOnPromise(ds)] as const).filter(([, was, now]) => now > was + 1);
  assert.deepEqual(worse, []);
});
