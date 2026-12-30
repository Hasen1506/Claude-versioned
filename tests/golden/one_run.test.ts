// A run whose parts trickle in may be cut, so that what can be made is made. Its pieces are one run again where all parts are there anyway by the time
// its machine begins. Worked by hand on the companies of fixtures.ts: P makes FG from 1 RM each on R1, 12 minutes a piece, 8 hours a day: 40 pieces fill
// a day. It buys RM from SUP. The plan starts on Monday 4 January 2027, and nobody works at the weekend.
import assert from "node:assert/strict";
import { test } from "node:test";
import { computePlanBundle, runPlan } from "../../server/engine/core.ts";
import { postActual } from "../../server/engine/execution.ts";
import { firmOrders } from "../../server/engine/orders.ts";
import { runSchedule } from "../../server/engine/schedule.ts";
import { base, buy, dem, lp, res, route } from "./fixtures.ts";
import { saved } from "./cases.ts";
import { company, mixed, workshop } from "./random.ts";

const shop = (comes: [number, string][], wanted: [number, string][], lead: number): any => base({
  resources: [res()], location_products: [lp(), lp({ product: "RM" })], purchasing_sources: [buy({ id: "PR", product: "RM", lead_time_days: lead })],
  production_sources: [route({ components: [{ product: "RM", qty: 1 }], operations: [{ seq: 10, resource: "R1", run_hours_per_unit: 0.2 }] })],
  receipts: comes.map(([qty, due_date], i) => ({ id: `PO-${i + 1}`, kind: "purchase", location: "P", product: "RM", qty, due_date, source: "PR" })),
  demand: wanted.map(([qty, date], i) => dem(qty, date, { id: `SO${i + 1}` })), settings: { capacity_constrained: true },
});
const runs = (ds: any) => { const p = runPlan(ds); assert.ok(p.ok, JSON.stringify(p.issues)); return p.orders.filter((o) => o.kind === "make").map((o) => [o.qty, o.start_date, o.projected_available_date]); };
/** 60 RM are on their way for Monday 11 January and 20 more can be there that same morning. SO1 wants 40 on the 6th, SO2 40 on the 12th. */
const monday = () => shop([[60, "2027-01-11"]], [[40, "2027-01-06"], [40, "2027-01-12"]], 5);

test("ONE-RUN-01 parts that all come on one morning make one run, not two behind each other", () => {
  // All 80 RM are there on Monday morning. Monday's 8 hours make the 40 for SO1, Tuesday's the 40 for SO2: one run for each order. It was cut in 20 and 20.
  assert.deepEqual(runs(monday()), [[40, "2027-01-11", "2027-01-11"], [40, "2027-01-12", "2027-01-12"]]);
});

test("ONE-RUN-02 a run is still cut where the first part of it would have to wait", () => {
  // 40 RM come on the 5th, the other 40 can be there on the 11th at the earliest. SO1 wants 80 on Friday the 8th: 40 can be in time, so they are not
  // made to wait for the rest. They are begun a day in hand, on Wednesday the 6th or Thursday the 7th; the rest is a day's work on the 11th.
  const [first, rest, ...more] = runs(shop([[40, "2027-01-05"]], [[80, "2027-01-08"]], 5));
  assert.deepEqual([first[0], rest, more], [40, [40, "2027-01-11", "2027-01-11"], []]);
  assert.ok(String(first[2]) <= "2027-01-08", String(first[2]));
});

test("ONE-RUN-03 the Schedule, the firm order, its parts and its booking are those of the one run", () => {
  const ds = monday(), { plan, requirements, pegs } = computePlanBundle(ds), [first, second] = plan.orders.filter((o) => o.kind === "make");
  // one line on the Schedule for each run: 8 hours each
  assert.deepEqual(runSchedule(ds).ops.map((o) => [o.order, Math.round((o.end - o.run_start) * 100) / 100]).sort(), [[first.id, 8], [second.id, 8]].sort());
  // each takes 40 RM in one requirement, and hands its 40 to its customer
  for (const o of [first, second]) assert.deepEqual(requirements.filter((r) => r.parent_order === o.id).map((r) => [r.product, r.qty]), [["RM", 40]]);
  assert.deepEqual([first, second].map((o) => pegs.filter((p) => p.supply_id === o.id).map((p) => [p.requirement_id, p.qty])), [[["D:SO1", 40]], [["D:SO2", 40]]]);
  // made firm: one order of 40 with 40 RM to draw, and nothing else changes
  const r = firmOrders(ds, { ids: [first.id] }), firm = r.dataset as any, wo = firm.receipts.at(-1);
  assert.deepEqual([r.report.firmed.length, wo.kind, wo.qty, wo.start_date, wo.due_date], [1, "production", 40, "2027-01-11", "2027-01-11"]);
  assert.deepEqual(wo.reservations.map((v: any) => [v.product, v.qty]), [["RM", 40]]);
  const after = computePlanBundle(firm), late = (b: typeof after) => b.requirements.filter((q) => q.kind === "sales_order").map((q) => [q.id, b.reqCoverage.get(q.id)!.lateQty, b.reqCoverage.get(q.id)!.availDate]);
  assert.deepEqual(after.plan.orders.filter((o) => o.kind === "make").map((o) => [o.qty, o.start_date]), [[40, "2027-01-12"]]);
  assert.deepEqual(late(after), late(computePlanBundle(ds)));
});

test("ONE-RUN-04 booking the output of the one run takes its parts once", () => {
  // 100 RM are here: booking all 40 FG leaves 60 RM and 40 FG, and closes the order.
  const ds = monday(), first = runPlan(ds).orders.find((o) => o.kind === "make")!, firm = firmOrders(ds, { ids: [first.id] }).dataset as any, wo = firm.receipts.at(-1).id;
  firm.location_products.find((l: any) => l.product === "RM").on_hand = 100;
  const done = postActual(firm, { action: "receive", order: wo, qty: 40 }), here = (product: string) => (done.dataset as any).location_products.find((l: any) => l.product === product).on_hand;
  assert.ok(done.report.ok, JSON.stringify(done.report));
  assert.deepEqual([here("RM"), here("FG"), (done.dataset as any).receipts.some((r: any) => r.id === wo && r.qty > 0)], [60, 40, false]);
});

test("ONE-RUN-05 pieces that were made firm before keep their days", () => {
  // Saved when each piece still became an order of its own: the 190 AX of three orders are eight firm runs, WO-0003 to WO-0010. Nothing has happened
  // since, so each run is still done on the day it was made firm for. Planned as a new company, the pieces would be one run and none of the orders found.
  // Only customers are a reason to change that: on those days 223 AX are late. With 60 AX of WO-0002 a day later, 200 are; three runs move for that and the other 12 stay.
  const ds = saved("pieces-made-firm"), { placed, plan, requirements, reqCoverage } = computePlanBundle(ds), made = ds.receipts.filter((r: any) => r.kind === "production");
  const late = requirements.reduce((q, r) => q + (r.parent_order === null && r.kind === "sales_order" ? reqCoverage.get(r.id)?.lateQty ?? 0 : 0), 0), moved = made.filter((r: any) => placed.get(r.id)!.out !== r.due_date).map((r: any) => r.id);
  assert.equal(made.length, 15);
  assert.deepEqual([Math.round(late), moved], [200, ["WO-0002", "WO-0009", "WO-0015"]]);
  assert.equal(plan.orders.length, 0);
});

test("ONE-RUN-06 no two runs for the same day stand one behind the other on a machine with all their parts there before the first begins", () => {
  // Over companies made up from a seed. Two runs for one day are pieces of one where the lot rule makes one order for a day: lot for lot, with no most.
  // They may stay two where somebody takes goods of the first before the second is done on that day, or where goods go off.
  const seeds = [...Array(150).keys()].map((i) => i + 1), all = seeds.flatMap((s): [string, any][] => [[`r${s}`, company(s)], [`m${s}`, mixed(s)], [`w${s}`, workshop(s)]]);
  let looked = 0;
  for (const [seed, ds] of all) {
    ds.settings.capacity_constrained = true;
    const { plan, placed, requirements, pegs } = computePlanBundle(ds), order = new Map(plan.orders.map((o) => [o.id, o])), use = new Map(requirements.map((r) => [r.id, r]));
    const plain = (o: any) => { const l = ds.location_products.find((x: any) => x.location === o.location && x.product === o.product); return (l?.lot_sizing?.policy ?? "L4L") === "L4L" && !l?.lot_sizing?.max_qty && !ds.products.find((p: any) => p.id === o.product)?.shelf_life_days; };
    const list = plan.orders.filter((o) => o.kind === "make" && o.projected_available_date && placed.get(o.id)?.steps.length === 1 && plain(o)).sort((a, b) => placed.get(a.id)!.steps[0].start - placed.get(b.id)!.steps[0].start);
    const by = new Map<string, typeof list>();
    for (const o of list) { const s = placed.get(o.id)!.steps[0], k = [s.resource, s.unit, o.source_id, o.need_date, o.sales_order].join("|"); by.set(k, [...(by.get(k) ?? []), o]); }
    for (const same of by.values()) for (let i = 1; i < same.length; i++) {
      const [a, b] = [same[i - 1], same[i]], [x, y] = [placed.get(a.id)!, placed.get(b.id)!];
      looked++;
      if (Math.abs(y.steps[0].start - x.steps[0].end) > 1e-6 || y.steps[0].ot > 0 || x.out !== y.out || x.start !== y.start) continue;
      const parts = requirements.filter((r) => r.parent_order === b.id).flatMap((r) => pegs.filter((p) => p.requirement_id === r.id));
      const there = parts.every((p) => p.supply_kind === "on_hand" || (order.get(p.supply_id)?.projected_available_date ?? ds.receipts.find((r: any) => r.id === p.supply_id)?.due_date ?? "9999") < x.start!);
      const sooner = pegs.some((p) => p.supply_id === a.id && placed.has(use.get(p.requirement_id)?.parent_order ?? "") && placed.get(use.get(p.requirement_id)!.parent_order!)!.steps[0]?.start < y.steps[0].end);
      assert.ok(!there || sooner, `${seed}: ${a.id} (${a.qty}) and ${b.id} (${b.qty}) of ${a.product} on ${x.start} are one run`);
    }
  }
  assert.ok(looked > 100, `only ${looked} pairs`);
});
