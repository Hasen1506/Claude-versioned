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
