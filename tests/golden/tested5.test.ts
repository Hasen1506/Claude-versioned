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
const each = { lot_sizing: { policy: "L4L" } }, weekdays = { calendars: [{ id: "C5", workdays: [0, 1, 2, 3, 4], holidays: [] }] }, settings = { default_calendar: "C5", horizon_days: 56, capacity_constrained: true };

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

// The part comes from several runs. The last of them was not held back itself, but stood on the machine behind one that was. A workshop of 30 orders, 8 h a day, Monday to Friday from Mon 1 Feb:
// F0 (M2) takes 2 A1. F1 (M1 twice) takes A0 and A1. F2 (M2, then M0) takes 2 A0. A0 (M0) and A1 (M2) take B1 each, and A0 and B1 (M2) R3. A day of waiting after A0 and B1. F1 and F2 are made for a week at a time, the rest per order. Wanted: 770 F0, 630 F1, 1310 F2, so 3250 A0, 2170 A1, and 5420 B1 less the 1974 in stock = 3446.
// R3: 3105 there, 2588 on Thu 4 Feb, the other 1003 ordered now and there on Tue 23 Feb.
// - Up to 12 Feb (190 F1, 130 F2, 50 F0): on Mon 1 A1 290 is 7.7 h on M2, A0 450 is 7.2 h on M0. On Wed 3 F0 and F2 are 5.3 h on M2, F1 8.1 h on M1, and F2 has its last 1.4 h on M0 on Thu 4. All in time.
// - All of B1, 55.2 h on M2: seven days, Thu 4 to Fri 12. A0 for the orders up to 17 March, 1797 more, is 28.8 h on M0, begun on what is left of the stock and done by Thu 18.
// - 23 Feb to 4 March, F1 60, F0 180, F2 260: M2 has 420 A1 (from the stock of B1), F0 and F2 to do from Mon 15, 11.2 + 5.3 + 6.9 h: three days. In time for 23 Feb, the first of them, with M1 and M0 after it.
// - All the rest, 540 F0, 380 F1 and 920 F2, is 78.5 h on M2 (1460 A1 39, F0 14.9, F2 24.6): ten days from Thu 18, done by Wed 3 March, those for 6 and 10 March first. The last 1003 A0, 16.1 h, are made by Thu 25 Feb. M1 and M0 have a day or two after it. So nobody is late. It was 420.
type Orders = [date: string, qty: number, priority?: number][];
const so = (product: string, list: Orders) => list.map(([date, qty, priority = 5], i) => dem(qty, `2027-${date}`, { id: `${product}-${i}`, product, priority }));
const on = (seq: number, resource: string, run_hours_per_unit: number, more = {}) => ({ seq, resource, run_hours_per_unit, setup_hours: 0, ...more });
const make = (product: string, operations: any[], ...components: [string, number][]) => ({ id: `K${product}`, location: "P", product, operations, components: components.map(([p, qty]) => ({ product: p, qty })) });
const wait = { queue_workdays: 1 };
const shop = (keep: number | undefined, production_sources: any[], on_hand: { [product: string]: number }, demand: any[]) => late(base({
  settings: { planning_start: "2027-02-01", horizon_days: 77, bucket: "week", default_calendar: "C5", capacity_constrained: true, ...(keep === undefined ? {} : { run_reserve_days: keep }) }, ...weekdays,
  products: ["F0", "F1", "F2", "A0", "A1", "B1", "R3"].map((id) => (id[0] === "F" ? { id, type: "FG", price: 100 } : { id, type: id === "R3" ? "RM" : "SFG" })), resources: ["M0", "M1", "M2"].map((id) => res({ id })), production_sources, demand,
  purchasing_sources: [{ id: "VR3", supplier: "SUP", location: "P", product: "R3", lead_time_days: 16, price: 1 }], receipts: [{ id: "PO-R3-0", kind: "purchase", location: "P", product: "R3", qty: 2588, due_date: "2027-02-04", source: "VR3" }],
  location_products: ["F0", "A0", "A1", "B1", "R3"].map((product) => lp({ product, on_hand: on_hand[product] ?? 0, ...each })) }));
const thirty = (keep?: number) => shop(keep, [make("F0", [on(10, "M2", 0.0267, { setup_hours: 0.5, alternatives: ["M0"] })], ["A1", 2]), make("F1", [on(10, "M1", 0.01602), on(20, "M1", 0.0267)], ["A0", 1], ["A1", 1]), make("F2", [on(10, "M2", 0.0267), on(20, "M0", 0.01068)], ["A0", 2]),
  make("A0", [on(10, "M0", 0.01602, wait)], ["B1", 1], ["R3", 1]), make("A1", [on(10, "M2", 0.0267)], ["B1", 1]), make("B1", [on(10, "M2", 0.01602, { setup_hours: 0.5, ...wait })], ["R3", 1])], { B1: 1974, R3: 3105 }, [
  ...so("F0", [["02-12", 50], ["02-24", 50], ["03-03", 130], ["03-06", 20], ["03-10", 100], ["03-12", 10], ["03-13", 140], ["03-14", 100], ["03-16", 110], ["03-20", 20], ["03-25", 40, 1]]),
  ...so("F1", [["02-10", 100], ["02-10", 90], ["02-23", 60], ["03-11", 110], ["03-11", 50], ["03-12", 70], ["04-04", 150]]),
  ...so("F2", [["02-11", 130], ["02-23", 120], ["02-27", 100], ["03-04", 40], ["03-10", 120], ["03-10", 130], ["03-15", 100], ["03-17", 130], ["03-24", 20], ["03-31", 120], ["04-01", 150], ["04-03", 150]])]);
for (const keep of [undefined, 0, 1, 2]) T(`SIX-HELD-PART from several runs, ${keep ?? "the usual"} day(s) in hand`, 0, () => thirty(keep));
// The same where what was held back in front of it made another product: following only the runs of the part itself doesn't find it. F1 has one step, F0 takes one A1, F2 waits a day after each step, only R3 is there: 2588 on 4 Feb.
// Wanted: 300 F0, 300 F1, 900 F2, so 2100 A0, 600 A1, 2700 B1 and 4800 R3, of which 2212 are ordered now and there on Tue 23 Feb.
// - F0 200 for 27 Feb and F1 100 for 23 Feb: B1 400 is 8 h on M2 from Thu 4, then 7 h more on M2, 2 h on M0 and 1 h on M1: done in the week of 8 Feb. R3 left: 2088.
// - F2 100 for 10 March, 100 for 24 March, 200 for 31 March: B1 800 and A0 800 are 16 h each, two days on M2, two on M0, done well before 23 Feb, and F2 is 4 h on either.
// - The rest from Wed 24 Feb: B1 1500, 30 h, by Mon 1 March; A0 1200, 24 h, by Thu 4; F2 500, 5 h on either, by Wed 10; F0 100 and F1 200 in between. The first of them is wanted on 16 March. Nobody is late.
const nine = () => shop(undefined, [make("F0", [on(10, "M2", 0.02, { alternatives: ["M0"] })], ["A1", 1]), make("F1", [on(10, "M1", 0.01)], ["A0", 1], ["A1", 1]), make("F2", [on(10, "M2", 0.01, wait), on(20, "M0", 0.01, wait)], ["A0", 2]),
  make("A0", [on(10, "M0", 0.02, wait)], ["B1", 1], ["R3", 1]), make("A1", [on(10, "M2", 0.01)], ["B1", 1]), make("B1", [on(10, "M2", 0.02)], ["R3", 1])], {}, [
  ...so("F0", [["02-27", 200], ["03-16", 100]]), ...so("F1", [["02-23", 100], ["04-04", 200]]), ...so("F2", [["03-10", 100], ["03-24", 100], ["03-31", 200], ["04-01", 200], ["04-03", 300]])]);
T("SIX-HELD-PART behind a run of something else that was held back", 0, nine);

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
const lane = [{ id: "L", origin: "P", destination: "DC", modes: [{ mode: "road", transit_days: 1 }] }], last = { location: "DC", id: "P" }, promise = [{ order: "P", ship_from: "DC", ship_date: "2027-01-29", date: "2027-01-29", qty: 8, method: "ctp" }];
const before = (n: number) => late(base({ ...weekdays, settings, products: [{ id: "FG", type: "FG", price: 100 }], resources: [res()], location_products: [lp(each), lp({ location: "DC", ...each })], lanes: lane, production_sources: [route({ lead_time_days: 3, operations: [step(10, "R1", 2)] })],
  demand: [...Array.from({ length: n }, (_, i) => dem(8, working(10 + i), { id: `D${i + 1}`, location: "DC" })), dem(8, "2027-01-29", last)], confirmations: promise }));
for (const [n, qty] of [[1, 0], [2, 0], [3, 0], [4, 0], [5, 0], [6, 0], [7, 8], [8, 16]]) T(`SIX-BEFORE ${n} order(s) before the one that was promised`, qty, () => before(n));
// Runs of 30 at least, here with a part S from a machine of its own, half an hour each, and work on every day. A run is 60 h, seven and a half days, and its S two days before it. With seven orders before P there are three runs: the first is done after nine and a half days, for D1 to D3, of
// which the first leaves on Thu 21; the second after 17, on Wed 20, for D4 to D7; the third after 24 and a half, on Thu 28, and P's goods leave that day. Nobody is late, and with fewer orders there is more time. The runs all had P's place because a piece of each was for P or stood behind it: 32, 40, 48 and 56 late.
const inLots = (n: number) => late(base({ settings: { horizon_days: 56, capacity_constrained: true }, products: [{ id: "FG", type: "FG", price: 100 }, { id: "S", type: "SFG" }], resources: [res(), res({ id: "R2" })], location_products: [lp({ lot_sizing: { policy: "L4L", min_qty: 30 } }), lp({ location: "DC", ...each }), lp({ product: "S" })], lanes: lane,
  production_sources: [route({ components: [{ product: "S", qty: 1 }], operations: [step(10, "R1", 2)] }), route({ id: "MS", product: "S", operations: [step(10, "R2", 0.5)] })],
  demand: [...Array.from({ length: n }, (_, i) => dem(8, new Date(Date.UTC(2027, 0, 29 - n + i)).toISOString().slice(0, 10), { id: `D${i + 1}`, location: "DC" })), dem(8, "2027-01-29", last)], confirmations: promise }));
for (const n of [1, 2, 3, 4, 5, 6, 7]) T(`SIX-BEFORE ${n} order(s) before the one that was promised, in runs of 30`, 0, () => inLots(n));
