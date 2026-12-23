// Orders made firm, worked by hand. P makes FG from 2 RM each and buys RM from SUP in 7 days (tests/golden/fixtures.ts).
// The plan starts on Monday 4 January 2027. A firm order has used nothing yet, so the plan must keep covering its parts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runPlan } from "../../server/engine/core.ts";
import { postActual } from "../../server/engine/execution.ts";
import { firmOrders } from "../../server/engine/orders.ts";
import { applySchedule } from "../../server/engine/schedule.ts";
import { getExample } from "../../server/examples.ts";
import { base, bom, buy, dem, lp, res } from "./fixtures.ts";

const orders = (ds: any) => { const p = runPlan(ds); assert.ok(p.ok, JSON.stringify(p.issues)); return p.orders.map((o) => `${o.kind} ${o.location} ${o.product} ${o.qty}`).sort(); };
const firm = (ds: any, kind: string, starts?: Record<string, string>) => firmOrders(ds, { ids: runPlan(ds).orders.filter((o) => o.kind === kind).map((o) => o.id), starts });
const holds = (r: any) => (r.reservations ?? []).map((v: any) => [v.location, v.product, v.qty, v.date]);

test("FIRM-01 a firm run still needs its parts: 100 FG take 200 RM, bought before and after", () => {
  assert.deepEqual(orders(bom()), ["buy P RM 200", "make P FG 100"]);
  const ds = firm(bom(), "make").dataset as any;
  assert.deepEqual(holds(ds.receipts[0]), [["P", "RM", 200, "2027-01-18"]]);
  assert.deepEqual(orders(ds), ["buy P RM 200"]);
});

test("FIRM-02 a firm transfer still needs its goods where it leaves from", () => {
  // DC needs 100 on 25 January, a week's drive from P: they leave P on the 18th and P has to buy them.
  const ds = base({ location_products: [lp({ location: "DC" }), lp()], purchasing_sources: [buy()], lanes: [{ id: "L", origin: "P", destination: "DC", modes: [{ mode: "truck", transit_days: 7 }] }], demand: [dem(100, "2027-01-25", { location: "DC" })] });
  assert.deepEqual(orders(ds), ["buy P FG 100", "transfer DC FG 100"]);
  const out = firm(ds, "transfer").dataset as any;
  assert.deepEqual(holds(out.receipts[0]), [["P", "FG", 100, "2027-01-18"]]);
  assert.deepEqual(orders(out), ["buy P FG 100"]);
});

test("FIRM-03 with every proposal made firm, the plan of a whole company has nothing new to make or move", () => {
  let ds = getExample("kitchenware_network") as any;
  const own = (o: any) => ds.locations.find((l: any) => l.id === o.location).type !== "customer";
  const plan = runPlan(ds), ids = plan.orders.filter((o) => own(o) && o.convertible).map((o) => o.id);
  assert.ok(ids.length > 50);
  ds = firmOrders(ds, { ids, plan_sha256: plan.firming_sha256 }).dataset;
  const again = runPlan(ds);
  assert.ok(again.ok);
  assert.deepEqual(again.orders.filter((o) => own(o) && o.convertible).map((o) => `${o.kind} ${o.location} ${o.product} ${o.qty}`), []);
});

test("FIRM-04 an imported open run that names no parts draws them when its goods come in, so the plan covers them", () => {
  // 100 open at 2 RM each: 200. Once 40 are in (80 RM used), 60 are left: 120. A run that says it draws nothing more: 0.
  const run = (o: any) => bom({}, {}, { demand: [], receipts: [{ id: "WO-7", kind: "production", location: "P", product: "FG", qty: 100, due_date: "2027-01-18", source: "MK", ...o }] });
  assert.deepEqual(orders(run({})), ["buy P RM 200"]);
  assert.deepEqual(orders(run({ qty: 60, ordered_qty: 100 })), ["buy P RM 120"]);
  assert.deepEqual(orders(run({ reservations: [] })), []);
});

test("FIRM-05 an imported transfer counts at its origin until it has left", () => {
  // 100 on order from P to DC, 30 of them shipped: P still has to find 70.
  const ds = base({ location_products: [lp({ location: "DC" }), lp()], purchasing_sources: [buy()], lanes: [{ id: "L", origin: "P", destination: "DC", modes: [{ mode: "truck", transit_days: 7 }] }],
    receipts: [{ id: "STO-7", kind: "transfer", location: "DC", product: "FG", qty: 100, due_date: "2027-01-25", source: "L" }] });
  assert.deepEqual(orders(ds), ["buy P FG 100"]);
  assert.deepEqual(orders({ ...ds, movements: [{ id: "MV-1", date: "2027-01-04", type: "transfer_out", location: "P", product: "FG", qty: 30, reference: "STO-7" }] }), ["buy P FG 70"]);
});

test("FIRM-06 a run moved to another day takes its parts and its due date along", () => {
  // Five working days: due Monday 18 January, so planned from Monday 11. Started Thursday 14 instead, it is due Thursday 21.
  const ds = bom({}, { fixed_lead_time_days: 5, lead_time_days: 5 }, { location_products: [lp(), lp({ product: "RM", on_hand: 200 })] }), make = runPlan(ds).orders.find((o) => o.kind === "make")!;
  assert.deepEqual([make.start_date, make.due_date], ["2027-01-11", "2027-01-18"]);
  const r = (firm(ds, "make", { [make.id]: "2027-01-14" }).dataset as any).receipts[0];
  assert.deepEqual([r.start_date, r.due_date, holds(r)], ["2027-01-14", "2027-01-21", [["P", "RM", 200, "2027-01-14"]]]);
  assert.match(firm(ds, "make", { [make.id]: "2027-01-01" }).report.skipped[make.id], /before 2027-01-04/);
});

test("FIRM-07 a run made firm from the machine schedule keeps its planned recipe and its parts", () => {
  // Two recipes: the first listed takes 9 RM and is only the second choice; the plan uses MK, 2 RM each.
  const ds = bom({}, { operations: [{ seq: 10, resource: "R1", run_hours_per_unit: 0.1 }] }, { resources: [res()] });
  ds.production_sources.unshift({ ...ds.production_sources[0], id: "OLD", priority: 2, components: [{ product: "RM", qty: 9 }] });
  ds.production_sources[1].priority = 1;
  const r = applySchedule(ds).dataset!.receipts!.find((x) => x.product === "FG") as any;
  assert.equal(r.source, "MK");
  assert.deepEqual(holds(r).map((v: any) => v.slice(0, 3)), [["P", "RM", 200]]);
  assert.equal(holds(r)[0][3], r.start_date);
  assert.deepEqual(orders(applySchedule(ds).dataset), ["buy P RM 200"]);
});

test("FIRM-08 goods made use up what the order's own recipe says: scrap allowed for, a part per order only once", () => {
  // 2 RM each with a fifth lost: 40 made take 40 × 2 / 0.8 = 100, the other 60 take 150. One TAG per order, with the first.
  const ds = bom({ scrap: 0.2 }, {}, { demand: [], products: [{ id: "FG", type: "FG", price: 100 }, { id: "RM", type: "RM", price: 10 }, { id: "TAG", type: "RM", price: 1 }],
    location_products: [lp(), lp({ product: "RM", on_hand: 1000 }), lp({ product: "TAG", on_hand: 5 })], receipts: [{ id: "WO-7", kind: "production", location: "P", product: "FG", qty: 100, due_date: "2027-01-18", source: "MK" }] });
  ds.production_sources[0].components.push({ product: "TAG", qty: 1, fixed_qty: true });
  ds.production_sources.unshift({ id: "OLD", location: "P", product: "FG", priority: 2, components: [{ product: "RM", qty: 9 }], operations: [] });
  const left = (d: any) => ["RM", "TAG"].map((p) => d.location_products.find((x: any) => x.product === p).on_hand);
  const one = postActual(ds, { action: "receive", order: "WO-7", qty: 40, date: "2027-01-05" }).dataset as any;
  assert.deepEqual(left(one), [900, 4]);
  assert.deepEqual(left(postActual(one, { action: "receive", order: "WO-7", qty: 60, date: "2027-01-06" }).dataset), [750, 4]);
});
