/** An order over a limit is released by the people the company named, whichever way it is saved. */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Dataset } from "../../server/types.ts";
import { Person, start, stop, type Answer } from "./app.ts";
import { ordered } from "./plant.ts";

// 30 motors at 10 are 300, over the first level's 100 and the second's 200
let owner: Person, lead: Person, boss: Person, id: string, po: string;
const company = (more: Partial<Dataset> = {}) => {
  const { ds } = ordered();
  Object.assign(ds.purchase_orders![0], { approved: false, sent_on: null, approvals: [] });
  return { ...ds, purchasing: { release_levels: [{ name: "Lead", above: 100, approvers: [lead.email] }, { name: "Director", above: 200, approvers: [boss.email] }] }, ...more } as unknown as Dataset;
};
const orderNow = async (cid = id) => (await owner.open(cid)).dataset.purchase_orders![0];
const release = (level: string, by: string) => ({ level, by, on: "2026-01-05" });
const no = (r: Answer, why: RegExp) => { assert.equal(r.status, 403, JSON.stringify(r.body)); assert.match(JSON.stringify(r.body), why); };

before(async () => {
  await start();
  [owner, lead, boss] = await Promise.all(["Owner", "Lead", "Boss"].map((n) => Person.new(n)));
  po = ordered().po;
  id = await owner.company(company(), [[lead, "planner"], [boss, "planner"]]);
});
after(stop);

test("an order over the limit can't be marked released by saving it so", async () => {
  no(await lead.save(id, (ds) => { ds.purchase_orders![0].approved = true; }), /still has to be released: Lead, Director/);
  assert.equal((await orderNow()).approved, false);
});

test("nobody signs with somebody else's name", async () => {
  const forged = await lead.save(id, (ds) => { Object.assign(ds.purchase_orders![0], { approved: true, approvals: [release("Lead", lead.email), release("Director", boss.email)] }); });
  no(forged, /only by|someone else/);
  assert.deepEqual((await orderNow()).approvals ?? [], []);
});

test("two people release it level by level, each under their own name", async () => {
  assert.equal((await lead.save(id, (ds) => { ds.purchase_orders![0].approvals = [release("Lead", "whoever")]; })).status, 200);
  assert.deepEqual((await orderNow()).approvals!.map((a) => a.by), [lead.email]);
  assert.equal((await boss.save(id, (ds) => { const p = ds.purchase_orders![0]; Object.assign(p, { approved: true, approvals: [...p.approvals!, release("Director", boss.email)] }); })).status, 200);
  assert.deepEqual([(await orderNow()).approved, (await orderNow()).approvals!.map((a) => a.by)], [true, [lead.email, boss.email]]);
  no(await lead.save(id, (ds) => { ds.receipts![0].qty = 90; ds.purchase_orders![0].approvals = []; }), /still has to be released/);
});

test("an owner may bring in orders that were released in another system; a planner may not", async () => {
  const cid = await owner.company(company({ purchase_orders: [], receipts: [] }), [[lead, "planner"]]), { ds } = ordered();
  const load = (d: Dataset) => { d.purchase_orders = ds.purchase_orders; d.receipts = ds.receipts; };
  no(await lead.save(cid, load), /still has to be released/);
  assert.equal((await owner.save(cid, load)).status, 200);
  assert.equal((await orderNow(cid)).id, po);
});

test("a release stays on record: it can't be taken off an order that stays released", async () => {
  const cid = await owner.company(company(), [[lead, "planner"], [boss, "planner"]]);
  assert.equal((await lead.save(cid, (ds) => { ds.purchase_orders![0].approvals = [release("Lead", lead.email)]; })).status, 200);
  assert.equal((await boss.save(cid, (ds) => { const p = ds.purchase_orders![0]; Object.assign(p, { approved: true, approvals: [...p.approvals!, release("Director", boss.email)] }); })).status, 200);
  no(await lead.save(cid, (ds) => { ds.purchase_orders![0].approvals = []; }), /was released by/);
  no(await lead.save(cid, (ds) => { ds.purchase_orders![0].approvals!.pop(); }), new RegExp(`was released by ${boss.email}`));
  assert.equal((await orderNow(cid)).approvals!.length, 2);
  assert.equal((await lead.save(cid, (ds) => { Object.assign(ds.purchase_orders![0], { approved: false, approvals: [] }); })).status, 200, "taking the whole release back is allowed");
});

test("a blocked supplier invoice can't be paid by saving the payment", async () => {
  // Ordered at 10 and billed at 20, before any of the 30 came in: blocked for the price and for the quantity.
  const { ds, line } = ordered();
  const bill = { id: "SI-00001", supplier: "ACME", kind: "invoice", date: "2026-01-06", currency: "INR", reference: "A-1", lines: [{ order: line, qty: 30, price: 20, tax: 0 }], payments: [] as unknown[] };
  const cid = await owner.company({ ...ds, supplier_invoices: [bill] } as unknown as Dataset, [[lead, "planner"]]);
  const pay = (d: Dataset) => { d.supplier_invoices![0].payments = [{ date: "2026-01-07", amount: 600, reference: "", discount: 0, bank_account: null }]; };
  for (const who of [lead, owner]) {
    const r = await who.save(cid, pay);
    assert.equal(r.status, 422, JSON.stringify(r.body));
    assert.match(JSON.stringify(r.body), /SI-00001 is blocked for payment/);
  }
  assert.deepEqual((await owner.open(cid)).dataset.supplier_invoices![0].payments, []);
  assert.equal((await lead.save(cid, (d) => { Object.assign(d.supplier_invoices![0], { released_by: "x", released_on: "2026-01-07" }); })).status, 200);
  assert.equal((await lead.save(cid, pay)).status, 200, "released, it can be paid");
});

test("an order changed after its release has to be released again, whichever way it is saved", async () => {
  // released at 300; 300 motors at 10 are 3,000
  const cid = await owner.company(company({ purchasing: { approval_limit: 100 } } as never), [[lead, "planner"]]);
  assert.equal((await lead.save(cid, (ds) => { Object.assign(ds.purchase_orders![0], { approved: true, approvals: [{ ...release("Approval", "x"), value: 999999 }] }); })).status, 200);
  assert.deepEqual((await orderNow(cid)).approvals!.map((a) => [a.by, a.value]), [[lead.email, 300]], "the value is the order's, not the browser's");
  no(await lead.save(cid, (ds) => { Object.assign(ds.receipts![0], { qty: 300, ordered_qty: 300 }); }), /worth .*3,000.00 and still has to be released.*released at .*300/);
  assert.equal((await lead.save(cid, (ds) => { ds.receipts![0].due_date = "2026-01-30"; })).status, 200, "a later date is not a bigger order");
});
