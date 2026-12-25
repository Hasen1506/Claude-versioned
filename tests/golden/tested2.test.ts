// Faults found when the planner that works in steps was tested (draft #118), the second list, each worked out by hand.
// Mon 4 Jan 2027 is the first day. Machines and crews work Monday to Friday, 6:00 to 14:00, 40 h a week; one unit is one hour's work unless a case says otherwise.
import { setOvertime } from "../../scp/web/src/lib/overtime.ts";
import { computePlanBundle, runWeekLoad } from "../../server/engine/core.ts";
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
