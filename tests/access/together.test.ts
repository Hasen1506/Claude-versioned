/** Two people on one company at the same moment: what both did is kept once each, and what can't both be true is refused. */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Dataset } from "../../server/types.ts";
import { createOneOffPo, createPurchaseOrders, purchasingAction } from "../../server/engine/buying.ts";
import { runPlan } from "../../server/engine/core.ts";
import { firmOrders } from "../../server/engine/orders.ts";
import { postActual } from "../../server/engine/execution.ts";
import { applySchedule } from "../../server/engine/schedule.ts";
import { batchBook, runActuals } from "../../server/engine/journal.ts";
import { orderAfterAll, type LeftOrder } from "../../server/company/leftOut.ts";
import { merge } from "../../server/company/merge.ts";
import { dice } from "../golden/random.ts";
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
  assert.match(report.summary, /left out of yours: MOTOR, 30 due 2026-01-12 on PO-00001; yours was 30 due 2026-01-13/);
});

/** The plant, selling blenders too, which it buys: the plan asks for 30 motors and 40 blenders. */
const twoSuggestions = (): Dataset => {
  const ds = plant();
  ds.purchasing_sources!.push({ ...ds.purchasing_sources![0], id: "BUY-BLENDER", supplier: "RIVAL", product: "BLENDER" });
  ds.demand!.push({ ...ds.demand![0], id: "SO-00002", product: "BLENDER", qty: 60, date: "2026-01-22" });
  return ds;
};
const suggestions = (ds: Dataset) => runPlan(ds).orders.filter((o) => o.kind === "buy");
const orderOf = (product: string, qty?: number): Do => (ds) => {
  const r = createPurchaseOrders(ds, suggestions(ds).filter((o) => o.product === product).map((o) => ({ id: o.id, qty })), DAY); assert.ok(r.dataset, JSON.stringify(r.report)); return r.dataset as Dataset; };
/** What was left out: the product, how much the first order holds, and how much this one asked for. */
const sides = (l: LeftOrder) => [l.product, l.theirs.map((t) => t.qty), l.qty];
const onOrder = (ds: Dataset) => ds.receipts!.map((r) => [r.product, r.qty]).sort();

test("27: a suggestion whose number went to something else is not taken for ordered", async () => {
  // belts are wanted, bearings are not. Asha takes an order for 40 bearings and buys them, under the number the belts had
  const ds = plant(), like = (list: "products" | "location_products" | "purchasing_sources", id: string, more: object) => { (ds[list] as object[]).push({ ...ds[list]![0], ...more, ...(list === "products" ? { id } : { product: id }) }); };
  for (const id of ["BELT", "BEARING"]) { like("products", id, { name: id }); like("location_products", id, { on_hand: 0 }); like("purchasing_sources", id, { id: `BUY-${id}` }); }
  const wants = (id: string, product: string) => ({ ...ds.demand![0], id, product, qty: 40, date: "2026-01-22" });
  ds.demand = [wants("SO-00001", "BELT")];
  const number = suggestions(ds)[0].id, first: Do = (d) => orderOf("BEARING")({ ...d, demand: [...d.demand!, wants("SO-00002", "BEARING")] });
  assert.equal(first(structuredClone(ds)).receipts![0].planned_as, number, "the example must give the bearings the belts' number");
  const { now, report } = await kept(ds, first, orderOf("BELT"));
  assert.deepEqual(onOrder(now), [["BEARING", 40], ["BELT", 40]]);
  assert.deepEqual([report.left_out, report.also], [[], []]);
});

test("27: the same suggestion under another number is still ordered once, and a different quantity is said", async () => {
  // Asha takes an order for motors, which shifts the numbers, and orders the 40 blenders; Ravi orders 50 of the same ones
  const ds = twoSuggestions(), first: Do = (d) => orderOf("BLENDER")({ ...d, demand: [...d.demand!, { ...d.demand![0], id: "SO-00003", product: "MOTOR", qty: 5, date: "2026-01-28" }] });
  assert.notEqual(first(structuredClone(ds)).receipts![0].planned_as, suggestions(ds).find((o) => o.product === "BLENDER")!.id, "the example must shift the numbers");
  const { now, report } = await kept(ds, first, orderOf("BLENDER", 50));
  assert.deepEqual(onOrder(now), [["BLENDER", 40]]);
  assert.deepEqual(report.left_out.map(sides), [["BLENDER", [40], 50]]);
});

test("27: production made from suggestions is told apart the same way", async () => {
  const ds = twoSuggestions();
  ds.production_sources!.push({ ...ds.production_sources![0], id: "MAKE-BLENDER", product: "BLENDER", components: [] });
  ds.purchasing_sources = ds.purchasing_sources!.filter((s) => s.product !== "BLENDER");
  const make = (product: string, as?: string): Do => (d) => { const o = runPlan(d).orders.find((x) => x.kind === "make" && x.product === product)!, r = firmOrders(d, { ids: [o.id] }).dataset as Dataset; if (as) r.receipts![0].planned_as = as; return r; };
  const number = runPlan(ds).orders.find((o) => o.kind === "make" && o.product === "BLENDER")!.id;
  assert.deepEqual(onOrder((await kept(ds, make("MIXER", number), make("BLENDER"))).now), [["BLENDER", 40], ["MIXER", 30]]);
  assert.deepEqual(onOrder((await kept(ds, make("BLENDER", "PR-9999"), make("BLENDER"))).now), [["BLENDER", 40]]);
});

test("27: an order already filled counts as ordered, one that went out stays, and goods both ordered apart are said", async () => {
  const ds = twoSuggestions(), sent: Do = (d) => { const r = orderOf("BLENDER")(d); return buy("send", { po: r.purchase_orders![0].id })(r); };
  const filled: Do = (d) => { const r = orderOf("BLENDER")(d); return post("receive", { order: r.receipts![0].id, qty: 40 })(r); };
  const one = await kept(ds, filled, orderOf("BLENDER"));
  assert.deepEqual([onOrder(one.now), stock(one.now, "BLENDER").master_on_hand], [[], 60]);
  const two = await kept(ds, orderOf("BLENDER"), sent);
  assert.deepEqual(onOrder(two.now), [["BLENDER", 40], ["BLENDER", 40]]);
  assert.match(two.report.also[0], /BLENDER: 40 due .* on PO-00001, and yours of 40/);
  // 40 ordered apart from the plan are the same 40: the first stand
  const apart: Do = (d) => createOneOffPo(d, "BUY-BLENDER", 40, null, DAY).dataset as Dataset, three = await kept(ds, apart, orderOf("BLENDER"));
  assert.deepEqual([onOrder(three.now), three.report.left_out.map(sides), three.report.also], [[["BLENDER", 40]], [["BLENDER", [40], 40]], []]);
});

const count = (qty: number, more: Json = {}) => post("count", { counts: [{ location: "PLANT", product: "MOTOR", qty }], ...more });
test("28: two counts of one shelf are never taken off twice", async () => {
  // 60 in the books. Both count 50: 50 are there, not 40. Asha's 50 and Ravi's 55: not 45
  for (const mine of [50, 55, 60]) for (const more of [{}, { sheet: false }]) {
    if (mine === 60 && "sheet" in more) continue;   // agrees with the books and leaves no paper: there is nothing to save
    const now = await refused(waiting(), count(50, more), count(mine, more), /Asha counted MOTOR at PLANT at the same time/);
    assert.deepEqual([stock(now, "MOTOR").master_on_hand, stock(now, "MOTOR").difference], [50, 0]);
  }
});

test("28: a count sheet posted by both is posted once, and one changed meanwhile isn't posted over", async () => {
  const sheet = post("count_doc", { nodes: [{ location: "PLANT", product: "MOTOR" }] })(waiting()), id = sheet.inventory_docs![0].id;
  const enter = (qty: number) => post("count_enter", { doc: id, counts: [{ location: "PLANT", product: "MOTOR", qty }] }), done = post("count_post", { doc: id }), ready = enter(50)(sheet);
  assert.equal(stock(await refused(ready, done, done, /Asha counted MOTOR/), "MOTOR").master_on_hand, 50);
  assert.equal(stock(await refused(ready, enter(58), done, /Asha changed the count PI-00001 while you posted it/), "MOTOR").master_on_hand, 60);
  assert.equal(stock(await refused(ready, done, enter(58), /Asha posted the count PI-00001 while you changed it/), "MOTOR").master_on_hand, 50);
  // a sheet opened now holds postings: 25 received meanwhile would be counted as found
  await refused(waiting(), post("count_doc", { nodes: [{ location: "PLANT", product: "MOTOR" }] }), receive(1, 25), /Asha started to count MOTOR at PLANT/);
  await refused(waiting(), receive(1, 25), post("count_doc", { nodes: [{ location: "PLANT", product: "MOTOR" }] }), /Asha posted MOTOR at PLANT while you started to count it/);
});

test("28: counts of two shelves are both kept", async () => {
  // motors 60 counted 50, blenders 20 counted 18
  const { now } = await kept(waiting(), count(50), post("count", { counts: [{ location: "PLANT", product: "BLENDER", qty: 18 }] }));
  assert.deepEqual([stock(now, "MOTOR").master_on_hand, stock(now, "BLENDER").master_on_hand], [50, 18]);
  assert.equal(new Set(now.inventory_docs!.map((d) => d.id)).size, 2);
});

test("86: a count is never added on top of goods a colleague moved meanwhile, nor the other way round", async () => {
  // 60 in the books. Asha takes 10 away, and Ravi, who still sees 60, counts the 50 that are left: 50 are there, not 40.
  // Asha receives 20, and Ravi counts 80: 80 are there, not 100
  const left = (ds: Dataset) => [stock(ds, "MOTOR").master_on_hand, stock(ds, "MOTOR").difference];
  assert.deepEqual(left(await refused(waiting(), post("scrap", { location: "PLANT", product: "MOTOR", qty: 10, note: "broken" }), count(50), /Asha posted MOTOR at PLANT/)), [50, 0]);
  assert.deepEqual(left(await refused(waiting(), receive(1, 20), count(80), /Asha posted MOTOR at PLANT while you counted it/)), [80, 0]);
  assert.deepEqual(left(await refused(waiting(), count(80), receive(1, 20), /Asha counted MOTOR at PLANT while you posted it/)), [80, 0]);
  // counted on a sheet that was open before
  const sheet = post("count_doc", { nodes: [{ location: "PLANT", product: "MOTOR" }], block: false })(waiting()), id = sheet.inventory_docs![0].id;
  const sheetPosted: Do = (d) => post("count_post", { doc: id })(post("count_enter", { doc: id, counts: [{ location: "PLANT", product: "MOTOR", qty: 80 }] })(d));
  assert.deepEqual(left(await refused(sheet, receive(1, 20), sheetPosted, /Asha posted MOTOR at PLANT while you counted it/)), [80, 0]);
});

test("86: whatever two people post or count at the same moment, a count is what was counted", async () => {
  // motors 60, blenders 20. A count on goods the other moved is refused and the first save stands; everything else adds up
  let seed = 11;
  const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
  const open: Record<string, number> = { MOTOR: 60, BLENDER: 20 };
  const act = () => {
    const product = rnd(2) ? "MOTOR" : "BLENDER", what = rnd(3), qty = 1 + rnd(9), at = { location: "PLANT", product };
    const to = what === 0 ? open[product] + (rnd(2) ? qty : -qty) : what === 1 ? open[product] - qty : open[product] + qty;
    return { product, count: what === 0, to, go: what === 0 ? post("count", { counts: [{ ...at, qty: to }] }) : post(what === 1 ? "scrap" : "goods_in", { ...at, qty, note: "test" }) };
  };
  let no = 0;
  for (let n = 0; n < 40; n++) {
    const [a, b] = [act(), act()], { answer, now } = await together(waiting(), a.go, b.go), clash = a.product === b.product && (a.count || b.count);
    assert.equal(answer.status, clash ? 409 : 200, `pair ${n}: ${JSON.stringify(answer.body).slice(0, 200)}`);
    if (clash) no++;
    const want = { ...open, [a.product]: a.to };
    if (!clash) want[b.product] += b.to - open[b.product];
    assert.deepEqual([stock(now, "MOTOR").master_on_hand, stock(now, "BLENDER").master_on_hand], [want.MOTOR, want.BLENDER], `pair ${n}`);
  }
  assert.ok(no > 5);
});

test("two different orders that got the same number are both kept, each with its own lines", async () => {
  const one = (product: string, supplier: string, qty: number): Do => (ds) => ({ ...ds, purchase_orders: [{ id: "PO-00001", kind: "standard", supplier, location: "PLANT", order_date: DAY, currency: "INR", approved: true, approvals: [] }],
    receipts: [{ id: "PO-00001-10", po: "PO-00001", kind: "purchase", location: "PLANT", product, qty, ordered_qty: qty, due_date: "2026-01-12", source: supplier, price: 10 }] }) as unknown as Dataset;
  const { now } = await kept(plant(), one("MOTOR", "ACME", 5), one("BLENDER", "RIVAL", 7));
  assert.deepEqual(now.receipts!.map((r) => [r.id, r.po, r.product]).sort(), [["PO-00001-10", "PO-00001", "MOTOR"], ["PO-00002-10", "PO-00002", "BLENDER"]]);
});

test("27: a schedule makes a new suggestion firm, not the order that once had its number", () => {
  const ds = twoSuggestions();
  ds.resources = [{ id: "LINE", location: "PLANT", name: "Line" }] as never;
  ds.production_sources![0].operations = [{ seq: 10, resource: "LINE", run_hours: 0.1 }] as never;
  const make = runPlan(ds).orders.find((o) => o.kind === "make")!;
  // an order for blenders, made firm last week from a suggestion that had the number the mixers have today
  ds.receipts = [{ id: "WO-00001", kind: "production", location: "PLANT", product: "BLENDER", qty: 1, ordered_qty: 1, due_date: "2026-01-09", source: null, reservations: [], planned_as: make.id }] as never;
  assert.equal(runPlan(ds).orders.find((o) => o.kind === "make")!.id, make.id);
  const r = applySchedule(ds).dataset!.receipts!;
  assert.deepEqual(r.map((x) => [x.product, x.qty]), [["BLENDER", 1], ["MIXER", 30]]);
});

const ordersOf = (ds: Dataset) => (ds.purchase_orders ?? []).map((p) => [p.id, ...ds.receipts!.filter((r) => r.po === p.id).map((r) => `${r.qty} ${r.product}`)]);
test("103: the same goods ordered for two days of one week are ordered once, and goods wanted on both days twice", async () => {
  // 60 blenders wanted on Thursday the 22nd, 20 there: the plan asks for 40. Asha's customer wants 70, and on Tuesday the 20th:
  // she orders 50 for then, and Ravi 40 for Thursday. 50 are wanted in all.
  const sooner: Do = (d) => orderOf("BLENDER")({ ...d, demand: d.demand!.map((x) => (x.id === "SO-00002" ? { ...x, qty: 70, date: "2026-01-20" } : x)) });
  const one = await kept(twoSuggestions(), sooner, orderOf("BLENDER"));
  assert.deepEqual(onOrder(one.now), [["BLENDER", 50]]);
  assert.deepEqual(one.report.left_out.map(sides), [["BLENDER", [50], 40]]);
  // The other way round Asha's 40 stand, and the plan asks for the 10 that are missing.
  const two = await kept(twoSuggestions(), orderOf("BLENDER"), sooner);
  assert.deepEqual(onOrder(two.now), [["BLENDER", 40]]);
  assert.deepEqual(suggestions(two.now).filter((o) => o.product === "BLENDER").map((o) => o.qty), [10]);
  // Asha's other customer wants 70 on the 20th. The plan makes one order of the week: 70 + 60 - 20 = 110, and that is all there is to buy.
  const more: Do = (d) => orderOf("BLENDER")({ ...d, demand: [...d.demand!, { ...d.demand![0], id: "SO-00003", product: "BLENDER", qty: 70, date: "2026-01-20" }] });
  assert.deepEqual(onOrder((await kept(twoSuggestions(), more, orderOf("BLENDER"))).now), [["BLENDER", 110]]);
});

test("103: over random orders of two people, no more is bought than is wanted, and nothing that is wanted is lost", () => {
  let both = 0, left = 0;
  for (let seed = 1; seed <= 200; seed++) {
    const d = dice(seed), day = (n: number) => new Date(Date.parse("2026-01-12") + n * 864e5).toISOString().slice(0, 10), ds = twoSuggestions();
    ds.demand = Array.from({ length: d.int(1, 4) }, (_, k) => ({ ...ds.demand![0], id: `SO-1000${k}`, product: "BLENDER", qty: d.int(5, 60), date: day(d.int(3, 24)) }));
    // each first writes down what a customer told them, of an order of their own, and then orders some of what the plan asks for
    const does = (own: number): Do => (x) => {
      const demand = x.demand!.map((r, k) => (k % 2 === own && d.chance(0.5) ? { ...r, qty: Math.max(1, r.qty + d.int(-20, 20)), date: day(d.int(3, 24)) } : r)), now = { ...x, demand } as Dataset;
      const pick = suggestions(now).filter(() => d.chance(0.8));
      return pick.length ? createPurchaseOrders(now, pick.map((o) => ({ id: o.id })), DAY).dataset as Dataset : now;
    };
    const [a, b] = [does(0)(structuredClone(ds)), does(1)(structuredClone(ds))], r = merge(ds as never, b as never, a as never, {}, false, "Asha", true), m = r.merged as unknown as Dataset;
    const sum = (list: { qty: number }[]) => list.reduce((t, x) => t + x.qty, 0), wanted = Math.max(0, sum(m.demand as never) - 20), bought = sum((m.receipts ?? []) as never), asks = sum(suggestions(m));
    assert.ok(bought + asks >= wanted - 1e-6, `pair ${seed}: ${bought} bought and ${asks} asked for, of ${wanted}`);
    // the first order stands whole. What is bought beside it is another suggestion of the plan both saw, so all of it is no more than that plan asked for
    const [one, two] = [a, b].map((x) => sum((x.receipts ?? []) as never)), most = Math.max(one || two, sum(suggestions(ds)));
    assert.ok(bought >= one - 1e-6 && bought <= most + 1e-6, `pair ${seed}: ${bought} bought, ${one} by the first, and ${most} is the most`);
    // the button orders what was left out as well: all of both, each line under a number of its own
    const more = orderAfterAll(m, r.report.left_out);
    assert.ok(Math.abs(sum(more.receipts as never ?? []) - one - two) < 1e-6 && new Set((more.receipts ?? []).map((x) => x.id)).size === (more.receipts ?? []).length, `pair ${seed}`);
    assert.ok((more.receipts ?? []).every((x) => more.purchase_orders!.some((p) => p.id === x.po)), `pair ${seed}`);
    if (one && two) both++;
    if (r.report.left_out.length) left++;
  }
  assert.ok(both > 100 && left > 60, `${both} pairs, ${left} left out`);
});

test("103: one person's quantity split over two orders is ordered once too, and the button orders it after all", async () => {
  // The plan asks for 40 blenders. Asha takes them in 25 and 15, Ravi in one order of 40, and the other way round: 40 in all.
  const split: Do = (d) => orderOf("BLENDER")(orderOf("BLENDER", 25)(d)), ds = twoSuggestions();
  const one = await kept(ds, split, orderOf("BLENDER")), two = await kept(ds, orderOf("BLENDER"), split);
  assert.deepEqual([onOrder(one.now), one.report.left_out.map(sides)], [[["BLENDER", 15], ["BLENDER", 25]], [["BLENDER", [25, 15], 40]]]);
  assert.deepEqual([onOrder(two.now), two.report.left_out.map(sides)], [[["BLENDER", 40]], [["BLENDER", [40], 25], ["BLENDER", [40], 15]]]);
  // "Order mine too": Ravi's two orders beside Asha's, 80 in all, saved like any other change
  const id = await asha.company(two.now, []), was = await asha.open(id);
  const put = await asha.do("PUT", `/api/companies/${id}`, { dataset: orderAfterAll(was.dataset, two.report.left_out), base_revision: was.meta.revision, note: "" });
  assert.equal(put.status, 200, JSON.stringify(put.body).slice(0, 300));
  assert.deepEqual(ordersOf((await asha.open(id)).dataset), [["PO-00001", "40 BLENDER"], ["PO-00002", "25 BLENDER"], ["PO-00003", "15 BLENDER"]]);
  // two one-off orders of 5 for two sales orders are two orders
  const forOrder = (so: string): Do => (d) => { const r = createOneOffPo(d, "BUY-MOTOR", 5, null, DAY).dataset as Dataset; r.receipts![0].sales_order = so; return r; };
  assert.deepEqual(onOrder((await kept(ds, forOrder("SO-00001"), forOrder("SO-00002"))).now), [["MOTOR", 5], ["MOTOR", 5]]);
});

test("106: two orders to one supplier made at once stay two orders, each with its own release", async () => {
  // 30 motors at 10 are 300 and 25 blenders at 10 are 250: each under the limit of 400, together over it
  const base = (): Dataset => { const ds = twoSuggestions(); ds.purchasing_sources = ds.purchasing_sources!.map((s) => ({ ...s, supplier: "ACME" })); return { ...ds, purchasing: { ...ds.purchasing, approval_limit: 400 } } as Dataset; };
  const oneOff = (source: string, qty: number): Do => (d) => { const r = createOneOffPo(d, source, qty, null, DAY); assert.ok(r.dataset, JSON.stringify(r.report)); return r.dataset as Dataset; };
  const { now } = await kept(base(), oneOff("BUY-MOTOR", 30), oneOff("BUY-BLENDER", 25));
  assert.deepEqual(ordersOf(now), [["PO-00001", "30 MOTOR"], ["PO-00002", "25 BLENDER"]]);
  assert.equal(new Set(now.receipts!.map((r) => r.id)).size, 2);
  // 5 motors each, the same day: the first 5, and the second are left out with what they were
  const same = await kept(base(), oneOff("BUY-MOTOR", 5), oneOff("BUY-MOTOR", 5));
  assert.deepEqual([ordersOf(same.now), same.report.left_out.map(sides)], [[["PO-00001", "5 MOTOR"]], [["MOTOR", [5], 5]]]);
});
