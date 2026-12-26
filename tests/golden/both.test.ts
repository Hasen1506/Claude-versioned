// Where two screens must say the same: the plan, Schedule, Promise dates and the warehouse, worked by hand; then over random companies.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { computePlanBundle, runPlan } from "../../server/engine/core.ts";
import { postActual } from "../../server/engine/execution.ts";
import { runPromise } from "../../server/engine/planning.ts";
import { runSchedule } from "../../server/engine/schedule.ts";
import { balances } from "../../server/engine/journal.ts";
import { runTower } from "../../server/engine/tower.ts";
import { journalLines } from "../../scp/web/src/lib/movements.ts";
import { examples, lateInPlan } from "./cases.ts";
import { base, dem, lp, res, route, T } from "./fixtures.ts";
import { company, dice, inUse, mixed, twoStages } from "./random.ts";

const file = (f: string) => JSON.parse(readFileSync(new URL(f, import.meta.url), "utf8"));
const day = (iso: string, add: number) => new Date(Date.parse(iso) + add * 864e5).toISOString().slice(0, 10);
const deliver = (ds: any, r: object) => { const x = postActual(ds, { action: "deliver", ...r } as never); assert.ok(x.report.ok, x.report.message); return x.dataset!.movements!.filter((m: any) => m.type === "sale").map((m: any) => [m.batch, m.qty]); };

// ---- 61: rail (6 days) is the usual way to the shop, a lorry takes 1. What leaves on Mon 4 Jan by rail is there on the 10th. B1 is good until the
// 7th, B2 until the 20th: B2 goes. If the lorry were the usual way, B1 would be there on the 5th and go first.
T("BOTH-61 a delivery takes a batch that is still good by the usual way", [[["B2", 100]], [["B1", 100]]], () => {
  const ds = file("./cases/two-ways.json"), quick = structuredClone(ds);
  quick.lanes[2].modes = [{ mode: "truck_ltl", transit_days: 1, default: true }, { mode: "rail", transit_days: 6 }];
  return [ds, quick].map((d) => deliver(d, { order: "S", qty: 100, date: "2027-01-04" }));
});
test("BOTH-61-RANDOM what leaves is good on arrival whenever such goods are there, the oldest of them first", () => {
  for (let seed = 1; seed <= 200; seed++) {
    const d = dice(seed), ds = file("./cases/two-ways.json"), ways = Array.from({ length: d.int(1, 3) }, (_, i) => ({ mode: ["rail", "air", "sea"][i], transit_days: d.int(0, 9) }));
    const usual = d.int(0, ways.length - 1), at = "2027-01-04";
    ds.lanes[2].modes = ways.map((w, i) => ({ ...w, ...(i === usual && i ? { default: true } : {}) }));
    ds.batches = Array.from({ length: d.int(1, 4) }, (_, i) => ({ id: `B${i}`, product: "FG", made_on: "2026-12-01", expires_on: day(at, i * 3 + d.int(0, 2)) }));
    ds.movements = ds.batches.map((b: any, i: number) => ({ id: `GM-0000${i + 1}`, date: "2027-01-01", type: "opening", location: "P", product: "FG", qty: 100, batch: b.id }));
    ds.location_products[0].on_hand = 100 * ds.batches.length;
    const there = day(at, ways[usual].transit_days), good = ds.batches.filter((b: any) => b.expires_on >= there);
    if (!good.length) continue;
    assert.deepEqual(deliver(ds, { order: "S", qty: 100, date: at }), [[good[0].id, 100]], `seed ${seed}`);
  }
});

// ---- 62: 150 at 100 a day (0.08 h each, a day of 8 hours) take 12 hours: from Monday morning to Tuesday noon, 29 December. A fixed lead time of one
// workday is shorter than the work, so the work counts: ready on Tuesday, in the plan as on Schedule. 250 take until Wednesday. 100 are one day's
// work and one day's lead time: Tuesday.
const oneLine = (qty: number, machine: object = {}, source: object = {}, o: object = {}) => base({ settings: { planning_start: "2026-12-28", horizon_days: 28, capacity_constrained: true }, products: [{ id: "FG", type: "FG" }],
  resources: [res(machine)], location_products: [lp()], production_sources: [route({ operations: [{ seq: 10, resource: "R1", run_hours_per_unit: 0.08 }], ...source })], demand: [dem(qty, "2026-12-28", { id: "S" })], ...o });
const ready = (ds: any) => [Math.max(...runPlan(ds, true).orders.map((o) => Date.parse(o.projected_available_date!))), Math.max(...runSchedule(ds).orders.map((o) => Date.parse(o.finish_date!)))].map((t) => new Date(t).toISOString().slice(0, 10));
T("BOTH-62 work longer than its fixed lead time ends the same day in the plan and on Schedule", [["2026-12-29", "2026-12-29"], ["2026-12-30", "2026-12-30"], ["2026-12-29", "2026-12-29"]],
  () => [150, 250, 100].map((q) => ready(oneLine(q, {}, { fixed_lead_time_workdays: 1 }))));

// ---- 63: three shifts of 8 hours are 24 hours a day. From 6 in the morning 300 at 0.08 h take exactly one day, to 6 the next morning, which still is Monday's work: 28
// December. Schedule stopped the night shift at midnight: 18 hours a day, 225 units.
const threeShifts = { shifts: [{ start: "06:00", end: "14:00" }, { start: "14:00", end: "22:00" }, { start: "22:00", end: "06:00" }] };
T("BOTH-63 a night shift works until morning on Schedule too", [["2026-12-28", "2026-12-28"], 24], () => { const ds = oneLine(300, threeShifts);
  return [ready(ds), runSchedule(ds).ops.reduce((t, o) => t + o.end - o.run_start, 0)]; });
test("BOTH-63-EXAMPLES every run of every example ends the same day in the plan and on Schedule", () => {
  // What is done on Tuesday is there for the next step on Wednesday morning, and for a customer who is waiting the same day.
  let runs = 0;
  for (const [name, ds] of examples()) {
    const plan = new Map(runPlan(ds, true).orders.map((o) => [o.id, o]));
    for (const o of runSchedule(ds).orders) { const p = plan.get(o.id); if (p?.projected_available_date) (assert.ok([o.available_date, day(o.available_date!, 1)].includes(p.projected_available_date), `${name} ${o.id}: ${o.available_date} and ${p.projected_available_date}`), runs++); }
  }
  assert.ok(runs > 100, `${runs} runs`);
});
test("BOTH-63-EXAMPLES-LATE no example has goods late on Schedule that the plan has in time", async () => {
  const { INDUSTRY_PACKS } = await import("../../server/industryPacks.ts");
  let none = 0;
  for (const p of INDUSTRY_PACKS) { const ds: any = p.build(), home = lateInPlan(ds), late = runSchedule(ds).kpis.late_qty; if (home < 1) none++; assert.ok(late <= home + 1, `${p.name}: ${late} late on Schedule, ${home} in the plan`); }
  assert.ok(none >= 7, `${none} with nothing late`);
});
test("BOTH-63-RANDOM one line with any shifts, days off and changes ends the same day in the plan and on Schedule", () => {
  for (let seed = 1; seed <= 300; seed++) {
    const d = dice(seed), shifts = [[{ start: "06:00", end: "14:00" }], [{ start: "08:00", end: "16:30", break_minutes: 30 }], [{ start: "06:00", end: "14:00" }, { start: "14:00", end: "22:00" }], threeShifts.shifts, [{ start: "20:00", end: "04:00" }]][d.int(0, 4)];
    const ds = oneLine(d.int(10, 900), { shifts, efficiency: d.pick([1, 1, 0.8]), ...(d.chance(0.3) ? { capacity_changes: [{ valid_from: "2026-12-29", valid_to: "2026-12-31", efficiency: 0.5 }] } : {}) },
      d.chance(0.4) ? { fixed_lead_time_workdays: d.int(1, 3) } : {}, { calendars: [{ id: "SIX", workdays: [0, 1, 2, 3, 4, 5] }], locations: [{ id: "P", type: "plant", ...(d.chance(0.4) ? { calendar: "SIX" } : {}) }] });
    const [plan, schedule] = ready(ds);
    assert.equal(schedule, plan, `seed ${seed}`);
  }
});

// ---- how busy a machine is (seen while checking 63). Over one week, Mon 28 Dec to Sun 3 Jan, the line works 5 days of 8 hours: 40. A run of 600 at 0.08 h takes 48
// hours, 40 of them that week: 100% in use. It said 120%, with the 8 hours of the Monday after counted and that Monday's hours not. 250 take 20 of the 40: 50%.
// The plan looks 7 days ahead, and as far as its last run: of 600 the last 8 hours are Monday's, 48 of 48.
const week = (ds: any) => ({ ...ds, settings: { ...ds.settings, horizon_days: 7 } });
T("BOTH-63-BUSY a machine is never busier than the hours it has", [1, 0.5], () => [600, 250].map((q) => runSchedule(week(oneLine(q))).resources[0].utilization));
test("BOTH-63-BUSY-RANDOM the work of the period fits in its hours, whatever the companies make, and is what the chart shows", () => {
  let busy = 0;
  for (let seed = 1; seed <= 150; seed++) {
    const ds = (seed % 2 ? mixed : twoStages)(seed); ds.settings.horizon_days = 28; ds.scheduling = { ...ds.scheduling, overtime: false };
    const r = runSchedule(ds), until = Math.max(28, Math.ceil(Math.max(0, ...r.ops.map((o) => o.end)) / 24)) * 24;
    for (const m of r.resources) {
      if (!m.finite || m.units !== 1 || m.kind === "labor" || m.kind === "tool") continue;
      // the hours of its steps that lie in its shifts, against the hours of those shifts
      const wins = m.windows.filter(([a]) => a < until), has = wins.reduce((t, [a, b]) => t + b - a, 0);
      if (!has || m.windows.length === wins.length) continue;
      const used = r.ops.filter((o) => o.resource === m.id).reduce((t, o) => t + wins.reduce((x, [a, b]) => x + Math.max(0, Math.min(b, o.end) - Math.max(a, o.setup_start)), 0), 0);
      assert.ok(m.utilization <= 1.001, `seed ${seed} ${m.id}: ${m.utilization}`);
      assert.ok(Math.abs(m.utilization - used / has) < 0.01, `seed ${seed} ${m.id}: ${m.utilization} and ${used / has}`);
      if (m.utilization > 0.5) busy++;
    }
  }
  assert.ok(busy > 10, `${busy} busy machines`);
});

// ---- 64: the online shop may have 1,500 kettles until 1 Nov, 1,800 in November. 900 are ordered for 9 Oct and 800 for 20 Oct: 600 of those are in time. The other
// 200 leave on 1 Nov and are there on the 4th, three days on the road.
const kitchen = () => file("../../scp/examples/kitchenware_network.json");
T("BOTH-64 a customer's sales limit counts in the plan as on Promise dates, and both say so", [[600, 600], [200, "2026-11-04", 200, "2026-11-04"], [true, true]], () => {
  const ds = kitchen(), b = computePlanBundle(ds), part = (id: string) => b.reqCoverage.get(id)!, p = runPromise(ds).orders.find((o) => o.order === "SO-88221")!, later = p.lines.filter((l) => !l.on_time);
  return [[part("D:SO-88221").onTimeQty, p.on_time], [part("D:SO-88221~1").lateQty, part("D:SO-88221~1").availDate, later[0].qty, later[0].date],
    [/Sales limit AL-ECOM-KT-OCT/.test(p.reason ?? ""), b.plan.exceptions.some((e) => /sales limit AL-ECOM-KT-OCT holds back 200/.test(e.message))]];
});
// 30 in stock, a limit of 10 a week that refuses the rest, 12 ordered: 10 go, 2 never do, and nothing is bought for them. With 4 of the 10 gone out this week already
// (another order, closed), 6 go. When every line must be complete, 12 can't go at all.
const refused = (o: object = {}, order: object = {}) => base({ settings: { planning_start: "2027-01-04", horizon_days: 28 }, location_products: [lp({ on_hand: 30 })], demand: [dem(12, "2027-01-06", { id: "S", ...order })],
  allocations: [{ id: "AL", product: "FG", start: "2027-01-01", end: "2027-01-11", qty: 10, fallback: "reject" }], ...o });
T("BOTH-64-REFUSED what a limit refuses is late in the plan and not promised", [[10, 10, 2], [6, 6, 6], [0, 0, 12]], () => [refused(),
  refused({ closed_orders: [{ kind: "sales", id: "OLD", location: "P", product: "FG", ordered_qty: 4, delivered_qty: 4, due_date: "2027-01-02", last_delivery: "2027-01-02", closed_on: "2027-01-02" }] }), refused({}, { complete_delivery: true })].map((ds) => {
  const plan = runPlan(ds), p = runPromise(ds).orders[0];
  assert.match(p.reason ?? "", /Sales limit AL/);
  return [plan.kpis.on_time_qty, p.on_time, p.unconfirmed];
}));
test("BOTH-64-RANDOM no more is on time than the limits let go, in the plan as on Promise dates", () => {
  let held = 0;
  for (let seed = 1; seed <= 250; seed++) {
    const ds = (seed % 2 ? company : inUse)(seed), d = dice(seed + 9000), start = ds.settings.planning_start, orders = ds.demand.filter((x: any) => x.kind === "sales_order");
    if (!orders.length) continue;
    const o = d.pick(orders) as any, len = d.pick([7, 14]);
    ds.confirmations = [];
    ds.allocations = Array.from({ length: 6 }, (_, i) => ({ id: `AL${i}`, product: o.product, customers: d.chance(0.5) ? [o.location] : [], start: day(start, i * len - 7), end: day(start, (i + 1) * len - 7), qty: d.int(0, 60),
      fallback: d.chance(0.2) ? "reject" : "next_period", carry_forward: d.chance(0.3) }));
    const b = computePlanBundle(ds), p = runPromise(ds);
    if (!b.plan.ok) continue;
    const mine = new Set(orders.filter((x: any) => x.product === o.product && (ds.allocations.some((a: any) => a.customers.includes(x.location)) || ds.allocations.some((a: any) => !a.customers.length))).map((x: any) => x.id));
    // over the whole of it no more may go than all periods up to then have together
    const room = (until: string) => ds.allocations.filter((a: any) => a.start <= until).reduce((t: number, a: any) => t + a.qty, 0);
    const parts = b.requirements.filter((r) => mine.has(r.id.replace(/^D:/, "").split("~")[0]));
    for (const last of new Set(parts.map((r) => r.date))) {
      const plan = parts.filter((r) => r.date <= last).reduce((t, r) => t + b.reqCoverage.get(r.id)!.onTimeQty, 0), promised = p.orders.filter((x) => mine.has(x.order) && x.requested <= last).reduce((t, x) => t + x.on_time, 0);
      assert.ok(plan <= room(last) + 1e-6, `seed ${seed}: the plan has ${plan} in time, ${room(last)} may go`);
      assert.ok(promised <= room(last) + 1e-6, `seed ${seed}: ${promised} promised, ${room(last)} may go`);
    }
    // nobody is refused or split: every unit ordered inside the plan is still in it once
    for (const x of orders) { const all = b.requirements.filter((r) => r.id.replace(/^D:/, "").split("~")[0] === x.id); if (all.length) assert.ok(Math.abs(all.reduce((t, r) => t + r.qty, 0) - x.qty) < 1e-6, `seed ${seed}: ${x.id}`); }
    if (parts.some((r) => r.id.includes("~"))) held++;
  }
  assert.ok(held > 40, `${held} with something held back`);
});

// ---- 65: 60 in stock good until 20 Jan, 20 come back from rework on the 5th and are good until the 8th. 10 are wanted on the 6th and 70 on the 12th. The 10 take reworked
// goods; the other 10 of those are too old for the 12th. The 70 get the 60: 10 to buy. (The other way round, 70 then 10: 20 and 50 for the 70, 10 of the 60 are left: nothing.)
const shelfOf = (demand: [number, string][], rework: { qty: number; on: string; until: string }[], stock: { qty: number; until: string }[], o: object = {}) => base({ settings: { planning_start: "2027-01-04", horizon_days: 28 }, products: [{ id: "FG", type: "FG", shelf_life_days: 60 }],
  location_products: [lp({ on_hand: stock.reduce((t, x) => t + x.qty, 0) + rework.reduce((t, x) => t + x.qty, 0), blocked_qty: rework.reduce((t, x) => t + x.qty, 0) })], purchasing_sources: [{ id: "PU", supplier: "SUP", location: "P", product: "FG", lead_time_days: 0, price: 10 }],
  batches: [...stock.map((x, i) => ({ id: `A${i}`, product: "FG", expires_on: x.until })), ...rework.map((x, i) => ({ id: `B${i}`, product: "FG", expires_on: x.until }))],
  movements: [...stock.map((x, i) => ({ batch: `A${i}`, qty: x.qty })), ...rework.map((x, i) => ({ batch: `B${i}`, qty: x.qty, stock_type: "blocked" }))].map((m, i) => ({ id: `GM-0000${i + 1}`, date: "2027-01-01", type: "opening", location: "P", product: "FG", ...m })),
  receipts: rework.map((x, i) => ({ id: `RWK-${i + 1}`, kind: "production", location: "P", product: "FG", qty: x.qty, due_date: x.on, batch: `B${i}` })), demand: demand.map(([q, on], i) => dem(q, on, { id: `S${i}` })), ...o });
const bought = (ds: any) => Math.round(runPlan(ds, true).orders.filter((o) => o.kind === "buy").reduce((t, o) => t + o.qty, 0) * 1e6) / 1e6;
T("BOTH-65 what expires first goes first, whether it is in stock or comes back from rework", [10, 0], () => [[[10, "2027-01-06"], [70, "2027-01-12"]], [[70, "2027-01-06"], [10, "2027-01-12"]]]
  .map((d) => bought(shelfOf(d as [number, string][], [{ qty: 20, on: "2027-01-05", until: "2027-01-08" }], [{ qty: 60, until: "2027-01-20" }]))));
/** The most of the demand that goods with a day they come and a last day can serve, whoever gets what: a flow, pushed one path at a time. */
const mostServed = (goods: { qty: number; on: string; until: string }[], wants: [number, string][], days = (_w: number) => 0): number => {
  const left = goods.map((g) => g.qty), got = goods.map(() => wants.map(() => 0));
  let served = 0;
  const push = (w: number, seen: Set<number>): boolean => goods.some((g, k) => {
    if (seen.has(k) || day(g.on, days(w)) > wants[w][1] || g.until < wants[w][1]) return false;
    seen.add(k);
    if (left[k] > 0) return (left[k]--, got[k][w]++, true);
    return wants.some((_, v) => got[k][v] > 0 && v !== w && push(v, seen) && (got[k][v]--, got[k][w]++, true));
  });
  wants.forEach(([q], w) => { for (let n = 0; n < q; n++) if (push(w, new Set())) served++; });
  return served;
};
test("BOTH-65-RANDOM no more is bought than the goods there and coming leave short, however they could be shared out", () => {
  for (let seed = 1; seed <= 300; seed++) {
    const d = dice(seed), at = (from: number, to: number) => day("2027-01-04", d.int(from, to));
    const stock = Array.from({ length: d.int(1, 3) }, () => ({ qty: d.int(1, 15), until: at(0, 24) })), rework = Array.from({ length: d.int(1, 2) }, () => { const n = d.int(1, 12); return { qty: d.int(1, 10), on: day("2027-01-04", n), until: day("2027-01-04", n + d.int(0, 9)) }; });
    const wants = Array.from({ length: d.int(1, 5) }, (): [number, string] => [d.int(1, 15), at(0, 20)]), ds = shelfOf(wants, rework, stock);
    ds.settings.rescheduling_horizon_days = 0; // an order that comes too late for something is not pulled in: it is bought
    const all = [...stock.map((s) => ({ ...s, on: "2027-01-04" })), ...rework];
    assert.equal(bought(ds), wants.reduce((t, [q]) => t + q, 0) - mostServed(all, wants), `seed ${seed}`);
  }
});

// The same with a depot, 2 days from the plant. It wants 4 on Mon 11 Jan and 10 on Fri 15 Jan. The plant has 4 (good until 25 Jan); 10 come back from rework on Wed 13 Jan
// and are good until Sat 16 Jan. The 4 go first; the 10 leave on the 13th and are there on the 15th: nothing to buy. (One load of 14 for the week buys 10 and wastes the 10.)
const byDepot = (ds: any, days: number, to: (o: any, i: number) => boolean) => {
  ds.calendars = [{ id: "ALL", workdays: [0, 1, 2, 3, 4, 5, 6] }]; ds.settings.default_calendar = "ALL"; ds.settings.rescheduling_horizon_days = 0;
  ds.location_products.push({ location: "DC", product: "FG", on_hand: 0 }); ds.lanes = [{ id: "L", origin: "P", destination: "DC", modes: [{ mode: "truck", transit_days: days }] }];
  ds.demand.forEach((o: any, i: number) => { if (to(o, i)) o.location = "DC"; });
  return ds;
};
T("BOTH-65 a load does not leave without the goods that come a little later and don't keep", [0, [[4, "2027-01-11"], [10, "2027-01-15"]]], () => {
  const ds = byDepot(shelfOf([[4, "2027-01-11"], [10, "2027-01-15"]], [{ qty: 10, on: "2027-01-13", until: "2027-01-16" }], [{ qty: 4, until: "2027-01-25" }]), 2, () => true);
  return [bought(ds), runPlan(ds, true).orders.filter((o) => o.kind === "transfer").map((o) => [o.qty, o.due_date])];
});
test("BOTH-65-RANDOM with a depot and more batches no more is bought than the goods leave short, however they could be shared out", () => {
  for (let seed = 1; seed <= 400; seed++) {
    const d = dice(seed), at = (from: number, to: number) => day("2027-01-04", d.int(from, to)), days = d.pick([0, 1, 2]);
    const stock = Array.from({ length: d.int(2, 6) }, () => ({ qty: d.int(1, 15), until: at(0, 24) })), rework = Array.from({ length: d.int(1, 5) }, () => { const n = d.int(1, 12); return { qty: d.int(1, 10), on: day("2027-01-04", n), until: day("2027-01-04", n + d.int(0, 10)) }; });
    const wants = Array.from({ length: d.int(3, 9) }, (): [number, string] => [d.int(1, 15), at(0, 20)]), far = wants.map(([, on]) => on >= day("2027-01-04", days) && d.chance(0.5));
    const ds = byDepot(shelfOf(wants, rework, stock), days, (_, i) => far[i]);
    assert.equal(bought(ds), wants.reduce((t, [q]) => t + q, 0) - mostServed([...stock.map((x) => ({ ...x, on: "2027-01-04" })), ...rework], wants, (w) => (far[w] ? days : 0)), `seed ${seed}`);
  }
});

// ---- 66: goods dated by their maker have no number of days they keep, so no message may name one.
const datedByMaker = () => shelfOf([[10, "2027-01-06"], [10, "2027-01-12"]], [{ qty: 20, on: "2027-01-05", until: "2027-01-08" }], [], { products: [{ id: "FG", type: "FG", batches: true }] });
T("BOTH-66 goods dated by their maker are not said to keep Infinity days", ["10.0 of the firm orders due then would expire unused on 2027-01-08: more comes than is needed by then"],
  () => runPlan(datedByMaker(), true).exceptions.filter((e) => e.code === "LOT_EXPIRES").map((e) => e.message));
test("BOTH-66-RANDOM no message shows a number the app doesn't have", () => {
  for (let seed = 1; seed <= 150; seed++) for (const ds of [company(seed), inUse(seed)]) {
    if (seed % 2) for (const p of ds.products) if (p.shelf_life_days) (delete p.shelf_life_days, p.batches = true); // dated by their maker
    const plan = runPlan(ds);
    for (const m of [...plan.exceptions, ...plan.issues]) assert.doesNotMatch(m.message, /Infinity|NaN|undefined|null/, `seed ${seed}`);
  }
});

// ---- 67: 20 were found bad in an inspection and wait for rework, blocked. 5 of them are scrapped: 15 left to rework. Then a count finds none of them: the order is closed.
// Nobody can use what isn't there, so the 20 wanted on the 12th are bought.
const waiting = () => shelfOf([[20, "2027-01-12"]], [{ qty: 20, on: "2027-01-05", until: "2027-02-20" }], []);
const act = (ds: any, r: object) => { const x = postActual(ds, { date: "2027-01-04", ...r } as never); assert.ok(x.report.ok, x.report.message); return x; };
const orders = (ds: any) => ds.receipts.map((r: any) => [r.id, r.qty]);
T("BOTH-67 a rework order is for the goods that are left", [[["RWK-1", 20]], 0, [["RWK-1", 15]], 5, [], 20, true], () => {
  const ds = waiting(), a = act(ds, { action: "scrap", location: "P", product: "FG", qty: 5, stock_type: "blocked" }), b = act(a.dataset, { action: "count", location: "P", product: "FG", qty: 0, batch: "B0", stock_type: "blocked" });
  return [orders(ds), bought(ds), orders(a.dataset), bought(a.dataset), orders(b.dataset), bought(b.dataset), /RWK-1 is now for 15/.test(a.report.message)];
});
test("BOTH-67-RANDOM the rework orders are never for more than what is blocked, whatever is done with the goods", () => {
  for (let seed = 1; seed <= 200; seed++) {
    const d = dice(seed);
    let ds = shelfOf([[20, "2027-01-12"]], Array.from({ length: d.int(1, 3) }, () => ({ qty: d.int(1, 20), on: "2027-01-08", until: "2027-02-20" })), [{ qty: 30, until: "2027-02-10" }]);
    ds.vendors = [{ supplier: "SUP" }];
    for (let n = 0; n < 6; n++) {
      const batch = d.chance(0.6) ? `B${d.int(0, 2)}` : d.chance(0.5) ? "A0" : undefined, qty = d.int(1, 12), at = { location: "P", product: "FG", qty, batch, date: "2027-01-04" }, open = ds.receipts[0];
      const r = d.pick([{ action: "scrap", ...at }, { action: "scrap", ...at, stock_type: "blocked" }, { action: "count", ...at, stock_type: "blocked" }, { action: "move", ...at, stock_type: "blocked", to_type: "unrestricted" }, { action: "move", ...at, to_type: "blocked" },
        { action: "receive", order: open?.id, qty: Math.min(qty, open?.qty ?? 0), date: at.date }, { action: "reverse", movement: d.pick(ds.movements as { id: string }[]).id, date: at.date }]);
      const x = postActual(ds, r as never);
      if (!x.report.ok) continue;
      ds = x.dataset;
      const place = ds.location_products[0], open2 = ds.receipts.reduce((t: number, y: any) => t + y.qty, 0);
      assert.ok(open2 <= place.blocked_qty + 1e-6, `seed ${seed}, ${JSON.stringify(r)}: ${open2} to rework, ${place.blocked_qty} blocked`);
    }
  }
});

// ---- 68: the same 20 on an order saved before it named its batch. Good until 8 Jan, they are of no use on the 12th: 20 to buy. The batch is known from what was blocked
// for the order, from the inspection, or because it is the only one blocked. With two batches blocked and nothing said, the app asks.
T("BOTH-68 an older rework order gets its batch from the check it came from, or is asked for", [[20, 0], [20, 0], [20, 0], [0, 1]], () => {
  const old = () => { const ds = shelfOf([[20, "2027-01-12"]], [{ qty: 20, on: "2027-01-05", until: "2027-01-08" }], []); delete ds.receipts[0].batch; return ds; };
  const two = (ds: any) => { ds.batches.push({ id: "B1", product: "FG", expires_on: "2027-03-01" }); ds.movements.push({ ...ds.movements[0], id: "GM-00009", batch: "B1", qty: 5 }); ds.location_products[0].on_hand = 25; ds.location_products[0].blocked_qty = 25; return ds; };
  const moved = two(old()), looked = two(old());
  moved.movements.push(...[-20, 20].map((qty, i) => ({ ...moved.movements[0], id: `GM-0001${i}`, type: "status", qty, stock_type: qty > 0 ? "blocked" : "quality", note: "To be reworked (RWK-1), from inspection QM-1" })));
  looked.quality_lots = [{ id: "QM-1", location: "P", product: "FG", batch: "B0", lot_qty: 20, remaining_qty: 0, status: "closed" }]; looked.receipts[0].note = "Rework from inspection QM-1 [DENT]";
  return [moved, looked, old(), two(old())].map((ds) => [bought(ds), runPlan(ds, true).issues.filter((i) => i.code === "REWORK_BATCH").length]);
});

// ---- 83: 20 received by mistake and taken back: the journal says a receipt was taken back, not that a count found 20 too few, and neither line can be taken back again.
const bookAndBack = () => { const ds = base({ receipts: [{ id: "PO", kind: "purchase", source: "PU", location: "P", product: "FG", qty: 20, due_date: "2027-01-04" }], purchasing_sources: [{ id: "PU", supplier: "SUP", location: "P", product: "FG", lead_time_days: 1, price: 10 }] });
  const a = act(ds, { action: "receive", order: "PO", qty: 20 }).dataset as any; return act(a, { action: "reverse", movement: a.movements[0].id }).dataset as any; };
T("BOTH-83 a reversal is called what it takes back, and is final", [[["receipt", false], ["receipt taken back", false]], { receipt: 0 }], () => {
  const ds = bookAndBack();
  return [journalLines(ds.movements).map((l) => [l.what, l.canReverse]), [...balances(ds).values()][0].by_type];
});
test("BOTH-83-RANDOM only a count makes a count difference, and Reverse is there exactly where it isn't done yet", () => {
  for (let seed = 1; seed <= 100; seed++) {
    const d = dice(seed);
    let ds = shelfOf([[20, "2027-01-12"]], [], [{ qty: 60, until: "2027-02-10" }], { receipts: [{ id: "PO", kind: "purchase", source: "PU", location: "P", product: "FG", qty: 50, due_date: "2027-01-04" }] }), counts = 0;
    for (let n = 0; n < 8; n++) {
      const qty = d.int(1, 10), date = "2027-01-04", at = { location: "P", product: "FG", batch: "A0", qty, date }, x = postActual(ds, d.pick([{ action: "receive", order: "PO", qty, date }, { action: "scrap", ...at }, { action: "count", ...at }, { action: "move", ...at, to_type: "blocked" }, { action: "reverse", movement: d.pick(ds.movements as { id: string }[]).id, date }]) as never);
      if (x.report.ok) ds = x.dataset;
    }
    const lines = journalLines(ds.movements);
    counts = lines.filter((l) => l.what === "count difference").length;
    assert.equal(counts, ds.movements.filter((m: any) => m.type === "adjustment" && !/^Reversal/.test(m.note ?? "")).length, `seed ${seed}`);
    for (const l of lines) {
      const said = postActual(ds, { action: "reverse", movement: l.m.id, date: "2027-01-04" } as never).report.message;
      assert.equal(/already been reversed|changed what the stock/.test(said), !l.canReverse, `seed ${seed}, ${l.m.id} ${l.what}: ${said}`);
    }
  }
});

// ---- 83b: perfect order. 10 wanted on 8 January, 2 days away. All 10 leave on the 5th and are there on the 7th: perfect. In two goes, or on the 7th (there on the 9th): not.
const shop = (qty = 10, wanted = "2027-01-08", road = 2) => base({ settings: { planning_start: "2027-01-04" }, locations: [{ id: "P", type: "plant" }, { id: "C", type: "customer" }], products: [{ id: "FG", type: "FG", price: 10 }], location_products: [lp({ on_hand: 500 })], lanes: [{ id: "PC", origin: "P", destination: "C", modes: [{ mode: "road", transit_days: road }] }],
  demand: [dem(qty, wanted, { id: "SO", location: "C" })] });
const kpi = (ds: any, id: string) => { return runTower({ ...ds, settings: { ...ds.settings, planning_start: "2027-01-18" } }).kpis.find((x) => x.id === id)!.value; };
const goes = (ds: any, qty: number, date: string) => act(ds, { action: "deliver", order: "SO", ship_from: "P", qty, date }).dataset as any;
T("BOTH-83b an order that came whole, in time and at once is perfect", [[1, 1, 1], [0, 1, 1], [0, 0, 0]], () => [goes(shop(), 10, "2027-01-05"), goes(goes(shop(), 4, "2027-01-05"), 6, "2027-01-06"), goes(shop(), 10, "2027-01-07")]
  .map((ds) => [kpi(ds, "perfect_order"), kpi(ds, "otif_requested"), kpi(ds, "fill_rate")]));
test("BOTH-83b-RANDOM the delivery measures are what the deliveries say, taken back or not", () => {
  for (let seed = 1; seed <= 150; seed++) {
    const d = dice(seed), qty = d.int(2, 20), road = d.int(0, 4), wanted = day("2027-01-04", d.int(3, 10)), went: { on: string; qty: number }[] = [];
    let ds = shop(qty, wanted, road), left = qty, on = 0;
    while (left > 0) {
      const n = d.chance(0.5) ? left : d.int(1, left), date = day("2027-01-04", on = Math.min(6, on + d.int(0, 2)));
      ds = goes(ds, n, date);
      if (d.chance(0.25)) { ds = act(ds, { action: "reverse", movement: ds.movements.at(-1).id, date }).dataset; continue; }
      went.push({ on: day(date, road), qty: n }); left -= n;
    }
    const inTime = went.filter((w) => w.on <= wanted).reduce((t, w) => t + w.qty, 0), all = inTime === qty;
    assert.deepEqual(["perfect_order", "otif_requested", "fill_rate"].map((id) => Math.round(kpi(ds, id)! * 1e6)), [all && new Set(went.map((w) => w.on)).size === 1 ? 1e6 : 0, all ? 1e6 : 0, Math.round((inTime / qty) * 1e6)], `seed ${seed}`);
  }
});
