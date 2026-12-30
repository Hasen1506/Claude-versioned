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

/** Several products on machines of 8 hours a day, 12 minutes a piece unless `run` says otherwise: 40 pieces a day. */
const parts = (o: { makes: [string, string[], [string, number][]?][]; here?: Record<string, number>; receipts?: any[]; demand: any[]; machines?: string[]; settings?: any }): any => {
  const made = o.makes.map((m) => m[0]), all = [...new Set([...made, ...o.makes.flatMap((m) => m[1])])];
  return base({ products: all.map((id) => ({ id, type: made.includes(id) ? "FG" : "RM", price: 10 })), location_products: all.map((product) => lp({ product, on_hand: o.here?.[product] ?? 0 })),
    resources: (o.machines ?? ["R1", "R2"]).map((id) => res({ id })), purchasing_sources: all.filter((x) => !made.includes(x)).map((product) => buy({ id: `BUY-${product}`, product, lead_time_days: 24 })),
    production_sources: o.makes.map(([product, uses, ops]) => route({ id: `MK-${product}`, product, components: uses.map((x) => ({ product: x, qty: 1 })), operations: (ops ?? [["R1", 0.2]]).map(([resource, run_hours_per_unit], i) => ({ seq: 10 * (i + 1), resource, run_hours_per_unit })) })),
    receipts: o.receipts ?? [], demand: o.demand, settings: { capacity_constrained: true, ...o.settings } });
};
const comesIn = (product: string, qty: number, due_date: string, more: any = {}) => ({ id: `PO-${product}-${due_date.slice(8)}`, kind: "purchase", location: "P", product, qty, due_date, ...more });
const making = (id: string, product: string, qty: number, start_date: string, due_date: string, uses: string[]) => ({ id, kind: "production", location: "P", product, qty, start_date, due_date, source: `MK-${product}`, reservations: uses.map((x) => ({ location: "P", product: x, date: start_date, qty })) });

test("FIRM-RUN-11 a run that makes a part for another run begins with what is there too, and customers behind it have theirs in time", () => {
  // FG is made on R2 from SF, and SF on R1 from RM. 80 FG are wanted on Tuesday the 12th: two days on R2, so the 80 SF have to be done by Friday the 8th.
  // WO-0001 makes them, two days on R1. 40 RM are here; the other 40 come on Friday the 8th. R1 also makes the 40 X of Monday the 11th, whose own part comes
  // that morning: a day's work. Waiting for all its RM, WO-0001 would have R1 on Friday and Monday, 40 FG would be done on Wednesday the 13th and the 40 X on
  // Tuesday the 12th: 80 late. In two runs, 40 SF on Monday the 4th and 40 on Friday the 8th, FG has R2 on Monday and Tuesday and X R1 on Monday. Nobody waits.
  const ds = parts({ makes: [["FG", ["SF"], [["R2", 0.2]]], ["SF", ["RM"]], ["X", ["RX"]]], here: { RM: 40 }, receipts: [comesIn("RM", 40, "2027-01-08"), comesIn("RX", 40, "2027-01-11"),
    making("WO-0001", "SF", 80, "2027-01-04", "2027-01-05", ["RM"]), making("WO-0002", "X", 40, "2027-01-11", "2027-01-11", ["RX"])], demand: [dem(80, "2027-01-12", { id: "SO1" }), dem(40, "2027-01-11", { id: "SO2", product: "X" })] });
  assert.deepEqual(runsOf(ds), [[40, "2027-01-04", "2027-01-04"], [40, "2027-01-08", "2027-01-08"]]);
  assert.deepEqual(comes(ds).map((x) => x[1]), [0, 0]);
});

test("FIRM-RUN-12 a firm run too long for the time before another one makes in it what it can", () => {
  // Everything is on R1, an hour a piece, 8 a day. WO-0002 makes 24 F on Tuesday the 5th to Thursday the 7th, wanted on Friday the 8th. WO-0001 makes 8 G
  // for Wednesday the 6th, and its part comes only that morning. After G, F would be done on Monday the 11th, 8 of it late. Before G it holds G up until Friday, 8 late.
  // On Tuesday R1 stands still: 8 F are made then, G on Wednesday, and 16 F on Thursday and Friday. Nothing is late.
  const ds = parts({ makes: [["F", ["RF"], [["R1", 1]]], ["G", ["RG"], [["R1", 1]]]], here: { RF: 24 }, receipts: [comesIn("RG", 8, "2027-01-04", { confirmed_date: "2027-01-06" }),
    making("WO-0001", "G", 8, "2027-01-04", "2027-01-04", ["RG"]), making("WO-0002", "F", 24, "2027-01-05", "2027-01-07", ["RF"])], demand: [dem(8, "2027-01-06", { id: "SO1", product: "G" }), dem(24, "2027-01-08", { id: "SO2", product: "F" })] });
  assert.deepEqual(comes(ds).map((x) => x[1]), [0, 0]);
  assert.deepEqual(runsOf(ds, "WO-0002"), [[8, "2027-01-05", "2027-01-05"], [16, "2027-01-07", "2027-01-08"]]);
});

test("FIRM-RUN-13 what a run can begin with goes by the day its part is really made", () => {
  // FG is made on R2 from SF, and SF on R1 from RM. WO-0002 makes 80 FG on Wednesday the 6th and Thursday the 7th from the 80 SF of WO-0001, made on Monday and Tuesday. 40 RM are here;
  // the other 40 come on Monday the 11th instead of the 4th. So 40 SF are made on Monday the 4th and 40 on Monday the 11th. The 40 FG of Thursday the 7th
  // are made from the first 40, on Wednesday; the 40 of Tuesday the 12th on that day. In one go all 80 would wait for the last SF, and the first 40 be late.
  const ds = parts({ makes: [["FG", ["SF"], [["R2", 0.2]]], ["SF", ["RM"]]], here: { RM: 40 }, receipts: [comesIn("RM", 40, "2027-01-04", { confirmed_date: "2027-01-11" }),
    making("WO-0001", "SF", 80, "2027-01-04", "2027-01-05", ["RM"]), making("WO-0002", "FG", 80, "2027-01-06", "2027-01-07", ["SF"])], demand: [dem(40, "2027-01-07", { id: "SO1" }), dem(40, "2027-01-12", { id: "SO2" })] });
  assert.deepEqual(comes(ds).map((x) => x[1]), [0, 0]);
  assert.deepEqual(runsOf(ds, "WO-0002"), [[40, "2027-01-06", "2027-01-06"], [40, "2027-01-12", "2027-01-12"]]);
});

test("FIRM-RUN-15 a plan with nothing firm yet is made as before, and what is made firm of it leaves room for a new order", () => {
  // All on R2, 40 a day, and all of one part: X from RM, FG from SF and SF from RM. 80 RM are here, 40 come on Wednesday the 6th, and more takes until the end of the month. 80 X are
  // wanted on Monday the 18th and 240 FG on Thursday the 21st. The first two weeks are made firm, and then 80 FG more are wanted on Monday the 11th.
  // That makes 400, with parts for 120 before February: 280 are late at the least. For Monday the 11th, 80 SF go on R2 on Monday the 4th and Tuesday and 80 FG on Wednesday
  // and Thursday; the last 40 RM are done in time for the 21st. So it is 280. With 120 SF and 120 FG firm in one line until the 15th, the new order would have only 40 in time.
  const ds = parts({ makes: [["FG", ["SF"], [["R2", 0.2]]], ["SF", ["RM"], [["R2", 0.2]]], ["X", ["RM"], [["R2", 0.2]]]], here: { RM: 80 }, receipts: [comesIn("RM", 40, "2027-01-06")],
    demand: [dem(80, "2027-01-18", { id: "SO1", product: "X" }), dem(240, "2027-01-21", { id: "SO2" })] });
  const firm = firmOrders(ds, { ids: runPlan(ds).orders.filter((o) => o.convertible && o.start_date < "2027-01-15").map((o) => o.id) }).dataset as any;
  const more = { ...firm, demand: [...firm.demand, dem(80, "2027-01-11", { id: "SO3" })] };
  assert.equal(lateIn(more), 280);
  assert.equal(comes(more).find((x) => x[0] === "D:SO3")![1], 0);
});

const hours = (ds: any, as?: Map<string, string>) => runSchedule(ds).ops.map((o) => [as?.get(o.order) ?? o.order, o.seq, o.resource, Math.round(o.setup_start * 100) / 100, o.end].join(" ")).sort();
const names = (sent: any) => new Map<string, string>(sent.report.applied.map((a: any) => [a.receipt, a.order]));

test("SENT-HOURS-01 every step of a run that was sent keeps its hour", () => {
  // R2 makes C on Monday from 6:00 to 10:00 and B from 10:00 to 14:00, both wanted that day. A is on R1 from 6:00 to 10:00, and its second step, 2 hours on R2, has time until
  // Tuesday: 6:00 to 8:00. Sent as they are, A's second step does not go ahead of B because A was begun first: B would be done on Tuesday, 2 of its 4 late.
  const ds = parts({ makes: [["A", [], [["R1", 1], ["R2", 0.5]]], ["B", ["RB"], [["R2", 1]]], ["C", [], [["R2", 1]]]], here: { RB: 4 },
    receipts: [making("WO-0001", "A", 4, "2027-01-04", "2027-01-05", []), making("WO-0002", "B", 4, "2027-01-04", "2027-01-04", ["RB"]), making("WO-0003", "C", 4, "2027-01-04", "2027-01-04", [])],
    demand: [dem(4, "2027-01-05", { id: "SO1", product: "A" }), dem(4, "2027-01-04", { id: "SO2", product: "B", priority: 2 }), dem(4, "2027-01-04", { id: "SO3", product: "C", priority: 1 })] });
  const was = runSchedule(ds), at = (t: typeof was) => t.ops.map((o) => [o.product, o.seq, o.run_start, o.end]).sort((a, b) => String(a).localeCompare(String(b)));
  assert.deepEqual(at(was), [["A", 10, 6, 10], ["A", 20, 30, 32], ["B", 10, 10, 14], ["C", 10, 6, 10]]);
  assert.deepEqual(at(runSchedule(applySchedule(ds).dataset!)), at(was));
});

/** Made-up companies with their whole plan firm and the supplier of the first and largest order 5 days late. */
const late = (n: number) => seeds(n).flatMap(([seed, planned]): [string, any][] => {
  planned.settings.capacity_constrained = true;
  const ds = slip(allFirm(planned));
  return ds ? [[seed, ds]] : [];
});
const slip = (ds: any): any => {
  const po = ds.receipts.filter((r: any) => r.kind === "purchase").sort((a: any, b: any) => a.due_date.localeCompare(b.due_date) || b.qty - a.qty)[0];
  if (po) po.confirmed_date = addDays(po.due_date, 5);
  return po ? ds : null;
};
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

test("SENT-HOURS-02 asking whether a run could come later takes no changeover away from the next one", () => {
  // Every run has an hour to set R1 up, and an hour a piece. WO-0001 makes 4 FG on Monday the 4th that are wanted on Tuesday the 12th: could it come later? On the 12th R1 has the time.
  // It is only asked. WO-0002 makes 4 FG on Thursday the 14th, after the X of Monday the 11th: an hour to set up and 4 to work, 6:00 to 11:00.
  const ds = parts({ makes: [["FG", [], [["R1", 1]]], ["X", [], [["R1", 1]]]], receipts: [making("WO-0001", "FG", 4, "2027-01-04", "2027-01-04", []), making("WO-0003", "X", 4, "2027-01-11", "2027-01-11", []), making("WO-0002", "FG", 4, "2027-01-14", "2027-01-14", [])],
    demand: [dem(4, "2027-01-12", { id: "SO1" }), dem(4, "2027-01-11", { id: "SO2", product: "X" }), dem(4, "2027-01-14", { id: "SO3" })] });
  for (const s of ds.production_sources) s.operations[0].setup_hours = 1;
  assert.deepEqual(runSchedule(ds).ops.map((o) => [o.order, o.setup_hours, o.end - o.setup_start]), [["WO-0001", 1, 5], ["WO-0003", 1, 5], ["WO-0002", 1, 5]]);
});

test("SENT-HOURS-03 the hours give way when a customer has less too late without them", () => {
  // R1 makes 4 A on Monday the 4th from 6:00 to 10:00 and then 8 B, an hour each: 4 of the B are done at 14:00, the other 4 on Tuesday, a day late. Those hours are sent.
  // Then the part of A slips to Wednesday the 6th. Monday from 6:00 on is free: all 8 B are done that day, and A is made on Wednesday, in time for Thursday.
  const ds = parts({ makes: [["A", ["RA"], [["R1", 1]]], ["B", [], [["R1", 1]]]], receipts: [comesIn("RA", 4, "2027-01-04"), making("WO-0001", "A", 4, "2027-01-04", "2027-01-04", ["RA"]), { ...making("WO-0002", "B", 8, "2027-01-04", "2027-01-05", []), start_hour: 10 }],
    demand: [dem(4, "2027-01-07", { id: "SO1", product: "A" }), dem(8, "2027-01-04", { id: "SO2", product: "B" })] });
  ds.receipts[1].scheduled = ds.receipts[2].scheduled = true; // the shop floor has them in that turn
  const sent = applySchedule(ds).dataset as any, at = (x: any) => runSchedule(x).ops.map((o) => [o.product, o.setup_start]);
  assert.deepEqual([comes(sent).map((x) => x[1]), at(sent)], [[0, 4], [["A", 6], ["B", 10]]]);
  sent.receipts[0].confirmed_date = "2027-01-06";
  assert.deepEqual([comes(sent).map((x) => x[1]), at(sent)], [[0, 0], [["B", 6], ["A", 54]]]);
});

test("SENT-HOURS-04 a run still open from before today goes first, and those behind it make room", () => {
  // An hour a piece on R1, 8 a day. The 16 A were sent for Monday the 4th and Tuesday, the 8 B for Thursday the 7th from 6:00 to 14:00. Today is Wednesday the 6th, and the A aren't done.
  // They are wanted on Monday the 11th, the B on Friday the 8th. The A take Wednesday and Thursday, 6:00 on the first day to 14:00 on the second, and the B Friday, 6:00 to 14:00:
  // all in time. With the B on Thursday, R1 would stand still today, for the A don't fit in one day, and they would be done on Monday only.
  const ds = parts({ makes: [["A", [], [["R1", 1]]], ["B", [], [["R1", 1]]]], settings: { planning_start: "2027-01-06" }, receipts: [
    { ...making("WO-0001", "A", 16, "2027-01-04", "2027-01-05", []), scheduled: true, start_hour: 6, step_hours: { 10: [6, 38, 0] } },
    { ...making("WO-0002", "B", 8, "2027-01-07", "2027-01-07", []), scheduled: true, start_hour: 6, step_hours: { 10: [6, 14, 0] } }],
    demand: [dem(16, "2027-01-11", { id: "SO1", product: "A" }), dem(8, "2027-01-08", { id: "SO2", product: "B" })] });
  assert.deepEqual(runSchedule(ds).ops.map((o) => [o.product, o.setup_start, o.end]), [["A", 6, 38], ["B", 54, 62]]);
  assert.deepEqual(comes(ds).map((x) => x[1]), [0, 0]);
});

test("FIRM-RUN-14 pieces that are one run again on another unit of the machine are still found by their new name", () => {
  // A company made up from a seed, three units of each machine, the whole plan firm and a supplier late. Two pieces of a run, joined, found their place on another unit, and
  // a third was then compared with the piece that was gone: the plan stopped with an error.
  const ds: any = twoStages(164);
  ds.settings.capacity_constrained = true;
  for (const r of ds.resources) r.units = 3;
  for (const d of ds.demand) d.qty *= 3;
  const firm = slip(allFirm(ds))!, { placed } = computePlanBundle(firm);
  assert.ok(firm.receipts.filter((r: any) => r.kind === "production").every((r: any) => placed.has(r.id)));
});

test("RANDOM-CHANGEOVERS every run on the Schedule has the changeover from the one before it", () => {
  const bad: string[] = [];
  let looked = 0;
  for (const [seed, ds] of late(40)) {
    const last = new Map<string, any>();
    for (const o of runSchedule(ds).ops.filter((o) => o.resource).sort((a, b) => a.run_start - b.run_start || a.end - b.end)) {
      const k = `${o.resource}#${o.unit}`, before = last.get(k), op = ds.production_sources.flatMap((s: any) => (s.product === o.product ? s.operations : [])).find((x: any) => x.seq === o.seq && (x.resource === o.resource || x.alternatives?.includes(o.resource)));
      last.set(k, o);
      if (!before || before.product === o.product || !(op?.setup_hours > 0) || ds.resources.find((r: any) => r.id === o.resource).finite === false) continue;
      looked++;
      if (o.setup_hours === 0) bad.push(`${seed}: ${o.key} after ${before.key}`);
    }
  }
  assert.ok(looked > 100, `only ${looked} changeovers`);
  assert.deepEqual(bad, []);
});

test("RANDOM-SENT-HOURS the plan has the hours of the Schedule once its dates are sent, and nobody more waits", () => {
  const bad: string[] = [];
  let looked = 0;
  for (const [seed, ds] of late(40)) {
    const sent = applySchedule(ds);
    if (!sent.dataset) continue;
    looked++;
    const [a, b] = [ds, sent.dataset].map((x) => runSchedule(x).kpis.late_qty), then = hours(sent.dataset, names(sent)), moved = hours(ds).filter((x) => !then.includes(x));
    if (b > a + 0.5 || moved.length) bad.push(`${seed}: ${a} to ${b} late, ${moved.length} moved, ${moved[0]}`);
  }
  assert.ok(looked > 100, `only ${looked} companies`);
  assert.deepEqual(bad, []);
});
