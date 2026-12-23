/** What is in the books of a shared company stays there, whoever saves and however the save is put together. */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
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
