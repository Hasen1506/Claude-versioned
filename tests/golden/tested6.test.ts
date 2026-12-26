// The small faults of the planner that were left for after the merge, each worked out by hand.
// Mon 4 Jan 2027 is the first day. Machines work 8 hours a day.
import { runSchedule } from "../../server/engine/schedule.ts";
import { addDays, computePlanBundle } from "../../server/engine/core.ts";
import { firmOrders } from "../../server/engine/orders.ts";
import { base, buy, dem, lp, res, route, T } from "./fixtures.ts";
import { twoStages } from "./random.ts";

const weekdays = { calendars: [{ id: "C5", workdays: [0, 1, 2, 3, 4], holidays: [] }] };

// ---- 6. a run for the reserve waits for new parts ----
// 150 RM are there, one goes into each piece, and more take 28 days: ordered today they come on Mon 1 Feb. A wants 100 F on Wed 20 and B 50 G on Tue 26: together all 150, and both can be in time.
// F is to have 30 in reserve and has none. Made today they would take 30 of the 150, and B's 50 G would have to wait for February. So they are made of new RM; 130 F are planned all the same.
// The variants: G keeps a reserve of 70 as well, or a third product H one of 40 that nobody asks for; and with 130 RM there B can only have 30 in time, whatever is done: 20 late, not 50.
const reserve = (there: number, kept: Record<string, number>) => {
  const { reqCoverage, plan } = computePlanBundle(base({ ...weekdays, settings: { default_calendar: "C5", capacity_constrained: true, horizon_days: 56 }, products: [...["F", "G", "H"].map((id) => ({ id, type: "FG", price: 100 })), { id: "RM", type: "RM", price: 5 }],
    location_products: [...["F", "G", "H"].map((product) => lp({ product, safety_stock: { method: "fixed", qty: kept[product] ?? 0 } })), lp({ product: "RM", on_hand: there })], resources: [res()], purchasing_sources: [buy({ product: "RM", lead_time_days: 28 })],
    production_sources: ["F", "G", "H"].map((product) => route({ id: `MK-${product}`, product, components: [{ product: "RM", qty: 1 }], operations: [{ seq: 10, resource: "R1", run_hours_per_unit: 0.1 }] })),
    demand: [dem(100, "2027-01-20", { id: "A", product: "F" }), dem(50, "2027-01-26", { id: "B", product: "G" })] }));
  const made = (p: string) => plan.orders.filter((o) => o.kind === "make" && o.product === p).reduce((sum, o) => sum + o.qty, 0);
  return [...["A", "B"].map((id) => reqCoverage.get(`D:${id}`)!.lateQty), made("F"), made("G"), made("H")];
};
T("SMALL-6 a run for the reserve leaves the parts to the orders", [[0, 0, 130, 50, 0], [0, 0, 130, 120, 0], [0, 0, 130, 50, 40], [0, 20, 130, 50, 0]], () => [reserve(150, { F: 30 }), reserve(150, { F: 30, G: 70 }), reserve(150, { F: 30, H: 40 }), reserve(130, { F: 30 })]);

// ---- 7. a firm run that is too long for the days before a repair ----
// 24 units of an hour each are firm for Mon 11 and Tue 12 and wanted on Wed 13, when the machine's repair begins (to Fri 15). Two days hold 16 hours: the last 8 would be made
// after the repair, on Mon 18, 8 late. Begun on Fri 8 at 06:00 (hour 102) all 24 are done on Tue 12. The repair is after the run's own dates, so it wasn't looked at.
// 16 units fit in its two days and keep them (Mon 11, hour 174). Without the repair the 24 are done on the 13th, in time (goods made on the day are in time).
const repair = (qty: number, stop: boolean) => {
  const ds = base({ ...weekdays, settings: { default_calendar: "C5", capacity_constrained: true }, location_products: [lp()], production_sources: [route()], resources: [res({ capacity_changes: stop ? [{ valid_from: "2027-01-13", valid_to: "2027-01-15", units: 0 }] : [] })],
    demand: [dem(qty, "2027-01-13", { id: "SO" })], receipts: [{ id: "WO-1", kind: "production", location: "P", product: "FG", qty, source: "MK", start_date: "2027-01-11", due_date: "2027-01-12" }] });
  const { kpis, ops } = runSchedule(ds);
  return [kpis.late_qty, Math.min(...ops.map((o) => o.setup_start))];
};
T("SMALL-7 it begins before the weekend", [[0, 102], [0, 174], [0, 174]], () => [repair(24, true), repair(16, true), repair(24, false)]);

// ---- 9. the purchase that comes first is for the run that needs it first ----
// Every day is a working day here. The part RM comes 40 on Wed 6 and 24 on Fri 8. Y (40 pieces of 0.6 h on R2: 24 hours, three days) is wanted on Sun 10, Z (8 of an hour on R1, one day) on Sat 9 and
// X (16 of half an hour on R1, one day) on Wed 13. Y needs all 40 of Wednesday's: then it runs Wed 6 to Fri 8, 06:00 to 14:00 (hours 54 to 110). Z takes 8 of Friday's 24 and runs on Friday (102 to 110),
// in time for Saturday, and X takes the other 16 on Sat 9. Nothing is late. When Z took 8 of Wednesday's 40, Y had to wait for Friday and was done on Tue 12, 27 of it late.
T("SMALL-9 a run doesn't take an earlier purchase than it needs", { late: 0, y: [54, 110], z: [102, 110] }, () => {
  const run = (product: string, qty: number, start_date: string, due_date: string) => ({ id: `WO-${product}`, kind: "production", location: "P", product, qty, source: `MK-${product}`, start_date, due_date, reservations: [{ location: "P", product: "RM", date: start_date, qty }] });
  const make = (product: string, resource: string, run_hours_per_unit: number) => route({ id: `MK-${product}`, product, components: [{ product: "RM", qty: 1 }], operations: [{ seq: 10, resource, run_hours_per_unit }] });
  const po = (id: string, qty: number, due_date: string) => ({ id, kind: "purchase", location: "P", product: "RM", qty, due_date });
  const { kpis, ops } = runSchedule(base({ settings: { capacity_constrained: true }, products: [...["X", "Y", "Z"].map((id) => ({ id, type: "FG", price: 100 })), { id: "RM", type: "RM", price: 10 }], location_products: ["X", "Y", "Z", "RM"].map((product) => lp({ product })),
    resources: [res(), res({ id: "R2" })], production_sources: [make("X", "R1", 0.5), make("Y", "R2", 0.6), make("Z", "R1", 1)],
    receipts: [run("X", 16, "2027-01-09", "2027-01-09"), run("Y", 40, "2027-01-05", "2027-01-07"), run("Z", 8, "2027-01-06", "2027-01-06"), po("PO-1", 40, "2027-01-06"), po("PO-2", 24, "2027-01-08")],
    demand: [dem(16, "2027-01-13", { id: "SX", product: "X", priority: 1 }), dem(40, "2027-01-10", { id: "SY", product: "Y" }), dem(8, "2027-01-09", { id: "SZ", product: "Z" })] }));
  const of = (p: string) => [Math.min(...ops.filter((o) => o.product === p).map((o) => o.setup_start)), Math.max(...ops.filter((o) => o.product === p).map((o) => o.end))];
  return { late: kpis.late_qty, y: of("Y"), z: of("Z") };
});

// ---- 8. the next morning ----
// Everything the plan proposes is made firm. Nothing begins, leaves or comes on the first day. On the next morning nothing has been touched: every hour and every delivery the plan counted on is
// still ahead, so it can still be done just so, and no more goods can be late than the evening before. (These were 60, 7, 106, 112, 90 and 20 later.)
const late = (ds: any) => { const { requirements, reqCoverage } = computePlanBundle(ds); return requirements.reduce((sum, r) => sum + (r.parent_order ? 0 : reqCoverage.get(r.id)!.lateQty), 0); };
T("SMALL-8 a morning later nothing is later", [], () => [256, 331, 371, 353, 25, 24].flatMap((s) => {
  const ds = structuredClone(firmOrders(twoStages(s), { within_days: 90 }).dataset) as any, first = ds.settings.planning_start, was = late(ds);
  if (ds.demand.some((d: any) => d.date <= first) || ds.receipts.some((r: any) => r.due_date <= first || (r.kind !== "purchase" && r.start_date <= first))) return [`${s}: something is due on the first day`];
  ds.settings.planning_start = addDays(first, 1);
  const now = late(ds);
  return now > was + 1e-6 ? [`${s}: ${now} late, ${was} the evening before`] : [];
}));

// ---- 10. more working days in hand for one long run ----
// 40 units of an hour each, wanted on Mon 1 Feb. Five days' work: from Tue 26 Jan to Mon 1 Feb it is just in time. The plan begins it on Mon 25, a working day sooner (hour 510), done on Fri 29 at 14:00 (614).
// A company that asks for two days in hand gets Fri 22 (438) to Thu 28 (590), one that asks for five Tue 19 (366) to Mon 25 (518). With one or none it stays as it is.
T("SMALL-10 the days in hand count for a single run too", [[0, 510, 614], [1, 510, 614], [2, 438, 590], [5, 366, 518]], () => [0, 1, 2, 5].map((run_reserve_days) => {
  const { ops } = runSchedule(base({ ...weekdays, settings: { default_calendar: "C5", capacity_constrained: true, horizon_days: 56, run_reserve_days }, location_products: [lp()], production_sources: [route()], resources: [res()], demand: [dem(40, "2027-02-01", { id: "SO" })] }));
  return [run_reserve_days, Math.min(...ops.map((o) => o.setup_start)), Math.max(...ops.map((o) => o.end))];
}));

// ---- 13. pushed out by hand, all at once ----
// Three firm runs on one machine, 8 hours a day: 40 F on Tue 12, 40 G on Wed 13 and 40 H on Thu 14, 0.2 h each, so a day's work each and there the day after. All are wanted on Thu 21 now.
// Each of them alone could be made on Wed 20 and be there that Thursday. If all three wait for it, one is made on Wed 20, one on Thu 21 and one on Fri 22: 40 pieces a day late.
// So the machine's Wed 20 is given once: one is told to come later, the others stay. Whoever does what is said, start and due date moved by as many days, has nobody late.
T("SMALL-13 what is said to be pushed out can be pushed out together", [1, 0], () => {
  const all = ["F", "G", "H"], day = (i: number) => `2027-01-${12 + i}`;
  const ds = base({ ...weekdays, settings: { default_calendar: "C5", capacity_constrained: true, horizon_days: 42 }, products: all.map((id) => ({ id, type: "FG", price: 100 })), location_products: all.map((product) => lp({ product })), resources: [res()],
    production_sources: all.map((product) => route({ id: `MK-${product}`, product, components: [], operations: [{ seq: 10, resource: "R1", run_hours_per_unit: 0.2 }] })),
    receipts: all.map((product, i) => ({ id: `WO-${product}`, kind: "production", location: "P", product, qty: 40, start_date: day(i), due_date: day(i + 1), source: `MK-${product}` })),
    demand: all.map((product) => dem(40, "2027-01-21", { id: `S${product}`, product })) });
  const told = computePlanBundle(ds).plan.exceptions.filter((e) => e.code === "RESCHEDULE_OUT");
  for (const e of told) {
    const rc = ds.receipts.find((r: { id: string }) => r.id === e.order_id), days = (Date.parse(e.date!) - Date.parse(rc.due_date)) / 864e5;
    rc.start_date = addDays(rc.start_date, days);
    rc.due_date = e.date;
  }
  return [told.length, late(ds)];
});

// 80 F of 0.2 h, wanted on Thu 14: a run on Tue 12 and Wed 13 on one of two machines, 40 there after each day. It is made firm, and then the customer wants them on Thu 28. It is one order, so one line says it can
// come later. Moved by as many days, start and due date, it is in time. (Every day it comes on had a line of its own: who followed both moved the run twice, past the 28th.)
T("SMALL-13 a run that comes on two days is told to wait once", [1, 0], () => {
  const { dataset } = firmOrders(base({ ...weekdays, settings: { default_calendar: "C5", capacity_constrained: true, horizon_days: 42 }, location_products: [lp()], resources: [res({ units: 2 })],
    production_sources: [route({ operations: [{ seq: 10, resource: "R1", run_hours_per_unit: 0.2 }] })], demand: [dem(80, "2027-01-14", { id: "S" })] }), { within_days: 90 }), ds = structuredClone(dataset) as any, [rc] = ds.receipts, was = rc.due_date;
  ds.demand[0].date = "2027-01-28";
  const told = computePlanBundle(ds).plan.exceptions.filter((e) => e.code === "RESCHEDULE_OUT");
  for (const e of told) (rc.start_date = addDays(rc.start_date, (Date.parse(e.date!) - Date.parse(was)) / 864e5), rc.due_date = e.date);
  return [told.length, late(ds)];
});
// 40 F of 0.2 h are a day's work. A customer a day's drive away wants them on Fri 29, so the truck leaves on Thu 28 in the morning and the run has to be done on Wed 27: that is the day to push it out to.
// With that due date and no start of its own it is made on Wed 27 and nobody is late. (The line named Thu 28. Made on that day it misses the truck: 40 late.)
T("SMALL-13 a run for a truck is to be done the evening before it leaves", ["2027-01-27", 0, 40], () => {
  const ds = base({ ...weekdays, settings: { default_calendar: "C5", capacity_constrained: true, horizon_days: 42 }, locations: [{ id: "P", type: "plant" }, { id: "C", type: "customer" }], location_products: [lp()], resources: [res()],
    lanes: [{ id: "L", origin: "P", destination: "C", modes: [{ mode: "truck", transit_days: 1, default: true }] }], production_sources: [route({ operations: [{ seq: 10, resource: "R1", run_hours_per_unit: 0.2 }] })],
    receipts: [{ id: "WO", kind: "production", location: "P", product: "FG", qty: 40, start_date: "2027-01-12", due_date: "2027-01-13", source: "MK" }], demand: [dem(40, "2027-01-29", { id: "S", location: "C" })] });
  const [told] = computePlanBundle(ds).plan.exceptions.filter((e) => e.code === "RESCHEDULE_OUT"), due = (due_date: string) => late({ ...ds, receipts: [{ ...ds.receipts[0], start_date: undefined, due_date }] });
  return [told.date, due(told.date!), due("2027-01-28")];
});

// ---- 14. a new order when everything is firm ----
// F keeps 40 in reserve and has none; one RM goes into each and 0.1 h, so 10 F are an hour's work. 60 RM are there, more take 14 days: ordered today they come on Mon 18.
// 40 F are wanted on Wed 13: made of 40 of the RM. The 40 for the reserve need 20 more RM than are left, so they are made after Mon 18. All of it is made firm.
// Now 10 F more are wanted on Fri 15. 20 RM are left and the machine is free: made on Thu 14 they are there on the day, and the reserve's run gets new RM instead. Nobody is late.
// (The planner made those 10 in time, but gave them to nobody and the new order goods of the reserve's run, days later.)
T("SMALL-14 a new order gets the run that is made in time for it", [0, 0], () => {
  const ds = base({ ...weekdays, settings: { default_calendar: "C5", capacity_constrained: true, horizon_days: 56 }, products: [{ id: "F", type: "FG", price: 100 }, { id: "RM", type: "RM", price: 5 }],
    location_products: [lp({ product: "F", safety_stock: { method: "fixed", qty: 40 } }), lp({ product: "RM", on_hand: 60 })], resources: [res()], purchasing_sources: [buy({ product: "RM", lead_time_days: 14 })],
    production_sources: [route({ id: "MK-F", product: "F", components: [{ product: "RM", qty: 1 }], operations: [{ seq: 10, resource: "R1", run_hours_per_unit: 0.1 }] })], demand: [dem(40, "2027-01-13", { id: "S", product: "F" })] });
  const firm = firmOrders(ds, { within_days: 90 }).dataset!, { reqCoverage } = computePlanBundle({ ...firm, demand: [...firm.demand!, dem(10, "2027-01-15", { id: "NEW", product: "F" })] });
  return ["S", "NEW"].map((id) => reqCoverage.get(`D:${id}`)!.lateQty);
});
// F takes one part B, 0.05 h on R1; B 0.05 h on R2, at least 50 at a time. 100 F are wanted on Thu 11 Feb and 10 on Thu 18 Feb. All is made firm: 100 B and 100 F for the first, 50 B and 10 F for the second.
// Now 10 F more are wanted on Fri 15 Jan. The machines are free: 50 B made by Wed 13 and 10 F by Fri 15 are in time, and the others keep theirs. Nobody is late.
// (150 B were to come for 120, so the plan waited for the run of 100. Then that one was 10 short for its own F, and 50 more were made anyway, four weeks too late.)
T("SMALL-14 a new order doesn't wait for a run that is all needed on its own day", [0, 0, 0], () => {
  const step = (resource: string) => ({ operations: [{ seq: 10, resource, run_hours_per_unit: 0.05 }] });
  const ds = base({ ...weekdays, settings: { default_calendar: "C5", capacity_constrained: true, horizon_days: 56 }, products: [{ id: "F", type: "FG", price: 100 }, { id: "B", type: "SFG", price: 5 }], resources: [res(), res({ id: "R2" })],
    location_products: [lp({ product: "F", lot_sizing: { policy: "L4L" } }), lp({ product: "B", lot_sizing: { policy: "L4L", min_qty: 50 } })], production_sources: [route({ id: "MK-F", product: "F", components: [{ product: "B", qty: 1 }], ...step("R1") }), route({ id: "MK-B", product: "B", ...step("R2") })],
    demand: [dem(100, "2027-02-11", { id: "S1", product: "F" }), dem(10, "2027-02-18", { id: "S2", product: "F" })] });
  const firm = firmOrders(ds, { within_days: 90 }).dataset!, { reqCoverage } = computePlanBundle({ ...firm, demand: [...firm.demand!, dem(10, "2027-01-15", { id: "NEW", product: "F" })] });
  return ["S1", "S2", "NEW"].map((id) => reqCoverage.get(`D:${id}`)!.lateQty);
});
