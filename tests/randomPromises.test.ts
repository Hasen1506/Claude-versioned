// What customers are told, over companies made up from a seed (see randomPlans.test.ts): what Promise dates says comes true in the
// plan, a saved promise stays kept, and what is no use to anybody changes nothing. A failure names the seed that shows it.
import assert from "node:assert/strict";
import test from "node:test";
import { addDays, computePlanBundle } from "../server/engine/core.ts";
import { takeLine } from "../server/engine/orders.ts";
import { runPromise } from "../server/engine/planning.ts";
import { commit, runEntry } from "../server/engine/promise/run.ts";
import { before, lateInPlan, lateOnPromise } from "./golden/cases.ts";
import { company, dice, inUse, mixed, twoStages } from "./golden/random.ts";

const kinds = { r: company, m: mixed, x: inUse } as const;
const seeds = (n: number) => [...Array(n).keys()].map((i) => i + 1);
const every = (n: number, of = "rmx") => seeds(n).flatMap((seed) => [...of].map((k): [string, any, number] => [k + seed, kinds[k as keyof typeof kinds](seed), seed]));
const total = (list: any[], f: (x: any) => number) => list.reduce((t, x) => t + f(x), 0);
const isOrder = (d: any) => d.kind === "sales_order";
const start = "2027-01-04";
/** Promises of the plan as it is, saved; the same company with one more order for 40, taken as the page takes it. */
const oneMore = (ds: any, seed: number) => { const d = dice(seed + 77), like = d.pick(ds.demand.filter(isOrder)) as any;
  return { ...like, id: "NEW", order: null, qty: 40, priority: d.pick([1, 5]), date: addDays(start, d.int(0, 24)) }; };
const atRisk = (ds: any) => new Set(runEntry(ds).orders.filter((o) => o.at_risk).map((o) => o.order));

test("PROMISE-LATE as much is late on Promise dates as in the plan, never more", () => {
  const more = every(120, "rm").map(([name, ds]) => [name, lateInPlan(ds), lateOnPromise(ds)] as const).filter(([, plan, promised]) => promised > plan + 1);
  assert.deepEqual(more, []);
});
test("PROMISE-BEFORE all together less is promised late than came late before the planner was rebuilt", () => {
  // Goods go by the day they are wanted, then by priority. That rule costs some companies units that a search over many orders of runs saved;
  // for all of them together it is fewer, and nobody has to guess why an order waits.
  const all = every(120, "rm").map(([name, ds]) => ({ name, was: before.random[name], now: lateOnPromise(ds) })), worse = all.filter(({ was, now }) => now > Math.max(...was) + 1);
  assert.ok(worse.length <= 0.06 * all.length, `${worse.length} of ${all.length}: ${worse.map((w) => `${w.name} ${w.was} now ${w.now}`).join(", ")}`);
  for (const i of [0, 1]) assert.ok(total(all, (x) => x.now) <= total(all, (x) => x.was[i]), `${total(all, (x) => x.now)} late, was ${total(all, (x) => x.was[i])}`);
});
test("PROMISE-WHOLE no part of a piece is promised", () => {
  for (const [name, ds] of [...every(80), ...seeds(80).map((s): [string, any, number] => ["t" + s, twoStages(s), s])]) for (const o of runEntry(ds).orders) for (const l of o.lines) {
    assert.ok(Math.abs(l.qty - Math.round(l.qty)) < 1e-6, `${name} ${o.order}: ${l.qty} on ${l.date}`);
  }
});
test("PROMISE-FORECAST a forecast that is added leaves what was promised to customers where it was", () => {
  let promised = 0; const broken: string[] = [];
  for (const [name, ds, seed] of every(100, "rm")) {
    const saved = commit(ds)[0] as any, was = atRisk(saved), d = dice(seed + 55);
    const like = d.pick(ds.demand) as any, more = { ...like, id: "FC", kind: "forecast", priority: 9, qty: d.int(5, 30) * 10, date: d.pick([start, "2027-01-11"]), period_days: 7 };
    promised += saved.demand.length;
    for (const o of atRisk({ ...saved, demand: [...saved.demand, more] })) if (!was.has(o)) broken.push(`${name} ${o}`);
  }
  // a few units of one promise in 25 still move by some days; before, and on main, it was one in 14 and one in 23
  assert.ok(broken.length <= 0.04 * promised, `${broken.length} of ${promised}: ${broken}`);
});
test("PROMISE-WARN a new order that the older promises can't be kept with says so, and says it of no other", () => {
  let orders = 0, broken = 0;
  for (const [name, ds, seed] of every(100, "rm")) {
    const saved = commit(ds)[0] as any, was = atRisk(saved), line = oneMore(ds, seed);
    const said = runPromise(saved, "check", [{ ...line, id: "" }]).breaks.map((b) => b.order), now = atRisk(takeLine(saved, line).dataset);
    now.delete("NEW");
    for (const o of now) if (!was.has(o)) { broken++; assert.ok(said.includes(o), `${name}: ${o} would not be kept, and nothing is said`); }
    for (const o of said) assert.ok(now.has(o), `${name}: ${o} is said to be broken, and is kept`);
    orders += ds.demand.length;
  }
  assert.ok(broken <= 0.05 * orders, `${broken} of ${orders} saved promises broken by one more order`); // before the planner was changed: 1 in 20
});
test("PROMISE-PAST an order past its date is late all over, and planned as one for today", () => {
  for (const [name, ds, seed] of every(80, "rm")) {
    const pick = dice(seed + 33).pick(ds.demand) as any, on = (date: string) => ({ ...ds, demand: ds.demand.map((d: any) => (d === pick ? { ...d, date } : d)) });
    const past = computePlanBundle(on("2026-12-30")), today = computePlanBundle(on(start)), id = `D:${pick.id}`, c = past.reqCoverage.get(id)!;
    assert.equal(c.lateQty, pick.qty, `${name} ${id} in the plan`);
    assert.equal(c.availDate, today.reqCoverage.get(id)!.availDate, `${name} ${id} comes the same day`);
    assert.equal(past.plan.kpis.on_time_qty, today.plan.kpis.on_time_qty - today.reqCoverage.get(id)!.onTimeQty, `${name}: on time in all`);
    const o = runEntry(on("2026-12-30")).orders.find((x) => x.order === pick.id)!;
    assert.ok(o.on_time === 0 && o.status !== "on_time", `${name} ${id} on Promise dates: ${o.status}`);
  }
});
/** A load on the road to the depot whose batch is too old by the day it comes: all together as if it was not there. */
test("PROMISE-ROAD a load that is too old when it comes changes neither the plan nor a promise", () => {
  for (const [name, plain, seed] of every(100, "rm")) {
    const d = dice(seed + 11), product = d.pick(plain.demand as any[]).product, due = addDays(start, d.int(1, 10)), qty = d.int(2, 15) * 10;
    const ds = { ...plain, products: plain.products.map((p: any) => (p.id === product ? { ...p, shelf_life_days: 200 } : p)) };
    const road = { ...ds, batches: [{ id: "OLD", product, made_on: "2026-06-01", expires_on: addDays(due, -1) }],
      receipts: [...ds.receipts, { id: "STO-1", kind: "transfer", location: "DC", product, qty, due_date: due, source: "P-DC" }],
      movements: [{ id: "GM-1", date: "2026-12-31", type: "transfer_out", location: "P", product, qty, batch: "OLD", reference: "STO-1" }] };
    const what = (x: any) => { const b = computePlanBundle(x); return { orders: b.plan.orders.map((o) => [o.kind, o.location, o.product, o.qty, o.available_date, o.projected_available_date]),
      late: b.requirements.filter((r) => r.kind === "sales_order").map((r) => [r.id, b.reqCoverage.get(r.id)!.lateQty, b.reqCoverage.get(r.id)!.availDate]), promised: runEntry(x).orders.map((o) => [o.order, o.lines.map((l) => [l.date, l.qty])]) }; };
    assert.deepEqual(what(road), what(ds), name);
  }
});
