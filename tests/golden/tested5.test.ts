// The three faults found in draft #126 (A, B and C), each worked out by hand, with its variants.
// Mon 4 Jan 2027 is the first day. Machines work 8 hours a day, Monday to Friday unless a case says otherwise.
import { computePlanBundle } from "../../server/engine/core.ts";
import { commitPromise } from "../../server/engine/orders.ts";
import { examples } from "./cases.ts";
import { base, dem, lp, res, route, T } from "./fixtures.ts";

const late = (ds: any) => {
  const { requirements, reqCoverage } = computePlanBundle(ds);
  return Math.round(requirements.reduce((sum, r) => sum + (r.parent_order === null ? reqCoverage.get(r.id)?.lateQty ?? 0 : 0), 0) * 100) / 100;
};
const step = (seq: number, resource: string, run_hours_per_unit: number) => ({ seq, resource, run_hours_per_unit });
const weekdays = { calendars: [{ id: "C5", workdays: [0, 1, 2, 3, 4], holidays: [] }] }, settings = { default_calendar: "C5", horizon_days: 56, capacity_constrained: true };

// ---- A. a run that waits for a part, and the run that makes the part was held back ----
// A is made on R2, B and the part S for both on R1, 0.1 h each. A has a lead time of five working days, the others of one.
// 80 A and 260 B: R1 needs 8 h for A's S, 26 h for B's S and 26 h for B. That is 60 h: begun on Mon 4 it is all done on Wed 13. A's 8 h are on R2 the day after its S. A begun on Thu 14 at the latest is there on Thu 21, before Sat 23, and B is there
// before Fri 22. Nobody is late. 100 A and 260 B need 62 h of R1, done on Wed 13 too, and every other variant needs less.
// S for B was held back until it was only just in time for B, and a part of A waited for it: 20 to 60 late.
// `deep`: A takes T, and T, 0.05 h on R2, takes S. T for 80 is 4 h, a day more: A is begun on Fri 15 at the latest and there on Fri 22, before Mon 25.
const heldPart = (a: number, b: number, keep: number, A: string, B: string, deep = false) =>
  late(base({ ...weekdays, settings: { ...settings, run_reserve_days: keep }, products: [...["A", "B"].map((id) => ({ id, type: "FG", price: 100 })), { id: "S", type: "SFG" }, { id: "T", type: "SFG" }], resources: [res(), res({ id: "R2" })], location_products: ["A", "B", "S", "T"].map((product) => lp({ product })),
    production_sources: [route({ id: "MA", product: "A", lead_time_days: 5, components: [{ product: deep ? "T" : "S", qty: 1 }], operations: [step(10, "R2", 0.1)] }), route({ id: "MB", product: "B", lead_time_days: 1, components: [{ product: "S", qty: 1 }], operations: [step(10, "R1", 0.1)] }), route({ id: "MS", product: "S", lead_time_days: 1, operations: [step(10, "R1", 0.1)] }),
      ...(deep ? [route({ id: "MT", product: "T", lead_time_days: 1, components: [{ product: "S", qty: 1 }], operations: [step(10, "R2", 0.05)] })] : [])],
    demand: [dem(a, A, { id: "A", product: "A" }), dem(b, B, { id: "B", product: "B" })] }));
for (const [a, b, keep] of [[80, 260, 1], [60, 260, 1], [100, 260, 1], [80, 260, 2], [80, 200, 0], [80, 200, 1], [80, 240, 1]]) T(`SIX-HELD-PART ${a} and ${b}, ${keep} day(s) in hand`, 0, () => heldPart(a, b, keep, "2027-01-23", "2027-01-22"));
for (const keep of [0, 1, 2]) T(`SIX-HELD-PART 40 and 260 for one day, ${keep} day(s) in hand`, 0, () => heldPart(40, 260, keep, "2027-01-26", "2027-01-26"));
for (const a of [40, 60, 80]) T(`SIX-HELD-PART ${a} and 260, a part of a part`, 0, () => heldPart(a, 260, 0, "2027-01-25", "2027-01-25", true));

// ---- B. a promise that is kept anyway makes nobody wait ----
// The dairy example: everybody has their goods in time, so each order is promised for a day the plan reaches anyway. Saving the promises, all eight or any one of them, changes no day and leaves nobody late. All eight: 1,351 late, one alone: up to 13,381.
const dairy: any = examples().find(([name]) => name === "cpg_fresh_dairy")![1], told = commitPromise(dairy, "entry").dataset!.confirmations!, orders = [...new Set(told.map((c: any) => c.order))];
T("SIX-PROMISES the dairy example, nothing promised", [8, 0], () => [orders.length, late(dairy)]);
T("SIX-PROMISES the dairy example, all promised", 0, () => late({ ...dairy, confirmations: told }));
for (const id of orders) T(`SIX-PROMISES the dairy example, only ${id} promised`, 0, () => late({ ...dairy, confirmations: told.filter((c: any) => c.order === id) }));

// ---- C. an order promised for the last day, and one a day before it ----
// Every order is 8 FG, 2 h apiece, and a run of its own that comes in one go: two days on R1. Its goods are there three working days after the run begins, and a day later at the depot. So the first is at the depot on the 5th working day, the next on the 7th, and so on: the k-th on day 2k + 3.
// D1 is wanted on the 10th working day, D2 on the 11th, D7 on the 16th, D8 on the 17th; P is promised for the 20th, Fri 29. In the order of their days D1 to D6 are there on 5, 7, 9, 11, 13 and 15, in time. With one to six orders before it nobody is late.
// Seven: D7 is there on the 17th, a day late, and P on the 19th: 8 late. Eight: D7 as before, P on the 19th as promised, and D8 after it: 16 late (goods go by the day wanted, so D8 is not put in front of D7).
// P's run was planned back from its day before all the others, so it stood in front of them: 8 more for each order from D5 on.
const working = (n: number) => new Date(Date.UTC(2027, 0, 4 + Math.floor((n - 1) / 5) * 7 + ((n - 1) % 5))).toISOString().slice(0, 10);
const each = { lot_sizing: { policy: "L4L" } }, lane = [{ id: "L", origin: "P", destination: "DC", modes: [{ mode: "road", transit_days: 1 }] }], last = { location: "DC", id: "P" }, promise = [{ order: "P", ship_from: "DC", ship_date: "2027-01-29", date: "2027-01-29", qty: 8, method: "ctp" }];
const before = (n: number) => late(base({ ...weekdays, settings, products: [{ id: "FG", type: "FG", price: 100 }], resources: [res()], location_products: [lp(each), lp({ location: "DC", ...each })], lanes: lane, production_sources: [route({ lead_time_days: 3, operations: [step(10, "R1", 2)] })],
  demand: [...Array.from({ length: n }, (_, i) => dem(8, working(10 + i), { id: `D${i + 1}`, location: "DC" })), dem(8, "2027-01-29", last)], confirmations: promise }));
for (const [n, qty] of [[1, 0], [2, 0], [3, 0], [4, 0], [5, 0], [6, 0], [7, 8], [8, 16]]) T(`SIX-BEFORE ${n} order(s) before the one that was promised`, qty, () => before(n));
// Runs of 30 at least, here with a part S from a machine of its own, half an hour each, and work on every day. A run is 60 h, seven and a half days, and its S two days before it. With seven orders before P there are three runs: the first is done after nine and a half days, for D1 to D3, of
// which the first leaves on Thu 21; the second after 17, on Wed 20, for D4 to D7; the third after 24 and a half, on Thu 28, and P's goods leave that day. Nobody is late, and with fewer orders there is more time. The runs all had P's place because a piece of each was for P or stood behind it: 32, 40, 48 and 56 late.
const inLots = (n: number) => late(base({ settings: { horizon_days: 56, capacity_constrained: true }, products: [{ id: "FG", type: "FG", price: 100 }, { id: "S", type: "SFG" }], resources: [res(), res({ id: "R2" })], location_products: [lp({ lot_sizing: { policy: "L4L", min_qty: 30 } }), lp({ location: "DC", ...each }), lp({ product: "S" })], lanes: lane,
  production_sources: [route({ components: [{ product: "S", qty: 1 }], operations: [step(10, "R1", 2)] }), route({ id: "MS", product: "S", operations: [step(10, "R2", 0.5)] })],
  demand: [...Array.from({ length: n }, (_, i) => dem(8, new Date(Date.UTC(2027, 0, 29 - n + i)).toISOString().slice(0, 10), { id: `D${i + 1}`, location: "DC" })), dem(8, "2027-01-29", last)], confirmations: promise }));
for (const n of [1, 2, 3, 4, 5, 6, 7]) T(`SIX-BEFORE ${n} order(s) before the one that was promised, in runs of 30`, 0, () => inLots(n));
