/** Work outside and sales inside the group, in a shared company: who may do it, and that nobody's step is lost. */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Dataset } from "../../server/types.ts";
import { outsideAction } from "../../server/engine/outside.ts";
import { executeIntercompanyAction } from "../../server/engine/intercompany.ts";
import { plant } from "./plant.ts";
import { Person, start, stop, type Json } from "./app.ts";

before(start);
after(stop);

/** The plant with 40 mixers to make, 40 motors for them, and a warehouse that is another company. */
function shared(): Dataset {
  const ds = plant() as Json;
  ds.demand = [];
  ds.locations.push({ id: "NORTH", name: "North warehouse", type: "dc", entity: "NCO" });
  ds.entities = [{ id: "NCO", name: "North Ltd" }];
  ds.transfer_prices = [{ id: "TP", buyer: "NCO", method: "cost_plus", markup: 0.1 }];
  ds.location_products.find((r: Json) => r.product === "MOTOR").on_hand = 40;
  ds.receipts = [{ id: "MO-1", kind: "production", location: "PLANT", product: "MIXER", qty: 40, due_date: "2026-01-12", source: "MAKE-MIXER" },
    { id: "TR-1", kind: "transfer", location: "NORTH", product: "MIXER", qty: 5, due_date: "2026-01-12", source: "PLANT" }];
  ds.movements = [{ id: "OUT", date: "2026-01-05", type: "transfer_out", location: "PLANT", product: "MIXER", qty: 5, reference: "TR-1" }];
  return ds as Dataset;
}
const put = (ds: Dataset, next: unknown) => Object.assign(ds, next);
const send = (qty: number) => (ds: Dataset) => { put(ds, outsideAction(ds, "send_parts", { production_order: "MO-1", supplier: "ACME", charge: 5, parts: [{ product: "MOTOR", qty }] }).dataset); };
const motors = (ds: Dataset) => ds.location_products!.find((r) => r.product === "MOTOR")!.on_hand;

test("a viewer can't send parts out; a planner can, and the parts leave the shared stock", async () => {
  const [olive, pat, vera] = await Promise.all(["Olive", "Pat", "Vera"].map(Person.new));
  const id = await olive.company(shared(), [[pat, "planner"], [vera, "viewer"]]);
  assert.equal((await vera.save(id, send(10))).status, 403);
  assert.equal(motors((await olive.open(id)).dataset), 40);
  assert.equal((await pat.save(id, send(10))).status, 200);
  const { dataset } = await olive.open(id) as { dataset: Json };
  assert.deepEqual([motors(dataset as Dataset), dataset.challans.length, dataset.challans[0].lines[0].qty], [30, 1, 10]);
});

test("two planners sending parts at once: the second is told, and no challan is lost", async () => {
  const [olive, pat] = await Promise.all(["Olive", "Pat"].map(Person.new));
  const id = await olive.company(shared(), [[pat, "planner"]]);
  const mine = await olive.open(id), theirs = await pat.open(id);
  const save = (p: Person, x: typeof mine, qty: number) => { send(qty)(x.dataset); return p.do("PUT", `/api/companies/${id}`, { dataset: x.dataset, base_revision: x.meta.revision, note: "" }); };
  assert.equal((await save(olive, mine, 10)).status, 200);
  assert.equal((await save(pat, theirs, 15)).status, 409);
  assert.equal(motors((await olive.open(id)).dataset), 30);
  assert.equal((await pat.save(id, send(15))).status, 200);   // done again on the company as it is now
  const { dataset } = await olive.open(id) as { dataset: Json };
  assert.deepEqual(dataset.challans.map((c: Json) => [c.id, c.lines[0].qty]), [["JW-00001", 10], ["JW-00002", 15]]);
  assert.equal(motors(dataset as Dataset), 15);
});

test("an inter-company invoice needs the right to bill, and an open accounting period", async () => {
  const [olive, pat] = await Promise.all(["Olive", "Pat"].map(Person.new));
  const bill = (ds: Dataset) => { put(ds, executeIntercompanyAction(ds, "bill", {}).dataset); };
  const id = await olive.company({ ...shared(), finance: { control_roles: { billing: ["someone.else@example.com"] } } } as unknown as Dataset, [[pat, "planner"]]);
  assert.equal((await pat.save(id, bill)).status, 403);
  const closed = await olive.company({ ...shared(), finance: { closed_through: "2026-01-31" } } as unknown as Dataset);
  const r = await olive.save(closed, bill);
  assert.equal(r.status, 403);
  assert.match(JSON.stringify(r.body), /closed up to 2026-01-31/);
  const open = await olive.company(shared(), [[pat, "planner"]]);
  assert.equal((await pat.save(open, bill)).status, 200);
});
