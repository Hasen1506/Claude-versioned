/** What another system or a supplier sends is taken exactly as sent, or refused with the reason. */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { call, Person, start, stop, type Json } from "./app.ts";
import { ordered, plant } from "./plant.ts";
import { unsealAll } from "../../server/sealed.ts";
import { getCompany } from "../../server/company/records.ts";
import { applyPortalAction, buildPortalView } from "../../server/engine/portal.ts";

let owner: Person, viewer: Person, id: string, key: string;
before(async () => {
  await start();
  [owner, viewer] = [await Person.new("Owner"), await Person.new("Viewer")];
  id = await owner.company(plant(), [[viewer, "viewer"]]);
  key = (await owner.do("POST", `/api/companies/${id}/keys`, { name: "ERP", role: "planner" })).body.token;
});
after(stop);
const erp = (path: string, body: Json, company = id) => call("POST", `/api/companies/${company}/erp/${path}`, body, { "x-api-key": key });
const data = async () => (await owner.open(id)).dataset as any;

test("a key opens its own company and nothing else", async () => {
  const other = await owner.company(plant());
  assert.equal((await erp("stock", { stock: [] }, other)).status, 401);
  assert.equal((await call("GET", `/api/companies/${id}`, undefined, { "x-api-key": key })).status, 401);
  assert.ok(!JSON.stringify((await owner.do("GET", `/api/companies/${id}/keys`)).body).includes(key), "the key shows once");
  const reads = { "x-api-key": (await owner.do("POST", `/api/companies/${id}/keys`, { name: "Reports", role: "viewer" })).body.token };
  assert.equal((await call("GET", `/api/companies/${id}/erp/records/products`, undefined, reads)).status, 200);
  assert.equal((await call("GET", `/api/companies/${id}/erp/records/__proto__`, undefined, reads)).status, 404);
  assert.equal((await call("POST", `/api/companies/${id}/erp/stock`, { stock: [] }, reads)).status, 403, "a key that reads can't write");
});

test("orders are taken line by line: unknown products and unreadable quantities are refused, never read as 0 or 1", async () => {
  const order = (number: string, line: Json) => ({ number, customer: "SHOP", lines: [{ product: "MIXER", qty: 5, date: "2026-02-02", ...line }] });
  const r = await erp("orders", { message_id: "m-1", orders: [order("A1", {}), order("A2", { product: "KETTLE" }), order("A3", { qty: "1,500" }), order("A4", { qty: -3 }), order("A5", { date: "2026-02-30" })] });
  const items = r.body.message.items as Json[];
  assert.deepEqual(items.map((x) => [x.ref, x.status]), [["A1", "applied"], ["A2", "refused"], ["A3", "refused"], ["A4", "refused"], ["A5", "refused"]]);
  assert.match(items[2].message, /1,500/);
  const ds = await data();
  assert.deepEqual(ds.products.map((p: Json) => p.id), ["MIXER", "BLENDER", "MOTOR"], "no product was invented");
  assert.equal(ds.demand.length, 2);
});

test("the same message sent again changes nothing", async () => {
  const before = await owner.open(id);
  const r = await erp("orders", { message_id: "m-1", orders: [{ number: "A1", customer: "SHOP", lines: [{ product: "MIXER", qty: 5, date: "2026-02-02" }] }] });
  assert.equal(r.status, 200);
  const again = await erp("orders", { message_id: "m-2", orders: [{ number: "A1", customer: "SHOP", lines: [{ product: "MIXER", qty: 5, date: "2026-02-02" }] }] });
  assert.equal(again.body.message.items[0].status, "unchanged");
  assert.deepEqual((await owner.open(id)).dataset.demand, before.dataset.demand);
});

test("an order changed or cancelled over there is changed or cancelled here", async () => {
  await erp("orders", { message_id: "m-3", orders: [{ number: "A1", customer: "SHOP", lines: [{ product: "MIXER", qty: 8, date: "2026-02-02" }] }] });
  const line = async () => (await data()).demand.filter((d: Json) => d.date === "2026-02-02").map((d: Json) => d.qty);
  assert.deepEqual(await line(), [8]);
  await erp("orders", { message_id: "m-4", orders: [{ number: "A1", customer: "SHOP", cancelled: true }] });
  assert.deepEqual(await line(), []);
});

test("stock is set to what was counted, and never below zero", async () => {
  const r = await erp("stock", { message_id: "s-1", stock: [{ location: "PLANT", product: "MIXER", qty: 44 }, { location: "PLANT", product: "MOTOR", qty: -2 }, { location: "NOWHERE", product: "MIXER", qty: 5 }] });
  assert.deepEqual(r.body.message.items.map((x: Json) => x.status), ["applied", "refused", "refused"]);
  const ds = await data();
  assert.equal(ds.location_products.find((x: Json) => x.product === "MIXER").on_hand, 44);
  assert.equal(ds.location_products.find((x: Json) => x.product === "MOTOR").on_hand, 0);
  assert.equal(ds.movements.at(-1).qty, -6, "the difference is in the journal");
});

test("a file is tried first: it says what each row would do and saves nothing", async () => {
  const { revision } = (await owner.open(id)).meta;
  const job = { name: "Stock", kind: "stock", source_type: "url", source: "", format: "csv", every: "day", at: "06:00", weekday: 0, enabled: false };
  const r = await owner.do("POST", `/api/companies/${id}/imports/try`, { job, content: "location,product,qty\nPLANT,MIXER,40\nPLANT,KETTLE,3\n" });
  assert.deepEqual(r.body.messages[0].items.map((x: Json) => x.status), ["applied", "refused"], JSON.stringify(r.body));
  assert.equal((await owner.open(id)).meta.revision, revision);
});

test("an import never reads an address inside the server's own network", async () => {
  const job = (source: string) => ({ name: "x", kind: "stock", source_type: "url", source, format: "csv", every: "day", at: "06:00", weekday: 0, enabled: false });
  for (const url of ["http://127.0.0.1/x", "http://localhost/x", "http://169.254.169.254/latest/meta-data", "http://[::1]/x", "http://10.0.0.8/x", "http://2130706433/x", "http://[::ffff:127.0.0.1]/x", "file:///etc/passwd", "http://127.0.0.1.nip.io/x"]) {
    const r = await owner.do("POST", `/api/companies/${id}/imports/try`, { job: job(url), content: null });
    const said = r.status >= 400 ? "refused" : r.body.messages[0].status;
    assert.ok(said === "refused" || said === "failed", `${url}: ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
    assert.ok(!/ECONNREFUSED|answered/.test(JSON.stringify(r.body)), `${url} was contacted`);
  }
});

test("a supplier's link shows that supplier's orders only, and what they confirm reaches the plan", async () => {
  const { ds, po, line } = ordered(), cid = await owner.company(ds);
  const link = async (supplier: string) => (await owner.do("POST", `/api/companies/${cid}/portal-links`, { supplier, days: 30 })).body.token as string;
  const acme = { "x-portal-token": await link("ACME") }, rival = { "x-portal-token": await link("RIVAL") };
  const seen = (await call("GET", "/api/portal", undefined, acme)).body;
  assert.deepEqual(seen.lines.map((l: Json) => [l.order, l.ordered, l.open]), [[line, 30, 30]]);
  assert.deepEqual((await call("GET", "/api/portal", undefined, rival)).body.lines, []);
  assert.equal((await call("GET", `/api/portal/order?po=${po}`, undefined, rival)).status, 404);
  assert.equal((await call("POST", "/api/portal/respond", { lines: [{ order: line, qty: 30, date: "2026-01-12" }] }, rival)).status, 422);
  assert.equal((await call("GET", "/api/portal", undefined, { "x-portal-token": "made-up" })).status, 401);

  const says = await call("POST", "/api/portal/respond", { lines: [{ order: line, qty: 25, date: "2026-01-19" }], reference: "ACK-7" }, acme);
  assert.equal(says.status, 200, JSON.stringify(says.body));
  const now = (await owner.open(cid)).dataset as any, r = now.receipts.find((x: Json) => x.id === line);
  assert.deepEqual([r.confirmed_qty, r.confirmed_date], [25, "2026-01-19"]);
  assert.equal((await owner.do("GET", `/api/companies/${cid}/history`)).body[0].user.includes("Acme"), true, "history says who");
  assert.equal((await call("POST", "/api/portal/dispatch", { lines: [{ order: line, qty: 9999 }] }, acme)).status, 422, "more than ordered");
});

test("goods a supplier sent in two lots are on the way once each, and received once", () => {
  const { ds, line } = ordered(), acme = { supplier: "ACME" };
  // 30 ordered: 18 confirmed for the 12th and 12 for the 19th, 18 of them sent
  const said = applyPortalAction(ds, { ...acme, action: "respond", lines: [{ order: line, parts: [{ date: "2026-01-12", qty: 18 }, { date: "2026-01-19", qty: 12 }] }] }).dataset;
  assert.deepEqual(buildPortalView(said, "ACME").lines[0].confirmations.map((c) => c.qty), [18, 12]);
  const xml = `<DespatchAdvice><cbc:ID>DA-55</cbc:ID><cbc:IssueDate>2026-01-08</cbc:IssueDate><cac:DespatchLine><cbc:DeliveredQuantity>18</cbc:DeliveredQuantity><cac:OrderLineReference><cbc:LineID>${line}</cbc:LineID></cac:OrderLineReference></cac:DespatchLine></DespatchAdvice>`;
  const sent = applyPortalAction(said, { ...acme, action: "message", xml });
  const way = buildPortalView(sent.dataset, "ACME").lines[0];
  assert.deepEqual([way.on_the_way, way.received], [18, 0]);
  assert.throws(() => applyPortalAction(sent.dataset, { ...acme, action: "dispatch", lines: [{ order: line, qty: 13 }] }), /30 ordered/);
  const got = applyPortalAction(sent.dataset, { action: "receive_notice", notice: sent.id }).dataset, after = buildPortalView(got, "ACME");
  assert.deepEqual([after.lines[0].received, after.lines[0].on_the_way, after.notices[0].status], [18, 0, "received"]);
  assert.equal((got as any).location_products.find((x: Json) => x.product === "MOTOR").on_hand, 18);
  assert.throws(() => applyPortalAction(got, { action: "receive_notice", notice: sent.id }));
});

test("a link that was withdrawn stops working", async () => {
  const cid = await owner.company(ordered().ds);
  const { token } = (await owner.do("POST", `/api/companies/${cid}/portal-links`, { supplier: "ACME", days: 30 })).body;
  const [l] = (await owner.do("GET", `/api/companies/${cid}/portal-links`)).body as Json[];
  assert.ok(!JSON.stringify(l).includes(token));
  await owner.do("DELETE", `/api/companies/${cid}/portal-links/${l.id}`);
  assert.equal((await call("GET", "/api/portal", undefined, { "x-portal-token": token })).status, 401);
});

test("an action sent twice is done once, and one worked out on older data is refused", async () => {
  const cid = await owner.company(plant()), { meta } = await owner.open(cid);
  const count = { id: "count-00001", base_revision: meta.revision, posting_date: "2026-01-05", kind: "stock", action: "count", parameters: { location: "PLANT", product: "MIXER", counted: 47, qty: 47 } };
  const url = `/api/companies/${cid}/commands`, first = await owner.do("POST", url, count);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const stock = async () => ((await owner.open(cid)).dataset as any).location_products[0].on_hand;
  assert.equal(await stock(), 47);
  await owner.do("POST", url, count);
  assert.equal((await owner.open(cid)).meta.revision, meta.revision + 1);
  assert.equal((await owner.do("POST", url, { ...count, parameters: { ...count.parameters, counted: 1, qty: 1 } })).status, 409, "the same number for something else");
  assert.equal((await owner.do("POST", url, { ...count, id: "count-00002" })).status, 409, "older data");
  assert.equal((await owner.do("POST", url, { ...count, id: "count-00003", base_revision: meta.revision + 1, kind: "stock", action: "vanish" })).status >= 400, true);
  assert.equal(await stock(), 47);
});

test("the password of a scheduled import is locked where it is kept, and still sent as it was entered", async () => {
  const was = process.env.SCP_STORE_PASSWORD, secret = "Bearer the-other-systems-key";
  try {
    process.env.SCP_STORE_PASSWORD = "a password of the host itself";
    const cid = await owner.company(plant());
    const job = { name: "Stock", kind: "stock", source_type: "url", source: "https://erp.example.com/stock.csv", headers: { Authorization: secret }, format: "csv", every: "day", at: "06:00", enabled: false };
    const made = await owner.do("POST", `/api/companies/${cid}/imports`, job);
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const kept = () => getCompany(cid)!.importJobs[0].headers;
    assert.ok(!JSON.stringify(kept()).includes("the-other-systems-key"));
    assert.deepEqual(unsealAll(kept()), { Authorization: secret });
    const { headers: _, ...same } = job;
    assert.equal((await owner.do("PUT", `/api/companies/${cid}/imports/${made.body.jobs[0].id}`, { ...same, at: "07:00" })).status, 200);
    assert.deepEqual(unsealAll(kept()), { Authorization: secret }, "kept when only the time changes");
    process.env.SCP_STORE_PASSWORD = "another password of the host";
    assert.throws(() => unsealAll(kept()), /Enter the header again/);
  } finally { if (was === undefined) delete process.env.SCP_STORE_PASSWORD; else process.env.SCP_STORE_PASSWORD = was; }
});
