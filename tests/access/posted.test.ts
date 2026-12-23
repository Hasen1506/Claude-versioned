/** What is in the books of a shared company stays there, whoever saves and however the save is put together. */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { buildAccountingView } from "../../server/engine/commercial.ts";
import type { Dataset } from "../../server/types.ts";
import { plant } from "./plant.ts";
import { Person, start, stop, type Json } from "./app.ts";

before(start);
after(stop);

const shared = (): Dataset => ({ ...(plant() as Json), movements: [{ id: "GM-1", date: "2026-01-05", type: "scrap", location: "PLANT", product: "MOTOR", qty: 2, unit_cost: 5 }],
  supplier_invoices: [{ id: "SI-1", kind: "invoice", supplier: "ACME", date: "2026-01-05", due_date: "2026-02-04", currency: "INR", tax: 0, lines: [{ product: "MOTOR", qty: 2, price: 5 }], payments: [] }] }) as unknown as Dataset;

test("the server refuses a save that deletes or rewrites what is posted, and the company stays as it was", async () => {
  const olive = await Person.new("Olive"), id = await olive.company(shared());
  const tries: [(ds: Json) => void, RegExp][] = [
    [(ds) => { ds.supplier_invoices = []; }, /Supplier invoice SI-1 is posted and can't be deleted/],
    [(ds) => { ds.supplier_invoices[0].lines[0].price = 1; }, /Supplier invoice SI-1 is posted: its lines can't be changed/],
    [(ds) => { ds.movements = []; }, /Goods movement GM-1 is posted and can't be deleted/],
    [(ds) => { ds.movements[0].qty = 1; }, /Goods movement GM-1 is posted: its qty can't be changed/],
  ];
  for (const [edit, why] of tries) {
    const r = await olive.save(id, edit as (ds: Dataset) => void);
    assert.equal(r.status, 422, JSON.stringify(r.body).slice(0, 200));
    assert.match(JSON.stringify(r.body), why);
  }
  const { dataset } = await olive.open(id) as { dataset: Json };
  assert.deepEqual([dataset.supplier_invoices[0].lines[0].price, dataset.movements[0].qty], [5, 2]);
  // the rest of the invoice is still open to work on: its due date, a payment
  assert.equal((await olive.save(id, (ds) => { (ds as Json).supplier_invoices[0].due_date = "2026-02-10"; })).status, 200);
});

test("a new dollar rate leaves the papers saved without their own rate at what they stood at", async () => {
  // 20 motors at 3 USD came in on 6 January and were billed on the 7th, both saved before rates were kept. A dollar was 87:
  // 20 x 3 x 87 = 5,220 owed to Acme, and as much in stock. With the dollar at 99.6 the two stay 5,220 (not 5,976), and
  // the next invoice, entered without a rate, is worth 10 x 3 x 99.6 = 2,988: 8,208 owed in all.
  const ds = plant() as Json;
  ds.settings.fx_rates = { USD: 87 };
  Object.assign(ds.purchasing_sources[0], { price: 3, currency: "USD" });
  ds.receipts = [{ id: "PO-1", kind: "purchase", location: "PLANT", product: "MOTOR", source: "BUY-MOTOR", qty: 0, ordered_qty: 20, due_date: "2026-01-06", price: 3 }];
  ds.location_products[2].on_hand = 20;
  ds.movements = [{ id: "GM-1", date: "2026-01-06", type: "receipt", location: "PLANT", product: "MOTOR", qty: 20, reference: "PO-1" }];
  ds.supplier_invoices = [{ id: "SI-1", kind: "invoice", supplier: "ACME", date: "2026-01-07", due_date: "2026-02-06", currency: "USD", tax: 0, lines: [{ order: "PO-1", product: "MOTOR", qty: 20, price: 3 }], payments: [] }];
  const books = (d: Json) => { const b = buildAccountingView(d as Dataset).balances; return ["2100", "2110"].map((a) => Math.round((b.find((x) => x.account === a)?.balance ?? 0) * 100) / 100 || 0); };
  const olive = await Person.new("Olive"), id = await olive.company(ds as Dataset);
  assert.deepEqual(books((await olive.open(id)).dataset as Json), [-5220, 0]);
  assert.equal((await olive.save(id, (d) => { (d as Json).settings.fx_rates = { USD: 99.6 }; })).status, 200);
  const { dataset } = await olive.open(id) as { dataset: Json };
  assert.deepEqual(books(dataset), [-5220, 0]);
  assert.deepEqual([dataset.supplier_invoices[0].fx_rate, dataset.movements[0].unit_cost], [87, 261]);
  // a page still open from before the rate changed saves its old copy with a note added: what was given stays given
  assert.equal((await olive.save(id, (d) => { const x = d as Json; delete x.supplier_invoices[0].fx_rate; delete x.movements[0].unit_cost; x.supplier_invoices[0].due_date = "2026-02-10"; })).status, 200);
  assert.deepEqual(books((await olive.open(id)).dataset as Json), [-5220, 0]);
});

test("a new cost leaves what was in stock when the books began at what it stood at", async () => {
  // 20 motors were there and 5 were thrown away, in a movement saved before costs were kept with it. A motor cost 10, so the
  // books began with 20 x 10 = 200 of motors and 50 of them were lost. A motor that costs 16 from now on changes neither.
  const ds = plant() as Json;
  ds.settings.valuation_control = "standard";
  ds.products[2].standard_cost = 10;
  ds.location_products = [{ location: "PLANT", product: "MOTOR", on_hand: 15 }];
  ds.movements = [{ id: "GM-1", date: "2026-01-06", type: "scrap", location: "PLANT", product: "MOTOR", qty: 5 }];
  const books = (d: Json) => { const b = buildAccountingView(d as Dataset).balances; return ["3100", "5200"].map((a) => b.find((x) => x.account === a)?.balance ?? 0); };
  const olive = await Person.new("Olive"), id = await olive.company(ds as Dataset);
  assert.deepEqual(books((await olive.open(id)).dataset as Json), [-200, 50]);
  assert.equal((await olive.save(id, (d) => { (d as Json).products[2].standard_cost = 16; })).status, 200);
  assert.deepEqual(books((await olive.open(id)).dataset as Json), [-200, 50]);
});
