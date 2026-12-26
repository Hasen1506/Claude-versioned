// Faults found when the planner that works in steps was tested (draft #118), the second list, each worked out by hand.
// Mon 4 Jan 2027 is the first day. Machines and crews work Monday to Friday, 6:00 to 14:00, 40 h a week; one unit is one hour's work unless a case says otherwise.
import { buildMd04Timeline } from "../../scp/web/src/lib/planningViews.ts";
import { setOvertime } from "../../scp/web/src/lib/overtime.ts";
import { computePlanBundle, runWeekLoad } from "../../server/engine/core.ts";
import { applySchedule } from "../../server/engine/schedule.ts";
import { base, buy, dem, lp, res, route, T } from "./fixtures.ts";

const five = (o: any = {}): any => base({ calendars: [{ id: "C5", workdays: [0, 1, 2, 3, 4], holidays: [] }], products: ["FG", "G"].map((id) => ({ id, type: "FG", price: 100 })), resources: [res()], location_products: [lp(), lp({ product: "G" })],
  production_sources: [route(), route({ id: "MG", product: "G" })], ...o, settings: { default_calendar: "C5", horizon_days: 56, ...o.settings } });
/** The day each customer has the last of an order by the plan, and how much of it comes too late. */
const has = (ds: any) => {
  const { requirements, reqCoverage } = computePlanBundle(ds);
  return Object.fromEntries(requirements.filter((r) => r.kind === "sales_order").map((r) => [r.id.slice(2), [reqCoverage.get(r.id)!.availDate, reqCoverage.get(r.id)!.lateQty]] as const).sort((a, b) => (a[0] < b[0] ? -1 : 1)));
};
/** The hours each product is made in, as hours after midnight of 4 Jan (24 a day). */
const made = (ds: any) => {
  const { plan, placed } = computePlanBundle(ds), of = new Map([...plan.orders, ...ds.receipts].map((o: any) => [o.id, o.product]));
  return [...placed].flatMap(([id, p]) => p.steps.map((s) => `${of.get(id)} ${s.resource} ${s.start}-${s.end}`)).sort();
};
const says = (ds: any, ...codes: string[]) => computePlanBundle(ds).plan.exceptions.filter((e) => codes.includes(e.code)).map((e) => e.message.replace(/\b(MO|PR|TO)-\d+-\d+/, "$1")).sort();
const parts = (o: any = {}): any => five({ products: [{ id: "FG", type: "FG" }, { id: "G", type: "FG" }, { id: "RM", type: "RM" }], location_products: [lp(), lp({ product: "G" }), lp({ product: "RM" })],
  production_sources: [route({ components: [{ product: "RM", qty: 1 }] }), route({ id: "MG", product: "G" })], ...o });

// ---- 13. a long run starts as late as its hours allow, with a small reserve ----
// 40 FG are 40 h, wanted on Mon 25 Jan; the lead time says one day. At the last moment they run Tue 19 to Mon 25, done that day.
// None in hand: Tue 19 6:00 = 15 x 24 + 6 = 366, to Mon 25 14:00 = 518. One day, the default: Mon 18 (342) to Fri 22 14:00 (446).
// Three working days: Thu 14 (246) to Wed 20 14:00 (398).
for (const [days, runs] of [[0, "FG R1 366-518"], [undefined, "FG R1 342-446"], [3, "FG R1 246-398"]] as const)
  T(`TESTED-IN-HAND a run longer than its lead time begins ${days ?? "one (the default)"} working days before the last moment`, [[runs], ["2027-01-25", 0]], () => {
    const ds = five({ settings: days === undefined ? {} : { run_reserve_days: days }, production_sources: [route({ lead_time_days: 1 })], location_products: [lp()], products: [{ id: "FG", type: "FG" }], demand: [dem(40, "2027-01-25", { id: "A" })] });
    return [made(ds), has(ds).A];
  });

// ---- 14. messages ----
// A new order takes 14 days: there on Mon 18. PO-1 brings 100 on Tue 12, and nothing on order is brought forward (a horizon of 0 days). A waits for 100 since Fri 8, B wants 100 on Fri 29.
// A gets PO-1 on the 12th, so nobody is told to push it out to the 29th.
T("TESTED-NOT-OUT nobody is asked to push out an order a customer waits for", { A: ["2027-01-12", 100], B: ["2027-01-29", 0], out: [] }, () => {
  const ds = base({ settings: { horizon_days: 56, rescheduling_horizon_days: 0 }, location_products: [lp()], purchasing_sources: [buy({ lead_time_days: 14 })], receipts: [{ id: "PO-1", kind: "purchase", location: "P", product: "FG", qty: 100, due_date: "2027-01-12", source: "PU" }],
    demand: [dem(100, "2027-01-08", { id: "A" }), dem(100, "2027-01-29", { id: "B" })] });
  return { ...has(ds), out: says(ds, "RESCHEDULE_OUT", "RECEIPT_NOT_NEEDED") };
});
// 40 FG are wanted on Mon 25 and have a lead time of one day, so the plan first asks for their 40 RM on Fri 22. They are 40 h of work and begin on Mon 18 (see TESTED-IN-HAND),
// the day PO-1 brings the RM: it isn't 4 days too soon.
T("TESTED-NOT-OUT-RUN nobody is asked to push out parts that a run takes on the day they come", { A: ["2027-01-25", 0], made: ["FG R1 342-446"], out: [] }, () => {
  const ds = parts({ production_sources: [route({ lead_time_days: 1, components: [{ product: "RM", qty: 1 }] })], receipts: [{ id: "PO-1", kind: "purchase", location: "P", product: "RM", qty: 40, due_date: "2027-01-18" }], demand: [dem(40, "2027-01-25", { id: "A" })] });
  return { A: has(ds).A, made: made(ds), out: says(ds, "RESCHEDULE_OUT", "RECEIPT_NOT_NEEDED") };
});
// 10 FG are wanted on Fri 8. RM takes 14 days: there on Mon 18, 10 days after it. Mon 18 8 h, Tue 19 2 h: done on the 19th, 11 days late. Both orders say so.
T("TESTED-LATE-SAYS a run that comes late because it waits for its parts says so, with the day", { A: ["2027-01-19", 10], run: ["MO: the RM it needs comes only on 2027-01-18. It is available 2027-01-19, 11 d after it is needed"], silent: [] }, () => {
  const ds = parts({ purchasing_sources: [buy({ product: "RM", lead_time_days: 14 })], demand: [dem(10, "2027-01-08", { id: "A" })] }), { plan } = computePlanBundle(ds);
  return { A: has(ds).A, run: says(ds, "PARTS_LATE"), silent: plan.orders.filter((o) => o.delay_days > 0 && !plan.exceptions.some((e) => e.order_id === o.id)).map((o) => o.id) };
});
// 40 FG and 40 G, both wanted on Tue 5: a week of the one machine each. One is done on Fri 8, 3 days late, the other on Fri 15, 10 days late: that is what the messages say, not that both could be there on the 8th.
T("TESTED-LATE-DAY an order that should have started already says the day it comes now", ["make MO: start would be before today; earliest availability 2027-01-08 (3 d after need)", "make MO: start would be before today; earliest availability 2027-01-15 (10 d after need)"], () =>
  says(five({ demand: [dem(40, "2027-01-05"), dem(40, "2027-01-05", { product: "G" })] }), "START_IN_PAST"));

// ---- 15. parts come for the day of the run ----
// G has 40 h for Fri 8 and goes first, FG has 8 h for the same day: made on Mon 11. Its RM, one day away, was for Fri 8; ordered on Fri 8 it is there for Mon 11.
T("TESTED-PARTS-THEN parts are bought for the day the machine gets to the run", { made: ["FG R1 174-182", "G R1 6-110"], RM: ["2027-01-08", "2027-01-11"] }, () => {
  const ds = parts({ purchasing_sources: [buy({ product: "RM", lead_time_days: 1 })], demand: [dem(40, "2027-01-08", { product: "G", priority: 1 }), dem(8, "2027-01-08", { priority: 9 })] });
  const o = computePlanBundle(ds).plan.orders.find((x) => x.product === "RM")!;
  return { made: made(ds), RM: [o.start_date, o.available_date] };
});
// The same with 8 RM to be kept in reserve and none there: the reserve is short from the first day, so the order isn't put off.
T("TESTED-PARTS-RESERVE parts that also fill the reserve are not put off", "2027-01-05", () => {
  const ds = parts({ location_products: [lp(), lp({ product: "G" }), lp({ product: "RM", safety_stock: { method: "fixed", qty: 8 } })], purchasing_sources: [buy({ product: "RM", lead_time_days: 1 })], demand: [dem(40, "2027-01-08", { product: "G", priority: 1 }), dem(8, "2027-01-08", { priority: 9 })] });
  return computePlanBundle(ds).plan.orders.filter((x) => x.product === "RM").map((o) => o.available_date).sort()[0];
});

// ---- 16. a night shift with a break ----
// R1 works from 22:00 to 6:00 with a break from 2:00 to 2:30: 7.5 h. 15 FG at half an hour each fill the night that begins on Mon 4 and are done at 6:00: Monday's work, for Monday's customer.
// The next 15 are the Tuesday night's.
T("TESTED-NIGHT-BREAK what a night shift does after its break belongs to the day it began on", { A: ["2027-01-04", 0], B: ["2027-01-05", 0], load: { "2027-01-04": 7.5, "2027-01-05": 7.5 } }, () => {
  const ds = five({ resources: [res({ shifts: [{ start: "22:00", end: "06:00", break_start: "02:00", break_minutes: 30 }] })], production_sources: [route({ operations: [{ seq: 10, resource: "R1", run_hours_per_unit: 0.5 }] })],
    demand: [dem(15, "2027-01-04", { id: "A" }), dem(15, "2027-01-05", { id: "B" })] });
  return { ...has(ds), load: computePlanBundle(ds).plan.resources[0].daily_load };
});

// ---- 17. a load in parts ----
// 80 FG are wanted at the depot on Fri 8 and 40 are at the plant. The other 40 are made 8 a day from Mon 4 to Fri 8 and can leave the next morning; the way takes two days, and nothing leaves on a weekend.
// Wed 6: 40 + Monday's 8 + Tuesday's 8 = 56 leave and are there on Fri 8. Then 8 leave on Thu 7 (there Sat 9), 8 on Fri 8 (there Sun 10) and the last 8, done on Friday, on Mon 11 (there Wed 13).
// At the end of the first week the depot is 80 - 56 - 8 - 8 = 8 short and the plant has the last 8; it was 80 short and 0. The page of the product has a line for each part.
const depot = (o: any = {}) => five({ products: [{ id: "FG", type: "FG", price: 100 }], location_products: [lp({ on_hand: 40 }), lp({ location: "DC" })], production_sources: [route()], lanes: [{ id: "L", origin: "P", destination: "DC", modes: [{ mode: "truck", transit_days: 2, cost_per_unit: 1, default: true }] }], demand: [dem(80, "2027-01-08", { id: "A", location: "DC" })], ...o });
const listed = (ds: any, at: string, kind: string) => { const { plan, requirements } = computePlanBundle(ds); return buildMd04Timeline(ds, plan, requirements, "FG", at, { prod: (x) => x, loc: (x) => x }).rows.filter((r) => r.elementLabel.startsWith(kind)).map((r) => [r.date, r.qty]); };
const left = (ds: any, at: string) => computePlanBundle(ds).plan.nodes.find((n) => n.location === at && n.product === "FG")!.buckets[0].projected_on_hand;
const leaves = [["2027-01-06", -56], ["2027-01-07", -8], ["2027-01-08", -8], ["2027-01-11", -8]], comes = [["2027-01-08", 56], ["2027-01-09", 8], ["2027-01-10", 8], ["2027-01-13", 8]];
T("TESTED-LOAD-PARTS a load that goes in parts is shown and counted part by part", { leaves, comes, plant: 8, depot: -8 }, () => ({ leaves: listed(depot(), "P", "Transfer out"), comes: listed(depot(), "DC", "Transfer"), plant: left(depot(), "P"), depot: left(depot(), "DC") }));
// The same as a load that is firm already, for Wed 6, with nothing at the plant and 24 to bring: Monday's and Tuesday's 16 leave on Wed 6, Wednesday's 8 on Thu 7. Nothing leaves before it is made.
T("TESTED-LOAD-FIRM a firm load leaves when its goods are made, not before", { leaves: [["2027-01-06", -16], ["2027-01-07", -8]], comes: [["2027-01-08", 16], ["2027-01-09", 8]] }, () => {
  const ds = depot({ location_products: [lp(), lp({ location: "DC" })], demand: [dem(24, "2027-01-08", { id: "A", location: "DC" })],
    receipts: [{ id: "TO-9", kind: "transfer", location: "DC", product: "FG", qty: 24, start_date: "2027-01-06", due_date: "2027-01-08", source: "L", reservations: [{ location: "P", product: "FG", qty: 24, date: "2027-01-06" }] }] });
  return { leaves: listed(ds, "P", "Transfer out"), comes: listed(ds, "DC", "Transfer") };
});
// Where the lane isn't known the load goes whole, when the last of it is there: Thu 7, not Wed 6.
T("TESTED-LOAD-WHOLE a firm load without a lane leaves when all of it is there", [["2027-01-07", -24]], () => listed(depot({ location_products: [lp(), lp({ location: "DC" })], demand: [dem(24, "2027-01-08", { id: "A", location: "DC" })],
  receipts: [{ id: "TO-9", kind: "transfer", location: "DC", product: "FG", qty: 24, start_date: "2027-01-06", due_date: "2027-01-08", reservations: [{ location: "P", product: "FG", qty: 24, date: "2027-01-06" }] }] }), "P", "Transfer out"));

// ---- 18. dates sent from the Schedule ----
// FG is made 6 at a time. A wants 6 on Mon 4, B and C 4 each on Wed 6: three runs, the first Mon 6:00 to 12:00, the second Tue 6:00 to 12:00 and the third after it to Wed 10:00. All are in time.
// Sent to the plan, the three are orders with those days and hours. The rows they stand in say nothing: upside down, A still has the first.
T("TESTED-ROWS the order of the rows changes nobody's date after Send dates", [1, 2].map(() => ({ A: ["2027-01-04", 0], B: ["2027-01-06", 0], C: ["2027-01-06", 0] })), () => {
  const ds = five({ location_products: [lp({ lot_sizing: { policy: "FIXED", fixed_qty: 6 } })], products: [{ id: "FG", type: "FG" }], production_sources: [route()], demand: [dem(6, "2027-01-04", { id: "A" }), dem(4, "2027-01-06", { id: "B" }), dem(4, "2027-01-06", { id: "C" })] }), sent = applySchedule(ds).dataset!;
  return [sent, { ...sent, receipts: [...sent.receipts!].reverse() }].map(has);
});
// Two firm runs for customers of the same day, Tue 5, on one machine: G, 10 h, begins on Mon 4 and FG, 6 h, on Tue 5. G: Mon 8 h, Tue 6:00 to 8:00. FG: Tue 8:00 to 14:00. Both are in time.
// Were FG first in turn it would have Tue 6:00 to 12:00, and G's last 2 h would come after it.
T("TESTED-FIRM-START of two firm runs for one day the one that begins first goes first", ["FG R1 32-38", "G R1 6-32"], () => {
  const wo = (id: string, product: string, source: string, qty: number, start_date: string) => ({ id, kind: "production", location: "P", product, qty, start_date, due_date: "2027-01-05", source, reservations: [] });
  return made(five({ receipts: [wo("WO-1", "FG", "MK", 6, "2027-01-05"), wo("WO-2", "G", "MG", 10, "2027-01-04")], demand: [dem(6, "2027-01-05", { id: "A" }), dem(10, "2027-01-05", { id: "B", product: "G" })] }));
});

// ---- 19. a firm run and the rest of its order ----
// A wants 100 FG on Fri 8, 10 an hour. There are 80 RM and the next come on Mon 18 (14 days). WO-1 makes 80 of them from the 80 RM: Mon 4 6:00 to 14:00. The other 20 wait for their RM: Mon 18 6:00 to 8:00, 20 late.
// Were the 20 to take 20 of the 80 RM, WO-1 would have 60, wait for the 18th and bring all its 80 then.
T("TESTED-FIRM-PARTS a firm run keeps its parts from the rest of its order", { A: ["2027-01-18", 20], made: ["FG R1 342-344", "FG R1 6-14"] }, () => {
  const ds = parts({ location_products: [lp(), lp({ product: "G" }), lp({ product: "RM", on_hand: 80 })], purchasing_sources: [buy({ product: "RM", lead_time_days: 14 })], demand: [dem(100, "2027-01-08", { id: "A" })],
    production_sources: [route({ operations: [{ seq: 10, resource: "R1", run_hours_per_unit: 0.1 }], components: [{ product: "RM", qty: 1 }] })],
    receipts: [{ id: "WO-1", kind: "production", location: "P", product: "FG", qty: 80, start_date: "2027-01-04", due_date: "2027-01-08", source: "MK", reservations: [{ location: "P", product: "RM", date: "2027-01-04", qty: 80 }] }] });
  return { A: has(ds).A, made: made(ds) };
});

// ---- 20. the weekly load ----
const week = (ds: any) => { const m = runWeekLoad(ds).machines.find((x) => x.resource === "R1"); return m ? [m.weeks[0].required_hours, m.weeks[0].status, m.short_hours] : null; };
// 60 are wanted on Fri 8 and 30 are there: 30 h of 40. Without the stock it is 60 h of 40, 20 short.
T("TESTED-LOAD-STOCK the weekly load leaves out what is in stock", [[30, "ok", 0], [60, "over", 20]], () => [30, 0].map((on_hand) => week(five({ location_products: [lp({ on_hand })], demand: [dem(60, "2027-01-08")] }))));
// An order of 30 that comes in on Wed 6 leaves 30 h to do as well.
T("TESTED-LOAD-ORDER the weekly load leaves out what is on order", [30, "ok", 0], () => week(five({ location_products: [lp()], receipts: [{ id: "PO-1", kind: "purchase", location: "P", product: "FG", qty: 30, due_date: "2027-01-06" }], demand: [dem(60, "2027-01-08")] })));
// 45 h are wanted by Fri 8. The machine has 40 h and 2 h of overtime a day, 50 h in all: over without the overtime, fine with it.
T("TESTED-LOAD-OVERTIME the weekly load counts overtime where the plan may use it", [[45, "over", 5], [45, "ok", 0]], () =>
  [false, true].map((capacity_overtime) => week(five({ settings: { capacity_overtime }, resources: [res({ overtime_hours_per_day: 2 })], demand: [dem(45, "2027-01-08")] }))));
// Each FG brings one CO with it. 20 of each are wanted: 20 h make both. CO's own recipe is only for what is wanted beyond that: with 25 CO, 5 h more.
T("TESTED-LOAD-TOGETHER a product that comes with another one is not made again", [[20, "ok", 0], [25, "ok", 0]], () => [20, 25].map((co) => week(five({ products: [{ id: "FG", type: "FG" }, { id: "CO", type: "FG" }], location_products: [lp(), lp({ product: "CO" })],
  production_sources: [route({ co_products: [{ product: "CO", qty: 1, cost_share: 0.2 }] }), route({ id: "MC", product: "CO" })], demand: [dem(20, "2027-01-08"), dem(co, "2027-01-08", { product: "CO" })] }))));
// Overtime was on in the Schedule's settings only. Turned off it is off: 40 are done by Fri 8 and 5 come on Mon 11; before, 10 h a day did it all by Fri 8.
T("TESTED-ONE-SWITCH overtime turned off in one place is off", [["2027-01-08", 0], ["2027-01-11", 5]], () => {
  const ds = five({ scheduling: { overtime: true }, resources: [res({ overtime_hours_per_day: 2 })], demand: [dem(45, "2027-01-08", { id: "A" })] }), off = structuredClone(ds);
  setOvertime(off, false);
  return [has(ds).A, has(off).A];
});
