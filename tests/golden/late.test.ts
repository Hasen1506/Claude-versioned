// What is late and who waits, when machines and parts are short. Every expected value is worked out by hand in the comment above it.
// Mon 28 Dec 2026 is the planning start; a machine runs 8 h a day, Monday to Friday.
import { addDays, computePlanBundle, runPlan } from "../../server/engine/core.ts";
import { rollForward } from "../../server/engine/execution.ts";
import { commit, runEntry } from "../../server/engine/promise/run.ts";
import { runSchedule } from "../../server/engine/schedule.ts";
import { T, base, buy, dem, lp, res, route } from "./fixtures.ts";

const limited = { capacity_constrained: true, horizon_days: 84, planning_start: "2026-12-28" };
/** Days each order is late in the plan. */
const daysLate = (ds: any) => { const b = computePlanBundle(ds); return Object.fromEntries(ds.demand.map((d: any) => [d.id, b.reqCoverage.get("D:" + d.id)!.delayDays])); };
const promise = (ds: any) => Object.fromEntries(runEntry(ds).orders.map((o) => [o.order, o.lines.map((l) => [l.date, l.qty])]));
const dayOf = (hour: number) => addDays("2026-12-28", Math.floor(hour / 24));
const made = (product: string, hours: number, o: any = {}) => route({ id: "MK-" + product, product, operations: [{ seq: 10, resource: "R1", run_hours_per_unit: hours }], ...o });
const goods = (...ids: string[]) => ids.map((id) => ({ id, type: "FG" }));

// ---- 1: no machine step, three working days' lead time. Started today, Mon 28 Dec, it takes Mon, Tue and Wed and is there on Thu 31 Dec.
// Wanted Tue 29 Dec: 2 days late. Limiting the machines changes nothing, for the recipe uses none; every page says the same.
const lead = (settings: any) => base({ settings: { ...limited, ...settings }, resources: [res()], location_products: [lp()],
  production_sources: [{ id: "MK", location: "P", product: "FG", components: [], operations: [], fixed_lead_time_workdays: 3 }], demand: [dem(100, "2026-12-29", { id: "A" })] });
T("LATE-01 a recipe without machine steps is planned within machine capacity", { A: 2 }, () => daysLate(lead({})));
T("LATE-01-PLAIN and is as late without the limit", { A: 2 }, () => daysLate(lead({ capacity_constrained: false })));
T("LATE-01-PROMISE Promise dates gives that day", { A: [["2026-12-31", 100]] }, () => promise(lead({})));
// Off the line by the morning of the 31st (06:00), wanted by midnight at the end of the 29th: 30 h late.
T("LATE-01-SCHEDULE and Schedule calls it late", [[true, 30]], () => runSchedule(lead({})).orders.map((o) => [o.tardy, o.lateness_hours]));

// ---- 2: valves at 0.64 h, so 12.5 a day; the line is shut on Mon 28 and Tue 29 Dec. 110 actuators in stock, 100 more on Fri 1 Jan.
// C wants 50 on Wed 6 Jan, A 50 on Wed 13 Jan, B 100 on Wed 20 Jan. The line has Wed 30 Dec to Mon 4 Jan for C (4 days), then Tue 5 to
// Fri 8 Jan for A (4 days), then Mon 11 to Wed 20 Jan for B (8 days): all in time. Up to Thu 31 Dec 25 valves are made, out of the 110,
// and from Fri 1 Jan there are 210 actuators for 200 valves. So nobody is late, and no run starts on a day the line is shut.
const valves = () => base({ settings: limited, products: [...goods("VA", "VB", "VC"), { id: "ACT", type: "RM" }], calendars: [{ id: "LINE", holidays: ["2026-12-28", "2026-12-29"] }], resources: [res({ calendar: "LINE" })],
  location_products: [...["VA", "VB", "VC"].map((product) => lp({ product })), lp({ product: "ACT", on_hand: 110 })], purchasing_sources: [buy({ id: "PA", product: "ACT", lead_time_days: 28 })],
  receipts: [{ id: "PO-1", kind: "purchase", location: "P", product: "ACT", qty: 100, due_date: "2027-01-01", source: "PA" }],
  production_sources: ["VA", "VB", "VC"].map((p) => made(p, 0.64, { components: [{ product: "ACT", qty: 1 }] })),
  demand: [dem(50, "2027-01-13", { id: "A", product: "VA" }), dem(100, "2027-01-20", { id: "B", product: "VB" }), dem(50, "2027-01-06", { id: "C", product: "VC" })] });
T("LATE-02 a later order does not take the parts of an earlier one", { A: 0, B: 0, C: 0 }, () => daysLate(valves()));
// 50 for Mon 4 Jan take four days. The line opens on Wed 30 Dec, so that is the day the run starts and calls for its parts: not the 28th or 29th.
T("LATE-02-START no run starts, or calls for its parts, on a day its line is shut", ["2026-12-30", "2026-12-30", { C: 0 }], () => {
  const ds = { ...valves(), demand: [dem(50, "2027-01-04", { id: "C", product: "VC" })] }, b = computePlanBundle(ds);
  return [b.plan.orders.find((o) => o.product === "VC")!.start_date, b.requirements.find((r) => r.product === "ACT")!.date, daysLate(ds)];
});

// The same without a full line. VA takes 0.1 h and starts the day before it is wanted, Tue 12 Jan; VB takes 0.4 h, 20 a day, and its 150 need
// 7.5 days, so it starts long before VA. There are 210 actuators for 230 valves; an order for more, placed today, comes on Mon 25 Jan.
// A wants its 80 first and gets them. B is short of 20, whoever starts first.
const long = () => { const ds = valves(); return { ...ds, production_sources: [made("VA", 0.1, { components: [{ product: "ACT", qty: 1 }] }), made("VB", 0.4, { components: [{ product: "ACT", qty: 1 }] })],
  location_products: ds.location_products.filter((l: any) => l.product !== "VC"), demand: [dem(80, "2027-01-13", { id: "A", product: "VA" }), dem(150, "2027-01-20", { id: "B", product: "VB" })] }; };
T("LATE-02-LONG a long run that starts early does not take them either", { A: 0, B: 20 }, () => {
  const b = computePlanBundle(long());
  return { A: b.reqCoverage.get("D:A")!.lateQty, B: b.reqCoverage.get("D:B")!.lateQty };
});

// ---- 4: 365 large fans at 0.1 h (36.5 h and an hour to set up, five days) for Mon 4 Jan and 250 small ones at 0.1 h every Friday from 8 Jan. Both take a rotor;
// 300 are in stock and more, ordered today, come on Thu 21 Jan (24 days). The large order was wanted first, so the stock is for it and it runs as soon as
// its rotors last: 300 of the 365 take the hour to set up and 30 h, 31 h of work before Thu 21 Jan at 06:00. That is Mon 18 to Wed 20 Jan (24 h) and the
// last 7 h of Fri 15 Jan. The other 65 follow without a stop, 6.5 h: done on Thu 21 Jan.
const fans = () => base({ settings: limited, scheduling: { horizon_days: 84 }, products: [...goods("BIG", "SMALL"), { id: "ROTOR", type: "RM" }], resources: [res()],
  location_products: [lp({ product: "BIG" }), lp({ product: "SMALL" }), lp({ product: "ROTOR", on_hand: 300 })], purchasing_sources: [buy({ product: "ROTOR", lead_time_days: 24 })],
  production_sources: ["BIG", "SMALL"].map((p) => route({ id: "MK-" + p, product: p, components: [{ product: "ROTOR", qty: 1 }], operations: [{ seq: 10, resource: "R1", run_hours_per_unit: 0.1, setup_hours: 1 }] })),
  demand: [dem(365, "2027-01-04", { id: "L", product: "BIG", priority: 1 }), ...[...Array(8).keys()].map((i) => dem(250, addDays("2027-01-08", 7 * i), { id: "S" + i, product: "SMALL" }))] });
T("LATE-04 Schedule runs the most urgent large order as soon as its parts last to the end", ["2027-01-15", "2027-01-21"], () => {
  const [op] = runSchedule(fans()).ops.filter((o) => o.product === "BIG");
  return [dayOf(op.setup_start), dayOf(op.end)];
});

// ---- 18: 800 units a day. F, 800 for Wed 6 Jan with priority 1, needs 800 of S, made on the same line. Three products of priority 9 want 8,000 on
// 8 Jan, 4,000 on 15 Jan and 4,000 on 22 Jan. F is wanted first, so S and then F have the line before the others need it to themselves:
// F is on time. The 8,000 need ten days; with two gone to S and F they are done two working days after Fri 8 Jan, on Tue 12 Jan: 4 days late.
// Schedule, which does not stop a run halfway, does S today, Mon 28 Dec, and F on Tue 29 Dec.
const ids = ["F", "S", "X", "Y", "Z"];
const halves = () => base({ settings: limited, products: goods(...ids), resources: [res()], location_products: ids.map((product) => lp({ product })),
  production_sources: ids.map((p) => made(p, 0.01, p === "F" ? { components: [{ product: "S", qty: 1 }] } : {})),
  demand: [["F", 800, "2027-01-06"], ["X", 8000, "2027-01-08"], ["Y", 4000, "2027-01-15"], ["Z", 4000, "2027-01-22"]].map(([product, qty, date]: any) => dem(qty, date, { id: product, product, priority: product === "F" ? 1 : 9 })) });
T("LATE-18 a half-finished product gets the line when the order it is for does", { F: 0, X: 4 }, () => { const { F, X } = daysLate(halves()); return { F, X }; });
T("LATE-18-SCHEDULE on Schedule too", { S: "2026-12-28", F: "2026-12-29" }, () => Object.fromEntries(runSchedule(halves()).ops.filter((o) => ["S", "F"].includes(o.product)).map((o) => [o.product, dayOf(o.setup_start)])));
// Sold as it is, S has the same claim: 800 of S for a customer on Wed 6 Jan are on time as well.
T("LATE-18-SOLD and what is sold as it is keeps its own place in the queue", { F: 0, S: 0 }, () => { const ds = halves(); ds.demand.push(dem(800, "2027-01-06", { id: "S", product: "S", priority: 1 })); const { F, S } = daysLate(ds); return { F, S }; });

// ---- 3: ten fans for Mon 4 Jan take three bolts each, 17 are in stock and more, ordered today, come on Mon 11 Jan (14 days). 17 bolts make 5 fans
// (15 bolts) and two bolts wait: 5 fans on Mon 4 Jan, the other 5 the day the bolts come. Never 5.67 and 4.33.
const bolts = (o: any = {}) => base({ settings: { ...limited, ...o }, products: [...goods("FAN", "KIT"), { id: "BOLT", type: "RM" }], resources: [res()],
  location_products: [lp({ product: "FAN" }), lp({ product: "KIT" }), lp({ product: "BOLT", on_hand: 17 })], purchasing_sources: [buy({ product: "BOLT", lead_time_days: 14 })],
  production_sources: [made("FAN", 0.1, { components: [{ product: "BOLT", qty: 3 }] })], demand: [dem(10, "2027-01-04", { id: "A", product: "FAN" })] });
const both = (ds: any) => { const c = computePlanBundle(ds).reqCoverage.get("D:A")!; return [promise(ds).A, c.onTimeQty, c.lateQty]; };
T("LATE-03 only whole units are made and promised", [[["2027-01-04", 5], ["2027-01-11", 5]], 5, 5], () => both(bolts()));
// The same where a fan is a day's work on no particular machine: started Fri 1 Jan for Mon 4 Jan, and on Mon 11 Jan, with the new bolts, for Tue 12 Jan.
T("LATE-03-DAYS also with a lead time in days", [[["2027-01-04", 5], ["2027-01-12", 5]], 5, 5], () => { const ds = bolts();
  return both({ ...ds, production_sources: [{ ...ds.production_sources[0], operations: [], fixed_lead_time_workdays: 1 }] }); });
// A limit of 7.5 a week for one customer lets 7 go, not 7.5; the 2.5 left over with next week's 7.5 are ten, so the other 3 go a week later.
T("LATE-03-LIMIT nor does a sales limit split a unit", { A: [["2027-01-04", 7], ["2027-01-11", 3]] }, () => {
  const ds = bolts(); ds.location_products[2].on_hand = 30; ds.location_products[0].on_hand = 10;
  const week = (id: string, start: string, end: string) => ({ id, product: "FAN", start, end, qty: 7.5, customers: [], fallback: "next_period", carry_forward: true });
  return promise({ ...ds, allocations: [week("W1", "2027-01-04", "2027-01-11"), week("W2", "2027-01-11", "2027-01-18")] });
});

// ---- 5: 100 in the depot on Mon 4 Jan, 100 more come on Tue 5 Jan. One customer's forecast is 60 for the week, 10 a day from Monday to
// Saturday, with priority 5. Another's order is 80 for Monday, priority 6. Monday needs 10 and 80 of the 100; the 10 left over are Tuesday's,
// and the other 40 of the forecast come out of Tuesday's 100. Nobody is late.
const depot = (o: any = {}) => base({ settings: { planning_start: "2027-01-04", horizon_days: 28 }, locations: [{ id: "D", type: "dc" }, { id: "SUP", type: "supplier" }, { id: "C1", type: "customer", calendar: "SIX" }, { id: "C2", type: "customer" }],
  products: goods("FG"), calendars: [{ id: "SIX", workdays: [0, 1, 2, 3, 4, 5] }], location_products: [lp({ location: "D", on_hand: 100 })],
  lanes: ["C1", "C2"].map((c) => ({ id: "TO-" + c, origin: "D", destination: c, products: ["FG"], modes: [{ mode: "truck", transit_days: 0 }] })),
  receipts: [{ id: "PO-1", kind: "purchase", location: "D", product: "FG", qty: 100, due_date: "2027-01-05" }],
  demand: [dem(60, "2027-01-04", { id: "F", location: "C1", kind: "forecast", period_days: 7, priority: 5 }), dem(80, "2027-01-04", { id: "S", location: "C2", priority: 6 })], ...o });
const lateIn = (ds: any) => { const b = computePlanBundle(ds); if (!b.plan.orders.length) throw new Error("no plan"); return b.requirements.filter((r) => !r.parent_order).map((r) => [r.date, r.qty, b.reqCoverage.get(r.id)!.lateQty]).filter(([, , n]) => (n as number) > 1e-6); };
T("LATE-05 a week's forecast goes to the depot's customers day by day", [], () => lateIn(depot()));
// With 70 in the depot: an order goes before what is only forecast, so all 70 go to the 80 ordered. 10 of the order and Monday's 10 of the forecast wait
// for Tuesday: 20 late, as when the forecast went first. The rest of the forecast is in time from Tuesday's 100.
T("LATE-05-SHORT and when there is too little, the order goes first", [["2027-01-04", 10, 10], ["2027-01-04", 80, 10]], () => lateIn(depot({ location_products: [lp({ location: "D", on_hand: 70 })] })));
// The same 70 on Mon 28 Dec, and the rest is made where it is kept: 70 at 0.05 h, planned for Fri 1 Jan. Its parts come only on Mon 4 Jan, so it is
// ready for Tue 5 Jan. That is known only once the parts are looked at, and changes nothing: 70 of the 80 go
// on Monday, 10 on Tuesday with the 10 of Monday's forecast, and Tuesday's forecast is in time with what is made on Monday.
T("LATE-05-PARTS also when the shortage is in the parts", [["2027-01-04", 10, 10, 1], ["2027-01-04", 80, 10, 1]], () => {
  const ds = depot({ settings: { planning_start: "2026-12-28", horizon_days: 28 }, locations: [{ id: "D", type: "plant" }, ...depot().locations.slice(1)], products: [...goods("FG"), { id: "PART", type: "RM" }], resources: [res({ location: "D" })],
    location_products: [lp({ location: "D", on_hand: 70 }), lp({ location: "D", product: "PART" })], receipts: [{ id: "PO-1", kind: "purchase", location: "D", product: "PART", qty: 70, due_date: "2027-01-04", source: "PP" }],
    purchasing_sources: [buy({ id: "PP", location: "D", product: "PART", lead_time_days: 28 })], production_sources: [made("FG", 0.05, { location: "D", components: [{ product: "PART", qty: 1 }] })] });
  return lateIn(ds).map((x) => [...x, computePlanBundle(ds).reqCoverage.get("D:S")!.delayDays]);
});
// The goods come through a second depot, a day further on: 100 there on Mon 4 Jan for Tue 5 Jan, and 100 on Tue 5 Jan for Wed 6 Jan. The first depot is empty. The 80
// are wanted on Tue 5 Jan, the forecast from Tue 5 to Sun 10 Jan (its week without Sunday: 5 days of 12). Tuesday takes 80 and 12 of the 100, the rest comes on Wednesday.
T("LATE-05-TWO also through two depots", [], () => lateIn(depot({ locations: [{ id: "W", type: "dc" }, { id: "D", type: "dc" }, { id: "C1", type: "customer", calendar: "SIX" }, { id: "C2", type: "customer" }],
  location_products: [lp({ location: "W", on_hand: 100 }), lp({ location: "D" })],
  lanes: [{ id: "TO-D", origin: "W", destination: "D", products: ["FG"], modes: [{ mode: "truck", transit_days: 1 }] }, ...["C1", "C2"].map((c) => ({ id: "TO-" + c, origin: "D", destination: c, products: ["FG"], modes: [{ mode: "truck", transit_days: 0 }] }))],
  receipts: [{ id: "PO-1", kind: "purchase", location: "W", product: "FG", qty: 100, due_date: "2027-01-05" }],
  demand: [dem(60, "2027-01-05", { id: "F", location: "C1", kind: "forecast", period_days: 6, priority: 5 }), dem(80, "2027-01-05", { id: "S", location: "C2", priority: 6 })] })));
// Picking and loading take a working day, the road a day: for Tue 12 Jan the goods have to be there on Fri 8 Jan, are picked, leave on Mon 11 Jan and arrive on the 12th.
// They come on Mon 11 Jan, so they leave on Tue 12 and arrive on Wed 13 Jan: 1 day late. The weekend between Friday and Monday is not added again.
T("LATE-05-TRUCK a late load takes the working days one in time would, not the calendar days", [80, 1], () => {
  const c = computePlanBundle(depot({ location_products: [lp({ location: "D" })], receipts: [{ id: "PO-1", kind: "purchase", location: "D", product: "FG", qty: 100, due_date: "2027-01-11" }],
    lanes: [{ id: "TO-C2", origin: "D", destination: "C2", products: ["FG"], transport_planning_workdays: 1, modes: [{ mode: "truck", transit_days: 1 }] }], demand: [dem(80, "2027-01-12", { id: "S", location: "C2" })] })).reqCoverage.get("D:S")!;
  return [c.lateQty, c.delayDays];
});

// ---- 6: 100 in stock, 100 more on Sat 23 Jan. Order A wants 100 on Tue 5 Jan, order B wants 100 on
// Wed 6 Jan. What is needed first goes first: A gets the stock, B gets the delivery, 23 - 6 = 17 days late. 100 of the 200
// units are late, and Promise dates may not call B on time: 1 of 2 orders is, and B is promised for the 23rd.
const slow = (o: any = {}) => base({ settings: { horizon_days: 56 }, location_products: [lp({ on_hand: 100, consumption_backward_days: 0, consumption_forward_days: 0 })], purchasing_sources: [buy({ lead_time_days: 40 })],
  receipts: [{ id: "PO-1", kind: "purchase", location: "P", product: "FG", qty: 100, due_date: "2027-01-23", source: "PU" }],
  demand: [dem(100, "2027-01-05", { id: "A" }), dem(100, "2027-01-06", { id: "B" })], ...o });
const guess = { demand: [dem(100, "2027-01-05", { id: "F", kind: "forecast" }), dem(100, "2027-01-06", { id: "B" })] };
const saved = (qty: number, date: string) => ({ confirmations: [{ order: "B", ship_from: "P", ship_date: date, date, qty, method: "atp" }] });
/** Units late in the plan, days late there; orders on time on Promise dates, whether B's promise is at risk, how it is promised. */
const pages = (ds: any) => { const { plan, reqCoverage } = computePlanBundle(ds), r = runEntry(ds), b = r.orders.find((o) => o.order === "B")!;
  return [plan.kpis.independent_demand - plan.kpis.on_time_qty, reqCoverage.get("D:B")!.delayDays, r.kpis.on_time_orders, b.status, b.at_risk, b.on_time, b.lines.map((l) => [l.date, l.qty])]; };
T("LATE-06 an order the plan delivers late is late on Promise dates too", [100, 17, 1, "late", false, 0, [["2027-01-23", 100]]], () => pages(slow()));
// Is A's 100 only a forecast, B gets the stock on the 6th, although the forecast wants it a day before: nobody has bought that yet. The same 100 units are late.
T("LATE-06-ORDER an order goes before what is only forecast", [100, 0, 1, "on_time", false, 100, [["2027-01-06", 100]]], () => pages(slow(guess)));
// Promised to B for the 6th and saved, the stock is B's: A, who was promised nothing, waits.
T("LATE-06-KEEPS the plan keeps a promise that was saved", [100, 0, 1, "on_time", false, 100, [["2027-01-06", 100]]], () => pages(slow(saved(100, "2027-01-06"))));
// Then a count finds only 40 in stock, and there is no forecast: 40 go out on the 6th, 60 on the 23rd. The promise of 100 for the 6th is at risk,
// and the order is not one of those on time.
T("LATE-06-SHORT a saved promise the plan can't keep is not on time", [60, 17, 0, "late", true, 40, [["2027-01-06", 100]]],
  () => pages(slow({ location_products: [lp({ on_hand: 40 })], demand: [dem(100, "2027-01-06", { id: "B" })], ...saved(100, "2027-01-06") })));
// Promised for the 23rd and saved, B leaves the stock to A, and nothing is at risk.
T("LATE-06-LATER a promise for a later day stays as it was saved", [100, 17, 1, "late", false, 0, [["2027-01-23", 100]]], () => pages(commit(slow())[0]));

// ---- 7: the factory has 1,765 packs, the depot 235. The factory's own customer wants 1,765 on Tue 5 Jan, the depot's 2,000 on Fri 8 Jan. The first
// gets what the factory has. The depot is 1,765 short; ordered today, Mon 4 Jan, they are at the factory on the 18th (14 days) and at the
// depot on the 20th (2 days): 12 days late. That is one shortage, and one customer waits.
const twoPlaces = (demand: any[]) => base({ settings: { horizon_days: 56 }, location_products: [lp({ on_hand: 1765 }), lp({ location: "DC", on_hand: 235 })], purchasing_sources: [buy({ lead_time_days: 14 })],
  lanes: [{ id: "L", origin: "P", destination: "DC", products: ["FG"], modes: [{ mode: "truck", transit_days: 2 }] }], demand });
const waits = [dem(1765, "2027-01-05", { id: "OWN" }), dem(2000, "2027-01-08", { id: "DEPOT", location: "DC" })];
T("LATE-07 a shortage at the depot is not also the factory's own customer's", [{ OWN: 0, DEPOT: 12 }, { OWN: [["2027-01-05", 1765]], DEPOT: [["2027-01-08", 235], ["2027-01-20", 1765]] }],
  () => { const ds = twoPlaces(waits); return [daysLate(ds), promise(ds)]; });
// The same with a forecast at the depot: only the factory's customer has an order, and it is on time.
T("LATE-07-FORECAST nor when it is a forecast that waits there", { OWN: [["2027-01-05", 1765]] }, () => promise(twoPlaces([waits[0], { ...waits[1], kind: "forecast" }])));
// The same with a part: 100 parts in stock, sold as spares for Tue 5 Jan. A run of 100 for Fri 8 Jan needs 100 more, which take 14 days.
T("LATE-07-PART nor is a part a run waits for also short for who buys the part", [["2027-01-05", 100]], () => promise(base({ settings: { horizon_days: 56 }, resources: [res()], location_products: [lp(), lp({ product: "RM", on_hand: 100 })],
  purchasing_sources: [buy({ id: "PR", product: "RM", lead_time_days: 14 })], production_sources: [route({ components: [{ product: "RM", qty: 1 }] })], demand: [dem(100, "2027-01-05", { id: "SPARE", product: "RM" }), dem(100, "2027-01-08", { id: "RUN" })] })).SPARE);

// ---- 8: a forecast of 40 a week from Mon 28 Dec for four weeks, 8 a working day. An order wanted on Mon 28 Dec comes out of the first week.
const month = (o: any) => base({ settings: { planning_start: "2026-12-28", horizon_days: 56 }, location_products: [lp()], purchasing_sources: [buy()], ...o,
  demand: [...[0, 7, 14, 21].map((k, i) => dem(40, addDays("2026-12-28", k), { id: "F" + i, kind: "forecast", period_days: 7 })), ...(o.demand ?? [])] });
const sent = (qty: number, due_date = "2026-12-28") => ({ closed_orders: [{ kind: "sales", id: "SO", location: "P", product: "FG", ordered_qty: qty, delivered_qty: qty, due_date, closed_on: "2026-12-28" }] });
const wanted = (ds: any) => computePlanBundle(ds).requirements.filter((r) => r.parent_order === null).reduce((t, r) => t + r.qty, 0);
/** What is still wanted, before a new week and after one that starts on each day. */
const over = (ds: any, ...days: string[]) => [wanted(ds), ...days.map((d) => wanted(rollForward(ds, d).dataset))];
// 40 ordered and delivered on the 28th are all of the first week: 3 x 40 = 120 are left, whichever day the new week starts. By Wed 6 Jan two
// days of the second week, 16, have gone by without an order: 104.
T("LATE-08 a new week in the middle of one counts what was ordered in it", [120, 120, 120, 104], () => over(month(sent(40)), "2026-12-30", "2027-01-04", "2027-01-06"));
// The same 40 still open: 40 + 120 = 160, and the order takes nothing from the second week's forecast because the first is over.
T("LATE-08-OPEN and an order still open from a week that is over", [160, 160, 160, 144], () => over(month({ demand: [dem(40, "2026-12-28", { id: "SO" })] }), "2026-12-30", "2027-01-04", "2027-01-06"));
// 60 delivered: 40 of the first week and 20 of the second, 100 left. On the 6th the two days gone by, 16, were part of those 20: still 100.
T("LATE-08-MORE and one larger than its week", [100, 100, 100, 100], () => over(month(sent(60)), "2026-12-30", "2027-01-04", "2027-01-06"));
// 20 delivered: 20 of the first week are left, and on Wed 30 Dec still are, for only Mon and Tue (16) are over and those were ordered: 140.
T("LATE-08-LESS and one smaller", [140, 140, 120], () => over(month(sent(20)), "2026-12-30", "2027-01-04"));
// Two short weeks, Mon to Wed to Mon, end where one long one does.
T("LATE-08-TWICE two new weeks come to the same as one", [120, 144], () => [month(sent(40)), month({ demand: [dem(40, "2026-12-28", { id: "SO" })] })].map((ds, i) =>
  wanted(rollForward(rollForward(ds, "2026-12-30").dataset as any, i ? "2027-01-06" : "2027-01-04").dataset)));
