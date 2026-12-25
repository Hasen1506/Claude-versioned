// The planner in steps: the load before the plan, the plan level by level, then the runs fitted into the machines' hours, and one date on every page.
// Mon 4 Jan 2027 is the first day. Machines work Monday to Friday, 8 hours a day, 40 a week; one FG is one hour's work unless a case says otherwise.
import { computePlanBundle, runWeekLoad } from "../../server/engine/core.ts";
import { runSales } from "../../server/engine/planning.ts";
import { runEntry } from "../../server/engine/promise/run.ts";
import { runSchedule } from "../../server/engine/schedule.ts";
import { base, buy, dem, lp, res, route, T } from "./fixtures.ts";

const five = (o: any = {}): any => base({ calendars: [{ id: "C5", workdays: [0, 1, 2, 3, 4], holidays: [] }], products: [{ id: "FG", type: "FG", price: 100 }], resources: [res()], location_products: [lp()], production_sources: [route()],
  ...o, settings: { default_calendar: "C5", ...o.settings } });
/** The day each customer has the last of an order by the plan, and how much of it comes too late. */
const has = (ds: any) => {
  const { requirements, reqCoverage } = computePlanBundle(ds);
  return Object.fromEntries(requirements.filter((r) => r.kind === "sales_order").map((r) => [r.id.slice(2), [reqCoverage.get(r.id)!.availDate, reqCoverage.get(r.id)!.lateQty]] as const).sort((a, b) => (a[0] < b[0] ? -1 : 1)));
};
const finish = (ds: any) => Object.fromEntries(runSchedule(ds).orders.map((o) => [o.id, o.finish_date]));
const lane = (o: any = {}) => ({ id: "L", origin: "P", destination: "DC", modes: [{ mode: "truck", transit_days: 1, cost_per_unit: 1, default: true }], ...o });
const kept = (order: string, date: string, qty: number) => ({ order, ship_from: "P", ship_date: date, date, qty, method: "ctp", goods_issue: null });

// ---- before the plan ----
// FG takes 1 h on R1 and two HF, each 0.25 h on R2. Wanted: 30 on Wed 6, 50 on Wed 13, 45 on Wed 20 Jan.
// R1: 30, 50 and 45 h of 40: 75 %, 125 %, 112.5 %. By the end of week two 80 h are asked of 80, so working ahead is enough; by Sun 24 Jan 125 of 120: 5 h short.
// R2 makes the HF before the FG begin. 50 FG are 6¼ days' work, so the 100 HF for Wed 13 are wanted by Tue 5 Jan at the latest, in week one with the 60 for the 30: 15 + 25 = 40 h of 40.
// 45 FG are 5⅝ days' work: the 90 HF for Wed 20 are wanted by Wed 13 Jan at the latest, in week two: 22.5 h.
T("PLANNER-LOAD the hours each machine is asked for are counted before the plan, week by week", { R1: [[30, 50, 45, 0], ["ok", "over", "over", "ok"], 5, "2027-01-24"], R2: [[40, 22.5, 0, 0], ["ok", "ok", "ok", "ok"], 0, null] }, () => {
  const load = runWeekLoad(five({ products: [{ id: "FG", type: "FG", price: 100 }, { id: "HF", type: "SFG" }], resources: [res(), res({ id: "R2" })], location_products: [lp(), lp({ product: "HF" })],
    production_sources: [route({ components: [{ product: "HF", qty: 2 }] }), route({ id: "MH", product: "HF", operations: [{ seq: 10, resource: "R2", run_hours_per_unit: 0.25 }] })],
    demand: [dem(30, "2027-01-06", { id: "A" }), dem(50, "2027-01-13", { id: "B" }), dem(45, "2027-01-20", { id: "C" })] }));
  return Object.fromEntries(load.machines.map((m) => [m.resource, [m.weeks.map((w) => w.required_hours), m.weeks.map((w) => w.status), m.short_hours, m.short_by]]));
});

// ---- one date on every page ----
// Three orders of 40, wanted on Wed 6, Thu 7 and Fri 8 Jan, made 40 at a time: 40 h each, so one run a week. What is wanted first goes first:
//   SO-1  4 to 8 Jan: 8 a day, 24 of it by the 6th, the other 16 by Fri 8 Jan;   SO-2  11 to 15 Jan;   SO-3  18 to 22 Jan.
// All 120 h are asked for in the first week and 40 of them fit. Due to ship by Thu 7 Jan are SO-1 and SO-2, and the list says when the last of each is there.
// The dates are the same whether the company "keeps to weekly limits" or not: machine hours are never optional.
for (const on of [true, false]) T(`PLANNER-ONE-DATE the plan, Promise dates, Orders, the shipping list and the Schedule show one date (weekly limits ${on ? "on" : "off"})`, {
  plan: { "SO-1": ["2027-01-08", 16], "SO-2": ["2027-01-15", 40], "SO-3": ["2027-01-22", 40] }, promise: { "SO-1": "2027-01-08", "SO-2": "2027-01-15", "SO-3": "2027-01-22" }, orders: { "SO-1": "2027-01-08", "SO-2": "2027-01-15", "SO-3": "2027-01-22" },
  list: { "SO-1": "2027-01-08", "SO-2": "2027-01-15" }, schedule: ["2027-01-08", "2027-01-15", "2027-01-22"], asked: [120, 0, 0, 0], fitted: [40, 40, 40, 0],
}, () => {
  const ds = five({ settings: { capacity_constrained: on }, location_products: [lp({ lot_sizing: { policy: "FIXED", fixed_qty: 40 } })], demand: ["2027-01-06", "2027-01-07", "2027-01-08"].map((d, i) => dem(40, d, { id: `SO-${i + 1}` })) });
  const sales = runSales(ds), r1 = computePlanBundle(ds).plan.resources[0], sorted = (rows: [string, unknown][]) => Object.fromEntries(rows.sort((a, b) => (a[0] < b[0] ? -1 : 1)));
  return { plan: has(ds), promise: sorted(runEntry(ds).orders.map((o) => [o.order, o.lines.map((l) => l.date).sort().at(-1)])), orders: sorted(sales.orders.flatMap((o) => o.lines.map((l): [string, unknown] => [l.id, l.planned]))),
    list: sorted(sales.to_deliver.map((t) => [t.order, t.planned])), schedule: Object.values(finish(ds)).sort(), asked: r1.buckets.map((b) => b.asked_hours), fitted: r1.buckets.map((b) => b.load_hours) };
});

// Goods finished in the course of a day can be fetched that day; the truck to the depot takes them the next morning and is there a day later.
// 8 are wanted at the plant on Mon 4 Jan, 8 at the depot on Wed 6: the plant's customer fetches Monday's 8, Tuesday's 8 leave on Wed 6 and are there on Thu 7.
T("PLANNER-TRUCK goods finished during the day leave the next morning, in the plan and in Promise dates", [{ AT: ["2027-01-04", 0], DEPOT: ["2027-01-07", 8] }, { AT: "2027-01-04", DEPOT: "2027-01-07" }], () => {
  const ds = five({ lanes: [lane()], location_products: [lp({ lot_sizing: { policy: "FIXED", fixed_qty: 8 } }), lp({ location: "DC" })], demand: [dem(8, "2027-01-04", { id: "AT" }), dem(8, "2027-01-06", { id: "DEPOT", location: "DC" })] });
  return [has(ds), Object.fromEntries(runEntry(ds).orders.map((o) => [o.order, o.lines.at(-1)!.date]))];
});

// ---- firm runs ----
// The firm run of 8 (one day) was to be made on Tue 5 Jan, but its parts come on Wed 6. Ten planned runs of 8 for the 80 Z of Fri 8 Jan want the same machine.
// It goes when its parts are there, on the 6th, not behind the others. Z: 4, 5, 7 and 8 Jan make 32 in time; the other 48 on 11 to 15 and 18 Jan.
// The machine works 11 × 8 = 88 h, each counted once, where it is worked: 40, 40 and 8.
T("PLANNER-FIRM-PART-LATE a firm run whose part comes a day late is made that day later, and its hours count once", [{ "SO-1": ["2027-01-06", 8], "SO-2": ["2027-01-18", 48] }, "2027-01-06", [40, 40, 8, 0]], () => {
  const ds = five({ products: [{ id: "FG", type: "FG", price: 100 }, { id: "Z", type: "FG", price: 100 }, { id: "RM", type: "RM", price: 1 }], location_products: [lp(), lp({ product: "Z", lot_sizing: { policy: "FIXED", fixed_qty: 8 } }), lp({ product: "RM" })],
    production_sources: [route({ components: [{ product: "RM", qty: 1 }] }), route({ id: "MZ", product: "Z" })], purchasing_sources: [buy({ id: "PR", product: "RM" })],
    receipts: [{ id: "WO-1", kind: "production", location: "P", product: "FG", qty: 8, start_date: "2027-01-05", due_date: "2027-01-05", source: "MK" }, { id: "PO-1", kind: "purchase", location: "P", product: "RM", qty: 8, start_date: "2027-01-01", due_date: "2027-01-06", source: "PR" }],
    demand: [dem(8, "2027-01-05", { id: "SO-1" }), dem(80, "2027-01-08", { id: "SO-2", product: "Z" })] });
  return [has(ds), finish(ds)["WO-1"], computePlanBundle(ds).plan.resources[0].buckets.map((b) => b.load_hours)];
});
// 16 are wanted on Wed 6 Jan and a firm run of 16 is set for Tue 12 and Wed 13 Jan. The plan keeps the run's days, dates the order the 13th, asks to bring the run in, and makes nothing twice.
T("PLANNER-FIRM-LATER a firm run that comes too late is asked for sooner, not made again", [{ "SO-1": ["2027-01-13", 16] }, 0, [["WO-1", "2027-01-06"]], [0, 16, 0, 0]], () => {
  const ds = five({ receipts: [{ id: "WO-1", kind: "production", location: "P", product: "FG", qty: 16, start_date: "2027-01-12", due_date: "2027-01-13", source: "MK" }], demand: [dem(16, "2027-01-06", { id: "SO-1" })] });
  const { plan } = computePlanBundle(ds);
  return [has(ds), plan.orders.length, plan.exceptions.filter((e) => e.code === "RESCHEDULE_IN").map((e) => [e.order_id, e.date]), plan.resources[0].buckets.map((b) => b.load_hours)];
});
// 20 in stock, made 60 at a time, 10 an hour. 80 are wanted on Tue 5 Jan and 100 on Thu 14; one run of 60 is firm for Thu 14. 180 less 20 less 60 is 100: two more runs whatever
// happens. So the firm one is not asked to come on the 5th: one new run is made on Mon 4, the other on Wed 13, and with the firm one of the 14th everybody is served in time.
T("PLANNER-FIRM-STAYS a firm run for later stays where it is when more has to be made anyway", { "SO-1": ["2027-01-05", 0], "SO-2": ["2027-01-14", 0] }, () => has(five({ location_products: [lp({ on_hand: 20, lot_sizing: { policy: "FIXED", fixed_qty: 60 } })],
  production_sources: [route({ operations: [{ seq: 10, resource: "R1", run_hours_per_unit: 0.1 }] })], receipts: [{ id: "WO-1", kind: "production", location: "P", product: "FG", qty: 60, start_date: "2027-01-14", due_date: "2027-01-14", source: "MK" }],
  demand: [dem(80, "2027-01-05", { id: "SO-1" }), dem(100, "2027-01-14", { id: "SO-2" })] })));
// 80 FG are wanted on Wed 13 Jan. They take one working day, and one HF each: 30 are there, 50 come on the 13th. 30 are begun on Tue 12 and there on the 13th; the 50 are begun on the 13th
// and there on Thu 14. Waiting for all 80 would make all 80 late.
T("PLANNER-FIRST-PART what can be made in time is, though the rest of its parts come on the last day", { "SO-1": ["2027-01-14", 50] }, () => has(five({ products: [{ id: "FG", type: "FG", price: 100 }, { id: "HF", type: "RM", price: 1 }],
  location_products: [lp(), lp({ product: "HF", on_hand: 30 })], production_sources: [{ id: "MK", location: "P", product: "FG", fixed_lead_time_workdays: 1, components: [{ product: "HF", qty: 1 }] }], purchasing_sources: [buy({ id: "PH", product: "HF", lead_time_days: 60 })],
  receipts: [{ id: "PO-1", kind: "purchase", location: "P", product: "HF", qty: 50, start_date: "2027-01-01", due_date: "2027-01-13", source: "PH" }], demand: [dem(80, "2027-01-13", { id: "SO-1" })] })));
// A firm shipment of 10 to the depot was to leave on Tue 5 Jan, but its goods reach the plant on Thu 7. It leaves then and is there on Fri 8.
T("PLANNER-FIRM-TRUCK-LATE a firm shipment whose goods come late leaves when they are there and takes its days on the road", { "SO-1": ["2027-01-08", 10] }, () => has(five({ production_sources: [], resources: [], purchasing_sources: [buy()], lanes: [lane()],
  location_products: [lp(), lp({ location: "DC" })], receipts: [{ id: "STO-1", kind: "transfer", location: "DC", product: "FG", qty: 10, start_date: "2027-01-05", due_date: "2027-01-06", source: "L" },
    { id: "PO-1", kind: "purchase", location: "P", product: "FG", qty: 10, start_date: "2027-01-01", due_date: "2027-01-07", source: "PU" }], demand: [dem(10, "2027-01-06", { id: "SO-1", location: "DC" })] })));

// ---- who gets scarce goods ----
// 20 in stock at the plant; more takes 14 days: there on Mon 18 Jan, at the depot on the 19th. The depot wants 10 on Tue 5 and 20 on Thu 7 Jan, so they leave
// on Mon 4 and Wed 6; the plant's own customer wants 10 on Tue 5. In that order the depot's first 10 and the customer's 10 are there, and nothing is left for the depot's 20.
// The plan has one shipment a week, of 30: it does not take all 20 on the Monday.
T("PLANNER-SCARCE a shipment that is short takes what its first day needs; the next goes to who wants it next", { "D-1": ["2027-01-05", 0], "D-2": ["2027-01-19", 20], "P-1": ["2027-01-05", 0] }, () => has(five({ production_sources: [], resources: [],
  purchasing_sources: [buy({ lead_time_days: 14 })], lanes: [lane()], location_products: [lp({ on_hand: 20 }), lp({ location: "DC" })],
  demand: [dem(10, "2027-01-05", { id: "D-1", location: "DC" }), dem(20, "2027-01-07", { id: "D-2", location: "DC" }), dem(10, "2027-01-05", { id: "P-1" })] })));
// Two orders of 40 in one week, 40 h each. A is wanted on Wed 6 Jan and nobody was told a day; B, wanted on Fri 8, was promised for the 8th. What was promised is made first: 4 to 8 Jan. A follows on the 15th.
T("PLANNER-PROMISED what was promised goes first, also when both would be one run", { A: ["2027-01-15", 40], B: ["2027-01-08", 0] }, () => has(five({ demand: [dem(40, "2027-01-06", { id: "A" }), dem(40, "2027-01-08", { id: "B" })], confirmations: [kept("B", "2027-01-08", 40)] })));
// A was wanted on Tue 5 Jan and promised for Fri 15; B, wanted on Fri 8, was promised for the 8th. A's turn is on the day it was told: B on 4 to 8 Jan, A on 11 to 15, and both promises hold.
T("PLANNER-PROMISED-LATER an order promised for later has its turn then", { A: ["2027-01-15", 40], B: ["2027-01-08", 0] }, () => has(five({ demand: [dem(40, "2027-01-05", { id: "A" }), dem(40, "2027-01-08", { id: "B" })],
  confirmations: [kept("A", "2027-01-15", 40), kept("B", "2027-01-08", 40)] })));
