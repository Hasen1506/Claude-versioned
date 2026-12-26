// The small faults of the planner that were left for after the merge, each worked out by hand.
// Mon 4 Jan 2027 is the first day. Machines work 8 hours a day.
import { applySchedule, runSchedule } from "../../server/engine/schedule.ts";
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

// ---- 15. what the Schedule calls late is what Home calls late ----
// F is made at P (1 h each) and sold at DC, a day away. 60 are wanted there today, Mon 4: 52 lie at P, 8 are still to be made. Whatever is done, nothing can be there today: all 60 are late.
// (The Schedule counted only the 8 it makes.)
// After a move by hand: F takes 0.2 h, one RM each; 200 RM are there and more take 21 days, so they come on Mon 25. A wants 120 on Mon 11, B 90 on Mon 25, C 100 on Mon 1 Feb, and 40 stay in reserve.
// The runs are 40, 120, 40, 100 and 50. Moved: the run of 50 goes third. The first two use 160 RM and are done by Fri 8: A has its 120, B has 40. 40 RM are left, too few for the run of 50, so it starts on
// Mon 25: 40 that day, 10 on Tue 26. B misses 50 and gets 40 of them in time: 10 are late.
const homeLate = (ds: any) => { const { requirements, reqCoverage } = computePlanBundle(ds); return requirements.filter((r) => !r.parent_order).reduce((sum, r) => sum + reqCoverage.get(r.id)!.lateQty, 0); };
const byHand = (ds: any, move: (turn: string[], qty: Map<string, number>) => string[]) => {
  const was = runSchedule(ds), opts = { sequence: { R1: move(was.resources[0].sequence, new Map(was.orders.map((o) => [`${o.id}:10`, o.qty]))) }, asRun: was.as_run };
  return { shown: runSchedule(ds, opts), sent: applySchedule(ds, opts) };
};
T("SMALL-15 the Schedule counts who is late as Home does", [[60, 60], [10, 10]], () => {
  const load = base({ settings: { capacity_constrained: true }, products: [{ id: "F", type: "FG" }], location_products: [lp({ product: "F", on_hand: 52 }), lp({ product: "F", location: "DC" })], resources: [res()], production_sources: [route({ product: "F" })],
    lanes: [{ id: "P-DC", origin: "P", destination: "DC", products: null, modes: [{ mode: "truck_ftl", transit_days: 1, cost_per_unit: 1, default: true }] }], demand: [dem(60, "2027-01-04", { product: "F", location: "DC" })] });
  const five = base({ ...weekdays, settings: { default_calendar: "C5", capacity_constrained: true, horizon_days: 70 }, products: [{ id: "F", type: "FG", price: 100 }, { id: "RM", type: "RM", price: 5 }],
    location_products: [lp({ product: "F", safety_stock: { method: "fixed", qty: 40 } }), lp({ product: "RM", on_hand: 200 })], resources: [res()], purchasing_sources: [buy({ product: "RM", lead_time_days: 21 })],
    production_sources: [route({ product: "F", components: [{ product: "RM", qty: 1 }], operations: [{ seq: 10, resource: "R1", run_hours_per_unit: 0.2 }] })],
    demand: [dem(120, "2027-01-11", { id: "A", product: "F" }), dem(90, "2027-01-25", { id: "B", product: "F" }), dem(100, "2027-02-01", { id: "C", product: "F" })] });
  const { shown, sent } = byHand(five, (turn, qty) => { const run = turn.find((k) => qty.get(k) === 50)!, rest = turn.filter((k) => k !== run); return [...rest.slice(0, 2), run, ...rest.slice(2)]; });
  return [[runSchedule(load).kpis.late_qty, homeLate(load)], [shown.kpis.late_qty, homeLate(sent.dataset)]];
});

// ---- 16. a run is done on the same day on Orders and on the Schedule ----
// 8 F of an hour each are made at P and wanted at DC, a day away, on Wed 6: the load leaves on Tue 5, so they are made on Mon 4 (6:00 to 14:00). Orders says Mon 4 as the Schedule does (it said Tue 5), and so does the run once it is firm.
// The variant: goods are received the morning after and checked for a day, and they are wanted on Thu 7. Made on Mon 4, received on Tue 5 (the firm run's day), free on Wed 6 on both pages.
T("SMALL-16 Orders and the Schedule show the same day", [["2027-01-04", "2027-01-04", "2027-01-04", "2027-01-04"], ["2027-01-06", "2027-01-06", "2027-01-04", "2027-01-05"]], () => [0, 1].map((check) => {
  const ds = base({ settings: { capacity_constrained: true }, products: [{ id: "F", type: "FG" }], location_products: [lp({ product: "F", gr_processing_days: check }), lp({ product: "F", location: "DC" })], resources: [res()], production_sources: [route({ product: "F" })],
    lanes: [{ id: "P-DC", origin: "P", destination: "DC", products: null, modes: [{ mode: "truck_ftl", transit_days: 1, cost_per_unit: 1, default: true }] }], demand: [dem(8, `2027-01-0${6 + check}`, { product: "F", location: "DC" })] });
  const o = computePlanBundle(ds).plan.orders.find((x) => x.kind === "make")!, s = runSchedule(ds).orders[0];
  return [o.available_date, s.available_date, s.finish_date, firmOrders(ds, { within_days: 90 }).dataset!.receipts!.find((r) => r.kind === "production")!.due_date];
}));

// ---- 17. the days shown after a move by hand are the days the runs have once they are sent ----
// F and G keep 10 each in reserve and have none; 40 G are wanted on Mon 18 and 40 on Fri 22. A piece takes 0.2 h and one RM; 200 RM are there and more take 21 days. The runs are 10 G (Mon 4, 6:00 to 8:00), 80 G and 10 F.
// Moved: the 80 G go first. They are 16 hours: Mon 4 and Tue 5, 6:00 to 14:00, done at hour 38, on Tue 5. They are sent with that day and done that day. (The Schedule let them begin only at 8:00, where the plan had had them, and showed Wed 6.)
T("SMALL-17 the days on the Schedule are the days once they are sent", [38, "2027-01-05", "2027-01-05", "2027-01-05", true], () => {
  const ds = base({ ...weekdays, settings: { default_calendar: "C5", capacity_constrained: true, horizon_days: 70 }, products: [...["F", "G"].map((id) => ({ id, type: "FG", price: 100 })), { id: "RM", type: "RM", price: 5 }],
    location_products: [...["F", "G"].map((product) => lp({ product, safety_stock: { method: "fixed", qty: 10 }, lot_sizing: { policy: "POQ" } })), lp({ product: "RM", on_hand: 200 })], resources: [res()], purchasing_sources: [buy({ product: "RM", lead_time_days: 21 })],
    production_sources: ["F", "G"].map((product) => route({ id: `MK-${product}`, product, components: [{ product: "RM", qty: 1 }], operations: [{ seq: 10, resource: "R1", run_hours_per_unit: 0.2 }] })),
    demand: [dem(40, "2027-01-18", { id: "A", product: "G" }), dem(40, "2027-01-22", { id: "B", product: "G" })] });
  const { shown, sent } = byHand(ds, (turn, qty) => [...turn].sort((a, b) => qty.get(b)! - qty.get(a)!)), run = shown.orders.find((o) => o.qty === 80)!, then = runSchedule(sent.dataset!).orders, at = (id: string) => sent.report.applied.find((a) => a.order === id)!;
  return [run.completion, run.finish_date, at(run.id).due_date, then.find((o) => o.id === at(run.id).receipt)!.finish_date, shown.orders.every((o) => then.find((x) => x.id === at(o.id).receipt)!.finish_date === o.finish_date)];
});
