// A firm order when a part of it comes late. On the shop floor it stays one order: what the parts that are there allow is made on its day, and the rest
// when the others have come. Worked by hand on the companies of fixtures.ts: P makes FG from 1 RM each on R1, 12 minutes a piece, 8 hours a day: 40
// pieces fill a day. The plan starts on Monday 4 January 2027, and nobody works at the weekend.
import assert from "node:assert/strict";
import { test } from "node:test";
import { computePlanBundle, runPlan } from "../../server/engine/core.ts";
import { firmOrders } from "../../server/engine/orders.ts";
import { applySchedule, runSchedule } from "../../server/engine/schedule.ts";
import { addDays } from "../../server/engine/core.ts";
import { base, buy, dem, lp, res, route } from "./fixtures.ts";
import { company, mixed, twoStages, workshop } from "./random.ts";

/** WO-0001 makes 80 FG on Tuesday the 5th and Wednesday the 6th. 40 RM are here; the other 40 were to come on the 5th, and come on Monday the 11th. */
const shop = (o: { wanted?: [number, string][]; order?: any; machine?: any; settings?: any; scheduling?: any; more?: any[] } = {}): any => base({
  resources: [res(o.machine)], location_products: [lp(), lp({ product: "RM", on_hand: 40 })], purchasing_sources: [buy({ id: "PR", product: "RM", lead_time_days: 14 })],
  production_sources: [route({ components: [{ product: "RM", qty: 1 }], operations: [{ seq: 10, resource: "R1", run_hours_per_unit: 0.2 }] })],
  receipts: [
    { id: "PO-1", kind: "purchase", location: "P", product: "RM", qty: 40, due_date: "2027-01-05", confirmed_date: "2027-01-11", source: "PR" },
    { id: "WO-0001", kind: "production", location: "P", product: "FG", qty: 80, start_date: "2027-01-05", due_date: "2027-01-06", source: "MK", reservations: [{ location: "P", product: "RM", date: "2027-01-05", qty: 80 }], ...o.order },
    ...(o.more ?? []),
  ],
  demand: (o.wanted ?? [[40, "2027-01-05"], [40, "2027-01-06"]]).map(([qty, date], i) => dem(qty, date, { id: `SO${i + 1}` })), settings: { capacity_constrained: true, ...o.settings }, ...(o.scheduling ? { scheduling: o.scheduling } : {}),
});
const runsOf = (ds: any, id = "WO-0001") => { const p = computePlanBundle(ds).placed.get(id)!; return p.runs?.map((x) => [x.qty, x.start, x.out]) ?? [[ds.receipts.find((r: any) => r.id === id).qty, p.start, p.out]]; };
const comes = (ds: any) => { const b = computePlanBundle(ds); return b.requirements.filter((r) => r.kind === "sales_order").map((r) => [r.id, b.reqCoverage.get(r.id)!.lateQty, b.reqCoverage.get(r.id)!.availDate]); };

test("FIRM-RUN-01 a firm order makes what its parts allow on its day, and the rest when they have come", () => {
  // Tuesday's 8 hours make 40 of the 40 RM that are here: SO1 has them that day. The 40 RM of Monday the 11th are 8 hours' work that day: SO2 waits
  // for those, as it must. Waiting whole, nothing would be made before the 11th, and SO1 would have its 40 six days late.
  assert.deepEqual(runsOf(shop()), [[40, "2027-01-05", "2027-01-05"], [40, "2027-01-11", "2027-01-11"]]);
  assert.deepEqual(comes(shop()), [["D:SO1", 0, "2027-01-05"], ["D:SO2", 40, "2027-01-11"]]);
});

test("FIRM-RUN-02 it stays one order, and says what waits for what", () => {
  const { plan, requirements } = computePlanBundle(shop());
  assert.equal(plan.orders.filter((o) => o.kind === "make").length, 0);
  assert.deepEqual(requirements.filter((r) => r.parent_order === "WO-0001").map((r) => [r.product, r.qty]), [["RM", 80]]);
  assert.deepEqual(plan.receipts.find((r) => r.id === "WO-0001")!.parts!.map((x) => [x.date, x.qty]), [["2027-01-05", 40], ["2027-01-11", 40]]);
  assert.deepEqual(plan.exceptions.filter((e) => e.code === "FIRM_PARTS_LATE").map((e) => e.message), ["WO-0001: 40.0 of RM it needs come only on 2027-01-11. It is made in 2 runs: 40 by 2027-01-05 and 40 by 2027-01-11, not all by 2027-01-06"]);
});

test("FIRM-RUN-03 nobody waits for it: it is made in one go when all parts are there", () => {
  // All 80 are wanted on Friday the 15th. Begun on Monday the 11th, they are done on Tuesday the 12th: its machine is set up once.
  assert.deepEqual(runsOf(shop({ wanted: [[80, "2027-01-15"]] })), [[80, "2027-01-11", "2027-01-12"]]);
});

test("FIRM-RUN-04 an order whose start is fixed also begins with the parts that are there", () => {
  // Its dates were sent to the shop floor, or are inside the days nobody changes: it still begins on Tuesday the 5th, with what is there.
  for (const o of [{ order: { scheduled: true, start_hour: 6 } }, { scheduling: { frozen_days: 5 } }]) assert.deepEqual(runsOf(shop(o)), [[40, "2027-01-05", "2027-01-05"], [40, "2027-01-11", "2027-01-11"]]);
});

test("FIRM-RUN-05 a batch is never made in part", () => {
  // The step takes 80 at once: nothing of it can be made from 40 RM.
  const ds = shop();
  Object.assign(ds.production_sources[0].operations[0], { batch_qty: 80, run_hours_per_unit: 0, run_hours_per_batch: 16 });
  assert.equal(runsOf(ds).length, 1);
  assert.equal(runsOf(ds)[0][1], "2027-01-11");
});

test("FIRM-RUN-06 the Schedule has a line for each run, as the plan has them", () => {
  const t = runSchedule(shop());
  // 8 hours each: from the first shift hour of Tuesday, and of Monday the 11th
  assert.deepEqual(t.ops.map((o) => [o.order, o.qty, Math.floor(o.run_start / 24), Math.round((o.end - o.run_start) * 100) / 100]), [["WO-0001", 40, 1, 8], ["WO-0001/2", 40, 7, 8]]);
  assert.deepEqual(t.orders.map((o) => [o.id, o.run_of ?? null, o.qty, o.finish_date, o.late_qty]), [["WO-0001", null, 40, "2027-01-05", 0], ["WO-0001/2", "WO-0001", 40, "2027-01-11", 40]]);
  assert.equal(t.kpis.late_qty, 40);
});

test("FIRM-RUN-07 sending those dates splits the order in two, each with its own parts, and changes nothing else", () => {
  const ds = shop(), sent = applySchedule(ds), after = sent.dataset as any, made = after.receipts.filter((r: any) => r.kind === "production");
  assert.deepEqual(made.map((r: any) => [r.id, r.qty, r.ordered_qty, r.start_date, r.due_date, r.reservations.map((v: any) => [v.product, v.qty])]), [
    ["WO-0001", 40, 40, "2027-01-05", "2027-01-05", [["RM", 40]]], ["WO-0002", 40, 40, "2027-01-11", "2027-01-11", [["RM", 40]]]]);
  assert.deepEqual(comes(after), comes(ds));
  assert.deepEqual(runSchedule(after).ops.map((o) => [o.setup_start, o.end]), runSchedule(ds).ops.map((o) => [o.setup_start, o.end]));
  assert.equal((ds.receipts as any[]).length, 2); // the company it was given is as it was
});

test("FIRM-RUN-08 two orders sent for one day keep the turn they were sent with", () => {
  // Both on Tuesday the 5th, 20 each: WO-0002 from hour 6 to 10, WO-0001 from hour 10 to 14. Which is done first never depends on their numbers or dates.
  const one = (id: string, start_hour: number, due_date: string) => ({ id, kind: "production", location: "P", product: "FG", qty: 20, start_date: "2027-01-05", due_date, start_hour, source: "MK", scheduled: true, reservations: [{ location: "P", product: "RM", date: "2027-01-05", qty: 20 }] });
  const ds = shop(), t = runSchedule({ ...ds, receipts: [ds.receipts[0], one("WO-0001", 10, "2027-01-05"), one("WO-0002", 6, "2027-01-06")] } as any);
  assert.deepEqual(t.ops.filter((o) => o.order.startsWith("WO-")).sort((a, b) => a.run_start - b.run_start).map((o) => [o.order, o.run_start % 24]), [["WO-0002", 6], ["WO-0001", 10]]);
});

test("FIRM-RUN-09 an order that was sent stays on its machine", () => {
  // R2 could do it as well and stands still: the shop floor has it on R1.
  const ds = shop({ order: { scheduled: true, start_hour: 6, qty: 40, due_date: "2027-01-05", reservations: [{ location: "P", product: "RM", date: "2027-01-05", qty: 40 }] } });
  ds.resources.push(res({ id: "R2" }));
  ds.production_sources[0].operations[0].alternatives = ["R2"];
  ds.receipts.push({ ...ds.receipts[1], id: "WO-0002", due_date: "2027-01-06", start_hour: 14, reservations: [] });
  assert.deepEqual(runSchedule(ds).ops.map((o) => [o.order, o.resource]), [["WO-0001", "R1"], ["WO-0002", "R1"]]);
});

test("FIRM-RUN-10 an order that was sent works the overtime it needs for its day", () => {
  // 50 pieces are 10 hours, wanted on Tuesday the 5th: 8 hours and 2 of overtime, done at 16:00. After it was sent it is still done then.
  const ds = shop({ wanted: [[50, "2027-01-05"]], machine: { overtime_hours_per_day: 4 }, settings: { capacity_overtime: true }, order: { scheduled: true, start_hour: 6, qty: 50, due_date: "2027-01-05", reservations: [{ location: "P", product: "RM", date: "2027-01-05", qty: 50 }] } });
  ds.location_products[1].on_hand = 50;
  assert.deepEqual([runSchedule(ds).ops.map((o) => [o.order, o.end]), comes(ds)], [[["WO-0001", 24 + 16]], [["D:SO1", 0, "2027-01-05"]]]);
  // Sent with Wednesday as its day, for a customer who wants it on Tuesday: it works on that evening all the same.
  ds.receipts[1].due_date = "2027-01-06";
  assert.deepEqual(comes(ds), [["D:SO1", 0, "2027-01-05"]]);
});

const seeds = (n: number) => [...Array(n).keys()].map((i) => i + 1).flatMap((s): [string, any][] => [[`r${s}`, company(s)], [`m${s}`, mixed(s)], [`w${s}`, workshop(s)], [`t${s}`, twoStages(s)]]);
const lateIn = (ds: any) => { const b = computePlanBundle(ds); return b.requirements.reduce((q, r) => q + (r.parent_order === null && (r.kind === "forecast" || r.kind === "sales_order") ? b.reqCoverage.get(r.id)?.lateQty ?? 0 : 0), 0); };
const allFirm = (ds: any) => { const ids = runPlan(ds).orders.filter((o) => o.convertible).map((o) => o.id); return ids.length ? (firmOrders(ds, { ids }).dataset as any) ?? ds : ds; };

test("RANDOM-FIRM-RUNS making all of a plan firm never makes a customer's goods later", () => {
  let looked = 0;
  for (const [seed, ds] of seeds(40)) {
    ds.settings.capacity_constrained = true;
    const was = lateIn(ds), now = lateIn(allFirm(ds));
    looked += Number(was > 0);
    assert.ok(now <= was + 1e-6, `${seed}: ${was} late as planned, ${now} once it is firm`);
  }
  assert.ok(looked > 20, `only ${looked} companies with somebody late`);
});

test("RANDOM-RUNS-ADD-UP the runs of a firm order are the order: its amount, its parts, none before they are there, and the same on the Schedule", () => {
  let cut = 0;
  for (const [seed, planned] of seeds(40)) {
    planned.settings.capacity_constrained = true;
    const ds = allFirm(planned), po = ds.receipts.filter((r: any) => r.kind === "purchase").sort((a: any, b: any) => a.due_date.localeCompare(b.due_date) || b.qty - a.qty)[0];
    if (!po) continue;
    po.confirmed_date = addDays(po.due_date, 5);
    const { placed, requirements, reqCoverage } = computePlanBundle(ds), t = runSchedule(ds);
    for (const r of ds.receipts) {
      const runs = placed.get(r.id)?.runs;
      if (!runs) continue;
      cut++;
      assert.ok(Math.abs(runs.reduce((q, x) => q + x.qty, 0) - r.qty) < 1e-6, `${seed} ${r.id}: its runs make ${runs.map((x) => x.qty)} of ${r.qty}`);
      assert.deepEqual(t.orders.filter((o) => o.id === r.id || o.run_of === r.id).map((o) => o.qty), runs.map((x) => x.qty), `${seed} ${r.id} on the Schedule`);
      // by the day a run begins, the parts for it and the runs before it have come
      let share = 0;
      for (const x of runs) {
        share += x.qty / r.qty;
        if (x.out === null || r.reservations.length !== 1) continue;
        for (const q of requirements.filter((q) => q.parent_order === r.id)) {
          const there = (reqCoverage.get(q.id)!.comes ?? []).reduce((sum, c) => sum + (c.day === null || c.day <= x.out! ? c.qty : 0), 0);
          assert.ok(there >= q.qty * share - 1e-3, `${seed} ${r.id}: ${there} of the ${q.qty * share} ${q.product} for its runs up to ${x.start}`);
        }
      }
    }
    const sent = applySchedule(ds).dataset as any, all = (d: any) => d.receipts.filter((r: any) => ds.receipts.some((x: any) => x.id === r.id) || !r.planned_as).filter((r: any) => r.kind === "production");
    if (!sent) continue;
    const sum = (list: any[], f: (r: any) => number) => list.reduce((q, r) => q + f(r), 0), draws = (r: any) => sum(r.reservations ?? [], (v) => v.qty);
    assert.ok(Math.abs(sum(all(sent), (r) => r.qty) - sum(all(ds), (r) => r.qty)) < 1e-3 && Math.abs(sum(all(sent), draws) - sum(all(ds), draws)) < 1e-3, `${seed}: sent, the orders are for something else`);
  }
  assert.ok(cut > 10, `only ${cut} orders were made in more than one go`);
});
