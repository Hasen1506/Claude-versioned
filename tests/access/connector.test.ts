/** Claude asks about a company with a key, and can change nothing. */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { call, Person, start, stop, type Answer, type Json } from "./app.ts";
import { plant } from "./plant.ts";

let owner: Person, id: string, key: string, kid: string;
before(async () => {
  await start();
  owner = await Person.new("Owner");
  id = await owner.company(plant());
  const made = (await owner.do("POST", `/api/companies/${id}/keys`, { name: "Claude", role: "viewer" })).body;
  [key, kid] = [made.token, made.id];
});
after(stop);
const at = (company = id) => `/api/companies/${company}/erp/mcp`;
const say = (method: string, params: Json = {}, headers: Record<string, string> = {}, company = id) =>
  call("POST", at(company), { jsonrpc: "2.0", id: 7, method, params }, { authorization: `Bearer ${key}`, accept: "application/json, text/event-stream", ...headers });
const ask = async (name: string, args: Json = {}): Promise<Json> => {
  const r = await say("tools/call", { name, arguments: args }, { "mcp-protocol-version": "2025-11-25" });
  assert.equal(r.status, 200);
  assert.equal(r.body.result.isError, false, r.body.result.content[0].text);
  assert.deepEqual(JSON.parse(r.body.result.content[0].text), r.body.result.structuredContent, "the text and the data say the same");
  return r.body.result.structuredContent;
};

test("an older client begins with initialize, hears the tools, and every one of them only reads", async () => {
  const hello = await say("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1" } });
  assert.deepEqual([hello.status, hello.body.id, hello.body.result.protocolVersion], [200, 7, "2025-06-18"]);
  assert.equal((await say("initialize", { protocolVersion: "1999-01-01" })).body.result.protocolVersion, "2025-11-25", "a version it doesn't know gets the newest of that kind");
  const heard = await call("POST", at(), { jsonrpc: "2.0", method: "notifications/initialized" }, { "x-api-key": key });
  assert.deepEqual([heard.status, heard.body], [202, ""]);
  assert.deepEqual((await say("ping")).body.result, {});
  const { tools } = (await say("tools/list")).body.result;
  assert.ok(tools.length >= 6);
  for (const t of tools) assert.deepEqual([t.name, t.annotations.readOnlyHint, t.annotations.destructiveHint], [t.name, true, false]);
  assert.equal((await say("resources/list")).body.error.code, -32601);
  assert.equal((await call("GET", at(), undefined, { "x-api-key": key })).status, 405, "there is no stream to listen to");
});

test("a client of 2026-07-28 says its version each time, in the message and in the headers alike", async () => {
  const V = "2026-07-28", meta = { _meta: { "io.modelcontextprotocol/protocolVersion": V } };
  const now = (method: string, params: Json = {}, h: Record<string, string> = {}) => say(method, { ...params, ...meta }, { "mcp-protocol-version": V, "mcp-method": method, ...h });
  const met = (await now("server/discover")).body.result;
  assert.ok(met.supportedVersions.includes(V) && met.capabilities.tools && met.resultType === "complete");
  assert.equal((await now("tools/list")).body.result.resultType, "complete");
  const got = await now("tools/call", { name: "what_to_buy", arguments: {} }, { "mcp-name": `=?base64?${Buffer.from("what_to_buy").toString("base64")}?=` });
  assert.equal(got.body.result.structuredContent.orders_to_place_now, 1);
  const off = await now("tools/call", { name: "what_to_buy" }, { "mcp-name": "week_summary" });
  assert.deepEqual([off.status, off.body.error.code], [400, -32020]);
  assert.equal((await now("tools/list", {}, { "mcp-method": "ping" })).body.error.code, -32020);
  const gone = await now("initialized/x");
  assert.deepEqual([gone.status, gone.body.error.code], [404, -32601]);
  const future = await say("tools/list", {}, { "mcp-protocol-version": "2030-01-01" });
  assert.deepEqual([future.status, future.body.error.code, future.body.error.data.supported[0]], [400, -32022, V]);
});

test("without a key of this company there is no answer, and nothing says whether the company exists", async () => {
  const body = { jsonrpc: "2.0", id: 1, method: "tools/list" }, other = await owner.company(plant());
  const tries: Answer[] = [await call("POST", at(), body), await call("POST", at(), body, { "x-api-key": "scp_ak_wrong" }), await call("POST", `${at()}?key=${key}`, body),
    await call("POST", at(), body, { authorization: `Bearer ${owner.token}` }), await say("tools/list", {}, {}, other), await say("tools/list", {}, {}, "co_none")];
  assert.deepEqual(tries.map((r) => r.status), [401, 401, 401, 401, 401, 401]);
  assert.equal(new Set(tries.map((r) => r.body.detail)).size, 1);
  assert.equal((await call("POST", at(), body, { "x-api-key": key, origin: "https://elsewhere.example" })).status, 403, "a page of another site can't ask either");
});

test("what to buy: 80 mixers wanted and 50 in stock, so 30 are made, and that takes 30 motors at 10", async () => {
  const r = await ask("what_to_buy");
  assert.deepEqual([r.company, r.currency, r.plan_starts, r.orders, r.value_to_order_now], ["Test Plant", "INR", "2026-01-05", 1, 300]);
  const [o] = r.rows;
  assert.deepEqual([o.product, o.product_name, o.qty, o.supplier.name, o.price, o.value, o.order_now], ["MOTOR", "Motor", 30, "Acme", 10, 300, true]);
  assert.deepEqual([o.why.in_stock, o.why.on_order, o.why.for_demand], [0, 0, 30]);
  assert.match(r.old_figures, /Say so/, "a plan of January 2026 is not this week's");
  assert.equal((await ask("what_to_buy", { product: "mixer" })).orders, 0, "mixers are made, not bought");
  assert.equal((await ask("week_summary")).value_to_order_now, 300);
});

test("stock, customer orders and a possible order are answered with names and codes", async () => {
  const stock = await ask("stock_and_sales", { product: "blend" });
  assert.deepEqual(stock.rows.map((r: Json) => [r.product, r.place.name, r.in_stock]), [["BLENDER", "Plant", 20]]);
  const paceStock = await owner.company({
    ...plant(),
    history: [{ location: "SHOP", product: "MIXER", date: "2026-01-01", qty: 10, period_days: 1, from_journal: false }],
    receipts: [{ id: "PO-LATE", kind: "purchase", location: "PLANT", product: "MIXER", qty: 10, due_date: "2026-01-02", source: "PU" }],
  });
  const paceKey = (await owner.do("POST", `/api/companies/${paceStock}/keys`, { name: "Pace", role: "viewer" })).body.token as string;
  const paceRes = await call("POST", at(paceStock), { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "stock_and_sales", arguments: { product: "mixer" } } }, { "x-api-key": paceKey, "mcp-protocol-version": "2025-11-25" });
  assert.equal(paceRes.body.result.isError, false);
  const mixerRow = paceRes.body.result.structuredContent.rows.find((r: Json) => r.product === "MIXER" && "replenishment_status" in r);
  assert.equal(mixerRow?.replenishment_status, "next_delivery_overdue");
  const orders = await ask("customer_orders", { search: "shop" });
  assert.deepEqual(orders.rows.map((r: Json) => [r.order, r.customer.name, r.qty, r.wanted]), [["SO-00001", "Shop", 80, "2026-01-20"]]);
  assert.equal((await ask("customer_orders", { search: "nobody" })).orders, 0);
  // 20 blenders in stock, none made or bought: of 25, 20 can come and 5 have no day
  const may = await ask("can_we_deliver", { customer: "SHOP", product: "blender", qty: 25, date: "2026-01-20" });
  assert.deepEqual([may.qty, may.can_be_delivered.reduce((t: number, l: Json) => t + l.qty, 0), may.qty_without_a_date], [25, 20, 5]);
});

test("a question that can't be answered is refused in words, and nothing is made up", async () => {
  const no = async (name: string, args: Json) => { const r = (await say("tools/call", { name, arguments: args })).body.result; assert.equal(r.isError, true); assert.equal(r.structuredContent, undefined); return r.content[0].text as string; };
  assert.match(await no("what_to_buy", { product: "kettle" }), /No product is called “kettle”.*Mixer \(MIXER\)/);
  assert.match(await no("what_to_buy", { days: -1 }), /0 to 365/);
  assert.match(await no("what_to_buy", { days: "7" }), /must be a number/);
  assert.match(await no("what_to_buy", { weeks: 2 }), /does not know “weeks”/);
  assert.match(await no("can_we_deliver", { customer: "shop", product: "MIXER", qty: 5, date: "2026-02-30" }), /day of the calendar/);
  assert.match(await no("can_we_deliver", { customer: "other", product: "MIXER", qty: 0, date: "2026-02-03" }), /more than zero/);
  assert.match(await no("can_we_deliver", { customer: "o", product: "MIXER", qty: 1, date: "2026-02-03" }), /more than one customer/);
  assert.equal((await say("tools/call", { name: "delete_everything", arguments: {} })).body.error.code, -32602);
  assert.equal((await call("POST", at(), [], { "x-api-key": key })).status, 400);
});

test("no question changes the company, not even with a planner's key, and a withdrawn key is shut out", async () => {
  const before = await owner.open(id), strong = (await owner.do("POST", `/api/companies/${id}/keys`, { name: "ERP", role: "planner" })).body.token;
  for (const t of (await say("tools/list")).body.result.tools as Json[]) {
    const args = t.name === "can_we_deliver" ? { customer: "SHOP", product: "MIXER", qty: 5, date: "2026-02-03" } : {};
    assert.equal((await say("tools/call", { name: t.name, arguments: args }, { authorization: `Bearer ${strong}` })).body.result.isError, false, t.name);
  }
  const then = await owner.open(id);
  assert.equal(then.meta.revision, before.meta.revision);
  assert.deepEqual(then.dataset, before.dataset);
  assert.ok((await owner.do("GET", `/api/companies/${id}/keys`)).body.find((k: Json) => k.id === kid).last_used, "the owner sees that the key is in use");
  await owner.do("DELETE", `/api/companies/${id}/keys/${kid}`);
  assert.equal((await say("tools/list")).status, 401);
});

test("overly long search arguments and oversized MCP bodies are rejected", async () => {
  const fresh = (await owner.do("POST", `/api/companies/${id}/keys`, { name: "Guard", role: "viewer" })).body.token as string;
  const tooLong = await call("POST", at(), { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "what_to_buy", arguments: { product: "a".repeat(250) } } }, { "x-api-key": fresh });
  assert.equal(tooLong.status, 200);
  assert.equal(tooLong.body.result.isError, true);
  assert.match(tooLong.body.result.content[0].text, /200 characters or fewer/);
  const big = await call("POST", at(), { jsonrpc: "2.0", id: 10, method: "tools/list", params: { pad: "x".repeat(1_100_000) } }, { "x-api-key": fresh });
  assert.equal(big.status, 413);
});
