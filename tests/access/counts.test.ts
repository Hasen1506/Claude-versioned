/** A stock correction above the owner's limit is posted by a reviewer who did not count it, and every count carries who counted. */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Dataset } from "../../server/types.ts";
import { Person, start, stop } from "./app.ts";
import { plant } from "./plant.ts";

// A mixer is worth 40. One line may be off by 100 (2 mixers), a sheet by 200.
let owner: Person, clerk: Person, boss: Person, viewer: Person, id: string, n = 0;
before(async () => {
  await start();
  [owner, clerk, boss, viewer] = await Promise.all(["Owner", "Clerk", "Boss", "Viewer"].map((x) => Person.new(x)));
  const ds = plant();
  for (const p of ds.products) p.standard_cost = 40;
  id = await owner.company({ ...ds, finance: { inventory_count_limits: { item_minor: 10000, document_minor: 20000, reviewers: [boss.email, clerk.email] } } } as unknown as Dataset, [[clerk, "planner"], [boss, "planner"], [viewer, "viewer"]]);
});
after(stop);
const post = async (who: Person, action: string, parameters: object) => {
  const { meta } = await owner.open(id);
  return who.do("POST", `/api/companies/${id}/commands`, { id: `count-test-${n += 1}`, base_revision: meta.revision, posting_date: "2026-01-05", kind: "stock", action, parameters });
};
const mixer = async () => (await owner.open(id)).dataset.location_products!.find((x) => x.product === "MIXER")!.on_hand;
const sheet = async () => (await owner.open(id)).dataset.inventory_docs!.at(-1)!;
const opened = async () => assert.equal((await owner.save(id, (ds) => { ds.inventory_docs = [...(ds.inventory_docs ?? []), { id: `PI-1000${n}`, date: "2026-01-05", status: "open", block: false, book_basis: "frozen",
  items: [{ location: "PLANT", product: "MIXER", book_qty: ds.location_products!.find((x) => x.product === "MIXER")!.on_hand, counted: null }] } as never]; })).status, 200);
const found = async (who: Person, qty: number, more = {}) => post(who, "count_enter", { doc: (await sheet()).id, counts: [{ location: "PLANT", product: "MIXER", qty }], ...more });
const no = (r: Awaited<ReturnType<typeof post>>, why: RegExp) => { assert.ok(r.status === 403 || r.status === 422, `${r.status} ${JSON.stringify(r.body).slice(0, 200)}`); assert.match(JSON.stringify(r.body), why); };

test("a small difference is posted by whoever counted", async () => {
  await opened();
  assert.equal((await found(clerk, 48)).status, 200);                       // 2 short, worth 80
  assert.equal((await post(clerk, "count_post", { doc: (await sheet()).id })).status, 200);
  assert.equal(await mixer(), 48);
});

test("a large one is posted by another reviewer, with the reason", async () => {
  await opened();
  assert.equal((await found(clerk, 38, { counted_by: "boss" })).status, 200);   // 10 short, worth 400
  const doc = (await sheet()).id;
  assert.equal((await sheet()).items![0].counted_by, (await clerk.do("GET", "/api/auth/me")).body.user.id);
  no(await post(clerk, "count_post", { doc, review_reason: "Counted twice" }), /you counted it yourself/);
  no(await post(boss, "count_post", { doc }), /with the reason/);
  no(await post(owner, "count_post", { doc, review_reason: "Seems right" }), /One of the reviewers/);
  assert.equal(await mixer(), 48);
  assert.equal((await post(boss, "count_post", { doc, review_reason: "Two pallets went out unposted" })).status, 200);
  assert.equal(await mixer(), 38);
});

test("the limit can't be avoided with a quick count, a saved stock figure or somebody else's name", async () => {
  no(await post(clerk, "count", { counts: [{ location: "PLANT", product: "MIXER", qty: 0 }] }), /above the limit/);
  await opened();
  await found(clerk, 0);
  const boss_id = (await boss.do("GET", "/api/auth/me")).body.user.id;
  await clerk.save(id, (ds) => { ds.inventory_docs!.at(-1)!.items![0].counted_by = boss_id; });
  assert.notEqual((await sheet()).items![0].counted_by, boss_id);
  no(await post(clerk, "count_post", { doc: (await sheet()).id, review_reason: "Counted by the boss" }), /you counted it yourself/);
  no(await post(viewer, "count_post", { doc: (await sheet()).id, review_reason: "x" }), /./);
  assert.equal(await mixer(), 38);
});
