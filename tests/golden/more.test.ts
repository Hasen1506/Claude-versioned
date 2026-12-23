// The third list of faults, 33 to 36: what is short goes where it helps, and a run starts when it can.
import assert from "node:assert/strict";
import test from "node:test";
import { addDays } from "../../server/engine/core.ts";
import { runSchedule } from "../../server/engine/schedule.ts";
import { answers, before, examples, lateInPlan, saved } from "./cases.ts";
import { T, base, buy, dem, lp, res, route } from "./fixtures.ts";

// ---- 33: 80 in stock and 40 more on a firm run, 50 of them on their way out to the depot. SO-1005 wants 70 on the 12th.
T("MORE-33 a promise saved before a transfer was made firm is still planned", [70, "2027-01-12"], () => answers(saved("crash-small"))["SO-1005/10"]);

// ---- 34: 100 F a day, each of one S. 450 S are there, W makes 100 a day from Monday. F uses 100 S a day, so the first 50 made on
// Monday are wanted on Friday: the run can start on Monday and all 500 are ready on Friday.
T("MORE-34 a run doesn't wait for the parts of its last day", { SO1: [500, "2027-01-01"] }, () => answers(saved("parts-in-stock")));
T("MORE-34-ONE nor for one part, when 499 are there", { SO1: [500, "2027-01-01"] }, () => { const ds = saved("parts-in-stock"); ds.location_products[1].on_hand = 499; return answers(ds); });
// Schedule says the same: the 50 S are wanted on Friday morning and made on Monday.
T("MORE-34-SCHEDULE and on Schedule those parts are wanted on its last day", { F: [0, "2027-01-01"], S: [0, "2026-12-28"] },
  () => Object.fromEntries(runSchedule(saved("parts-in-stock")).orders.map((o) => [o.product, [o.late_qty, o.finish_date]])));
// L makes G and F, W makes X and S, each at 100 a day. L: 1,900 G are 19 days, wanted Mon 25 Jan, the 21st working day; 150 F are a day and a
// half, wanted on the 26th, the 22nd: 20.5 days of work in 22. F needs 150 S, 100 are there, and the other 50 are half a day on
// W beside the 15 days for X, wanted on 18 Jan, the 16th working day. All of it fits.
T("MORE-34-WEEKS a run split over a gap is not a month long again", { SO1: 1500, SO2: 1900, SO3: 150 }, () => Object.fromEntries(Object.entries(answers(saved("weeks-late"))).map(([id, [onTime]]) => [id, onTime])));
T("MORE-34-FANS the fan factory is on time", 0, () => Math.round(lateInPlan(saved("fan-factory"))));
/** An order for 200 large fans in three days, before everyone else. */
const rush = () => { const ds = saved("fan-factory"); ds.demand.push(dem(200, "2027-01-07", { id: "RUSH", location: "CUS-N", product: "FAN-L", priority: 1 })); return ds; };
T("MORE-34-RUSH with a rush order no more is late than the 1,085 of before", "at most 1085", () => lateInPlan(rush()), (late) => late <= 1085);

// ---- 35: with the rush order 365 large fans are to be made, two rotors each: 0.2 h a fan is 40 a day and 80 rotors. 300 rotors are
// there and the winding line makes 100 a day, so the run can start on the first morning and never waits: half an hour to set up
// and 73 hours are ten working days with Fri 1 Jan, done on Fri 8 Jan. Before, the line stood still until 12 Jan and the run
// waited behind twelve of lower priority until 8 Feb.
T("MORE-35 the big urgent run goes first and the line does not wait", ["FAN-L", 365, "2026-12-28", "2027-01-08"], () => {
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
// 50 in stock, 50 more in 14 days. TRUCK's 50 were wanted today and are two days on the road, so they are late whatever happens;
// HERE's 50 are wanted here tomorrow. On hand goes to HERE, and TRUCK's leave on the 18th and are there on the 20th.
T("MORE-36-ROAD goods don't go on a lorry that comes too late anyway while they could be in time here", { TRUCK: [0, "2027-01-20"], HERE: [50, "2027-01-05"] }, () => answers(base({ settings: { horizon_days: 56 },
  location_products: [lp({ on_hand: 50 }), lp({ location: "DC" })], purchasing_sources: [buy({ lead_time_days: 14 })], lanes: [{ id: "L", origin: "P", destination: "DC", products: ["FG"], modes: [{ mode: "truck", transit_days: 2 }] }],
  demand: [dem(50, "2027-01-04", { id: "TRUCK", location: "DC" }), dem(50, "2027-01-05", { id: "HERE" })] })));
// But not at any price: 100 come on 14 Jan. A wanted them on the 5th, B wants 100 on the 20th, and the next take until the 25th. If A
// waits, B is on time and A 11 days later still; A was first, gets them on the 14th, and B waits five days.
T("MORE-36-FIRST who is late already is not put off for weeks to save another a few days", { A: [0, "2027-01-14"], B: [0, "2027-01-25"] }, () => answers(saved("two-orders")));

// ---- No case and no example has more late than before the planner was changed. `right` are those where the answer of before was
// wrong, worked out by hand at the test named.
const right: Record<string, string> = {};
test("MORE-BEFORE no case and no example is later in the plan than it was", () => {
  const all = [...Object.keys(before.named).filter((n) => !examples().some(([e]) => e === n)).map((n): [string, any] => [n, saved(n)]), ...examples()];
  assert.equal(all.length, 28);
  const worse = all.filter(([n]) => !right[n]).map(([n, ds]) => [n, before.named[n][0], lateInPlan(ds)] as const).filter(([, was, now]) => now > was + 1); // whole units: a part of one rounds up
  assert.deepEqual(worse, []);
});
