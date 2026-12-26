/** Orders say what happened to them. What can't be done is refused, and changes nothing. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { firmOrders, salesOrder } from "../../server/engine/orders.ts";
import { runPlan } from "../../server/engine/core.ts";
import { exportGstr1Csv } from "../../server/engine/commercial.ts";
import { createPurchaseOrders, purchasingAction } from "../../server/engine/buying.ts";
import { outsideAction } from "../../server/engine/outside.ts";
import { recordQmDecision } from "../../server/engine/quality.ts";
import { runPromise } from "../../server/engine/planning.ts";
import { Refused } from "../../server/refused.ts";
import type { Dataset } from "../../server/types.ts";
import { plant } from "./plant.ts";

const refused = (f: () => unknown, says: RegExp) => assert.throws(f, (e) => e instanceof Refused && says.test(e.message));
const one = (ds: Dataset, id: string) => ds.demand!.find((d) => d.id === id);

test("an order taken is numbered, promised from stock, and keeps the promise", () => {
  const ds = plant();
  ds.demand = [];
  // 50 mixers on hand, 30 wanted: all from stock, the day before (one day on the road)
  const r = salesOrder(ds, { action: "accept", order: { location: "SHOP", product: "MIXER", qty: 30, date: "2026-01-16" } });
  assert.equal(r.report.order, "SO-00001");
  assert.deepEqual(r.dataset!.confirmations!.map((c) => [c.order, c.qty, c.date, c.ship_date]), [["SO-00001", 30, "2026-01-16", "2026-01-15"]]);
  assert.deepEqual(ds.demand, []);
  const next = salesOrder(r.dataset as Dataset, { action: "accept", order: { location: "SHOP", product: "MIXER", qty: 1, date: "2026-01-16" } });
  assert.equal(next.report.order, "SO-00002");
});

test("an order that makes no sense is not taken", () => {
  const ds = plant(), take = (order: object) => () => salesOrder(ds, { action: "accept", order: { location: "SHOP", product: "MIXER", qty: 1, date: "2026-01-20", ...order } });
  refused(take({ location: "NOBODY" }), /no customer/);
  refused(take({ location: "ACME" }), /supplier/);
  refused(take({ product: "KETTLE" }), /no product/);
  refused(take({ qty: 0 }), /above zero/);
  refused(take({ qty: -5 }), /above zero/);
  refused(take({ date: "20/01/2026" }), /date/);
  refused(take({ id: "SO-00001" }), /already/);
  refused(() => salesOrder(ds, { action: "teleport", id: "SO-00001" }), /cannot do/);
});

test("changing an order changes it, counting what was delivered", () => {
  const ds = plant();
  assert.equal(one(salesOrder(ds, { action: "change", id: "SO-00001", changes: { qty: 30, date: "2026-01-27" } }).dataset as Dataset, "SO-00001")!.qty, 30);
  // 100 ordered, 20 delivered, 80 open. Making it 90 in all leaves 70 to deliver
  ds.demand![0].ordered_qty = 100;
  ds.movements = [{ id: "M1", type: "sale", product: "MIXER", from_location: "PLANT", qty: 20, date: "2026-01-02", reference: "SO-00001" }] as unknown as Dataset["movements"];
  const changed = one(salesOrder(ds, { action: "change", id: "SO-00001", changes: { qty: 90 } }).dataset as Dataset, "SO-00001")!;
  assert.deepEqual([changed.ordered_qty, changed.qty], [90, 70]);
  refused(() => salesOrder(ds, { action: "change", id: "SO-00001", changes: { qty: 20 } }), /delivered already/);
  refused(() => salesOrder(ds, { action: "change", id: "SO-09999", changes: { qty: 20 } }), /not an open/);
});

test("cancelling an order closes it and frees its stock", () => {
  const ds = plant();
  ds.demand!.push({ id: "SO-00002", kind: "sales_order", location: "OTHER", product: "MIXER", date: "2026-01-20", qty: 50, priority: 6 } as never);
  const onTime = (d: Dataset) => runPromise(d, "bop").orders.find((o) => o.order === "SO-00002")!.lines.filter((l) => l.on_time).reduce((t, l) => t + l.qty, 0);
  assert.equal(onTime(ds), 0);                                  // the first order has the 50 in stock, new ones come too late
  const out = salesOrder(ds, { action: "cancel", id: "SO-00001", reason: "shop closed" }).dataset as Dataset;
  assert.equal(one(out, "SO-00001"), undefined);
  assert.deepEqual(out.closed_orders!.map((c) => [c.id, c.cancelled, c.ordered_qty, c.delivered_qty]), [["SO-00001", true, 80, 0]]);
  assert.equal(onTime(out), 50);
  refused(() => salesOrder(out, { action: "cancel", id: "SO-00001" }), /not an open/);
});

test("a substitute ships only when it is allowed, and the order keeps the rest", () => {
  const ds = plant();
  refused(() => salesOrder(ds, { action: "substitute", id: "SO-00001", product: "BLENDER", qty: 20 }), /not a substitute/);
  ds.substitutions = [{ product: "MIXER", substitute: "BLENDER" }] as unknown as Dataset["substitutions"];
  const out = salesOrder(ds, { action: "substitute", id: "SO-00001", product: "BLENDER", qty: 20 }).dataset as Dataset;
  assert.equal(one(out, "SO-00001")!.qty, 60);
  const sub = out.demand!.find((d) => d.product === "BLENDER")!;
  assert.deepEqual([sub.qty, sub.price, sub.location], [20, 100, "SHOP"]);   // at the price ordered
  refused(() => salesOrder(ds, { action: "substitute", id: "SO-00001", product: "BLENDER", qty: 81 }), /80 open/);
});

test("making planned purchases firm makes purchase orders, and the plan no longer proposes them", () => {
  const ds = plant(), plan = runPlan(ds), buy = plan.orders.filter((o) => o.kind === "buy"), rest = plan.orders.filter((o) => o.kind !== "buy");
  assert.ok(buy.length && rest.length);
  const r = firmOrders(ds, { ids: [...buy, ...rest].map((o) => o.id).concat("GONE"), plan_sha256: plan.firming_sha256 }), out = r.dataset as Dataset;
  assert.ok(r.report.purchase_orders.length);
  for (const po of r.report.purchase_orders) assert.ok(out.purchase_orders!.some((p) => p.id === po), `${po} exists`);
  const delivery = rest.find((o) => o.location === "SHOP")!;
  assert.deepEqual(Object.keys(r.report.skipped).sort(), ["GONE", delivery.id].sort());
  assert.match(r.report.skipped[delivery.id], /delivery to a customer/);
  const again = runPlan(out);
  assert.equal(again.ok, true);
  assert.deepEqual(again.orders.map((o) => [o.location, o.product, o.qty]), [["SHOP", "MIXER", 80]], "only the delivery is left to plan");
});

test("a selection made on an older plan is not made firm", () => {
  const ds = plant(), seen = runPlan(ds).firming_sha256, id = runPlan(ds).orders[0].id;
  ds.demand![0].qty = 200;
  assert.throws(() => firmOrders(ds, { ids: [id], plan_sha256: seen }), (e) => e instanceof Refused && e.status === 409);
});

test("a purchase order is confirmed, received and cancelled only as far as it exists", () => {
  const plan = runPlan(plant()), out = firmOrders(plant(), { ids: plan.orders.filter((o) => o.kind === "buy").map((o) => o.id) }).dataset as Dataset, po = out.purchase_orders![0].id;
  const line = out.receipts!.find((r) => r.po === po)!, act = (ds: Dataset, b: object) => purchasingAction(ds, b as never);
  const nothing = (b: object, ds = out) => { const r = act(ds, b); assert.equal(r.report.ok, false, JSON.stringify(b)); assert.equal(r.dataset, null); };
  nothing({ action: "send", po: "PO-9999" });
  nothing({ action: "confirm", po: "PO-9999", lines: [] });
  nothing({ action: "receive", po: po, lines: [{ id: "nope", qty: 1 }] });
  nothing({ action: "receive", po: po, lines: [{ id: line.id, qty: -1 }] });
  nothing({ action: "return_goods", po: po });
  const sent = act(out, { action: "send", po: po });
  assert.equal(sent.report.ok, true);
  nothing({ action: "send", po: po }, sent.dataset as Dataset);
  const got = act(sent.dataset as Dataset, { action: "receive", po: po, lines: [{ id: line.id, qty: 1 }] });
  assert.equal(got.report.ok, true, got.report.message);
  assert.equal((got.dataset as any).location_products.find((x: any) => x.product === "MOTOR").on_hand, 1);
  nothing({ action: "cancel", po: po }, got.dataset as Dataset);
});

test("no purchase order is made for nothing", () => {
  const ds = plant(), buy = runPlan(ds).orders.find((o) => o.kind === "buy")!.id;
  for (const qty of [0, -3]) {
    const r = createPurchaseOrders(ds, [{ requisition_id: buy, qty }]);
    assert.equal(r.report.created.length, 0);
    assert.match(r.report.skipped[buy], /more than 0/);
  }
});

test("what is not in stock can't be sent out, scrapped or returned", () => {
  const ds = plant();
  ds.location_products!.find((x) => x.product === "MOTOR")!.on_hand = 4;
  assert.throws(() => outsideAction({ ...ds, receipts: [{ id: "MO-9", kind: "production", location: "PLANT", product: "MIXER", qty: 5, due_date: "2026-02-20" }] } as unknown as Dataset, "send_parts", { production_order: "MO-9", supplier: "ACME", parts: [{ product: "MOTOR", qty: 5 }] }), /Only 4 of MOTOR/);
  // ten were received for inspection and six have been used since
  const lot = { id: "QL-1", location: "PLANT", product: "MOTOR", lot_qty: 10, remaining_qty: 10, passed_qty: 0, rework_qty: 0, scrapped_qty: 0, returned_qty: 0, status: "open", origin: "purchase_receipt", created_on: "2026-01-05", characteristics: [], decisions: [] };
  const held = { ...ds, quality_lots: [lot] } as unknown as Dataset;
  const no = recordQmDecision(held, { lot_id: "QL-1", scrap_qty: 5 } as never);
  assert.equal(no.ok, false);
  assert.match(no.message, /Only 4 of MOTOR/);
  const yes = recordQmDecision(held, { lot_id: "QL-1", scrap_qty: 4 } as never);
  assert.equal(yes.dataset.location_products!.find((x) => x.product === "MOTOR")!.on_hand, 0);
});

test("a name that looks like a formula stays a name in the accounts files", () => {
  const ds = plant();
  ds.locations!.find((l) => l.id === "SHOP")!.name = '=HYPERLINK("http://x")';
  ds.invoices = [{ id: "INV-1", customer: "SHOP", date: "2026-01-06", lines: [{ product: "MIXER", qty: 1, price: 100 }] }] as never;
  const { text } = exportGstr1Csv(ds);
  assert.match(text, /,"'=HYPERLINK/);
});
