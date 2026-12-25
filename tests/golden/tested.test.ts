// Faults found when the planner that works in steps was tested (draft #118), each worked out by hand.
// Mon 4 Jan 2027 is the first day. Machines and crews work Monday to Friday, 6:00 to 14:00, 40 h a week; one unit is one hour's work unless a case says otherwise.
import { computePlanBundle, runWeekLoad } from "../../server/engine/core.ts";
import { firmOrders } from "../../server/engine/orders.ts";
import { runEntry } from "../../server/engine/promise/run.ts";
import { applySchedule, runSchedule } from "../../server/engine/schedule.ts";
import { examples, lateInPlan } from "./cases.ts";
import { twoStages, workshop } from "./random.ts";
import { base, buy, dem, lp, res, route, T } from "./fixtures.ts";

const five = (o: any = {}): any => base({ calendars: [{ id: "C5", workdays: [0, 1, 2, 3, 4], holidays: [] }], products: ["FG", "G"].map((id) => ({ id, type: "FG", price: 100 })), resources: [res()], location_products: [lp(), lp({ product: "G" })],
  production_sources: [route(), route({ id: "MG", product: "G" })], ...o, settings: { default_calendar: "C5", horizon_days: 56, ...o.settings } });
const step = (o: any = {}) => [{ seq: 10, resource: "R1", run_hours_per_unit: 1, ...o }];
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
const lane = (o: any = {}) => ({ id: "L", origin: "P", destination: "DC", modes: [{ mode: "truck", transit_days: 2, cost_per_unit: 1, default: true }], ...o });

// ---- 1. a part nobody supplies ----
// FG needs RM, which has no supplier, and 3 days' work outside. G needs nothing: 8 h on Tue 5 Jan, in time for Wed 6. FG has no date anywhere, RM is named, and no page breaks off.
T("TESTED-NO-SUPPLIER a part without a supplier and work done outside: the rest is planned, the missing supplier named", { G: ["2027-01-06", 0], late: 20, comes: null, by: "RM", named: true, schedule: ["RM"], promise: ["G"] }, () => {
  const ds = five({ products: [{ id: "FG", type: "FG" }, { id: "G", type: "FG" }, { id: "RM", type: "RM" }], location_products: [lp(), lp({ product: "G" }), lp({ product: "RM" })],
    production_sources: [route({ components: [{ product: "RM", qty: 1 }], operations: [...step({ run_hours_per_unit: 0.1 }), { seq: 20, subcontract: { supplier: "SUP", workdays: 3, cost_per_unit: 1 } }] }), route({ id: "MG", product: "G" })],
    demand: [dem(20, "2027-01-18", { id: "FG" }), dem(8, "2027-01-06", { id: "G", product: "G" })] });
  const h = has(ds), { plan, reqCoverage } = computePlanBundle(ds), c = reqCoverage.get("D:FG")!;
  return { G: h.G, late: h.FG[1], comes: c.arrives, by: c.limitedBy, named: plan.exceptions.some((e) => e.severity === "error" && /RM has no supplier/.test(e.message)), schedule: runSchedule(ds).orders.find((o) => o.product === "FG")!.missing_parts,
    promise: runEntry(ds).orders.filter((o) => o.lines.length && o.lines.every((l) => l.date)).map((o) => o.order) };
});

// ---- 2. a sent run counts once ----
// WO-A makes 10 FG on Tue 5 Jan from 10 HF of WO-B, which makes 16 HF that day; 0.4 h each. A customer wants 12 HF on Wed 6: 6 of them from WO-B, 6 are made besides.
// R2: WO-B 6.4 h, 6:00 to 12:24 (30 to 36.4), then the 6 in 2.4 h: 12:24 to 14:00 and from 6:00 to 6:48 on the 6th. WO-B gives its 16 and no more.
const wo = (id: string, product: string, source: string, qty: number, due: string, o: any = {}) => ({ id, kind: "production", location: "P", product, qty, ordered_qty: qty, start_date: "2027-01-05", due_date: due, scheduled: true, source, ...o });
T("TESTED-SENT-ONCE a sent run that makes the parts of another sent run has its goods and its hours once", { gives: 16, H: ["2027-01-06", 0], hours: 8.8, first: "HF R2 30-36.4" }, () => {
  const ds = five({ products: [{ id: "FG", type: "FG" }, { id: "HF", type: "SFG" }], resources: [res(), res({ id: "R2" })], location_products: [lp(), lp({ product: "HF" })],
    production_sources: [route({ components: [{ product: "HF", qty: 1 }], operations: step({ run_hours_per_unit: 0.4 }) }), route({ id: "MH", product: "HF", operations: step({ resource: "R2", run_hours_per_unit: 0.4 }) })],
    receipts: [wo("WO-A", "FG", "MK", 10, "2027-01-05", { reservations: [{ location: "P", product: "HF", qty: 10, date: "2027-01-05" }] }), wo("WO-B", "HF", "MH", 16, "2027-01-06")],
    demand: [dem(10, "2027-01-07", { id: "A" }), dem(12, "2027-01-06", { id: "H", product: "HF" })] });
  const { pegs, plan } = computePlanBundle(ds);
  return { gives: Math.round(pegs.filter((p) => p.supply_id === "WO-B").reduce((t, p) => t + p.qty, 0) * 1e6) / 1e6, H: has(ds).H, hours: Math.round(plan.resources.find((r) => r.resource === "R2")!.buckets.reduce((t, b) => t + b.load_hours, 0) * 100) / 100, first: made(ds).find((x) => x.startsWith("HF")) };
});

// ---- 3. firm orders are not asked for again ----
// The depot wants 60 on Tue 5 Jan and 30 on Wed 10 Feb. RM takes 30 days, so the 60 come weeks late. Everything is made firm; then an order for 5 more comes in, twice, and everything is made firm again.
// 60 + 30 + 5 + 5 = 100 are wanted: 100 RM bought, 100 FG made and 100 carried to the depot, however often the button is pressed.
T("TESTED-FIRM-ONCE making orders firm again doesn't ask again for what is firm already and late", { "FG@DC transfer": 100, "FG@P production": 100, "RM@P purchase": 100 }, () => {
  let ds = five({ settings: { horizon_days: 84 }, products: [{ id: "FG", type: "FG" }, { id: "RM", type: "RM" }], location_products: [lp(), lp({ location: "DC" }), lp({ product: "RM" })], lanes: [lane()], purchasing_sources: [buy({ id: "BR", product: "RM", lead_time_days: 30 })],
    production_sources: [route({ components: [{ product: "RM", qty: 1 }] })], demand: [dem(60, "2027-01-05", { id: "A", location: "DC" }), dem(30, "2027-02-10", { id: "B", location: "DC" })] });
  for (const more of ["C", "D", null]) {
    ds = firmOrders(ds, { within_days: 9999, plan_sha256: computePlanBundle(ds).plan.firming_sha256 }).dataset ?? ds;
    if (more) ds.demand.push(dem(5, "2027-01-20", { id: more, location: "DC" }));
  }
  const all: Record<string, number> = {};
  for (const r of ds.receipts) { const k = `${r.product}@${r.location} ${r.kind}`; all[k] = Math.round(((all[k] ?? 0) + r.qty) * 1e6) / 1e6; }
  return Object.fromEntries(Object.entries(all).sort());
});

// ---- 4. a promise keeps its own date ----
// L (24 h) was wanted on Wed 6 Jan and promised for Thu 14; S (16 h of another product) is wanted on Wed 6 and has no promise yet.
// S goes first: Mon 4 and Tue 5, there on the 5th. L follows on Wed 6, Thu 7 and Fri 8, six days before its promise. The other way round S would be done on Fri 8, two days late.
const promised = (qty: number) => five({ demand: [dem(qty, "2027-01-06", { id: "L" }), dem(16, "2027-01-06", { id: "S", product: "G" })], confirmations: [{ order: "L", ship_from: "P", ship_date: "2027-01-14", date: "2027-01-14", qty, method: "ctp", goods_issue: null }] });
T("TESTED-PROMISE-ROOM a promise for a later day does not take the hours of an order for a sooner one", { late: 0, L: true, made: ["FG R1 54-110", "G R1 6-38"] }, () => {
  const ds = promised(24), h = has(ds);
  return { late: h.S[1], L: h.L[0] <= "2027-01-14", made: made(ds) };
});
// With 56 h promised for the 14th there is no room for both: L needs seven of the nine days to Thu 14 (4 to 8 and 11 to 14 Jan), S two of them. 56 + 16 = 72 h are exactly nine days, so S still goes first and L is done on the 14th.
T("TESTED-PROMISE-FULL with not an hour to spare the promise is kept and the other order is in time", { S: 0, L: "2027-01-14" }, () => { const h = has(promised(56)); return { S: h.S[1], L: h.L[0] }; });
// One hour more and both can't be: L was promised, so it is L that is in time.
T("TESTED-PROMISE-FIRST when both can't be in time the promise is kept", true, () => has(promised(64)).L[0] <= "2027-01-14");

// ---- 5. crews and tools are limits ----
// FG runs on R1, G on R2; each unit takes an hour of the machine and an hour of OP, one operator with 8 h a day. 8 of each are wanted on Wed 6 Jan: 16 h of the operator's, so one run has Tue 5 and the other Wed 6, and both customers have theirs on the 6th.
const crewed = (o: any = {}) => five({ resources: [res(), res({ id: "R2" }), res({ id: "OP", kind: "labor", ...o.op }), res({ id: "T1", kind: "tool", ...o.tool })],
  production_sources: [route({ operations: step(o.fg) }), route({ id: "MG", product: "G", operations: step({ resource: "R2", ...o.g }) })], demand: o.demand });
const op = { labor_resource: "OP", labor_hours_per_unit: 1 }, day = (s: any) => s.labour.map((l: any) => [l.date, l.required, l.available, l.overload]);
T("TESTED-CREW one operator does 8 hours in an 8 hour day, in the plan and in the Schedule, by any rule", { has: { A: ["2027-01-06", 0], B: ["2027-01-06", 0] }, made: ["FG R1 30-38", "G R2 54-62"], days: [["2027-01-05", 8, 8, false], ["2027-01-06", 8, 8, false]], rule: [["2027-01-05", 8, 8, false], ["2027-01-06", 8, 8, false]] }, () => {
  const ds = crewed({ fg: op, g: op, demand: [dem(8, "2027-01-06", { id: "A" }), dem(8, "2027-01-06", { id: "B", product: "G" })] });
  return { has: has(ds), made: made(ds), days: day(runSchedule(ds)), rule: day(runSchedule(ds, { forceRule: "spt" })) };
});
// Two hours of the operator for each unit: 8 FG are 8 h of R1 but 16 h of OP. R1 can do 4 a day: Wed 6 and until 10:00 on Thu 7 Jan (hour 82).
T("TESTED-CREW-SLOWS a run goes on for as many days as its crew needs", ["FG R1 54-82"], () => made(crewed({ fg: { ...op, labor_hours_per_unit: 2 }, demand: [dem(8, "2027-01-07", { id: "A" })] })));
// The only T1 is in repair from Mon 4 to Fri 8 Jan. The run that needs it for 8 h waits for Mon 11 (hour 174), five days late.
T("TESTED-TOOL-AWAY a tool in repair is not used", { B: ["2027-01-11", 8], made: ["G R2 174-182"], rule: 174 }, () => {
  const ds = crewed({ g: { tools: ["T1"] }, tool: { capacity_changes: [{ valid_from: "2027-01-04", valid_to: "2027-01-08", units: 0 }] }, demand: [dem(8, "2027-01-06", { id: "B", product: "G" })] });
  return { ...has(ds), made: made(ds), rule: runSchedule(ds, { forceRule: "spt" }).ops[0].run_start };
});
// 24 FG and 24 G for Fri 8 Jan: 24 h of 40 on each machine, 48 h of 40 for the operator, who is 8 h short by Sun 10 Jan. T1 is no crew and no machine: it has no row.
T("TESTED-CREW-LOAD the weekly load shows the crews", { OP: [true, 48, 40, "over", 8, "2027-01-10"], R1: [false, 24, 40, "ok", 0, null], R2: [false, 24, 40, "ok", 0, null] }, () =>
  Object.fromEntries(runWeekLoad(crewed({ fg: op, g: op, demand: [dem(24, "2027-01-08", { id: "A" }), dem(24, "2027-01-08", { id: "B", product: "G" })] })).machines
    .map((m) => [m.resource, [m.crew, m.weeks[0].required_hours, m.weeks[0].available_hours, m.weeks[0].status, m.short_hours, m.short_by]] as const).sort((a, b) => (a[0] < b[0] ? -1 : 1))));

// ---- 6. the Schedule counts who is late as the plan does ----
// The depot is two days away and wants 8 on Thu 7 and 8 on Fri 8 Jan, carried as one load. The run of 16 has Mon 4 and Tue 5: Monday's 8 leave on the 5th and are there on the 7th, Tuesday's leave on the 6th and are there on the 8th.
// Nobody is late, also when the Schedule is worked out again with the run where it was (it is kept from starting before 6:00 on the 4th, when it starts anyway).
T("TESTED-LOAD-IN-PARTS a load that leaves in parts is late only for who gets his part too late", { plan: { A: 0, B: 0 }, schedule: 0, again: 0, done: 38 }, () => {
  const ds = five({ location_products: [lp(), lp({ location: "DC" })], lanes: [lane()], demand: [dem(8, "2027-01-07", { id: "A", location: "DC" }), dem(8, "2027-01-08", { id: "B", location: "DC" })] });
  const h = has(ds), s = runSchedule(ds), again = runSchedule(ds, { hold: { [s.orders[0].id]: 6 } });
  return { plan: { A: h.A[1], B: h.B[1] }, schedule: s.kpis.late_qty, again: again.kpis.late_qty, done: again.orders[0].completion };
});

// An order Improve finds is taken only where customers gain by it, and Home has to show that gain after "Send dates": never more late than before.
T("TESTED-IMPROVE no customer is worse off by an order Improve found, once its dates are sent", [], () => [["workshop", workshop], ["twoStages", twoStages]].flatMap(([name, make]: any) => [6, 10, 13, 14].flatMap((n) => {
  const ds = make(n), r = runSchedule(ds, { forceOptimize: true });
  const sent = applySchedule(ds, { sequence: Object.fromEntries(r.resources.map((x) => [x.id, x.sequence])), hold: r.holds, asRun: r.as_run }).dataset;
  return lateInPlan(sent) > lateInPlan(ds) + 1e-3 ? [`${name} ${n}: ${lateInPlan(ds)} late, ${lateInPlan(sent)} after`] : [];
})));
// The electric-car example has the plant's own customers and a depot served from the same runs. The plan loads the lorry first and lets 133 INV-800V at the plant wait. Nothing is moved, so the Schedule counts the same units
// late as Home; it may differ by the few that are done during the day they are wanted (under 1 in 100).
T("TESTED-SAME-COUNT the Schedule counts as many late as Home for an example with a depot", true, () => {
  const ds = examples().find(([name]) => name === "auto_tier1_ev")![1], home = lateInPlan(ds);
  return home > 0 && Math.abs(runSchedule(ds).kpis.late_qty - home) < home / 100;
});
// MO-0006-01 makes parts that go into MO-0001-01 and into kits put together on no machine. It can't run behind MO-0001-01: it stays where it was, and so does every other run.
T("TESTED-MOVE-REFUSED a run put behind one that needs its goods stays, also where a kit made on no machine needs them", true, () => {
  const ds = workshop(55), was = runSchedule(ds), of = (s: any) => s.resources.find((r: any) => r.id === "L").sequence, key = "MO-0006-01:10", rest = of(was).filter((k: string) => k !== key);
  const now = runSchedule(ds, { sequence: { ...Object.fromEntries(was.resources.map((r) => [r.id, r.sequence])), L: [rest[0], key, ...rest.slice(1)] }, hold: was.holds, asRun: was.as_run });
  return of(was)[0] === key && of(now).join() === of(was).join() && now.kpis.late_qty === was.kpis.late_qty;
});

// ---- 7. a lead time in days ----
// A firm run takes 3 working days and no machine: begun on Wed 6 Jan it is ready on Mon 11, as in the plan, though its order says Fri 8.
T("TESTED-LEAD-DAYS a firm run with only days to make is promised for the day it is ready", { plan: ["2027-01-11", 10], promise: ["2027-01-11"] }, () => {
  const ds = five({ production_sources: [route({ operations: [], fixed_lead_time_workdays: 3 })], demand: [dem(10, "2027-01-08", { id: "A" })],
    receipts: [{ id: "WO", kind: "production", location: "P", product: "FG", qty: 10, source: "MK", start_date: "2027-01-06", due_date: "2027-01-08" }] });
  return { plan: has(ds).A, promise: runEntry(ds).orders[0].lines.map((l) => l.date) };
});

// ---- 8. what goes off ----
// FG keeps 3 days. 24 are wanted on Wed 20 Jan, and 16 G. Made on Mon 18, Tue 19 and Wed 20 the FG are all good on the 20th (Monday's are there on the 19th and good to the 22nd). G, which keeps, has the days before: Thu 14 and Fri 15 at the latest.
T("TESTED-FRESH what keeps a few days is made in the last days before it is wanted, the rest before it", { A: ["2027-01-20", 0], B: 0, fg: "FG R1 342-398", g: true }, () => {
  const ds = five({ products: [{ id: "FG", type: "FG", shelf_life_days: 3, batch_managed: true }, { id: "G", type: "FG" }], demand: [dem(24, "2027-01-20", { id: "A" }), dem(16, "2027-01-20", { id: "B", product: "G" })] }), h = has(ds), runs = made(ds);
  return { A: h.A, B: h.B[1], fg: runs[0], g: +runs[1].split("-")[1] <= 278 };
});
// FG keeps 5 days: the 20 there on Mon 4 Jan are good to Sat 9. A takes 8 on the 6th, the other 12 are written off. A2 wants 8 on Tue 12, when 56 h of a more important order fill the machine from the 4th to the 12th:
// its run is made on Wed 13, a day late. It can't have the 12 that went off.
T("TESTED-WRITTEN-OFF stock that is written off serves nobody", { A2: ["2027-01-13", 8], stock: { "D:A": 8, off: 12 } }, () => {
  const ds = five({ products: [{ id: "FG", type: "FG", shelf_life_days: 5, batch_managed: true }, { id: "G", type: "FG" }], location_products: [lp({ on_hand: 20 }), lp({ product: "G" })],
    demand: [dem(8, "2027-01-06", { id: "A" }), dem(8, "2027-01-12", { id: "A2" }), dem(56, "2027-01-12", { id: "G", product: "G", priority: 1 })] });
  return { A2: has(ds).A2, stock: Object.fromEntries(computePlanBundle(ds).pegs.filter((p) => p.supply_kind === "on_hand").map((p) => [p.requirement_id.startsWith("EXP") ? "off" : p.requirement_id, p.qty])) };
});

// ---- 9. whole pieces and packs ----
// 1,500 fans, each from one motor; 500.7 motors are there (0.7 can't be used), the rest take two weeks. The run is split: 500 now, 1,000 when the motors come. In packs of 12 for 1,500: 41 packs are 492, and 84 packs, 1,008, follow.
const fans = (o: any = {}) => five({ products: [{ id: "FG", type: "FG", uom: "ea" }, { id: "RM", type: "RM" }], location_products: [lp(o), lp({ product: "RM", on_hand: 500.7 })], purchasing_sources: [buy({ id: "BR", product: "RM", lead_time_days: 14 })],
  production_sources: [route({ components: [{ product: "RM", qty: 1 }], operations: step({ run_hours_per_unit: 0.01 }) })], demand: [dem(1500, "2027-01-11", { id: "A" })] });
const runsOf = (ds: any) => computePlanBundle(ds).plan.orders.filter((o) => o.kind === "make").map((o) => o.qty).sort((a, b) => a - b);
T("TESTED-WHOLE a run split in two is split in whole pieces, and in whole packs", [[500, 1000], [492, 1008]], () => [runsOf(fans()), runsOf(fans({ lot_sizing: { policy: "LFL", rounding_qty: 12 } }))]);

// ---- 10. no machine, but parts ----
// KIT is put together from SA on no machine. SA (8 h) has Tue 5 Jan and X (16 h) Wed 6 and Thu 7; KIT for Wed 6 is in time. On the page SA is moved behind X: it is done on Fri 8 at 14:00, so KIT is there on Sat 9 (morning), 8 late.
// Before the move KIT begins on the 6th. What the page shows is what is sent: the run of KIT begins on Sat 9, and the plan has the customer's 8 late to that day.
T("TESTED-KIT a product made on no machine waits for its parts in the Schedule and in the dates it sends", { before: [54, 0], after: ["2027-01-09", 8], sent: "2027-01-09", plan: ["2027-01-09", 8] }, () => {
  const ds = five({ products: [{ id: "KIT", type: "FG" }, { id: "SA", type: "SFG" }, { id: "X", type: "FG" }], location_products: ["KIT", "SA", "X"].map((product) => lp({ product })),
    production_sources: [route({ id: "MK", product: "KIT", components: [{ product: "SA", qty: 1 }], operations: [] }), route({ id: "MS", product: "SA" }), route({ id: "MX", product: "X" })],
    demand: [dem(8, "2027-01-06", { id: "K", product: "KIT" }), dem(16, "2027-01-08", { id: "X", product: "X" })] });
  const was = runSchedule(ds), move = { sequence: { R1: [...was.resources[0].sequence].reverse() }, hold: was.holds, asRun: was.as_run }, kit = (s: any) => s.orders.find((o: any) => o.product === "KIT"), sent = applySchedule(ds, move).dataset;
  return { before: [kit(was).release, kit(was).late_qty], after: [kit(runSchedule(ds, move)).available_date, kit(runSchedule(ds, move)).late_qty], sent: sent.receipts.find((r: any) => r.product === "KIT")!.start_date, plan: has(sent).K };
});

// ---- 11. two depots ----
// Two depots, two days away, want 40 each on Wed 6 and 40 each on Mon 11 Jan, carried as one load of 80 each. 80 are there on Mon 4 Jan, 80 more are made at 0.2 h, 40 a day: Mon 4 and Tue 5.
// 40 leave for each depot on the 4th and are there on the 6th; the others follow in time for the 11th. One full load of 80 for the first depot would leave the second without its 40.
T("TESTED-DEPOTS what is there goes to the depots that need it first, not all of it to one", { A: ["2027-01-06", 0], B: ["2027-01-06", 0], A2: 0, B2: 0 }, () => {
  const two = { policy: "POQ", periods: 2 }, h = has(five({ locations: ["P:plant", "DC:dc", "D2:dc", "SUP:supplier"].map((x) => ({ id: x.split(":")[0], type: x.split(":")[1] })), location_products: [lp({ on_hand: 80 }), lp({ location: "DC", lot_sizing: two }), lp({ location: "D2", lot_sizing: two })],
    lanes: [lane(), lane({ id: "L2", destination: "D2" })], production_sources: [route({ operations: step({ run_hours_per_unit: 0.2 }) })],
    demand: [["A", "DC", "06"], ["B", "D2", "06"], ["A2", "DC", "11"], ["B2", "D2", "11"]].map(([id, location, d]) => dem(40, `2027-01-${d}`, { id, location })) }));
  return { A: h.A, B: h.B, A2: h.A2[1], B2: h.B2[1] };
});
