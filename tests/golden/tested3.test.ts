// Faults found in draft #119, each worked out by hand, with a variant beside it.
// Mon 4 Jan 2027 is the first day. Machines work Monday to Friday, 6:00 to 14:00; one unit is one hour's work unless a case says otherwise.
import { applySchedule, runSchedule } from "../../server/engine/schedule.ts";
import { computePlanBundle } from "../../server/engine/core.ts";
import { commitPromise, firmOrders } from "../../server/engine/orders.ts";
import { runPromise } from "../../server/engine/planning.ts";
import { examples } from "./cases.ts";
import { twoStages, workshop } from "./random.ts";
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

// ---- 7. two depots, and a load for four weeks ----
// 80 are there, more come from the supplier in three weeks: Mon 25, on the road that night, Tue 26. D1 wants 20 on each of the Wednesdays 6, 13, 20 and 27, and has them brought four weeks at a time. D2 wants 40 on Wed 6.
// D2 gets its 40 and D1 20 for the 6th and 20 for the 13th: that is 80. The 20 for the 20th come on the 26th, late, and those for the 27th are in time. The variant: with 120 there, nobody is late.
const weeks = (there: number): any => five({ locations: [{ id: "P", type: "plant" }, { id: "D1", type: "dc" }, { id: "D2", type: "dc" }, { id: "SUP", type: "supplier" }], lanes: ["D1", "D2"].map((d) => ({ id: `L${d}`, origin: "P", destination: d, modes: [{ mode: "road", transit_days: 1 }] })),
  location_products: [lp({ on_hand: there }), lp({ location: "D1", lot_sizing: { policy: "POQ", periods: 4 } }), lp({ location: "D2" })], purchasing_sources: [buy({ lead_time_days: 21 })],
  demand: [...["2027-01-06", "2027-01-13", "2027-01-20", "2027-01-27"].map((d, i) => dem(20, d, { id: `A${i}`, location: "D1" })), dem(40, "2027-01-06", { id: "B", location: "D2", priority: 9 })] });
T("LAST-FOUR-WEEKS a load for four weeks leaves what another depot needs today", { A0: ["2027-01-06", 0], A1: ["2027-01-13", 0], A2: ["2027-01-26", 20], A3: ["2027-01-27", 0], B: ["2027-01-06", 0] }, () => has(weeks(80)));
T("LAST-FOUR-WEEKS with enough for the time until more comes nobody is late", { A0: 0, A1: 0, A2: 0, A3: 0, B: 0 }, () => Object.fromEntries(Object.entries(has(weeks(120))).map(([k, v]) => [k, v[1]])));

// ---- 8. parts without a supplier ----
// FG needs RM and RN, neither has a supplier, and 3 days' work outside. G takes Wed 6 and is in time. Both parts are named, FG has no date, and the rest is planned.
T("LAST-NO-SUPPLIER each part without a supplier is named, and the rest is planned", { G: ["2027-01-06", 0], late: 20, comes: null, named: ["RM", "RN"] }, () => {
  const ds = five({ products: [{ id: "FG", type: "FG" }, { id: "G", type: "FG" }, { id: "RM", type: "RM" }, { id: "RN", type: "RM" }], location_products: ["FG", "G", "RM", "RN"].map((product) => lp({ product })),
    production_sources: [route({ components: ["RM", "RN"].map((product) => ({ product, qty: 1 })), operations: [{ seq: 10, resource: "R1", run_hours_per_unit: 0.1 }, { seq: 20, subcontract: { supplier: "SUP", workdays: 3, cost_per_unit: 1 } }] }), route({ id: "MG", product: "G" })],
    demand: [dem(20, "2027-01-11", { id: "A" }), dem(8, "2027-01-06", { id: "G", product: "G" })] }), { plan, reqCoverage } = computePlanBundle(ds);
  return { G: has(ds).G, late: has(ds).A[1], comes: runSchedule(ds) && reqCoverage.get("D:A")!.arrives, named: [...new Set(plan.exceptions.filter((e) => e.product?.startsWith("R") && e.severity === "error").map((e) => e.product))].sort() };
});

// ---- 9. crews ----
// FG on R1 and G on R2, 8 h each for Wed 6, and each hour takes an operator. A run has the day before its customer comes, Tue 5 (hours 30 to 38). With one operator only one run can: the other has Wed 6 (54 to 62), still in time. With two both are made on Tue 5.
const operators = (units: number): any => five({ settings: { run_reserve_days: 0 }, products: [{ id: "FG", type: "FG" }, { id: "G", type: "FG" }], location_products: [lp(), lp({ product: "G" })], resources: [res(), res({ id: "R2" }), res({ id: "OP", kind: "labor", units })],
  production_sources: [["FG", "R1"], ["G", "R2"]].map(([product, resource]) => route({ id: `M${product}`, product, operations: [{ seq: 10, resource, run_hours_per_unit: 1, labor_resource: "OP", labor_hours_per_unit: 1 }] })), demand: [dem(8, "2027-01-06", { id: "A" }), dem(8, "2027-01-06", { id: "B", product: "G", priority: 9 })] });
const hours = (ds: any) => [...computePlanBundle(ds).placed.values()].flatMap((p) => p.steps.map((s) => [s.resource, s.start, s.end])).sort();
T("LAST-CREWS as many runs at a time as there are operators", [[["R1", 30, 38], ["R2", 54, 62]], [["R1", 30, 38], ["R2", 30, 38]]], () => [hours(operators(1)), hours(operators(2))]);

// ---- 10. days to make beside machine hours ----
// 2,000 FG are one run at 0.1 h: 80 a day from Mon 4 on, 25 days. Beside the hours, making takes 3 working days: nothing is there before Thu 7. By Wed 6 there are 240, on Thu 7 320, on Fri 8 400, on Mon 11 480.
// A has its 200 on Thu 7, B its 200 on Fri 8, C its 50 on Mon 11, a working day late. Nobody waits for the whole run.
// The variant: 10 working days, so the first is there on Mon 18, when 10 days' work is done.
const dayLead = (days: number, demand: any[]): any => five({ location_products: [lp({ lot_sizing: { policy: "L4L", min_qty: 2000 } })], production_sources: [route({ fixed_lead_time_workdays: days, operations: [{ seq: 10, resource: "R1", run_hours_per_unit: 0.1 }] })], demand });
T("LAST-DAYS-TO-MAKE a customer waits for the days to make and his own pieces, not for the whole run", { A: ["2027-01-07", 0], B: ["2027-01-08", 0], C: ["2027-01-11", 50] }, () =>
  has(dayLead(3, [dem(200, "2027-01-07", { id: "A", priority: 1 }), dem(200, "2027-01-08", { id: "B", priority: 2 }), dem(50, "2027-01-08", { id: "C", priority: 9 })])));
T("LAST-DAYS-TO-MAKE nothing is there before the days to make are over", { A: ["2027-01-18", 200] }, () => has(dayLead(10, [dem(200, "2027-01-06", { id: "A" })])));

// ---- 12. one step moved on the Schedule, and 21, promised customers ----
// Nothing comes of a move but what Home says once its dates are sent: the page counts customers the same way before the move and after it. The dairy and the clothing company have hours to spare: no swap makes anybody late.
const home = (ds: any) => Object.values(has(ds)).length && computePlanBundle(ds).requirements.filter((r) => r.kind === "sales_order" || r.kind === "forecast").reduce((t, r) => t + computePlanBundle(ds).reqCoverage.get(r.id)!.lateQty, 0);
const example = (name: string) => examples().find(([n]) => n === name)![1] as any;
/** The first two steps of each machine change places, one machine at a time: units late on the page and on Home, before and after. */
const swaps = (ds: any) => {
  const was = runSchedule(ds), all = Object.fromEntries(was.resources.map((r) => [r.id, r.sequence]));
  return was.resources.filter((r) => r.sequence.length > 1).map((r) => {
    const move = { sequence: { ...all, [r.id]: [r.sequence[1], r.sequence[0], ...r.sequence.slice(2)] }, hold: was.holds, asRun: was.as_run };
    return [was.kpis.late_qty, runSchedule(ds, move).kpis.late_qty, home(ds), home(applySchedule(ds, move).dataset)].map((x) => Math.round(x));
  });
};
T("LAST-MOVE-COUNT a step moved in a company with hours to spare makes nobody late", [], () => ["cpg_fresh_dairy", "apparel_omnichannel", "single_product_plant"].flatMap((n) => swaps(example(n)).filter((x) => x.some((q) => q > 0)).map((x) => [n, ...x])));
// The variant, with too few hours: the electric-car parts have units late, and page and Home change by the same number.
T("LAST-MOVE-COUNT where units are late the page and Home change alike", [], () => ["auto_tier1_ev", "chennai_port_pumps"].flatMap((n) => swaps(example(n)).filter(([a, b, c, d]) => Math.abs(b - a - (d - c)) > 1)));
// P was promised 16 FG for Tue 5, both days' work from Mon 4 on. B asks for 16 on Mon 4 and has them after that, on Thu 7: 16 late, on Home and on the Schedule. (B asks first, and would get Monday's 8 if the page went by that.)
T("LAST-PROMISED-COUNT the Schedule counts who waits for a promised customer", { P: ["2027-01-05", 0], B: ["2027-01-07", 16], page: 16 }, () => {
  const ds = five({ settings: { run_reserve_days: 0 }, production_sources: [route()], demand: [dem(16, "2027-01-05", { id: "P" }), dem(16, "2027-01-04", { id: "B" })], confirmations: [{ order: "P", ship_from: "P", ship_date: "2027-01-05", date: "2027-01-05", qty: 16, method: "atp" }] });
  return { ...has(ds), page: runSchedule(ds).kpis.late_qty };
});
// The variant: 50 workshops where everything is made on the machines, once every order has been promised.
T("LAST-PROMISED-COUNT everything late on Home is late on the Schedule where all of it is made there", [], () => Array.from({ length: 50 }, (_, i) => i + 1).filter((n) => {
  const ds = workshop(n), given = commitPromise(ds, "bop"), next = { ...ds, ...given.patch, ...given.dataset };
  return Math.abs(runSchedule(next).kpis.late_qty - home(next)) > 0.5;
}));

// ---- 13. a set packed on no machine, from a set packed on no machine ----
// SA is 8 h for BOX, BOX goes into KIT, both without a machine; X is 16 h. KIT for Wed 6 is in time. On the page SA is moved behind X: X has Mon 4 and Tue 5 or later, and SA what comes after. KIT is there no sooner than SA is done, on the page and on Home alike.
T("LAST-KIT a set of sets waits for the part at the bottom", { sooner: false, same: true, late: 8 }, () => {
  const all = ["KIT", "BOX", "SA", "X"], ds = five({ products: all.map((id) => ({ id, type: id === "KIT" || id === "X" ? "FG" : "SFG" })), location_products: all.map((product) => lp({ product })),
    production_sources: [route({ id: "MK", product: "KIT", components: [{ product: "BOX", qty: 1 }], operations: [] }), route({ id: "MB", product: "BOX", components: [{ product: "SA", qty: 1 }], operations: [] }), route({ id: "MS", product: "SA" }), route({ id: "MX", product: "X" })],
    demand: [dem(8, "2027-01-06", { id: "K", product: "KIT" }), dem(16, "2027-01-08", { id: "X", product: "X" })] });
  const was = runSchedule(ds), move = { sequence: { R1: [...was.resources[0].sequence].reverse() }, hold: was.holds, asRun: was.as_run }, now = runSchedule(ds, move), kit = now.orders.find((o) => o.product === "KIT")!, sa = now.ops.find((o) => o.product === "SA")!;
  const made = new Date(Date.parse("2027-01-04") + Math.floor(sa.end / 24) * 864e5).toISOString().slice(0, 10), sent = applySchedule(ds, move).dataset!;
  return { sooner: kit.available_date! < made, same: has(sent).K[0] === kit.available_date, late: kit.late_qty };
});

// ---- 14. "push it out" ----
// WO-1 makes 8 FG on Tue 5, there on Wed 6. The customer wants them on Fri 15. X needs the machine from Mon 11 to Fri 15, 40 hours. Nine days later WO-1 would run on Thu 14, in the hours of X: nobody is asked to push it out.
// Without X the hours are free, and it says so: 9 days.
const early = (x: boolean): any => five({ settings: { run_reserve_days: 0 }, products: ["FG", "X"].map((id) => ({ id, type: "FG" })), location_products: ["FG", "X"].map((product) => lp({ product })), production_sources: [route(), route({ id: "MX", product: "X" })],
  receipts: [{ id: "WO-1", kind: "production", location: "P", product: "FG", qty: 8, start_date: "2027-01-05", due_date: "2027-01-06", source: route().id, reservations: [] }],
  demand: [dem(8, "2027-01-15", { id: "A" }), ...(x ? [dem(40, "2027-01-15", { id: "X", product: "X" })] : [])] });
const told = (ds: any) => computePlanBundle(ds).plan.exceptions.filter((e) => e.code === "RESCHEDULE_OUT").map((e) => e.message);
T("LAST-PUSH-OUT a run is not pushed into hours that another needs", [[], ["WO-1: arrives 2027-01-06 but is first needed 2027-01-15; push it out by 9 d"]], () => [told(early(true)), told(early(false))]);
// The same for a load. 20 are there at P. TO-1 takes them to D1 on Mon 4, wanted there on Fri 15. TO-2 is to take 20 to D2 on Mon 11, wanted on Wed 13; the 20 for it are bought and there on Mon 11.
// If TO-1 left on Wed 13, TO-2 would take what is there and TO-1 would hang on the purchase. So it leaves as it is. Without TO-2 it may leave nine days later.
const loads = (second: boolean): any => five({ locations: [{ id: "P", type: "plant" }, { id: "D1", type: "dc" }, { id: "D2", type: "dc" }, { id: "SUP", type: "supplier" }], lanes: ["D1", "D2"].map((d) => ({ id: `L${d}`, origin: "P", destination: d, modes: [{ mode: "road", transit_days: 2 }] })),
  location_products: [lp({ on_hand: 20 }), lp({ location: "D1" }), lp({ location: "D2" })], purchasing_sources: [buy({ lead_time_days: 7 })],
  receipts: [["TO-1", "D1", "2027-01-04", "2027-01-06"], ...(second ? [["TO-2", "D2", "2027-01-11", "2027-01-13"]] : [])].map(([id, location, start_date, due_date]) => ({ id, kind: "transfer", location, product: "FG", qty: 20, start_date, due_date, source: `L${location}`, reservations: [{ location: "P", product: "FG", qty: 20, date: start_date }] })),
  demand: [dem(20, "2027-01-15", { id: "A", location: "D1" }), ...(second ? [dem(20, "2027-01-13", { id: "B", location: "D2" })] : [])] });
T("LAST-PUSH-OUT a load is not pushed behind another that would take its goods", [[], ["TO-1: arrives 2027-01-06 but is first needed 2027-01-15; push it out by 9 d"]], () => [told(loads(true)), told(loads(false))]);

// ---- 18. everything is firm, and one new order comes ----
// FG are 0.1 h each and take 1 RM; RM comes 100 at a time in 14 days. A wants 100 on Mon 25: its RM is there on Mon 25 at the latest. B wants 10 on Fri 5 Feb and has 100 RM of its own. All of it is made firm. Then N wants 20 on Wed 20.
// RM ordered today is there on Mon 18: in time for N. Bringing in A's RM for N instead would leave A 20 short until B's RM comes in February. So N gets RM of its own, and nobody is late.
// The variant: RM comes 120 at a time, so 20 of A's are over, and N wants 30.
const oneMore = (lot: number, qty: number) => {
  const ds = five({ settings: { run_reserve_days: 0 }, products: [{ id: "FG", type: "FG" }, { id: "RM", type: "RM" }], location_products: [lp(), lp({ product: "RM", lot_sizing: { policy: "FIXED", fixed_qty: lot } })], purchasing_sources: [buy({ product: "RM", lead_time_days: 14 })],
    production_sources: [route({ components: [{ product: "RM", qty: 1 }], operations: [{ seq: 10, resource: "R1", run_hours_per_unit: 0.1 }] })], demand: [dem(100, "2027-01-25", { id: "A" }), dem(10, "2027-02-05", { id: "B" })] });
  const firm = firmOrders(ds, { within_days: 60 }).dataset!, then: any = { ...firm, demand: [...firm.demand!, dem(qty, "2027-01-20", { id: "N" })] };
  return { late: has(then), RM: orders(then).filter((o) => o[1] === "RM").map((o) => [o[2], o[3]! <= "2027-01-20"]) };
};
for (const [lot, qty] of [[100, 20], [120, 30]])
  T(`LAST-ONE-MORE ${qty} more, wanted sooner, get parts of their own and take nobody's`, { late: { A: ["2027-01-25", 0], B: ["2027-02-05", 0], N: ["2027-01-20", 0] }, RM: [[lot, true]] }, () => oneMore(lot, qty));

// ---- 16. a run for the reserve ----
// 100 RM are there, more take 28 days. G keeps a reserve of 70 and has none, so a run for it is due today. A wants 100 FG on Wed 20, each from one RM. The 100 RM are A's: the reserve waits for new ones.
// The variant: G itself is wanted, 30 on Wed 27 by B, and 130 RM are there. B's 30 and A's 100 are in time; only what fills the reserve waits.
const reserved = (there: number, more: any[] = []): any => five({ products: [{ id: "FG", type: "FG" }, { id: "G", type: "FG" }, { id: "RM", type: "RM" }], location_products: [lp(), lp({ product: "G", safety_stock: { method: "fixed", qty: 70 } }), lp({ product: "RM", on_hand: there })], resources: [res(), res({ id: "R2" })],
  purchasing_sources: [buy({ product: "RM", lead_time_days: 28 })], production_sources: [["FG", "R1"], ["G", "R2"]].map(([product, resource]) => route({ id: `M${product}`, product, components: [{ product: "RM", qty: 1 }], operations: [{ seq: 10, resource, run_hours_per_unit: 0.1 }] })),
  demand: [dem(100, "2027-01-20", { id: "A" }), ...more] });
T("LAST-RESERVE a run for the reserve leaves an order its parts", { A: ["2027-01-20", 0] }, () => has(reserved(100)));
T("LAST-RESERVE only what fills the reserve waits", { A: ["2027-01-20", 0], B: ["2027-01-27", 0] }, () => has(reserved(130, [dem(30, "2027-01-27", { id: "B", product: "G" })])));

// ---- 21. Improve says what it did ----
// Another order of the runs than the plan's is "Best found", the plan's own is "As planned": in these workshops the one or the other, and never the plan's name on a changed board.
T("LAST-IMPROVE-SAYS a changed board is never called as planned", [], () => ([[twoStages, 57], [twoStages, 48], [workshop, 21], [workshop, 33], [workshop, 51], [workshop, 3]] as const).flatMap(([make, seed]) => {
  const ds: any = make(seed), was = runSchedule(ds), now = runSchedule(ds, { forceOptimize: true }), board = (r: any) => JSON.stringify(r.ops.map((o: any) => [o.order, o.seq, o.resource, o.setup_start]).sort());
  return (board(was) !== board(now)) === (now.search.moves_accepted > 0) ? [] : [seed];
}));

// ---- 23. a tool, and the changeover of the run after it ----
// One T, used by N on R1 and X on R2. X's part is there on Wed 6: X has T from 6:00 to 14:00 that day (hours 54 to 62). N's part is there on Thu 7: an hour to make ready, then 4 h (78 to 83).
// A, 4 h on R1 without T, is wanted on Thu 7 as well and matters least. On Wed 6 before N, it would make N's changeover 4 h instead of 1: N would need T from 11:00 on Wednesday, when X has it. So A follows N: from 83 to Fri 8 at 7:00 (103).
// The variant: with two T there is one for each, A has Wed 6 from 6:00 to 10:00, and N is made ready from 11:00 on (59) for its work at 7:00 on Thursday.
const tooled = (units: number): any => five({ settings: { run_reserve_days: 0 }, products: [{ id: "N", type: "FG", setup_group: "D" }, { id: "X", type: "FG" }, { id: "A", type: "FG", setup_group: "L" }, { id: "RN", type: "RM" }, { id: "RX", type: "RM" }], location_products: ["N", "X", "A", "RN", "RX"].map((product) => lp({ product })),
  resources: [res(), res({ id: "R2" }), res({ id: "T", kind: "tool", units, shifts_per_day: 3 })], purchasing_sources: [buy({ id: "BN", product: "RN", lead_time_days: 3 }), buy({ id: "BX", product: "RX", lead_time_days: 2 })],
  changeovers: [{ resource: "R1", from_group: "L", to_group: "D", hours: 4 }, { resource: "R1", from_group: "D", to_group: "L", hours: 0 }],
  production_sources: [route({ id: "MN", product: "N", components: [{ product: "RN", qty: 1 }], operations: [{ seq: 10, resource: "R1", setup_hours: 1, run_hours_per_unit: 0.5, tools: ["T"] }] }), route({ id: "MX", product: "X", components: [{ product: "RX", qty: 1 }], operations: [{ seq: 10, resource: "R2", run_hours_per_unit: 1, tools: ["T"] }] }), route({ id: "MA", product: "A" })],
  demand: [dem(8, "2027-01-07", { id: "N", product: "N", priority: 1 }), dem(8, "2027-01-07", { id: "X", product: "X", priority: 2 }), dem(4, "2027-01-07", { id: "A", product: "A", priority: 9 })] });
const steps = (ds: any) => { const { plan, placed } = computePlanBundle(ds); return Object.fromEntries(plan.orders.filter((o) => o.kind === "make").map((o) => [o.product, placed.get(o.id)!.steps.map((s) => [s.start, s.end])])); };
T("LAST-TOOL-ONCE a longer changeover doesn't take a tool from another run", { N: [[78, 83]], X: [[54, 62]], A: [[83, 103]] }, () => steps(tooled(1)));
T("LAST-TOOL-ONCE with a tool for each both have theirs", { N: [[59, 83]], X: [[54, 62]], A: [[54, 58]] }, () => steps(tooled(2)));

// ---- 23. goods that keep a few days: nobody goes without because his went off ----
// 10 pieces a day, Mon to Fri, 5 days to keep. A wants 30 on Mon 11, B 20 on Fri 15. All 50 in one run (Tue 5 to Mon 11) would give B pieces of Fri 8, good until Wed 13: two runs, 30 done on Mon 11 (Thu 7, Fri 8, Mon 11)
// and 20 done on Fri 15 (Thu 14, Fri 15). The variant keeps 9 days: those of Fri 8 are good until Sun 17, one run of 50 serves both.
const fresh = (keeps: number, hours: number, on_hand: number, demand: any[]): any => { const ds = base({ calendars: [{ id: "C5", workdays: [0, 1, 2, 3, 4], holidays: [] }], settings: { default_calendar: "C5" }, products: [{ id: "FG", type: "FG", shelf_life_days: keeps, batch_managed: true }],
  location_products: [lp({ on_hand })], resources: [res()], production_sources: [route({ operations: [{ seq: 10, resource: "R1", run_hours_per_unit: hours }] })], demand }), { plan } = computePlanBundle(ds);
  return { runs: plan.orders.map((o) => [o.qty, o.start_date, o.available_date]), ...has(ds) }; };
const thirtyTwenty = [dem(30, "2027-01-11", { id: "A" }), dem(20, "2027-01-15", { id: "B" })];
T("LAST-FRESH a run doesn't begin with pieces too old for its last customer", { runs: [[30, "2027-01-07", "2027-01-11"], [20, "2027-01-14", "2027-01-15"]], A: ["2027-01-11", 0], B: ["2027-01-15", 0] }, () => fresh(5, 0.8, 0, thirtyTwenty));
T("LAST-FRESH one run is enough where they keep long enough", { runs: [[50, "2027-01-05", "2027-01-11"]], A: ["2027-01-11", 0], B: ["2027-01-15", 0] }, () => fresh(9, 0.8, 0, thirtyTwenty));
// 20 are there, good until Wed 13 (9 days from today). 25 are wanted on Tue 12, 20 on Fri 15, 5 on Mon 18: 50 in all. The 20 go on the 12th, so 30 are to be made. Taking fresh ones first left the 20 to spoil.
// The variant: 15 wanted on Thu 7 and none on the 18th: 60 in all, 40 to be made.
const made = (more: any[]) => { const { runs, ...who } = fresh(9, 0.1, 20, [dem(10, "2027-01-12", { id: "A" }), dem(15, "2027-01-12", { id: "C" }), dem(20, "2027-01-15", { id: "B" }), ...more]); return { made: runs.reduce((s: number, r: any) => s + r[0], 0), ...who }; };
T("LAST-FRESH what goes off first goes first", { made: 30, A: ["2027-01-12", 0], C: ["2027-01-12", 0], B: ["2027-01-15", 0], D: ["2027-01-18", 0] }, () => made([dem(5, "2027-01-18", { id: "D" })]));
T("LAST-FRESH and the one who comes sooner has them", { made: 40, A: ["2027-01-12", 0], C: ["2027-01-12", 0], B: ["2027-01-15", 0], D: ["2027-01-07", 0] }, () => made([dem(15, "2027-01-07", { id: "D" })]));

// ---- 23. a firm run too long for the days before a repair ----
// R1 works 8 h a day and stands still from Mon 11 to Fri 15. 48 of an hour each are firm from Thu 7 to Wed 13 for A, who wants them on the 13th. From Thu 7 only 16 are done before the repair and the rest on Thu 21 (hours 78 to 422). Begun
// today, Mon 4, 40 are done by Fri 8 and the last 8 on Mon 18 (hours 6 to 350): 8 late instead of 32. The variant: 40 fit before it, done on Fri 8 (hour 110), nobody late.
const stopped = (qty: number) => { const ds = five({ resources: [res({ capacity_changes: [{ valid_from: "2027-01-11", valid_to: "2027-01-15", units: 0 }] })], production_sources: [route()], demand: [dem(qty, "2027-01-13", { id: "A" })],
  receipts: [{ id: "F", kind: "production", location: "P", product: "FG", qty, start_date: "2027-01-07", due_date: "2027-01-13", source: "MK" }] }), { placed } = computePlanBundle(ds); return { F: placed.get("F")!.steps.map((s) => [s.start, s.end]), ...has(ds) }; };
T("LAST-REPAIR too long for the days before it, a firm run begins today", { F: [[6, 350]], A: ["2027-01-18", 8] }, () => stopped(48));
T("LAST-REPAIR what fits before it is done before it", { F: [[6, 110]], A: ["2027-01-13", 0] }, () => stopped(40));

// ---- 23. a lot promised twice, to a truck and to somebody who comes for it ----
// 20 are there, run F makes 40 more in the course of Thu 7. T was promised 20 by truck: they leave on the morning of the 7th, so they are the 20 that are there. C comes for 20 on Wed 6: there are none left that day, he can have them of F on the
// 7th. He was promised the same 20 for the 6th. The variant: F is done on Wed 6 already. The truck of the 7th can take from it, so C has the 20 on the 6th.
const fetched = (run: string): any => { const ds = five({ location_products: [lp({ on_hand: 20 })], production_sources: [route({ operations: [{ seq: 10, resource: "R1", run_hours_per_unit: 0.1 }] })], lanes: [{ id: "PC", origin: "P", destination: "C", products: ["FG"], modes: [{ mode: "truck", transit_days: 1 }] }],
  receipts: [{ id: "F", kind: "production", location: "P", product: "FG", qty: 40, start_date: run, due_date: run, source: "MK" }], demand: [dem(20, "2027-01-08", { id: "T", location: "C" }), dem(20, "2027-01-06", { id: "C" })],
  confirmations: [{ order: "T", ship_from: "P", ship_date: "2027-01-07", date: "2027-01-08", qty: 20, method: "atp" }] });
  return { promise: Object.fromEntries(runPromise(ds).orders.map((o: any) => [o.order, o.lines.map((l: any) => [l.date, l.qty])])), plan: has(ds) }; };
T("LAST-PROMISED-ONCE what a truck takes in the morning is not there for who comes the day before", { promise: { T: [["2027-01-08", 20]], C: [["2027-01-07", 20]] }, plan: { T: ["2027-01-08", 0], C: ["2027-01-07", 20] } }, () => fetched("2027-01-07"));
T("LAST-PROMISED-ONCE with the run done the day before both have theirs", { promise: { T: [["2027-01-08", 20]], C: [["2027-01-06", 20]] }, plan: { T: ["2027-01-08", 0], C: ["2027-01-06", 0] } }, () => fetched("2027-01-06"));

// ---- 23. a step on a closed day ----
// FG is packed by hand from RM, in no time and on no machine. The 10 RM come on Sat 9, when the plant is closed: they are packed on Mon 11, two days late for A. The variant: they come on Fri 8 and are packed that day, in time.
const packed = (comes: string): any => { const ds = five({ products: [{ id: "FG", type: "FG" }, { id: "RM", type: "RM" }], location_products: [lp(), lp({ product: "RM" })], production_sources: [route({ components: [{ product: "RM", qty: 1 }], operations: [{ seq: 10, run_hours_per_unit: 0 }] })],
  receipts: [{ id: "PO", kind: "purchase", location: "P", product: "RM", qty: 10, due_date: comes }], demand: [dem(10, "2027-01-09", { id: "A" })] });
  return { starts: computePlanBundle(ds).plan.orders.map((o) => o.start_date), ...has(ds) }; };
T("LAST-CLOSED-DAY nothing is packed while the plant is closed", { starts: ["2027-01-11"], A: ["2027-01-11", 10] }, () => packed("2027-01-09"));
T("LAST-CLOSED-DAY what is there on Friday is packed on Friday", { starts: ["2027-01-08"], A: ["2027-01-09", 0] }, () => packed("2027-01-08"));

// ---- 23. a reserve in a run holds a customer up ----
// One machine, 8 hours a day, a piece an hour. FG keeps a reserve of 40 and has none; A wants 8 FG on Wed 6 and B wants 8 G on Thu 7. A run of 48 FG takes from Mon 4 to Mon 11 and B's come on Tue 12. So A's 8 are made on Mon 4, B's on Wed 6
// (hours 54 to 62) and the 40 for the reserve from Thu 7 to Wed 13 (78 to 230). The variant: G has a machine of its own, nobody is held up and the 48 stay one run.
const shelfAfter = (machines: string[]): any => { const ds = five({ products: [{ id: "FG", type: "FG" }, { id: "G", type: "FG" }], location_products: [lp({ safety_stock: { method: "fixed", qty: 40 } }), lp({ product: "G" })], resources: [res(), res({ id: "R2" })],
  production_sources: ["FG", "G"].map((product, i) => route({ id: `M${product}`, product, operations: [{ seq: 10, resource: machines[i], run_hours_per_unit: 1 }] })), demand: [dem(8, "2027-01-06", { id: "A" }), dem(8, "2027-01-07", { id: "B", product: "G" })] }), { plan, placed } = computePlanBundle(ds);
  return { FG: plan.orders.filter((o) => o.product === "FG").map((o) => [o.qty, ...placed.get(o.id)!.steps.map((s) => [s.start, s.end])]).sort((a: any, b: any) => a[0] - b[0]), ...has(ds) }; };
T("LAST-RESERVE-RUN what a run makes for the shelf waits for the customer after it", { FG: [[8, [6, 14]], [40, [78, 230]]], A: ["2027-01-06", 0], B: ["2027-01-07", 0] }, () => shelfAfter(["R1", "R1"]));
T("LAST-RESERVE-RUN where nobody waits it stays one run", { FG: [[48, [6, 182]]], A: ["2027-01-06", 0], B: ["2027-01-07", 0] }, () => shelfAfter(["R1", "R2"]));
