// The five faults found in draft #125, each worked out by hand, with its variants.
// Mon 4 Jan 2027 is the first day. Machines work Monday to Friday, 6:00 to 14:00: 8 hours a day.
import { computePlanBundle } from "../../server/engine/core.ts";
import { commitPromise, firmOrders } from "../../server/engine/orders.ts";
import { examples } from "./cases.ts";
import { base, buy, dem, lp, res, route, T } from "./fixtures.ts";
import { company } from "./random.ts";

const five = (o: any = {}): any => base({ calendars: [{ id: "C5", workdays: [0, 1, 2, 3, 4], holidays: [] }], products: [{ id: "FG", type: "FG", price: 100 }], resources: [res()], location_products: [lp()], ...o, settings: { default_calendar: "C5", horizon_days: 56, capacity_constrained: true, ...o.settings } });
/** The day each customer has the last of an order by the plan, and how much of it comes too late. */
const has = (ds: any) => {
  const { requirements, reqCoverage } = computePlanBundle(ds);
  return Object.fromEntries(requirements.filter((r) => r.kind === "sales_order").map((r) => [r.id.slice(2), [reqCoverage.get(r.id)!.availDate, reqCoverage.get(r.id)!.lateQty]] as const).sort((a, b) => (a[0] < b[0] ? -1 : 1)));
};
const late = (ds: any) => Object.values(has(ds)).reduce((sum, [, qty]) => sum + (qty as number), 0);
/** The day the first step of each run begins, by product. */
const begins = (ds: any) => {
  const { plan, placed } = computePlanBundle(ds);
  return Object.fromEntries(plan.orders.filter((o) => o.kind === "make").map((o) => [o.product, new Date(Date.UTC(2027, 0, 4) + Math.floor(placed.get(o.id)!.steps[0].start / 24) * 864e5).toISOString().slice(0, 10)]));
};
const step = (seq: number, resource: string, run_hours_per_unit: number, o: any = {}) => ({ seq, resource, run_hours_per_unit, ...o });
const two = (o: any): any => five({ products: ["FG", "X"].map((id) => ({ id, type: "FG", price: 100 })), location_products: [lp(), lp({ product: "X" })], ...o });

// ---- 1. a run held back until the next one is late ----
// A wants 200 FG on Sat 23. At 0.4 h they are 80 h on R1: ten whole days, Mon 11 to Fri 22, not an hour to spare. B wants 40 X on Sun 17: 4 h on R2, then 4 h on R1, three days in all.
// Held back to its last days X would be on R1 on Mon 11 and push the last 10 FG to Mon 25. R1 has nothing to do before Mon 11: X goes there then, and nobody is late.
// The variant: A wants 200 FG on Thu 28, at 0.5 h: 100 h. The thirteen days Tue 12 to Thu 28 have 104. X (10, an hour on each machine) fits before them or in their first 4 hours, on Wed 13 it does not.
// The days the company keeps in hand (none, one, two) change nothing about that.
const behind = (keep: number, hours: number, A: [number, string], B: [number, string]) => two({ settings: { run_reserve_days: keep }, resources: [res(), res({ id: "R2" })],
  production_sources: [route({ operations: [step(10, "R1", hours)] }), route({ id: "MX", product: "X", lead_time_days: 3, operations: [step(10, "R2", 0.1), step(20, "R1", 0.1)] })], demand: [dem(...A, { id: "A" }), dem(...B, { id: "B", product: "X" })] });
for (const keep of [0, 1, 2]) {
  T(`FIVE-HELD-BACK a run is not held back until the next one is late, ${keep} day(s) in hand`, 0, () => late(behind(keep, 0.4, [200, "2027-01-23"], [40, "2027-01-17"])));
  T(`FIVE-HELD-BACK nor by an hour, ${keep} day(s) in hand`, 0, () => late(behind(keep, 0.5, [200, "2027-01-28"], [10, "2027-01-18"])));
}

// ---- 2. a last step that is followed by waiting days, wanted on a day off ----
// One FG is 0.2 h, and rests two working days after that. A wants 240 on Sat 23: they have to be there on Fri 22, the days before that are for resting (Wed 20, Thu 21), so they are made by Tue 19. 48 h are the six days Tue 12 to Tue 19.
// B wants 200 on Fri 15: resting Wed 13 and Thu 14, made by Tue 12: 40 h, five days, and Tue 12 is taken, so Tue 5 to Mon 11. Both fit. Counting back from Saturday itself gave A one day too many: 40 of them on Mon 25.
const rests = (rest: number, demand: any[]) => two({ production_sources: [["FG", "MK"], ["X", "MX"]].map(([product, id]) => route({ id, product, operations: [step(10, "R1", 0.2, product === "FG" ? { queue_workdays: rest } : {})] })), demand });
T("FIVE-DAY-OFF waiting days are counted from the last working day", 0, () => late(rests(2, [dem(240, "2027-01-23", { id: "A" }), dem(200, "2027-01-15", { id: "B" })])));
// The variants. It rests one day: A's 200 for Sat 23 are made by Thu 21, five days from Fri 15 on. B wants 120 X on Fri 15 and C 80 X on Sat 16: those five days are Fri 8 to Thu 14.
T("FIVE-DAY-OFF one day of waiting, and others before it", 0, () => late(rests(1, [dem(200, "2027-01-23", { id: "A" }), dem(120, "2027-01-15", { id: "B", product: "X" }), dem(80, "2027-01-16", { id: "C", product: "X" })])));
// Three days of lead time in two steps: 20 FG are an hour on each, there is time enough from Mon 4 on, whatever the day they are wanted.
for (const [rest, day] of [[1, "2027-01-15"], [2, "2027-01-15"], [1, "2027-01-16"], [2, "2027-01-16"], [2, "2027-01-17"], [2, "2027-01-18"]] as const)
  T(`FIVE-DAY-OFF with a lead time in days, ${rest} day(s) of waiting, wanted on ${day}`, 0, () => late(five({ production_sources: [route({ lead_time_days: 3, operations: [step(10, "R1", 0.05), step(20, "R1", 0.05, { queue_workdays: rest })] })], demand: [dem(20, day, { id: "A" })] })));

// ---- 3. two steps that need the same crew ----
// 60 FG for Fri 22 go over R1 and then R2, 15 min a piece on each, and one operator stands at both for all of it: 30 h of his, 8 a day. On Fri 22 he has 6 to give, before that Thu 21, Wed 20 and Tue 19 whole: it begins on Tue 19.
// Planned as if he could be at both at once it began on Wed 20, and 24 came on Mon 25. The machines work two shifts, he works one.
// The variants: wanted on Tue 19 it is Tue 19 (6 h), Mon 18, Fri 15, Thu 14. 32 FG with half an hour of his on each step are 32 h: Fri 22, Thu 21, Wed 20 and Tue 19 whole. One day in hand: Mon 18.
const crew = (qty: number, day: string, hours: number, keep = 0) => five({ settings: { run_reserve_days: keep }, resources: [res({ shifts_per_day: 2 }), res({ id: "R2", shifts_per_day: 2 }), res({ id: "OP", kind: "labor" })],
  production_sources: [route({ operations: [10, 20].map((seq, i) => step(seq, `R${i + 1}`, 0.25, { labor_resource: "OP", labor_hours_per_unit: hours })) })], demand: [dem(qty, day, { id: "A" })] });
for (const [name, first, ds] of [["60 for Friday", "2027-01-19", () => crew(60, "2027-01-22", 0.25)], ["60 for Tuesday", "2027-01-14", () => crew(60, "2027-01-19", 0.25)], ["32 that take him twice as long", "2027-01-19", () => crew(32, "2027-01-22", 0.5)], ["a day in hand", "2027-01-18", () => crew(60, "2027-01-22", 0.25, 1)]] as const)
  T(`FIVE-ONE-CREW two steps with one operator: ${name}`, { FG: first, late: 0 }, () => ({ ...begins(ds()), late: late(ds()) }));

// ---- 4. only what was promised keeps its place ----
// D1 to D7 want 8 FG each, 2 h apiece, on the seven working days Wed 20 to Thu 28: 16 h, two days, for each. P was promised 8 for Fri 29. The runs are for two weeks at a time, so P's 8 are in one run with the others'.
// The 8 of P are the last two days, Thu 28 and Fri 29. The 56 of the others take the fourteen days Mon 4 to Thu 21, a day or more before each is wanted: the last of D1's 8 on Tue 5, of D2's on Thu 7, and so on to D7's on Thu 21. Nobody is late.
// P's promise put the whole run on its own last days, and the 56 came late.
// The variant: one to five orders, a depot a day away and a part S, made on the same machine in half an hour. With five orders S for all 48 is 24 h, Mon 4 to Wed 6. The 40 of the others are ten days, Thu 7 to Wed 20: on Thu 21 they
// leave, and the first is wanted on Fri 22. P's 8 have Thu 21 to Thu 28. Fewer orders need fewer days. The one load for all of them went when P's was ready: 8, 16, 24, 32 and 40 late.
const WANTED = ["2027-01-20", "2027-01-21", "2027-01-22", "2027-01-25", "2027-01-26", "2027-01-27", "2027-01-28"];
const promised = (n: number, depot = false) => {
  const location = depot ? "DC" : "P", lot_sizing = { policy: "POQ", periods: 2 };
  return five({ settings: { run_reserve_days: 0 }, products: [{ id: "FG", type: "FG", price: 100 }, { id: "S", type: "SFG" }], location_products: [lp({ lot_sizing }), ...(depot ? [lp({ location: "DC", lot_sizing: { policy: "L4L" } }), lp({ product: "S" })] : [])],
    lanes: depot ? [{ id: "L", origin: "P", destination: "DC", modes: [{ mode: "road", transit_days: 1 }] }] : [],
    production_sources: [route({ lead_time_days: depot ? 3 : 1, operations: [step(10, "R1", 2)], components: depot ? [{ product: "S", qty: 1 }] : [] }), ...(depot ? [route({ id: "MS", product: "S", operations: [step(10, "R1", 0.5)] })] : [])],
    demand: [...WANTED.slice(7 - n).map((day, i) => dem(8, day, { id: `D${i + 1}`, location })), dem(8, "2027-01-29", { id: "P", location })], confirmations: [{ order: "P", ship_from: location, ship_date: "2027-01-29", date: "2027-01-29", qty: 8, method: "ctp" }] });
};
T("FIVE-PROMISED seven orders before the one that was promised", 0, () => late(promised(7)));
for (const n of [1, 2, 3, 4, 5]) T(`FIVE-PROMISED at a depot, ${n} order(s) before the one that was promised`, 0, () => late(promised(n, true)));
// The clothing example: everybody has their goods in time. Saving the promises on the first day is no reason for anybody to have them later, whether all 16 orders are promised or one or two of them.
const clothing = () => {
  const ds: any = examples().find(([name]) => name === "apparel_omnichannel")![1], saved = commitPromise(ds, "entry") as any, all = { ...ds, ...saved.patch, ...saved.dataset };
  const only = (...ids: string[]) => ({ ...all, confirmations: all.confirmations.filter((c: any) => ids.includes(c.order)) });
  return [ds, all, only("SO-0008"), only("SO-0008", "SO-0024"), only("SO-0008", "SO-0040")].map((d) => { const { requirements, reqCoverage } = computePlanBundle(d); return Math.round(requirements.reduce((sum, r) => sum + (r.parent_order === null ? reqCoverage.get(r.id)?.lateQty ?? 0 : 0), 0)); });
};
T("FIVE-PROMISED saving the promises of the clothing example makes nobody late", [0, 0, 0, 0, 0], clothing);

// ---- 5. everything is firm, and 10 more are wanted ----
// FG and X are 0.1 h each: 60 of either are 6 h on R1. Each takes one RM, and new RM is there in seven days. FG is made in lots of 60. A wants 50 FG on Tue 19 and B 60 X on Sat 16. RM for both comes on Fri 15: X is made that day, FG on Mon 18. All of it is made firm.
// Then N wants 10 FG on Tue 12. RM ordered today is there on Mon 11 and they are made that day: a run of his own, and nobody is late. The 10 left over in A's firm run were kept for N instead, and he had them on Mon 18.
// The variants: 40 for N; and N wants them on Fri 8. Mon 11 is then the best there is: 10 late, but nobody waits for a firm run that comes later still.
const more = (qty: number, day: string) => {
  const ds = five({ settings: { run_reserve_days: 0 }, products: [...["FG", "X"].map((id) => ({ id, type: "FG", price: 100 })), { id: "RM", type: "RM" }], location_products: [lp({ lot_sizing: { policy: "FIXED", fixed_qty: 60 } }), lp({ product: "X" }), lp({ product: "RM", lot_sizing: { policy: "POQ", periods: 2 } })],
    purchasing_sources: [buy({ product: "RM", lead_time_days: 7 })], production_sources: [["FG", "MK"], ["X", "MX"]].map(([product, id]) => route({ id, product, components: [{ product: "RM", qty: 1 }], operations: [step(10, "R1", 0.1)] })),
    demand: [dem(50, "2027-01-19", { id: "A" }), dem(60, "2027-01-16", { id: "B", product: "X" })] }), firm = firmOrders(ds, { within_days: 60 }).dataset!;
  return has({ ...firm, demand: [...firm.demand!, dem(qty, day, { id: "N" })] });
};
for (const [qty, day, there, N] of [[10, "2027-01-12", "2027-01-12", 0], [40, "2027-01-12", "2027-01-12", 0], [10, "2027-01-08", "2027-01-11", 10]] as const)
  T(`FIVE-ONE-MORE ${qty} more for ${day}`, { A: ["2027-01-19", 0], B: ["2027-01-16", 0], N: [there, N] }, () => more(qty, day));

// The same in a larger company, where the firm run that was brought in for the 10 took the machine from another customer's 60, a day late. The part RS is there in seven days, on Mon 11, and a run of 60 is the 8 h of that day: nobody is late, the 10 included, wanted on Tue 12 or on Mon 11.
// Wanted on Fri 8 they can't be in time: only the 10 themselves are late.
for (const [day, own] of [["2027-01-12", 0], ["2027-01-11", 0], ["2027-01-08", 10]] as const) T(`FIVE-ONE-MORE all firm, and 10 more for ${day} make nobody else late`, { others: 0, own }, () => {
  const ds = company(17), firm = firmOrders(ds, { within_days: 90 }).dataset!, like = ds.demand!.find((d: any) => d.product === "AX" && d.kind === "sales_order")!;
  const b = computePlanBundle({ ...firm, demand: [...firm.demand!, { ...like, location: "P", id: "NEW", qty: 10, date: day, priority: 5 }] }), out = { others: 0, own: 0 };
  for (const r of b.requirements) if (!r.parent_order) out[r.id === "D:NEW" ? "own" : "others"] += b.reqCoverage.get(r.id)!.lateQty;
  return out;
});
