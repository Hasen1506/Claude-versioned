// Faults in the calculation that were there whatever plans the runs, each with a case worked out by hand and, where it can, many companies made up by chance.
// Plan of 4 January 2027, a Monday.
import assert from "node:assert/strict";
import { test } from "node:test";
import { T, base, buy, lp, res } from "./fixtures.ts";
import { company, dice, inUse, mixed, twoStages, workshop } from "./random.ts";
import { answers, saved } from "./cases.ts";
import { addDays, computePlanBundle } from "../../server/engine/core.ts";
import { firmOrders } from "../../server/engine/orders.ts";
import { applySchedule, runSchedule } from "../../server/engine/schedule.ts";
import { runFinance } from "../../server/engine/analytics.ts";
import { findProblems } from "../../server/engine/tower.ts";

const start = "2027-01-04", day = (n: number) => addDays(start, n);
const plan = (ds: any) => computePlanBundle(ds);
/** "Make orders firm": all of them, or only those that are named. Nothing else is changed. */
const press = (ds: any, ids?: string[]): any => firmOrders(ds, { ...(ids ? { ids } : { within_days: 9999 }), plan_sha256: plan(ds).plan.firming_sha256 }).dataset;
const late = (ds: any) => { const b = plan(ds); return b.requirements.filter((r) => r.parent_order === null && (r.kind === "sales_order" || r.kind === "forecast")).reduce((t, r) => t + b.reqCoverage.get(r.id)!.lateQty, 0); };
const lane = (origin: string, destination: string, days: number) => ({ id: `${origin}-${destination}`, origin, destination, modes: [{ mode: "road", transit_days: days }] });
const so = (id: string, qty: number, date: string, x: object = {}) => ({ id, kind: "sales_order", location: "P", product: "FG", qty, date, ...x });
const safe = (qty: number) => ({ safety_stock: { method: "fixed", qty } });
const depots = [{ id: "P", type: "plant" }, { id: "DC", type: "dc" }, { id: "D2", type: "dc" }, { id: "SUP", type: "supplier" }];

// ---- 1 and 2: two depots. 50 are at the factory, more take 22 days: there on Tue 26 Jan. SO-1 wants 20 at DC on the 16th, two days on the road; SO-2 wants 30 at D2 on the 29th, four
// days: bought now they would be there on the 30th, so its 30 are of the 50 too. That is all 50, and nobody is late. The reserves, 20 at DC and 40 at D2, have to wait for the 26th.
// Making the loads firm, all of them or only the one of 40 for D2, of which 10 are for its reserve then, changes nothing of that.
const twoDepots = () => base({ settings: { horizon_days: 84 }, locations: depots, location_products: [lp({ on_hand: 50 }), lp({ location: "DC", ...safe(20) }), lp({ location: "D2", ...safe(40) })],
  purchasing_sources: [buy({ lead_time_days: 22 })], lanes: [lane("P", "DC", 2), lane("P", "D2", 4)], demand: [so("SO-1", 20, "2027-01-16", { location: "DC" }), so("SO-2", 30, "2027-01-29", { location: "D2" })] });
const served = { "SO-1": [20, "2027-01-16"], "SO-2": [30, "2027-01-29"] };
T("FAULT-1 every load made firm: goods for a reserve don't go before a customer's", [served, served, 0], () => { const ds = twoDepots(), firm = press(ds); return [answers(ds), answers(firm), plan(firm).plan.orders.length]; });
T("FAULT-2 the same when one load is made firm, whichever it is", [], () => { const ds = twoDepots(); return plan(ds).plan.orders.filter((o) => late(press(ds, [o.id])) > 0).map((o) => o.id); });

// ---- 3: 70 motors are there, new ones take 5 days. 50 fans are wanted on Fri 15 Jan, 50 pumps on the 16th and 60 on the 20th, with 20 pumps in reserve. Ordered on any day until the 14th the
// motors for the last run are there on the 19th, and those for the runs before it are there anyway. The last run, partly for the reserve, made firm takes nothing from them.
const reserve = () => base({ settings: { horizon_days: 84, capacity_constrained: false }, products: [{ id: "FG", type: "FG" }, { id: "PUMP", type: "FG" }, { id: "M", type: "RM" }], location_products: [lp(), lp({ product: "PUMP", ...safe(20) }), lp({ product: "M", on_hand: 70 })],
  production_sources: [["FG", 0.1], ["PUMP", 0.05]].map(([product, h]) => ({ id: `M-${product}`, location: "P", product, components: [{ product: "M", qty: 1 }], operations: [{ seq: 10, resource: "R1", run_hours_per_unit: h }] })), resources: [res()],
  purchasing_sources: [buy({ product: "M", lead_time_days: 5 })], demand: [so("SO-1", 50, "2027-01-15"), so("SO-2", 60, "2027-01-20", { product: "PUMP" }), so("SO-3", 50, "2027-01-16", { product: "PUMP" })] });
T("FAULT-3 a firm run that is partly for the reserve leaves the parts to the orders before it", [0, []], () => { const ds = reserve(); return [late(ds), plan(ds).plan.orders.filter((o) => late(press(ds, [o.id])) > 0).map((o) => o.id)]; });

// ---- 4: whatever is made firm just as it is planned, nobody is later for it than in the plan: all of it, or one order; and none is planned a second time
const chance = (d: ReturnType<typeof dice>, kind: number) => { const q = () => d.int(1, 6) * 10; return kind
  ? base({ settings: { horizon_days: 84 }, locations: depots, location_products: [lp({ on_hand: q() }), lp({ location: "DC", ...safe(d.int(0, 1) * 20) }), lp({ location: "D2", ...safe(d.int(0, 2) * 20) })], purchasing_sources: [buy({ lead_time_days: d.int(1, 28) })],
    lanes: [lane("P", "DC", d.int(1, 3)), lane("P", "D2", d.int(1, 6))], demand: ["DC", "D2"].map((location, i) => so(`SO-${i + 1}`, q(), day(d.int(3, 40)), { location })) })
  : base({ settings: { horizon_days: 84, capacity_constrained: d.int(0, 1) === 1 }, products: [{ id: "FG", type: "FG" }, { id: "PUMP", type: "FG" }, { id: "M", type: "RM" }], location_products: [lp(safe(d.int(0, 1) * 20)), lp({ product: "PUMP", ...safe(d.int(1, 3) * 20) }), lp({ product: "M", on_hand: q() + q() })],
    production_sources: ["FG", "PUMP"].map((product) => ({ id: `M-${product}`, location: "P", product, components: [{ product: "M", qty: 1 }], operations: [{ seq: 10, resource: "R1", run_hours_per_unit: d.int(1, 2) * 0.05 }] })), resources: [res()],
    purchasing_sources: [buy({ product: "M", lead_time_days: d.int(5, 28) })], demand: ["FG", "PUMP", "PUMP"].map((product, i) => so(`SO-${i + 1}`, q(), day(d.int(3, 40)), { product })) }); };
test("FAULT-4 the plan's own orders made firm make nobody later", () => {
  const bad: string[] = [], check = (name: string, ds: any, ones: number) => {
    const b = plan(ds), was = late(ds), all = press(ds), convertible = b.plan.orders.filter((o) => o.convertible);
    if (all && late(all) > was + 1e-6) bad.push(`${name} all: ${was} to ${late(all)}`);
    for (const o of convertible.slice(0, ones)) { const one = press(ds, [o.id]); if (one && late(one) > was + 1e-6) bad.push(`${name} ${o.id}: ${was} to ${late(one)}`); }
  };
  for (let seed = 1; seed <= 60; seed++) for (const kind of [0, 1]) check(`${kind ? "depots" : "parts"} ${seed}`, chance(dice(seed), kind), 99);
  for (let seed = 1; seed <= 12; seed++) for (const make of [company, mixed, inUse, twoStages, workshop]) for (const limits of [true, false]) {
    const ds: any = make(seed);
    ds.settings.capacity_constrained = limits;
    check(`${make.name} ${seed} ${limits ? "with" : "without"} limits`, ds, 3);
  }
  assert.deepEqual(bad, []);
});

// ---- 5: goods past their last day are nobody's
// 50 yogurts are good until Thu 28 Jan. The customer wants 30 on Mon 8 Feb: they have to be bought. (And 40 on the 28th itself: those are of the 50.)
const dated = (last: string, qty: number, x: object) => base({ settings: { horizon_days: 84 }, products: [{ id: "FG", type: "FG", price: 100, shelf_life_days: 60 }],
  batches: [{ id: "B1", product: "FG", made_on: "2026-12-01", expires_on: last }], movements: [{ id: "GM-1", date: "2027-01-01", type: "opening", location: "P", product: "FG", qty, batch: "B1" }], ...x });
const bought = (ds: any) => plan(ds).plan.orders.filter((o) => o.kind === "buy").reduce((t, o) => t + o.qty, 0);
T("FAULT-5 yogurt that is good until 28 January is not for an order of 8 February", [30, 0], () => ["2027-02-08", "2027-01-28"].map((date) => bought(dated("2027-01-28", 50, { location_products: [lp({ on_hand: 50 })], purchasing_sources: [buy({ lead_time_days: 5 })], demand: [so("SO-1", 30, date)] }))));
// 30 wanted at C on Wed 6 Jan, 80 at P, two days from DC, which is two days from C: there on the 8th at the soonest. Good until the 8th they do. Good until the 7th not: 30 bought
// today take 24 days, to the 28th, and are at C on the fourth working day after that, Wed 3 Feb.
T("FAULT-5-LATE a customer who waits does not get goods that go off on the way", [[0, "2027-01-08"], [30, "2027-02-03"]], () => ["2027-01-08", "2027-01-07"].map((last) => {
  const ds = dated(last, 80, { location_products: [lp({ on_hand: 80 }), lp({ location: "DC" })], purchasing_sources: [buy({ lead_time_days: 24 })], lanes: [lane("P", "DC", 2), lane("DC", "C", 2)], demand: [so("SO", 30, "2027-01-06", { location: "C" })] });
  return [bought(ds), plan(ds).plan.orders.find((o) => o.location === "C")!.projected_available_date];
}));
// Milk keeps for 2 days and is there the day after it is ordered. Four yogurts of 8 hours are all wanted today, on one line of 8 hours a day: with milk from Tue 5 Jan they run on
// Tue, Wed, Thu and Fri. Milk of the 5th is good until the 7th: 24 for three runs. The 8 of Friday have to come on the 6th at
// the soonest, to be good on the 8th; nothing keeps them from coming on the day they are used, Fri 8 (ordered on Thu 7).
const line = (safety_stock?: object) => {
  const made = ["A", "B", "C", "D"], b = plan(base({ settings: { capacity_constrained: true }, products: [...made.map((id) => ({ id, type: "FG" })), { id: "MILK", type: "RM", shelf_life_days: 2 }], location_products: [...made.map((product) => lp({ product })), lp({ product: "MILK", ...(safety_stock ? { safety_stock } : {}) })],
    production_sources: made.map((product) => ({ id: `M-${product}`, location: "P", product, components: [{ product: "MILK", qty: 1 }], operations: [{ seq: 10, resource: "R1", run_hours_per_unit: 1 }] })), resources: [res()],
    purchasing_sources: [buy({ product: "MILK", lead_time_days: 1 })], batches: [{ id: "OLD", product: "MILK", made_on: "2026-12-01", expires_on: "2026-12-03" }], demand: made.map((product) => so(`SO-${product}`, 8, start, { product })) }));
  return [b.plan.orders.filter((o) => o.kind === "make").map((o) => o.start_date).sort(), b.plan.orders.filter((o) => o.kind === "buy").map((o) => [o.qty, o.available_date]).sort((x, y) => String(x[1]).localeCompare(String(y[1])))];
};
const four = ["2027-01-05", "2027-01-06", "2027-01-07", "2027-01-08"];
T("FAULT-5-RUN milk is bought for the day the run has the line, not for the day it was wished for", [four, [[24, "2027-01-05"], [8, "2027-01-08"]]], () => line());
// The same with a reserve of what the first days of the week use. Of one day: on Monday no milk is used, so nothing is kept, and 24 and 8 are enough (counted on the wished day it was
// 32 more, for the bin). Of two days: Monday and Tuesday use 8, so 8 have to be left each evening. On Tue 16 of the 24 are left, on Wed 8 and what comes, on Thu what came on Wed. On Fri the
// yogurt takes 8 of that, so 16 have to come on Wed.
T("FAULT-5-RESERVE the reserve is what the runs use on the days they have the line", [[four, [[24, "2027-01-05"], [8, "2027-01-06"]]], [four, [[24, "2027-01-05"], [16, "2027-01-06"]]]], () => [1, 2].map((days) => line({ method: "days_of_supply", days })));

// Whatever the company: nobody uses more of a supply than there is of it, nothing is used after its last day, and the costs of the plan are all told once.
T("FAULT-5-BOOKS goods that go off are used once, and in time, and the books agree", [], () => Array.from({ length: 300 }, (_, i) => i + 1).flatMap((seed) => {
  const d = dice(seed), made = ["A", "B", "C"], keeps = d.int(1, 5), pick = <X>(list: X[]) => list[d.int(0, list.length - 1)];
  const ds = base({ settings: { capacity_constrained: true, horizon_days: 42 }, products: [...made.map((id) => ({ id, type: "FG", price: 9, shelf_life_days: d.int(4, 20) })), { id: "MILK", type: "RM", shelf_life_days: keeps }],
    location_products: [...made.map((product) => lp({ product, on_hand: d.int(0, 1) * 8, lot_sizing: pick([{ policy: "L4L" }, { policy: "L4L", min_qty: 20 }, { policy: "POQ", periods: 1 }]) })), lp({ product: "MILK", on_hand: d.int(0, 3) * 10, safety_stock: pick([{ method: "none" }, { method: "days_of_supply", days: d.int(1, 3) }, { method: "fixed", qty: d.int(1, 20) }]), lot_sizing: pick([{ policy: "L4L" }, { policy: "L4L", min_qty: 30 }, { policy: "L4L", rounding_qty: 25 }, { policy: "POQ", periods: 1 }]) })],
    production_sources: made.map((product) => ({ id: `M-${product}`, location: "P", product, components: [{ product: "MILK", qty: 1 }], operations: [{ seq: 10, resource: "R1", run_hours_per_unit: d.int(2, 8) / 8 }] })), resources: [res()], purchasing_sources: [buy({ product: "MILK", lead_time_days: d.int(1, 5), price: 3 })],
    receipts: d.chance(0.5) ? [{ id: "PO-1", kind: "purchase", location: "P", product: "MILK", qty: d.int(1, 6) * 10, source: "SUP", due_date: day(d.int(1, 12)) }] : [], demand: Array.from({ length: d.int(3, 9) }, (_, i) => so(`SO-${i}`, d.int(1, 4) * 6, day(d.int(0, 25)), { product: pick(made) })) });
  const b = plan(ds), used = new Map<string, number>(), out: string[] = [];
  for (const p of b.pegs) used.set(p.supply_id, (used.get(p.supply_id) ?? 0) + p.qty);
  for (const o of b.plan.orders) if ((used.get(o.id) ?? 0) > o.qty + 0.01) out.push(`${seed}: ${used.get(o.id)} of the ${o.qty} of ${o.id} used`);
  const comes = new Map(b.plan.orders.map((o) => [o.id, o.available_date])), when = new Map(b.requirements.map((r) => [r.id, r]));
  for (const p of b.pegs) { const r = when.get(p.requirement_id)!; if (r.product === "MILK" && r.kind !== "expiry" && comes.has(p.supply_id) && r.date > addDays(comes.get(p.supply_id)!, keeps)) out.push(`${seed}: ${p.supply_id} used on ${r.date}`); }
  if (!runFinance(ds).reconciliation?.reconciled) out.push(`${seed}: the books differ`);
  return out;
}));

// ---- 6: SO-1 wants 50 fans on Fri 8 Jan, 100 come on Tue 12 Jan. A new run is of 200, and its motors take 28 days, to 1 Feb. 200 motors lie there, but 200 pumps take them, firm or only
// planned, on Wed 6 Jan: a new run of fans cannot come before the 100 on their way, so SO-1 has 50 of those on the 12th. Pumps for 28 Jan leave the motors for a run now
// (200 x 0.02 h = 4 h: SO-1 on its day), and have the new ones on 1 Feb, 4 hours before the 5th.
for (const firm of [true, false]) T(`FAULT-6 motors a ${firm ? "firm" : "planned"} run takes are not there for an urgent one`, [["2027-01-12", 0], ["2027-01-08", 0]], () => [["2027-01-06", "2027-01-08", "2027-01-11"], ["2027-01-28", "2027-02-04", "2027-02-05"]].map(([start_date, due_date, date]) => {
  const ds = structuredClone(saved("n4-minimum-lot-open-order")) as any, place = (product: string, on_hand: number) => ({ location: "P", product, on_hand });
  Object.assign(ds, { products: [...ds.products, { id: "PUMP", type: "FG" }], location_products: [...ds.location_products.filter((x: any) => x.product !== "MOTOR"), place("MOTOR", 200), place("PUMP", 0)],
    production_sources: [...ds.production_sources, { ...ds.production_sources[0], id: "M2", product: "PUMP" }], demand: [...ds.demand, so("SO-P", 200, date, { product: "PUMP" })],
    receipts: [...ds.receipts, ...(firm ? [{ id: "WO-1", kind: "production", location: "P", product: "PUMP", qty: 200, source: "M2", start_date, due_date }] : [])] });
  const cover = (id: string) => plan(ds).reqCoverage.get(`D:${id}`)!;
  return [cover("SO-1").availDate, cover("SO-P").lateQty];
}));

// ---- 7: stock without a batch beside batches that go off. Counted day by day: each customer in turn gets what goes off first of what is still good, what has no batch last.
// Only what that leaves short is bought.
test("FAULT-7 no more is bought than the best use of the stock leaves short", () => {
  const bad: string[] = [];
  for (let seed = 1; seed <= 300; seed++) {
    const d = dice(seed), lots = Array.from({ length: d.int(1, 3) }, (_, i) => ({ id: `B${i}`, qty: d.int(1, 6) * 10, last: d.int(2, 40) })), free = d.int(1, 6) * 10, wanted = Array.from({ length: d.int(2, 6) }, () => ({ qty: d.int(1, 6) * 10, on: d.int(0, 45) }));
    const left = [...lots].sort((a, b) => a.last - b.last).map((x) => ({ ...x })).concat([{ id: "", qty: free, last: Infinity }]);
    let short = 0;
    for (const w of [...wanted].sort((a, b) => a.on - b.on)) {
      let q = w.qty;
      for (const l of left) if (l.last >= w.on) { const n = Math.min(q, l.qty); l.qty -= n; q -= n; }
      short += q;
    }
    const got = bought(base({ settings: { horizon_days: 90 }, products: [{ id: "FG", type: "FG", price: 10, shelf_life_days: 60 }], location_products: [lp({ on_hand: lots.reduce((t, x) => t + x.qty, free) })], purchasing_sources: [buy({ lead_time_days: 1 })],
      batches: lots.map((b) => ({ id: b.id, product: "FG", made_on: "2026-12-01", expires_on: day(b.last) })), movements: lots.map((b, i) => ({ id: `M${i}`, date: "2026-12-31", type: "opening", location: "P", product: "FG", qty: b.qty, batch: b.id })),
      demand: wanted.map((w, i) => so(`SO-${i}`, w.qty, day(w.on))) }));
    if (Math.abs(got - short) > 1e-6) bad.push(`${seed}: ${got} bought, ${short} short`);
  }
  assert.deepEqual(bad, []);
});

// ---- 8: after "Make orders firm" Home names what it named before and nothing new, and the Schedule has as many units late as the plan. What is wanted before it can be made is not
// "start in the past" any more: the day the order has now is the day it can be done.
test("FAULT-8 Home shows the same problems before and after the orders are made firm, and the Schedule the same units late", () => {
  const bad: string[] = [], named = (ds: any) => new Set(findProblems(ds).map((p) => `${p.code} ${p.location ?? ""} ${p.product ?? ""}`));
  for (let seed = 1; seed <= 12; seed++) for (const make of [company, mixed, inUse, twoStages, workshop]) {
    const ds: any = make(seed), firm = press(ds);
    if (!firm) continue;
    const was = named(ds), more = [...named(firm)].filter((x) => !was.has(x)), [a, b] = [ds, firm].map((x) => runSchedule(x).kpis.late_qty);
    if (more.length || Math.abs(a - b) > 1e-6 || a > late(ds) + 1e-6) bad.push(`${make.name} ${seed}: ${more.join(", ")} late ${a} to ${b}, plan ${late(ds)}`);
  }
  assert.deepEqual(bad, []);
});
// One line of 8 hours. 8 are wanted today and 8 for Tue: both in time. A run of 8 for the reserve goes after them, on Wed 6 Jan, two days after it was wished for. Nobody waits for it, so made
// firm for the day it is done there is nothing to say about it.
T("FAULT-8-QUIET no warning for a firm run that ends on its day and that nobody waits for", [0, []], () => {
  const ds = base({ settings: { capacity_constrained: true }, products: ["FG", "B", "C"].map((id) => ({ id, type: "FG" })), location_products: [lp(), lp({ product: "B" }), lp({ product: "C", ...safe(8) })], resources: [res()],
    production_sources: ["FG", "B", "C"].map((product) => ({ id: `M-${product}`, location: "P", product, components: [], operations: [{ seq: 10, resource: "R1", run_hours_per_unit: 1 }] })), demand: [so("SO-1", 8, start), so("SO-2", 8, day(1), { product: "B" })] });
  const firm = press(ds);
  return [late(firm), findProblems(firm).filter((p) => p.order_id?.startsWith("WO")).map((p) => p.code)];
});
// A recipe of two working days on no machine, 40 wanted on Fri 8 Jan: begun on Wed 6 it takes Wed and Thu, and is
// there on Fri 8 Jan, in the morning. Nothing is late, and the Schedule says so, with those days.
T("FAULT-8-NO-MACHINE a run on no machine has the plan's days on the Schedule and is not late there", [0, ["2027-01-06", "2027-01-08", 0, false]], () => {
  const s = runSchedule(base({ location_products: [lp()], production_sources: [{ id: "MK", location: "P", product: "FG", fixed_lead_time_workdays: 2, components: [], operations: [] }], demand: [so("SO-1", 40, "2027-01-08")] })), o = s.orders[0];
  return [s.kpis.late_qty, [day(Math.floor(o.release / 24)), o.finish_date, o.late_qty, o.tardy]];
});
// Sent to the plan as it stands, the Schedule changes nothing for anybody either.
test("FAULT-8-SENT the Schedule applied as it stands makes nobody later", () => {
  const bad: string[] = [];
  for (let seed = 1; seed <= 40; seed++) for (const kind of [0, 1]) { const ds = chance(dice(seed), kind), sent = applySchedule(ds).dataset; if (sent && late(sent) > late(ds) + 1e-6) bad.push(`${kind} ${seed}: ${late(ds)} to ${late(sent)}`); }
  assert.deepEqual(bad, []);
});

// ---- 141: goods past their last day are nobody's, however late the customer is served already
// 30 wanted at C on Wed 6 Jan; 80 at the plant, two days from the depot, which is two days from C. Sent on Mon 4 Jan they are at the depot on the 6th
// and at C on the 8th. Good until the 8th they will do. Good until the 7th they will not: 30 are bought on the 4th, there after 24 days on Thu 28 Jan,
// at the depot on Sat 30, leave on Mon 1 Feb and are at C on Wed 3 Feb.
T("FAULT-141 a customer who waits does not get goods that go off on the way", { "2027-01-08": [0, "2027-01-08"], "2027-01-07": [30, "2027-02-03"] }, () => Object.fromEntries(["2027-01-08", "2027-01-07"].map((last) => {
  const lane = (origin: string, destination: string) => ({ id: `${origin}-${destination}`, origin, destination, modes: [{ mode: "road", transit_days: 2 }] });
  const ds = base({ settings: { horizon_days: 56 }, products: [{ id: "FG", type: "FG", price: 100, shelf_life_days: 60 }],
    location_products: [lp({ on_hand: 80 }), lp({ location: "DC" })], purchasing_sources: [buy({ lead_time_days: 24 })], lanes: [lane("P", "DC"), lane("DC", "C")],
    batches: [{ id: "B1", product: "FG", made_on: "2026-12-01", expires_on: last }], movements: [{ id: "GM-1", date: "2027-01-01", type: "opening", location: "P", product: "FG", qty: 80, batch: "B1" }],
    demand: [{ id: "SO", kind: "sales_order", location: "C", product: "FG", qty: 30, date: "2027-01-06" }] });
  return [last, [bought(ds), computePlanBundle(ds).plan.orders.find((o) => o.location === "C")!.projected_available_date]];
})));

// ---- 137: a firm run whose machine stands still on its days
// 16 units of an hour each, 8 hours a day from 06:00. Firm for Mon 11 and Tue 12 Jan, the customer wants them on Wed 13, and the machine is repaired from Mon 11 to
// Fri 15. The last 16 hours before that are Thu 7 (hour 78 of the plan) and Fri 8 Jan (until hour 110). After it they would come on Tue 19. A second run of 8
// for the 12th goes before the first or after it: Wed 6 to Fri 8 for both, from hour 54. Without the repair the run keeps its day: Mon 11 (174) and Tue 12 (206).
T("FAULT-137 it runs before the stop when it would be late after it", [[[78, 110]], [54, 110, 0], [[174, 206]]], () => {
  const ds = (stop: boolean, second = 0) => base({ settings: { capacity_constrained: true }, location_products: [lp()], production_sources: [{ id: "MK", location: "P", product: "FG", components: [], operations: [{ seq: 10, resource: "R1", run_hours_per_unit: 1 }] }],
    resources: [res({ capacity_changes: stop ? [{ valid_from: "2027-01-11", valid_to: "2027-01-15", units: 0 }] : [] })], demand: [{ id: "SO", kind: "sales_order", location: "P", product: "FG", qty: 16 + second, date: "2027-01-13" }],
    receipts: [["WO-1", 16, "2027-01-11"], ...(second ? [["WO-2", second, "2027-01-12"]] : [])].map(([id, qty, start_date]) => ({ id, kind: "production", location: "P", product: "FG", qty, source: "MK", start_date, due_date: "2027-01-12" })) });
  const ops = (x: any) => runSchedule(x).ops.map((o) => [o.setup_start, o.end]), two = runSchedule(ds(true, 8));
  return [ops(ds(true)), [Math.min(...two.ops.map((o) => o.setup_start)), Math.max(...two.ops.map((o) => o.end)), two.kpis.late_qty], ops(ds(false))];
});

// ---- 134: one machine makes the part and the product
// One line of 8 hours. A motor is 0.1 h, the fan made of it 0.04 h. The wire is ordered on Mon 4 Jan and is there 10 days later, on Thu 14 from 06:00.
// The 40 of SO-1, wanted first, by the 6th and the only ones of priority 1: 4 h of motors and 1.6 h of fans, done at 11:36 that same Thu 14 Jan. The motors for later
// orders (1,140 of them, 114 h) can all wait those 1.6 hours.
T("FAULT-134 an urgent order does not wait for the parts of later ones", ["2027-01-14", 0], () => {
  const step = (h: number) => [{ seq: 10, resource: "L", setup_hours: 0, run_hours_per_unit: h }], make = (id: string, product: string, h: number, part: string) => ({ id, location: "P", product, operations: step(h), components: [{ product: part, qty: 1 }] });
  const b = computePlanBundle(base({ settings: { horizon_days: 84, capacity_constrained: true }, resources: [res({ id: "L" })],
    products: [{ id: "FG", type: "FG" }, { id: "M", type: "SFG" }, { id: "W", type: "RM" }], location_products: [lp(), lp({ product: "M" }), lp({ product: "W" })],
    production_sources: [make("MF", "FG", 0.04, "M"), make("MM", "M", 0.1, "W")], purchasing_sources: [{ id: "B", product: "W", location: "P", supplier: "SUP", lead_time_days: 10, price: 1 }],
    demand: [[40, "2027-01-06"], [320, "2027-01-18"], [280, "2027-01-22"], [280, "2027-01-29"], [260, "2027-02-05"]].map(([qty, date], i) => ({ id: `SO-${i + 1}`, kind: "sales_order", location: "P", product: "FG", qty, date, priority: i ? 5 : 1 })) }));
  const got = [...b.reqCoverage].find(([id]) => id.includes("SO-1"))![1];
  return [got.availDate, got.onTimeQty];
});

// ---- the rest of 127: as LAST-127, and 200 motors lie there, but 200 pumps are firm for Wed 6 Jan and take them that day. New motors take 28 days, to 1 Feb, so a new run
// of 200 fans cannot come before the 100 on their way: SO-1 has 50 of those on Tue 12 Jan. Pumps firm for 28 Jan leave the motors for a run now
// (200 x 0.02 h = 4 h: SO-1 on its day, Fri 8 Jan), and have the new ones on 1 Feb, 4 hours before the 5th.
T("FAULT-127 motors a firm run takes are not there for a new run", { "2027-01-06": ["2027-01-12", 0], "2027-01-28": ["2027-01-08", 0] }, () => Object.fromEntries([["2027-01-06", "2027-01-08", "2027-01-11"], ["2027-01-28", "2027-02-04", "2027-02-05"]].map(([start_date, due_date, date]) => {
  const ds = structuredClone(saved("n4-minimum-lot-open-order")), place = (product: string, on_hand: number) => ({ location: "P", product, on_hand });
  Object.assign(ds, { products: [...ds.products, { id: "PUMP", type: "FG" }], location_products: [...ds.location_products.filter((x: any) => x.product !== "MOTOR"), place("MOTOR", 200), place("PUMP", 0)],
    production_sources: [...ds.production_sources, { ...ds.production_sources[0], id: "M2", product: "PUMP" }], demand: [...ds.demand, { id: "SO-P", kind: "sales_order", location: "P", product: "PUMP", qty: 200, date }],
    receipts: [...ds.receipts, { id: "WO-1", kind: "production", location: "P", product: "PUMP", qty: 200, source: "M2", start_date, due_date }] });
  const cover = (id: string) => [...computePlanBundle(ds).reqCoverage].find(([k]) => k === `D:${id}`)![1];
  return [start_date, [cover("SO-1").availDate, cover("SO-P").lateQty]];
})));
