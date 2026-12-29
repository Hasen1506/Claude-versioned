/** Nobody signed out or in the wrong role reads or changes a company, and nobody's work is lost. */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { getExample } from "../../server/examples.ts";
import { call, Person, start, stop, type Json } from "./app.ts";
import { ordered, plant } from "./plant.ts";
import { makePatch } from "../../scp/web/src/lib/patch.ts";

let owner: Person, planner: Person, viewer: Person, stranger: Person, id: string;
before(async () => {
  await start();
  [owner, planner, viewer, stranger] = await Promise.all(["Owner", "Planner", "Viewer", "Stranger"].map((n) => Person.new(n)));
  id = await owner.company(plant(), [[planner, "planner"], [viewer, "viewer"]]);
});
after(stop);

const ref = (revision: number, patch?: unknown) => ({ dataset: { $ref: { revision, ...(patch ? { patch } : {}) } } });
const at = (company = id) => ({ "x-company": company });
const price = (ds: any, n: number) => { ds.products.find((p: Json) => p.id === "MIXER").price = n; };

test("a planning call that names the company answers as if the whole company had been sent", async () => {
  const { meta, dataset } = await planner.open(id);
  const whole = await planner.do("POST", "/api/plan", dataset), named = await planner.do("POST", "/api/plan", { $ref: { revision: meta.revision } }, at());
  assert.equal(named.status, 200);
  assert.ok(whole.body.orders.length > 0);
  assert.deepEqual(named.body.orders, whole.body.orders);

  const edited = structuredClone(dataset) as any;
  edited.demand[0].qty = 500;
  const patched = await planner.do("POST", "/api/plan", { $ref: { revision: meta.revision, patch: makePatch(dataset as any, edited) } }, at());
  assert.deepEqual(patched.body.orders, (await planner.do("POST", "/api/plan", edited)).body.orders);
});

test("an action on a named company answers with the company changed, never emptied", async () => {
  const { meta, dataset } = await planner.open(id);
  const r = await planner.do("POST", "/api/orders/sales", { ...ref(meta.revision), action: "accept", order: { location: "SHOP", product: "MIXER", qty: 5, date: "2026-01-30" } }, at());
  assert.equal(r.status, 200);
  const { applyPatch } = await import("../../scp/web/src/lib/patch.ts");
  const after = r.body.dataset ?? applyPatch(dataset as any, r.body.patch) as any;
  assert.equal(after.products.length, dataset.products.length);
  assert.equal(after.demand.length, dataset.demand!.length + 1);
});

test("a company is named only by its members", async () => {
  for (const send of [(b: unknown) => call("POST", "/api/plan", b, at()), (b: unknown) => stranger.do("POST", "/api/plan", b, at())]) {
    const r = await send({ $ref: { revision: 1 } });
    assert.ok([401, 404].includes(r.status), `${r.status}`);
    assert.equal(r.body.orders, undefined);
  }
});

test("every address of a company is closed to the signed-out, to strangers, and to roles below its own", async () => {
  // the least role that may call it; the bodies are empty, so a caller who is let in gets at worst a complaint about the body
  const table: [string, string, "viewer" | "planner" | "owner"][] = [
    ["GET", "", "viewer"], ["PUT", "", "planner"], ["DELETE", "", "owner"], ["GET", "/history", "viewer"], ["GET", "/changes", "viewer"], ["GET", "/revisions/1", "viewer"], ["POST", "/restore", "planner"],
    ["POST", "/merge", "planner"], ["GET", "/members", "viewer"], ["POST", "/members", "owner"], ["DELETE", "/members/x@example.com", "owner"], ["POST", "/members/x@example.com/reset", "owner"],
    ["PUT", "/approval", "owner"], ["PUT", "/two-step", "owner"], ["GET", "/held", "viewer"], ["POST", "/held/99", "owner"], ["POST", "/commands", "planner"], ["GET", "/commands?id=x", "viewer"],
    ["GET", "/scenarios/x/publication-preview", "owner"], ["POST", "/scenarios/x/publish", "owner"], ["GET", "/keys", "owner"], ["POST", "/keys", "owner"], ["DELETE", "/keys/x", "owner"],
    ["GET", "/portal-links", "planner"], ["POST", "/portal-links", "planner"], ["DELETE", "/portal-links/x", "planner"], ["GET", "/imports", "planner"], ["POST", "/imports", "planner"], ["PUT", "/imports/x", "planner"],
    ["DELETE", "/imports/x", "planner"], ["POST", "/imports/try", "planner"], ["POST", "/imports/x/run", "planner"], ["POST", "/imports/x/dry-run", "planner"], ["GET", "/messages", "viewer"], ["GET", "/mail", "viewer"],
    ["GET", "/mail/sent", "viewer"], ["POST", "/mail", "planner"], ["PUT", "/mail/reminders", "planner"], ["POST", "/mail/reminders/send", "planner"], ["POST", "/supplier-payment-instructions/x/export", "owner"],
    ["POST", "/erp/orders", "planner"], ["POST", "/erp/stock", "planner"], ["POST", "/erp/postings", "planner"], ["POST", "/erp/records", "planner"], ["POST", "/erp/records/products", "planner"], ["POST", "/erp/acknowledge", "planner"],
    ["GET", "/erp/records/products", "viewer"], ["GET", "/erp/purchase-orders", "viewer"], ["GET", "/erp/production-orders", "viewer"], ["GET", "/erp/transfer-orders", "viewer"],
  ];
  const rank = { viewer: 1, planner: 2, owner: 3 }, wrong: string[] = [];
  const mine = await owner.company(plant(), [[planner, "planner"], [viewer, "viewer"]]);
  const before = JSON.stringify((await owner.open(mine)).dataset);
  for (const [method, path, least] of table) {
    const url = `/api/companies/${mine}${path}`, body = method === "GET" ? undefined : {};
    const out = (await call(method, url, body)).status, other = (await stranger.do(method, url, body)).status;
    if (out !== 401) wrong.push(`signed out ${method} ${path}: ${out}`);
    if (other !== 404) wrong.push(`stranger ${method} ${path}: ${other}`);
    for (const [p, role] of [[viewer, "viewer"], [planner, "planner"]] as const) if (rank[role] < rank[least]) {
      const s = (await p.do(method, url, body)).status;
      if (s !== 403) wrong.push(`${role} ${method} ${path}: ${s}`);
    }
  }
  assert.deepEqual(wrong, []);
  assert.equal(JSON.stringify((await owner.open(mine)).dataset), before);
});

test("a viewer's edit through any planning action stays out of the company", async () => {
  const { meta } = await viewer.open(id);
  const r = await viewer.do("POST", "/api/orders/sales", { ...ref(meta.revision), action: "accept", order: { location: "SHOP", product: "MIXER", qty: 5, date: "2026-01-30" } }, at());
  assert.equal(r.status, 200);     // working it out is reading
  assert.equal((await viewer.save(id, (ds) => price(ds, 1))).status, 403);
  assert.equal((await owner.open(id)).meta.revision, meta.revision);
});

test("saving over somebody else's save is refused, and merging keeps both people's work", async () => {
  const start = await planner.open(id), mine = structuredClone(start.dataset) as any;
  assert.equal((await owner.save(id, (ds) => price(ds, 111))).body.saved, true);
  mine.demand[0].qty = 81;
  const late = await planner.do("PUT", `/api/companies/${id}`, { dataset: mine, base_revision: start.meta.revision, note: "" });
  assert.equal(late.status, 409);
  const merged = await planner.do("POST", `/api/companies/${id}/merge`, { dataset: mine, base_revision: start.meta.revision, clean_only: true });
  assert.equal(merged.status, 200, JSON.stringify(merged.body));
  const now = (await owner.open(id)).dataset as any;
  assert.equal(now.products.find((p: Json) => p.id === "MIXER").price, 111);
  assert.equal(now.demand[0].qty, 81);
});

test("where two people changed the same field, the one merging chooses, and a clash is never settled silently", async () => {
  const cid = await owner.company(plant(), [[planner, "planner"]]), start = await planner.open(cid), mine = structuredClone(start.dataset);
  price(mine, 150);
  await owner.save(cid, (ds) => price(ds, 180));
  const merge = (more: Json) => planner.do("POST", `/api/companies/${cid}/merge`, { dataset: mine, base_revision: start.meta.revision, ...more });
  const asked = await merge({ preview: true });
  const [clash] = asked.body.report?.clashes ?? asked.body.clashes ?? [];
  assert.ok(clash, JSON.stringify(asked.body).slice(0, 300));
  assert.equal(((await owner.open(cid)).dataset as any).products[0].price, 180, "nothing was saved while it was open");
  const done = await merge({ choose: { [clash.id]: "mine" } });
  assert.equal(done.status, 200, JSON.stringify(done.body).slice(0, 300));
  assert.equal(((await owner.open(cid)).dataset as any).products[0].price, 150);
});

test("a supplier's confirmation tried in a scenario is released only as it was reviewed", async () => {
  const { ds, line } = ordered(), cid = await owner.company(ds), where = at(cid), { meta, dataset } = await owner.open(cid);
  const base = (await owner.do("POST", "/api/versions", { dataset, name: "Now" }, where)).body, sc = (await owner.do("POST", `/api/versions/${base.id}/branch`, { name: "Motors a week late" }, where)).body;
  const late = structuredClone(dataset);
  Object.assign(late.receipts!.find((r) => r.id === line)!, { confirmed_date: "2026-01-19", confirmed_qty: 30 });
  const saved = (await owner.do("PUT", `/api/versions/${sc.id}`, { dataset: late }, { ...where, "if-match": `"${sc.sha256}"` })).body, tag = { "if-match": `"${saved.sha256}"` };
  const seen = await owner.do("GET", `/api/companies/${cid}/scenarios/${sc.id}/publication-preview`, undefined, tag);
  assert.deepEqual(seen.body.receipts.map((r: Json) => [r.id, r.before, r.after]), [[line, "2026-01-12", "2026-01-19"]]);
  const release = (more: Json) => owner.do("POST", `/api/companies/${cid}/scenarios/${sc.id}/publish`, { base_revision: seen.body.base_revision, plan_sha256: seen.body.plan_sha256, ...more }, tag);
  assert.equal((await release({ plan_sha256: "0".repeat(64) })).status, 412);
  assert.equal((await owner.open(cid)).meta.revision, meta.revision);
  assert.equal((await release({})).status, 200);
  assert.equal((await owner.open(cid)).dataset.receipts!.find((r) => r.id === line)!.confirmed_date, "2026-01-19");
  // a scenario that changes anything else can't slip in this way
  const now = await owner.open(cid), b2 = (await owner.do("POST", "/api/versions", { dataset: now.dataset, name: "Now 2" }, where)).body, s2 = (await owner.do("POST", `/api/versions/${b2.id}/branch`, { name: "Dearer" }, where)).body;
  price(now.dataset, 1);
  const cheap = (await owner.do("PUT", `/api/versions/${s2.id}`, { dataset: now.dataset }, { ...where, "if-match": `"${s2.sha256}"` })).body;
  assert.equal((await owner.do("GET", `/api/companies/${cid}/scenarios/${s2.id}/publication-preview`, undefined, { "if-match": `"${cheap.sha256}"` })).status, 409);
});

test("with approval on, no route changes master data without a second person", async () => {
  const cid = await owner.company(plant(), [[planner, "planner"]]);
  const other = await Person.new("Second");
  await owner.invite(cid, other, "owner");
  assert.equal((await owner.do("PUT", `/api/companies/${cid}/approval`, { approval: true })).status, 200);
  const priceNow = async () => ((await owner.open(cid)).dataset as any).products.find((p: Json) => p.id === "MIXER").price;

  const save = await planner.save(cid, (ds) => price(ds, 1));
  assert.equal(save.body.saved, false);
  assert.ok(save.body.held, "the save says it waits");
  assert.equal(await priceNow(), 100);

  const { meta, dataset } = await planner.open(cid), cheap = structuredClone(dataset);
  price(cheap, 2);
  await planner.do("POST", `/api/companies/${cid}/merge`, { dataset: cheap, base: dataset, base_revision: meta.revision });
  assert.equal(await priceNow(), 100, "merge");
  await planner.do("POST", `/api/companies/${cid}/commands`, { id: "cmd-price-0001", base_revision: meta.revision, posting_date: "2026-01-05", kind: "dataset", action: "save", parameters: {}, dataset: cheap });
  assert.equal(await priceNow(), 100, "command");
  await planner.do("POST", `/api/companies/${cid}/erp/records`, { products: [{ id: "MIXER", price: 3 }] });
  assert.equal(await priceNow(), 100, "ERP records");
  const key = (await owner.do("POST", `/api/companies/${cid}/keys`, { name: "ERP", role: "planner" })).body.token;
  const byKey = await call("POST", `/api/companies/${cid}/erp/records/products`, { records: [{ id: "MIXER", price: 4 }] }, { "x-api-key": key });
  assert.equal(byKey.body.message.status, "held");
  assert.equal(await priceNow(), 100, "ERP records by key");

  // the person who asked can't approve; somebody else can
  const waiting = (await owner.do("GET", `/api/companies/${cid}/held`)).body as Json[];
  const mine = waiting.find((h) => h.by === "Planner")!;
  assert.equal((await planner.do("POST", `/api/companies/${cid}/held/${mine.id}`, { decision: "approve" })).status, 403);
  assert.equal((await other.do("POST", `/api/companies/${cid}/held/${mine.id}`, { decision: "approve" })).body.saved, true);
  assert.notEqual(await priceNow(), 100);
});

test("approving a change made days ago keeps what everyone did since", async () => {
  const cid = await owner.company(plant(), [[planner, "planner"]]);
  await owner.do("PUT", `/api/companies/${cid}/approval`, { approval: true });
  await planner.save(cid, (ds) => price(ds, 120));
  await owner.save(cid, (ds: any) => { ds.demand.push({ id: "SO-00009", kind: "sales_order", location: "SHOP", product: "MIXER", date: "2026-02-01", qty: 7 }); });
  const [held] = (await owner.do("GET", `/api/companies/${cid}/held`)).body as Json[];
  const r = await owner.do("POST", `/api/companies/${cid}/held/${held.id}`, { decision: "approve" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const now = (await owner.open(cid)).dataset as any;
  assert.equal(now.products[0].price, 120);
  assert.ok(now.demand.some((d: Json) => d.id === "SO-00009"), "the order taken since is still there");
});

test("someone limited to a place or a product group changes nothing outside it", async () => {
  const cid = await owner.company(plant()), narrow = await Person.new("Narrow");
  await owner.invite(cid, narrow, "planner", { families: ["PARTS"] });
  assert.equal((await narrow.save(cid, (ds) => price(ds, 5))).status, 403);
  assert.equal((await narrow.save(cid, (ds: any) => { ds.products.find((p: Json) => p.id === "MOTOR").unit_value = 11; })).body.saved, true);
});

test("a save that isn't a company's data is refused whole", async () => {
  const { meta } = await owner.open(id), url = `/api/companies/${id}`;
  for (const dataset of [{}, null, [], { settings: {} }, { $ref: { revision: 1 } }, { products: "none" }, { ...plant(), products: "none" }, { ...plant(), settings: { planning_start: "soon" } }]) {
    const r = await owner.do("PUT", url, { dataset, base_revision: meta.revision, note: "" });
    assert.ok(r.status >= 400 && r.status < 500, `${JSON.stringify(dataset)}: ${r.status}`);
  }
  assert.equal((await owner.open(id)).meta.revision, meta.revision);
});

test("history names who did what, and any kept revision comes back", async () => {
  const cid = await owner.company(plant(), [[planner, "planner"]]);
  await planner.save(cid, (ds) => price(ds, 130));
  await planner.save(cid, (ds) => price(ds, 140));
  const history = (await owner.do("GET", `/api/companies/${cid}/history`)).body as Json[];
  assert.deepEqual(history.filter((h) => h.revision > 1).map((h) => [h.revision, h.user]), [[3, "Planner"], [2, "Planner"]]);
  const changes = (await owner.do("GET", `/api/companies/${cid}/changes?q=price`)).body as Json[];
  assert.deepEqual([changes[0].old, changes[0].new], [130, 140]);
  assert.equal((await owner.do("POST", `/api/companies/${cid}/restore`, { revision: 2, base_revision: 3 })).body.saved, true);
  const now = await owner.open(cid);
  assert.equal((now.dataset as any).products[0].price, 130);
  assert.equal(now.meta.revision, 4);
});

test("the last owner can't leave a company without one", async () => {
  const cid = await owner.company(plant(), [[planner, "planner"]]);
  assert.ok((await owner.do("DELETE", `/api/companies/${cid}/members/${owner.email}`)).status >= 400);
  assert.ok((await owner.do("POST", `/api/companies/${cid}/members`, { email: owner.email, role: "viewer" })).status >= 400);
  assert.equal((await owner.open(cid)).meta.role, "owner");
});

test("saved versions, S&OP cycles and the problem list belong to a company or to one browser", async () => {
  const ds = plant(), a = { "x-browser-key": "a".repeat(48) }, b = { "x-browser-key": "b".repeat(48) };
  const mine = (await call("POST", "/api/versions", { dataset: ds, name: "Mine" }, a)).body;
  const team = (await owner.do("POST", "/api/versions", { dataset: ds, name: "Team plan" }, at())).body;
  const cycle = (await owner.do("POST", "/api/sop/cycles", { month: "2026-02" }, at())).body;
  assert.ok(mine.id && team.id && cycle.id);
  assert.equal((await call("GET", "/api/versions")).status, 401);
  assert.deepEqual((await call("GET", "/api/versions", undefined, b)).body, []);
  assert.deepEqual((await call("GET", "/api/versions", undefined, a)).body.map((v: Json) => v.name), ["Mine"]);
  assert.equal((await call("GET", `/api/versions/${team.id}`, undefined, at())).status, 401);
  assert.equal((await stranger.do("GET", `/api/versions/${team.id}`, undefined, at())).status, 404);
  assert.equal((await stranger.do("DELETE", `/api/sop/cycles/${cycle.id}`, undefined, at())).status, 404);
  assert.equal((await viewer.do("DELETE", `/api/sop/cycles/${cycle.id}`, undefined, at())).status, 403);
  assert.equal((await viewer.do("GET", `/api/sop/cycles/${cycle.id}`, undefined, at())).status, 200);
});

test("a scenario changed by somebody else in the meantime isn't overwritten", async () => {
  const base = (await owner.do("POST", "/api/versions", { dataset: plant(), name: "Base" }, at())).body;
  const sc = (await owner.do("POST", `/api/versions/${base.id}/branch`, { name: "More" }, at())).body, seen = { ...at(), "if-match": `"${sc.sha256}"` };
  const more = plant() as any; more.demand[0].qty = 90;
  assert.equal((await owner.do("PUT", `/api/versions/${sc.id}`, { dataset: more }, seen)).status, 200);
  more.demand[0].qty = 10;
  assert.equal((await planner.do("PUT", `/api/versions/${sc.id}`, { dataset: more }, seen)).status, 412);
});

test("the shipped examples open, save and plan as companies", async () => {
  for (const name of ["kitchenware_network", "pharma_cold_chain", "msme_starter"]) {
    const ds = getExample(name);
    if (!ds) continue;
    const cid = await owner.company(ds), { dataset, meta } = await owner.open(cid);
    assert.equal((await owner.do("POST", "/api/plan", { $ref: { revision: meta.revision } }, at(cid))).body.orders.length, (await owner.do("POST", "/api/plan", dataset)).body.orders.length);
  }
});

test("a row not finished yet is still there after the company is put on the server", async () => {
  const ds = plant() as any;
  ds.events = [{ id: "DIWALI" }];   // no dates yet: planning leaves it out, the company keeps it
  const made = await owner.do("POST", "/api/companies", { dataset: ds });
  assert.equal(made.status, 200);
  assert.deepEqual((await owner.open(made.body.id)).dataset.events, [{ id: "DIWALI" }]);
  assert.equal((await owner.do("POST", "/api/companies", { dataset: { settings: {} } })).status, 422);
});
