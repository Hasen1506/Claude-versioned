/** Two people on one company at the same moment: what both did is kept once each, and what can't both be true is refused. */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Dataset } from "../../server/types.ts";
import { createPurchaseOrders, purchasingAction } from "../../server/engine/buying.ts";
import { runPlan } from "../../server/engine/core.ts";
import { postActual } from "../../server/engine/execution.ts";
import { batchBook, runActuals } from "../../server/engine/journal.ts";
import { Person, start, stop, type Json } from "./app.ts";
import { plant } from "./plant.ts";

const DAY = "2026-01-05";
let asha: Person, ravi: Person;
before(async () => { await start(); [asha, ravi] = await Promise.all(["Asha", "Ravi"].map((n) => Person.new(n))); });
after(stop);

type Do = (ds: Dataset) => Dataset;
const post = (action: string, req: Json): Do => (ds) => { const r = postActual(ds, { action, date: DAY, ...req } as never); assert.ok(r.report.ok, r.report.message); return r.dataset!; };
const buy = (action: string, req: Json): Do => (ds) => { const r = purchasingAction(ds, { action, date: DAY, ...req } as never); assert.ok(r.report.ok, r.report.message); return r.dataset!; };
/** Both start from the same save. Asha's change is saved first, then Ravi's is merged with it, the way his browser does it. */
async function together(ds: Dataset, first: Do, second: Do) {
  const id = await asha.company(ds, [[ravi, "planner"]]), was = await ravi.open(id), mine = second(structuredClone(was.dataset));
  const saved = await asha.do("PUT", `/api/companies/${id}`, { dataset: first(structuredClone(was.dataset)), base_revision: was.meta.revision, note: "" });
  assert.equal(saved.status, 200, JSON.stringify(saved.body).slice(0, 300));
  assert.equal((await ravi.do("PUT", `/api/companies/${id}`, { dataset: mine, base_revision: was.meta.revision, note: "" })).status, 409);
  const answer = await ravi.do("POST", `/api/companies/${id}/merge`, { dataset: mine, base_revision: was.meta.revision, clean_only: true });
  return { answer, now: (await asha.open(id)).dataset };
}
const kept = async (ds: Dataset, first: Do, second: Do) => { const r = await together(ds, first, second); assert.equal(r.answer.status, 200, JSON.stringify(r.answer.body).slice(0, 400)); return { now: r.now, report: r.answer.body.report as Json }; };
async function refused(ds: Dataset, first: Do, second: Do, why: RegExp) {
  const { answer, now } = await together(ds, first, second);
  assert.equal(answer.status, 409, JSON.stringify(answer.body).slice(0, 300));
  assert.match(answer.body.cannot ?? JSON.stringify(answer.body), why);
  return now;
}
const stock = (ds: Dataset, product: string) => runActuals(ds).stock.find((r) => r.location === "PLANT" && r.product === product)!;

/** 60 motors in stock, and two lines of 50 on their way from Acme. */
const waiting = (more: object = {}): Dataset => {
  const ds = plant();
  ds.location_products = ds.location_products.map((r) => (r.product === "MOTOR" ? { ...r, on_hand: 60 } : r));
  const line = (n: number) => ({ id: `PO-00001-${n}0`, po: "PO-00001", kind: "purchase", location: "PLANT", product: "MOTOR", qty: 50, ordered_qty: 50, due_date: DAY, source: "BUY-MOTOR", price: 10 });
  return { ...ds, purchase_orders: [{ id: "PO-00001", kind: "standard", supplier: "ACME", location: "PLANT", order_date: DAY, currency: "INR", approved: true, approvals: [] }], receipts: [line(1), line(2)], ...more } as unknown as Dataset;
};
const receive = (line: number, qty: number, more: Json = {}) => post("receive", { order: `PO-00001-${line}0`, qty, ...more });

test("two deliveries received at the same moment are both in stock", async () => {
  // 60 + 25 + 25 = 110, 25 left to come on each line, and the journal says the same
  const { now } = await kept(waiting(), receive(1, 25), receive(2, 25)), at = stock(now, "MOTOR");
  assert.deepEqual([at.master_on_hand, at.movement_stock, at.difference], [110, 110, 0]);
  assert.deepEqual(now.receipts!.map((r) => r.qty), [25, 25]);
  assert.deepEqual(now.movements!.map((m) => [m.reference, m.qty]).sort(), [["PO-00001-10", 25], ["PO-00001-20", 25]]);
  assert.equal(new Set(now.movements!.map((m) => m.id)).size, 2);
});

test("the same line received by both is refused, not counted once or twice", async () => {
  const now = await refused(waiting(), receive(1, 25), receive(1, 25), /Asha posted goods on PO-00001-10 at the same time/);
  assert.deepEqual([stock(now, "MOTOR").master_on_hand, now.receipts![0].qty], [85, 25]);
});

test("goods in and goods out at the same moment add up, and stock can't be taken twice", async () => {
  // 60 + 25 - 40 = 45
  const scrap = (qty: number) => post("scrap", { location: "PLANT", product: "MOTOR", qty });
  assert.equal(stock((await kept(waiting(), receive(1, 25), scrap(40))).now, "MOTOR").master_on_hand, 45);
  // two people each scrap 10: that is 20
  assert.equal(stock((await kept(waiting(), scrap(10), scrap(10))).now, "MOTOR").master_on_hand, 40);
  // 40 and 40 of 60: the second is refused
  assert.equal(stock(await refused(waiting(), scrap(40), scrap(40), /not enough left/), "MOTOR").master_on_hand, 20);
});

test("a line changed by one while the other receives on it is refused", async () => {
  const less = buy("change", { po: "PO-00001", lines: [{ id: "PO-00001-10", qty: 30 }] });
  await refused(waiting(), less, receive(1, 40), /changed or closed PO-00001-10 while you posted/);
  await refused(waiting(), receive(1, 40), less, /posted goods on PO-00001-10 while you changed/);
});

test("two batches that got the same number of the day stay two, each with its own goods", async () => {
  const ds = waiting(); ds.products = ds.products.map((p) => (p.id === "MOTOR" ? { ...p, shelf_life_days: 30 } : p));
  const { now } = await kept(ds, receive(1, 25, { expires_on: "2026-02-01" }), receive(2, 20, { expires_on: "2026-03-01" }));
  assert.deepEqual(batchBook(now).rows.map((r) => [r.expires_on, r.qty]).sort(), [["2026-02-01", 25], ["2026-03-01", 20]]);
});

test("two sales of the same day are both in the sales history", async () => {
  const ds = plant(), so = ds.demand![0];
  ds.demand = [{ ...so, id: "SO-1", qty: 10 }, { ...so, id: "SO-2", qty: 10 }];
  const deliver = (order: string) => post("deliver", { order, ship_from: "PLANT" }), { now } = await kept(ds, deliver("SO-1"), deliver("SO-2"));
  assert.equal(stock(now, "MIXER").master_on_hand, 30);
  assert.deepEqual(now.history!.map((h) => h.qty), [10, 10]);
});

test("a suggestion two people order at the same moment is ordered once", async () => {
  // the plan buys 30 motors; Asha orders them today, Ravi a day later
  const order = (day: string): Do => (ds) => { const pick = runPlan(ds).orders.filter((o) => o.kind === "buy").map((o) => ({ requisition_id: o.id })), r = createPurchaseOrders(ds, pick as never, day); assert.ok(r.dataset); return r.dataset as Dataset; };
  const { now, report } = await kept(plant(), order(DAY), order("2026-01-06"));
  assert.deepEqual(now.receipts!.map((r) => [r.product, r.qty]), [["MOTOR", 30]]);
  assert.deepEqual(now.purchase_orders!.map((p) => p.order_date), [DAY]);
  assert.match(report.summary, /left out of yours: MOTOR, on PO-00001/);
});

test("two different orders that got the same number are both kept, each with its own lines", async () => {
  const one = (product: string, supplier: string, qty: number): Do => (ds) => ({ ...ds, purchase_orders: [{ id: "PO-00001", kind: "standard", supplier, location: "PLANT", order_date: DAY, currency: "INR", approved: true, approvals: [] }],
    receipts: [{ id: "PO-00001-10", po: "PO-00001", kind: "purchase", location: "PLANT", product, qty, ordered_qty: qty, due_date: "2026-01-12", source: supplier, price: 10 }] }) as unknown as Dataset;
  const { now } = await kept(plant(), one("MOTOR", "ACME", 5), one("BLENDER", "RIVAL", 7));
  assert.deepEqual(now.receipts!.map((r) => [r.id, r.po, r.product]).sort(), [["PO-00001-10", "PO-00001", "MOTOR"], ["PO-00002-10", "PO-00002", "BLENDER"]]);
});
