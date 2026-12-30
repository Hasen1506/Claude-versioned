/** Orders, deliveries, invoices, inspections and the released demand plan, posted to a company in one step: the same
 *  outcome as the page's two steps, once however often it is sent, and nobody else waits while it is worked out. */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { call, Person, start, stop, type Json } from "./app.ts";
import { ordered, plant } from "./plant.ts";
import { pool } from "../../server/api/pool.ts";
import { getEngineCacheStats } from "../../server/engine/cache.ts";
import { applyPatch } from "../../scp/web/src/lib/patch.ts";
import { normalizeDataset } from "../../server/examples.ts";
import type { Dataset } from "../../server/types.ts";

let owner: Person, planner: Person, n = 0;
before(async () => { await start(); [owner, planner] = await Promise.all(["Owner", "Planner"].map((x) => Person.new(x))); });
after(stop);

const DAY = "2026-01-05";
const post = async (who: Person, id: string, kind: string, action: string, parameters: Json = {}, more: Json = {}) =>
  who.do("POST", `/api/companies/${id}/commands`, { id: `cmd-test-${String(n += 1).padStart(4, "0")}`, base_revision: more.base_revision ?? (await who.open(id)).meta.revision, posting_date: DAY, kind, action, parameters, ...more });
const done = async (id: string, kind: string, action: string, parameters: Json = {}, more: Json = {}) => {
  const r = await post(owner, id, kind, action, parameters, more);
  assert.equal(r.status, 200, `${kind} ${action}: ${JSON.stringify(r.body).slice(0, 400)}`);
  return r.body as Json;
};
/** What is stored, without what every save adds to it (who entered it) and with the usual settings written out. An empty
 *  list is no list. */
const plain = (ds: Dataset) => JSON.parse(JSON.stringify(normalizeDataset(ds), (k, v) => (["entered_by", "released_by", "counted_by", "mark"].includes(k) || v === null || (Array.isArray(v) && !v.length) ? undefined : v)));

/** Both ways at every step: the page's (the company goes out, comes back changed and is saved) and the command. */
interface Step { kind: string; action: string; path: string; p: (ds: any) => Json; date?: string }
async function bothWays(dataset: Dataset, steps: Step[]) {
  const one = await owner.company(dataset), two = await owner.company(dataset);
  for (const { kind, action, path, p, date } of steps) {
    const { meta, dataset: now } = await owner.open(two), parameters = p(now), what = `${kind} ${action}`;
    const page = await owner.do("POST", path, { dataset: { $ref: { revision: meta.revision } }, action, date: date ?? DAY, order_date: date ?? DAY, ...parameters }, { "x-company": two });
    assert.equal(page.status, 200, `${what} on the page: ${JSON.stringify(page.body).slice(0, 300)}`);
    assert.ok(page.body.patch || page.body.dataset, `${what} on the page: ${JSON.stringify(page.body.report ?? page.body.message)}`);
    const next = page.body.dataset ?? applyPatch(now as object, page.body.patch);
    assert.equal((await owner.do("PUT", `/api/companies/${two}`, { dataset: next, base_revision: meta.revision, note: "" })).body.saved, true, `${what} on the page is saved`);

    const { meta: was } = await owner.open(one), out = await done(one, kind, action, parameters, { posting_date: date ?? DAY });
    assert.deepEqual([out.duplicate, out.revision], [false, was.revision + 1], `${what} is one save`);
    const [a, b] = [plain((await owner.open(one)).dataset), plain((await owner.open(two)).dataset)];
    for (const name of new Set([...Object.keys(a), ...Object.keys(b)])) assert.deepEqual(a[name], b[name], `${what}: ${name}`);
  }
  return (await owner.open(one)).dataset as any;
}

test("from the plan to the supplier's goods in stock and some sent back: a command does what the page does", async () => {
  const plan = (await owner.do("POST", "/api/plan", plant())).body, buy = plan.orders.filter((o: Json) => o.kind === "buy").map((o: Json) => ({ id: o.id }));
  const po = (ds: any) => ds.purchase_orders[0].id, line = (ds: any) => ds.receipts.find((r: Json) => r.po === po(ds));
  const act = (action: string, p: Step["p"], date?: string): Step => ({ kind: "purchasing", action, path: "/api/purchasing/act", p: (ds) => ({ po: po(ds), ...p(ds) }), date });
  const ds = await bothWays(plant(), [
    { kind: "purchasing", action: "create", path: "/api/purchasing/create", p: () => ({ lines: buy, plan_sha256: plan.firming_sha256 }) },
    act("send", () => ({})),
    act("confirm", (d) => ({ lines: [{ id: line(d).id, date: "2026-01-14", qty: 30 }] })),
    act("receive", (d) => ({ lines: [{ id: line(d).id, qty: 30 }] })),
  ]);
  assert.equal(ds.location_products.find((x: Json) => x.product === "MOTOR").on_hand, 30);   // 80 wanted, 50 in stock: 30 mixers to make, a motor each
});

test("from a customer's order to the invoice paid: a command does what the page does", async () => {
  const act = (action: string, p: Step["p"]): Step => ({ kind: "sales", action, path: "/api/sales/act", p });
  const last = (ds: any, list: string) => ds[list].at(-1).id;
  const ds = await bothWays({ ...plant(), demand: [] } as Dataset, [
    { kind: "sales", action: "accept", path: "/api/orders/sales", p: () => ({ order: { location: "SHOP", product: "MIXER", qty: 5, date: "2026-01-06", price: 100 } }) },
    act("create_order", () => ({ customer: "SHOP", lines: [{ product: "BLENDER", qty: 4, date: "2026-01-06", price: 90 }] })),
    act("create_deliveries", () => ({ through: "2026-01-06" })),
    act("pick", (d) => ({ id: last(d, "deliveries") })),
    act("issue", (d) => ({ id: last(d, "deliveries") })),
    act("create_invoices", () => ({})),
    act("pay", (d) => ({ id: last(d, "invoices"), amount: 100, reference: "UTR-1" })),
  ]);
  assert.ok(ds.invoices.length >= 1 && ds.invoices.at(-1).payments.length === 1, JSON.stringify(ds.invoices));
});

test("stock, inspections, the released demand plan and orders made firm: a command does what the page does", async () => {
  const stock = (action: string, p: Json): Step => ({ kind: "stock", action, path: "/api/actuals/post", p: () => p });
  const lot = (ds: any) => ds.quality_lots.at(-1).id, at = { location: "PLANT", product: "MIXER" };
  const ds = await bothWays(plant(), [
    stock("goods_in", { ...at, qty: 6, note: "found" }),
    stock("scrap", { ...at, qty: 1 }),
    { kind: "quality", action: "toggle_product", path: "/api/quality/act", p: () => ({ product: "MOTOR", enabled: true }) },
    { kind: "quality", action: "create_lot", path: "/api/quality/act", p: () => ({ ...at, qty: 10, origin: "manual" }) },
    { kind: "quality", action: "decide", path: "/api/quality/act", p: (d) => ({ lot_id: lot(d), pass_qty: 7, scrap_qty: 3 }) },
    { kind: "orders", action: "firm", path: "/api/orders/firm", p: () => ({ within_days: 60 }) },
  ]);
  // 50 in stock, 6 found, 1 scrapped, 3 scrapped in the inspection
  assert.equal(ds.location_products.find((x: Json) => x.product === "MIXER").on_hand, 52);
  assert.deepEqual([ds.quality_lots.at(-1).status, ds.products.find((p: Json) => p.id === "MOTOR").inspect_on_receipt], ["closed", true]);
  const seller = (await call("GET", "/api/examples/kitchenware_network")).body as Dataset;
  await bothWays(seller, [{ kind: "sop", action: "release", path: "/api/sop/release", p: () => ({}) }]);
});

test("sent twice it is posted once, one after the other or at the same moment; an id is good for one thing", async () => {
  const id = await owner.company(plant()), order = { order: { location: "SHOP", product: "MIXER", qty: 5, date: "2026-01-30" } };
  const same = { id: "cmd-the-same-one", base_revision: 1 };
  const [a, b] = await Promise.all([post(owner, id, "sales", "accept", order, same), post(owner, id, "sales", "accept", order, same)]);
  assert.deepEqual([a.status, b.status, a.body.duplicate !== b.body.duplicate, a.body.revision, b.body.revision], [200, 200, true, 2, 2], JSON.stringify([a.body, b.body]).slice(0, 300));
  const again = await post(owner, id, "sales", "accept", order, same);
  assert.deepEqual([again.body.duplicate, again.body.revision, again.body.result], [true, 2, a.body.result]);
  assert.equal((await owner.open(id)).dataset.demand!.length, 2);
  const other = await post(owner, id, "sales", "accept", { order: { ...order.order, qty: 6 } }, same);
  assert.deepEqual([other.status, other.body.detail], [409, "This command's id was used for something else."]);
});

test("two people posting at once on the same revision: one is posted, the other is told to look again", async () => {
  const id = await owner.company(plant(), [[planner, "planner"]]), revision = (await owner.open(id)).meta.revision;
  const order = (qty: number) => ({ order: { location: "SHOP", product: "MIXER", qty, date: "2026-01-30" } });
  const both = await Promise.all([post(owner, id, "sales", "accept", order(5), { base_revision: revision }), post(planner, id, "sales", "accept", order(7), { base_revision: revision })]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
  assert.match(both.find((r) => r.status === 409)!.body.detail, /changed since you opened it/);
  assert.equal((await owner.open(id)).dataset.demand!.length, 2);
});

test("a role taken away or a company deleted while a command is worked out: nothing is posted", async () => {
  const id = await owner.company(plant(), [[planner, "planner"]]), revision = (await owner.open(id)).meta.revision;
  const slow = post(planner, id, "sales", "accept", { order: { location: "SHOP", product: "MIXER", qty: 5, date: "2026-01-30" } }, { base_revision: revision });
  await new Promise((r) => setTimeout(r, 0));
  await owner.do("DELETE", `/api/companies/${id}/members/${planner.email}`);
  const r = await slow, now = (await owner.open(id)).dataset.demand!.length;
  // whichever came first: posted before the role went, or refused after it. Never posted without it.
  if (r.status === 200) assert.equal(now, 2); else assert.deepEqual([[403, 404].includes(r.status), now], [true, 1], `${r.status}`);
});

test("what the engine refuses is refused with its reason, an unknown action is not posted, and nothing changes", async () => {
  const id = await owner.company(plant()), { meta } = await owner.open(id);
  for (const [kind, action, p, status, why] of [
    ["sales", "accept", { order: { location: "SHOP", product: "NOPE", qty: 5, date: "2026-01-30" } }, 422, /no product NOPE/],
    ["purchasing", "receive", { po: "PO-404" }, 422, /PO-404/],
    ["purchasing", "create", { lines: [{ id: "x" }], plan_sha256: "an older plan" }, 409, /plan has changed/],
    ["quality", "decide", { lot_id: "QL-404", pass_qty: 1 }, 422, /no lot QL-404/],
    ["stock", "scrap", { location: "PLANT", product: "MIXER", qty: 5000 }, 422, /./],
    ["sales", "toString", {}, 501, /can't post 'toString'/],
    ["constructor", "name", {}, 501, /can't post/],
    ["quality", "delete_everything", {}, 501, /can't post/],
  ] as const) {
    const r = await post(owner, id, kind, action, p as Json);
    assert.equal(r.status, status, `${kind} ${action}: ${JSON.stringify(r.body)}`);
    assert.match(r.body.detail, why);
  }
  assert.equal((await owner.open(id)).meta.revision, meta.revision);
  // a parameter called dataset is not the company
  await done(id, "sales", "accept", { order: { location: "SHOP", product: "MIXER", qty: 5, date: "2026-01-30" }, dataset: { ...plant(), products: [] } });
  assert.equal((await owner.open(id)).dataset.products!.length, 3);
});

test("records that aren't finished yet stay in the company when a command changes their list", async () => {
  const ds = plant() as any;
  ds.demand.push({ id: "SO-HALF", kind: "sales_order", location: "SHOP", product: "", date: "2026-01-20", qty: 3 });
  Object.assign(ds.location_products[0], { mrp_type: "reorder_point", lot_sizing: { policy: "FIXED" } });    // neither has its number yet
  const made = await owner.do("POST", "/api/companies", { dataset: ds, note: "" }), id = made.body.id as string;
  assert.equal(made.status, 200, JSON.stringify(made.body));
  await done(id, "sales", "accept", { order: { location: "SHOP", product: "MIXER", qty: 5, date: "2026-01-30" } });
  await done(id, "stock", "scrap", { location: "PLANT", product: "MIXER", qty: 1 });
  const now = (await owner.open(id)).dataset as any;
  assert.deepEqual([now.demand.length, now.demand.some((d: Json) => d.id === "SO-HALF" && d.qty === 3)], [3, true]);
  const { on_hand, mrp_type, lot_sizing } = now.location_products.find((x: Json) => x.product === "MIXER");
  assert.deepEqual([now.location_products.length, on_hand, mrp_type, lot_sizing], [3, 49, "reorder_point", { policy: "FIXED" }]);
});

test("with master data under approval a command that changes it waits for the second person and says so", async () => {
  const id = await owner.company(plant(), [[planner, "planner"]]);
  await owner.do("PUT", `/api/companies/${id}/approval`, { approval: true });
  const r = await post(planner, id, "quality", "toggle_product", { product: "MIXER", enabled: true });
  assert.deepEqual([r.status, /second person's approval/.test(r.body.detail)], [409, true], JSON.stringify(r.body));
  assert.ok(!(await owner.open(id)).dataset.products!.find((p) => p.id === "MIXER")!.inspect_on_receipt);
});

/** The server runs in this process, so what is planned here, and not on a thread, shows in this process's own count. */
const plannedHere = () => { const { hits, misses } = getEngineCacheStats(); return hits + misses; };

test("nobody else waits while a command plans, or while two people's orders are merged with the plan they came from", async () => {
  const big = (await call("GET", "/api/examples/kitchenware_network")).body as Dataset, id = await owner.company(big, [[planner, "planner"]]), { meta, dataset } = await owner.open(id);
  const plan = (await owner.do("POST", "/api/plan", big)).body, buys = plan.orders.filter((o: Json) => o.kind === "buy");
  // both order from the same plan, neither knowing of the other: the merge has to work out that plan again
  const make = async (who: Person, picks: Json[]) => (await who.do("POST", "/api/purchasing/create", { dataset, lines: picks.map((o) => ({ id: o.id })), plan_sha256: plan.firming_sha256, order_date: dataset.settings.planning_start })).body;
  const product = buys.find((o: Json) => buys.filter((x: Json) => x.product === o.product).length > 1).product, [first, second] = buys.filter((o: Json) => o.product === product);
  const mine = await make(owner, [first]), theirs = await make(planner, [second]);
  const whole = (out: Json) => out.dataset ?? applyPatch(dataset as object, out.patch);

  const here = plannedHere(), apart = pool.stats().completed;
  const command = await post(owner, id, "purchasing", "create", { lines: [{ id: first.id }], plan_sha256: plan.firming_sha256 }, { base_revision: meta.revision, posting_date: dataset.settings.planning_start });
  assert.equal(command.status, 200, JSON.stringify(command.body).slice(0, 300));
  assert.ok(mine.report ?? mine.dataset);
  const merge = await planner.do("POST", `/api/companies/${id}/merge`, { dataset: whole(theirs), base_revision: meta.revision, sent: ["save-1"] });
  assert.equal(merge.status, 200, JSON.stringify(merge.body).slice(0, 300));
  // each is a suggestion of its own in the plan both started from, so both orders stand
  assert.deepEqual([merge.body.report.left_out, (await owner.open(id)).dataset.purchase_orders!.length], [[], 2]);
  assert.deepEqual([plannedHere() - here, pool.stats().completed - apart], [0, 2], "both plans were worked out on a thread, none where the requests are answered");
});

test("a purchase order sent to its supplier is received by command into the books, and the invoice for it is entered", async () => {
  const { ds, po, line } = ordered(), id = await owner.company(ds);
  await done(id, "purchasing", "receive", { po, lines: [{ id: line, qty: 30 }] });
  await done(id, "purchasing", "enter_invoice", { po, reference: "ACME-77", lines: [{ id: line, order: line, qty: 30, price: 10 }] });
  const now = (await owner.open(id)).dataset;
  assert.deepEqual(now.supplier_invoices!.map((i) => [i.reference, i.entered_by, i.lines![0].qty]), [["ACME-77", owner.email, 30]]);
});

test("the page's own two steps stay small: what changed travels, not the company, and a save sent twice counts once", async () => {
  const ds = (await call("GET", "/api/examples/kitchenware_network")).body as Dataset, id = await owner.company(ds), size = (x: unknown) => JSON.stringify(x).length, was = ds.demand!.length;
  const { location, product, date } = ds.demand![0], ask = { dataset: { $ref: { revision: 1 } }, action: "accept", order: { location, product, qty: 5, date } };
  const taken = await owner.do("POST", "/api/orders/sales", ask, { "x-company": id }), save = { patch: taken.body.patch, base_revision: 1, note: "", sent: ["save-1"] };
  assert.equal((await owner.do("PUT", `/api/companies/${id}`, save)).body.saved, true);
  assert.ok(size(ask) + size(taken.body) + size(save) < size(ds) / 20, `${size(ask)} + ${size(taken.body)} + ${size(save)} of ${size(ds)}`);
  // the answer got lost: the page sends the save again, is told that the company moved on, and merges
  assert.equal((await owner.do("PUT", `/api/companies/${id}`, save)).status, 409);
  const again = await owner.do("POST", `/api/companies/${id}/merge`, { patch: save.patch, base_revision: 1, sent: ["save-1", "save-2"], clean_only: true });
  assert.equal(again.status, 200);
  const now = await owner.open(id);
  assert.deepEqual([now.dataset.demand!.length, now.meta.revision], [was + 1, 2]);
});

test("purchasing actions fall back to actor id when email is empty so the same API key cannot approve two release levels", async () => {
  const { perform } = await import("../../server/company/actions.ts");
  const { ds, po, line } = ordered();
  ds.purchase_orders![0].approved = false;
  ds.purchase_orders![0].approvals = [];
  ds.purchasing = {
    ...(ds.purchasing ?? {}),
    release_levels: [
      { name: "Buyer", min_value: 0, approvers: [] },
      { name: "Director", min_value: 0, approvers: [] },
    ],
  } as Dataset["purchasing"];
  const keyActor = { id: "key:k1", email: "" };
  const first = perform(ds, { kind: "purchasing", action: "approve", posting_date: DAY, parameters: { po } }, keyActor);
  assert.equal(first.dataset.purchase_orders![0].approvals![0].by, "key:k1");
  assert.equal(first.dataset.purchase_orders![0].approved, false);
  assert.throws(
    () => perform(first.dataset, { kind: "purchasing", action: "approve", posting_date: DAY, parameters: { po } }, keyActor),
    /needs someone else/,
  );
  const second = perform(first.dataset, { kind: "purchasing", action: "approve", posting_date: DAY, parameters: { po } }, { id: "key:k2", email: "" });
  assert.equal(second.dataset.purchase_orders![0].approvals![1].by, "key:k2");
  assert.equal(second.dataset.purchase_orders![0].approved, true);
  const recv = perform(second.dataset, { kind: "purchasing", action: "receive", posting_date: DAY, parameters: { po, lines: [{ id: line, qty: 30 }] } }, keyActor);
  const inv = perform(recv.dataset, { kind: "purchasing", action: "enter_invoice", posting_date: DAY, parameters: { po, reference: "KEY-INV-1", lines: [{ id: line, order: line, qty: 30, price: 10 }] } }, keyActor);
  assert.equal(inv.dataset.supplier_invoices![0].entered_by, "key:k1");
});
