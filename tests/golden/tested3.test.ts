// Faults found in draft #119, each worked out by hand, with a variant beside it.
// Mon 4 Jan 2027 is the first day. Machines work Monday to Friday, 6:00 to 14:00; one unit is one hour's work unless a case says otherwise.
import { applySchedule, runSchedule } from "../../server/engine/schedule.ts";
import { computePlanBundle } from "../../server/engine/core.ts";
import { firmOrders } from "../../server/engine/orders.ts";
import { base, buy, dem, lp, res, route, T } from "./fixtures.ts";

const five = (o: any = {}): any => base({ calendars: [{ id: "C5", workdays: [0, 1, 2, 3, 4], holidays: [] }], products: [{ id: "FG", type: "FG", price: 100 }], resources: [res()], location_products: [lp()], ...o, settings: { default_calendar: "C5", horizon_days: 56, ...o.settings } });
/** The day each customer has the last of an order by the plan, and how much of it comes too late. */
const has = (ds: any) => {
  const { requirements, reqCoverage } = computePlanBundle(ds);
  return Object.fromEntries(requirements.filter((r) => r.kind === "sales_order").map((r) => [r.id.slice(2), [reqCoverage.get(r.id)!.availDate, reqCoverage.get(r.id)!.lateQty]] as const).sort((a, b) => (a[0] < b[0] ? -1 : 1)));
};
const orders = (ds: any) => computePlanBundle(ds).plan.orders.map((o) => [o.kind, o.product, o.qty, o.available_date]).sort();
const codes = (ds: any, ...of: string[]) => [...new Set(computePlanBundle(ds).plan.exceptions.map((e) => e.code).filter((c) => of.includes(c)))].sort();

// ---- 2. stock without a batch keeps as long as the product does ----
// 50 are there on Mon 4 and keep 10 days: they are good until Thu 14. A wants 50 on Mon 25. A new purchase takes 30 days: Wed 3 Feb, so the 50 are late, and the 50 there are written off.
const old = (products: any[], more: any): any => five({ products, purchasing_sources: [buy({ product: more.part, lead_time_days: 30 })], demand: [dem(50, "2027-01-25", { id: "A" })], ...more });
T("LAST-SHELF-LIFE stock too old for a customer is not given to him", { A: ["2027-02-03", 50], buys: [["buy", "FG", 50, "2027-02-03"]], says: ["DEMAND_AT_RISK", "STOCK_EXPIRES"] }, () => {
  const ds = old([{ id: "FG", type: "FG", shelf_life_days: 10 }], { part: "FG", location_products: [lp({ on_hand: 50 })] });
  return { A: has(ds).A, buys: orders(ds), says: codes(ds, "DEMAND_AT_RISK", "STOCK_EXPIRES") };
});
// The variant: B wants 20 of them on Wed 6 and has them. Only 30 are left over, and A still needs all his 50 new.
T("LAST-SHELF-LIFE what is still good goes to who comes in time", { A: ["2027-02-03", 50], B: ["2027-01-06", 0] }, () =>
  has(old([{ id: "FG", type: "FG", shelf_life_days: 10 }], { part: "FG", location_products: [lp({ on_hand: 50 })], demand: [dem(50, "2027-01-25", { id: "A", priority: 1 }), dem(20, "2027-01-06", { id: "B", priority: 9 })] })));

// ---- 3. dates sent from the Schedule, when the last step is followed by a day of waiting ----
// 20 FG at 0.4 h are 8 h of Wed 6 and rest on Thu 7: there on Fri 8, when A wants them. The Schedule says so, the order it sends is for that day, and nothing is made twice.
// The variant rests two days: made on Tue 5.
for (const [rest, begins] of [[1, "2027-01-06"], [2, "2027-01-05"]] as const)
  T(`LAST-SENT-REST a run that rests ${rest} day(s) after its last step is sent for the day it is there`, { due: ["2027-01-08"], start: [begins], A: ["2027-01-08", 0], again: 0 }, () => {
    const ds = five({ settings: { run_reserve_days: 0 }, production_sources: [route({ operations: [{ seq: 10, resource: "R1", run_hours_per_unit: 0.4, queue_workdays: rest }] })], demand: [dem(20, "2027-01-08", { id: "A" })] }), sent = applySchedule(ds).dataset!;
    return { due: sent.receipts!.map((r) => r.due_date), start: sent.receipts!.map((r) => r.start_date), A: has(sent).A, again: computePlanBundle(sent).plan.orders.length };
  });

// ---- 4. made firm, the next morning ----
// 100 FG for Wed 6 and 40 for Wed 20, 20 at a time, need RM that is 10 days away: there on Thu 14, made from then on, the last of them later than Wed 20. All of it is made firm.
// The next morning nothing has been done yet, and nothing is asked for again: each purchase is still for the same run. The variant has a depot two days on.
const firmed = (depot: boolean) => {
  const ds = five({ products: [{ id: "FG", type: "FG" }, { id: "RM", type: "RM" }], location_products: [lp({ lot_sizing: { policy: "FIXED", fixed_qty: 20 } }), lp({ product: "RM" }), ...(depot ? [lp({ location: "DC" })] : [])], purchasing_sources: [buy({ product: "RM", lead_time_days: 10 })],
    production_sources: [route({ components: [{ product: "RM", qty: 1 }] })], lanes: depot ? [{ id: "L", origin: "P", destination: "DC", modes: [{ mode: "road", transit_days: 2 }] }] : [], demand: [dem(100, "2027-01-06", { id: "A", location: depot ? "DC" : "P" }), dem(40, "2027-01-20", { id: "B" })] });
  const firm = firmOrders(ds, { within_days: 60 }).dataset!, next = structuredClone(firm);
  next.settings.planning_start = "2027-01-05";
  return [firm, next].map((d) => computePlanBundle(d).plan.orders.length);
};
T("LAST-NEXT-MORNING what was made firm is not asked for again the next day", [[0, 0], [0, 0]], () => [firmed(false), firmed(true)]);

// ---- 5. a load that has left for the most part ----
// TO-1 brings 100 FG to DC, there on Fri 8. 95 have left P, 5 still have to, and P has none: a new purchase for them takes 14 days, Mon 18, and two days on the road, Wed 20. A wants 100 on Fri 8: 95 are there, 5 come late.
// The variants: of two customers only the one served last waits; and a load without a named lane, whose 5 are as many days late (Tue 5 to Mon 18 is 13 days: Thu 21), keeps the day of the 95 too.
const halfGone = (source: string | null, demand: any[]): any => five({ locations: [{ id: "P", type: "plant" }, { id: "DC", type: "dc" }, { id: "SUP", type: "supplier" }], lanes: [{ id: "L", origin: "P", destination: "DC", modes: [{ mode: "road", transit_days: 2 }] }], location_products: [lp(), lp({ location: "DC" })], purchasing_sources: [buy({ lead_time_days: 14 })],
  receipts: [{ id: "TO-1", kind: "transfer", location: "DC", product: "FG", qty: 100, ordered_qty: 100, start_date: "2027-01-05", due_date: "2027-01-08", source, reservations: [{ location: "P", product: "FG", qty: 5, date: "2027-01-05" }] }], demand });
const both = [dem(95, "2027-01-08", { id: "A", location: "DC", priority: 1 }), dem(5, "2027-01-08", { id: "B", location: "DC", priority: 9 })];
T("LAST-HALF-GONE what has left keeps its day when the last few have to wait", { A: ["2027-01-20", 5] }, () => has(halfGone("L", [dem(100, "2027-01-08", { id: "A", location: "DC" })])));
T("LAST-HALF-GONE only the customer served last waits", [{ A: ["2027-01-08", 0], B: ["2027-01-20", 5] }, { A: ["2027-01-08", 0], B: ["2027-01-21", 5] }], () => [has(halfGone("L", both)), has(halfGone(null, both))]);

// ---- 6. the smallest run ----
// 250 MOT are there, more take 28 days. FAN is made 200 at a time. WO-1 brings 200 FAN on Tue 12; 50 are wanted on Thu 7 and 200 on 15 Feb, so one more run is needed some day.
// A run now would take 200 MOT and leave 50 for the 100 PUMP wanted on Fri 8: the PUMP would wait until February. So the 50 FAN wait for WO-1, five days, and PUMP is in time.
const motors = (fan: number, there: number): any => five({ products: [{ id: "PUMP", type: "FG" }, { id: "FAN", type: "FG" }, { id: "MOT", type: "SFG" }], resources: [res(), res({ id: "R2" })], location_products: [lp({ product: "PUMP" }), lp({ product: "FAN" }), lp({ product: "MOT", on_hand: there })],
  production_sources: [["PUMP", "R1", 0], ["FAN", "R2", 200]].map(([product, resource, min_lot]: any) => route({ id: `M${product}`, product, min_lot, components: [{ product: "MOT", qty: 1 }], operations: [{ seq: 10, resource, run_hours_per_unit: 0.02 }] })), purchasing_sources: [buy({ product: "MOT", lead_time_days: 28 })],
  receipts: [{ id: "WO-1", kind: "production", location: "P", product: "FAN", qty: 200, start_date: "2027-01-12", due_date: "2027-01-12", source: "MFAN", reservations: [] }],
  demand: [dem(100, "2027-01-08", { id: "P", product: "PUMP", priority: 1 }), dem(fan, "2027-01-07", { id: "F", product: "FAN", priority: 9 }), dem(200, "2027-02-15", { id: "L", product: "FAN", priority: 5 })] });
T("LAST-SMALLEST-RUN a run that has to be 200 doesn't take the parts of a customer for the 50 that are wanted", { F: ["2027-01-12", 50], L: ["2027-02-15", 0], P: ["2027-01-08", 0] }, () => has(motors(50, 250)));
// The variant: with 300 MOT there is enough for both, and nobody waits.
T("LAST-SMALLEST-RUN with parts for both nobody waits", { F: ["2027-01-07", 0], L: ["2027-02-15", 0], P: ["2027-01-08", 0] }, () => has(motors(50, 300)));
