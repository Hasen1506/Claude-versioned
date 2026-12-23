// What is late and who waits, when machines and parts are short. Every expected value is worked out by hand in the comment above it.
// Mon 28 Dec 2026 is the planning start; a machine runs 8 h a day, Monday to Friday.
import { addDays, computePlanBundle, runPlan } from "../../server/engine/core.ts";
import { runEntry } from "../../server/engine/promise/run.ts";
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
// 300 are in stock and more, ordered today, come on Thu 21 Jan (24 days). The large order was wanted first, so it runs as soon as its
// rotors are there: from Thu 21 Jan, and the five days end on Wed 27 Jan.
const fans = () => base({ settings: limited, scheduling: { horizon_days: 84 }, products: [...goods("BIG", "SMALL"), { id: "ROTOR", type: "RM" }], resources: [res()],
  location_products: [lp({ product: "BIG" }), lp({ product: "SMALL" }), lp({ product: "ROTOR", on_hand: 300 })], purchasing_sources: [buy({ product: "ROTOR", lead_time_days: 24 })],
  production_sources: ["BIG", "SMALL"].map((p) => route({ id: "MK-" + p, product: p, components: [{ product: "ROTOR", qty: 1 }], operations: [{ seq: 10, resource: "R1", run_hours_per_unit: 0.1, setup_hours: 1 }] })),
  demand: [dem(365, "2027-01-04", { id: "L", product: "BIG", priority: 1 }), ...[...Array(8).keys()].map((i) => dem(250, addDays("2027-01-08", 7 * i), { id: "S" + i, product: "SMALL" }))] });
T("LATE-04 Schedule runs the most urgent large order as soon as its parts are there", ["2027-01-21", "2027-01-27"], () => {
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
