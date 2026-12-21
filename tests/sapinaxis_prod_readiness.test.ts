import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { WebSocket } from "ws";

import { createHttpServer } from "../server.ts";
import { listExamples, getExample } from "../server/examples.ts";
import { assertSafeExternalUrl } from "../server/engine/connectors.ts";
import { postActual } from "../server/engine/execution.ts";
import { createQmLot, recordQmDecision } from "../server/engine/quality.ts";
import { runPlan } from "../server/engine/core.ts";
import { runSchedule } from "../server/engine/schedule.ts";
import { runSop } from "../server/engine/sop.ts";
import { buildVerticalsHub } from "../server/engine/verticals.ts";
import { runValuation } from "../server/engine/analytics.ts";
import { buildAccountingView } from "../server/engine/commercial.ts";
import { runPromise, runInventory } from "../server/engine/planning.ts";
import { getCompanyRecord, updateSessionExpiry } from "../server/state.ts";
import type { Dataset } from "../server/types.ts";

function findNonFinite(val: unknown, path = "$"): string[] {
  const out: string[] = [];
  if (typeof val === "number" && !Number.isFinite(val)) {
    out.push(`${path}=${String(val)}`);
    return out;
  }
  if (Array.isArray(val)) {
    for (let i = 0; i < val.length; i++) {
      out.push(...findNonFinite(val[i], `${path}[${i}]`));
      if (out.length >= 5) break;
    }
  } else if (val && typeof val === "object") {
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      out.push(...findNonFinite(v, `${path}.${k}`));
      if (out.length >= 5) break;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// 1. Adversarial Dataset Fuzzer — 0 crashes & 0 NaN/Infinity across engines
// ---------------------------------------------------------------------------
test("Prod Readiness 1: Adversarial pathological datasets never crash or emit NaN/Infinity", () => {
  const pathological: Record<string, Dataset> = {
    empty: {
      settings: { planning_start: "2026-06-01", horizon_days: 30, currency: "USD" },
    } as Dataset,
    zero_everything: {
      settings: { planning_start: "2026-06-01", horizon_days: 0, currency: "INR" },
      locations: [{ id: "L1", name: "Loc 1", type: "plant" }],
      products: [{ id: "P1", name: "Prod 1", type: "FG", price: 0, standard_cost: 0 }],
      location_products: [{ location: "L1", product: "P1", on_hand: 0 }],
      demand: [{ id: "D1", kind: "sales_order", location: "L1", product: "P1", date: "2026-06-02", qty: 0 }],
    } as Dataset,
    circular_bom: {
      settings: { planning_start: "2026-06-01", horizon_days: 30, currency: "USD" },
      locations: [{ id: "P1", name: "Plant", type: "plant" }],
      products: [
        { id: "A", name: "Part A", type: "FG", price: 100, standard_cost: 50 },
        { id: "B", name: "Part B", type: "SFG", price: 60, standard_cost: 30 },
      ],
      location_products: [
        { location: "P1", product: "A", on_hand: 0 },
        { location: "P1", product: "B", on_hand: 0 },
      ],
      production_sources: [
        { id: "PS-A", location: "P1", product: "A", lead_time_days: 2, components: [{ product: "B", qty: 1 }] },
        { id: "PS-B", location: "P1", product: "B", lead_time_days: 2, components: [{ product: "A", qty: 1 }] },
      ],
      demand: [{ id: "SO-1", kind: "sales_order", location: "P1", product: "A", date: "2026-06-10", qty: 20 }],
    } as unknown as Dataset,
    negative_and_weird: {
      settings: { planning_start: "2026-06-01", horizon_days: 30, currency: "USD" },
      locations: [{ id: "P1", name: "Plant", type: "plant" }],
      products: [{ id: "X1", name: "Item", type: "FG" }],
      location_products: [{ location: "P1", product: "X1", on_hand: -50 }],
      demand: [{ id: "D1", kind: "sales_order", location: "P1", product: "X1", date: "2026-06-05", qty: -10 }],
      lanes: [{ origin: "P1", destination: "P1", modes: [{}] }],
      batches: [{}],
    } as unknown as Dataset,
    overloaded_zero_cap: {
      settings: { planning_start: "2026-06-01", horizon_days: 30, currency: "USD" },
      locations: [{ id: "P1", name: "Plant", type: "plant" }],
      products: [{ id: "X1", name: "Item", type: "FG", price: 100, standard_cost: 60 }],
      location_products: [{ location: "P1", product: "X1", on_hand: 0 }],
      resources: [{ id: "R1", location: "P1", capacity_per_day: 0 }],
      production_sources: [{ id: "PS1", location: "P1", product: "X1", resource: "R1", rate_per_hour: 1 }],
      demand: [{ id: "D1", kind: "sales_order", location: "P1", product: "X1", date: "2026-06-05", qty: 500 }],
    } as unknown as Dataset,
  };

  for (const [name, ds] of Object.entries(pathological)) {
    const outputs = [
      ["plan", runPlan(ds)],
      ["sop", runSop(ds)],
      ["schedule", runSchedule(ds)],
      ["promise", runPromise(ds, "entry")],
      ["inventory", runInventory(ds)],
      ["valuation", runValuation(ds)],
      ["accounting", buildAccountingView(ds)],
      ["verticals", buildVerticalsHub(ds)],
    ] as const;

    for (const [eng, res] of outputs) {
      assert.ok(res && typeof res === "object", `${name}/${eng} must return an object`);
      const bad = findNonFinite(res);
      assert.deepEqual(bad, [], `${name}/${eng} emitted non-finite values: ${bad.join(", ")}`);
    }
  }
});

// ---------------------------------------------------------------------------
// 2. Execution (postActual) & QM (recordQmDecision) Conservation & Boundaries
// ---------------------------------------------------------------------------
test("Prod Readiness 2: postActual rejects non-positive qty, over-delivery, short stock, and double reversal", () => {
  const ds = JSON.parse(JSON.stringify(getExample("chennai_port_pumps")!)) as Dataset;
  // Add a clean test sales order and known stock at P1
  const fg = ds.products!.find((p) => p.type === "FG")!;
  const plant = ds.locations!.find((l) => l.type === "plant")!;
  const cust = ds.locations!.find((l) => l.type === "customer") ?? plant;

  let lp = ds.location_products!.find((x) => x.location === plant.id && x.product === fg.id);
  if (!lp) {
    lp = { location: plant.id, product: fg.id, on_hand: 10 } as NonNullable<Dataset["location_products"]>[number];
    ds.location_products!.push(lp);
  } else {
    lp.on_hand = 10;
  }

  ds.demand!.push({
    id: "SO-BOUND-1",
    kind: "sales_order",
    location: cust.id,
    product: fg.id,
    date: ds.settings!.planning_start,
    qty: 20,
    price: fg.price ?? 100,
  } as NonNullable<Dataset["demand"]>[number]);

  // 1. Zero and negative quantities rejected
  assert.equal(postActual(ds, { action: "deliver", order: "SO-BOUND-1", qty: 0, ship_from: plant.id }).report.ok, false);
  assert.equal(postActual(ds, { action: "deliver", order: "SO-BOUND-1", qty: -5, ship_from: plant.id }).report.ok, false);
  assert.equal(postActual(ds, { action: "deliver", order: "SO-BOUND-1", qty: Number.NaN, ship_from: plant.id }).report.ok, false);
  assert.equal(postActual(ds, { action: "scrap", location: plant.id, product: fg.id, qty: -3 }).report.ok, false);

  // 2. Over-order delivery rejected (> 20 open)
  assert.equal(postActual(ds, { action: "deliver", order: "SO-BOUND-1", qty: 25, ship_from: plant.id }).report.ok, false);

  // 3. Short-stock delivery rejected (avail=10, requested=15)
  const shortRes = postActual(ds, { action: "deliver", order: "SO-BOUND-1", qty: 15, ship_from: plant.id });
  assert.equal(shortRes.report.ok, false);
  assert.ok(shortRes.report.short_orders.some((s) => s.order === "SO-BOUND-1"));

  // 4. Valid partial delivery succeeds (8 <= 10 avail and <= 20 open)
  const okDel = postActual(ds, { action: "deliver", order: "SO-BOUND-1", qty: 8, ship_from: plant.id });
  assert.equal(okDel.report.ok, true);
  const ds2 = okDel.dataset!;
  const afterStock = ds2.location_products!.find((x) => x.location === plant.id && x.product === fg.id)!.on_hand;
  assert.equal(afterStock, 2);

  // 5. Reversing once succeeds and restores stock; reversing the same movement twice is rejected
  const movId = okDel.report.movements[0];
  const rev1 = postActual(ds2, { action: "reverse", movement: movId });
  assert.equal(rev1.report.ok, true);
  const ds3 = rev1.dataset!;
  assert.equal(ds3.location_products!.find((x) => x.location === plant.id && x.product === fg.id)!.on_hand, 10);

  const rev2 = postActual(ds3, { action: "reverse", movement: movId });
  assert.equal(rev2.report.ok, false, "Double reversal of the same movement must be rejected");
});

test("Prod Readiness 3: QM lot creation and usage decisions enforce finite non-negative conservation and closed-lot guard", () => {
  const ds = JSON.parse(JSON.stringify(getExample("chennai_port_pumps")!)) as Dataset;
  const fg = ds.products!.find((p) => p.type === "FG")!;
  const plant = ds.locations!.find((l) => l.type === "plant")!;

  assert.equal(createQmLot(ds, { location: plant.id, product: fg.id, qty: Number.POSITIVE_INFINITY }).ok, false);
  const created = createQmLot(ds, { location: plant.id, product: fg.id, qty: 10, add_stock: true });
  assert.equal(created.ok, true);
  const lotId = created.lot!.id;

  // Negative split rejected
  assert.equal(recordQmDecision(created.dataset, { lot_id: lotId, pass_qty: -2, scrap_qty: 5 }).ok, false);
  // Exceeding remaining rejected
  assert.equal(recordQmDecision(created.dataset, { lot_id: lotId, pass_qty: 8, scrap_qty: 5 }).ok, false);
  // Exact split closes lot
  const closed = recordQmDecision(created.dataset, { lot_id: lotId, pass_qty: 7, scrap_qty: 3 });
  assert.equal(closed.ok, true);
  assert.equal(closed.lot!.status, "closed");
  // Second decision on closed lot rejected
  const second = recordQmDecision(closed.dataset, { lot_id: lotId, pass_qty: 1 });
  assert.equal(second.ok, false);
});

// ---------------------------------------------------------------------------
// 3. Outbound URL Safety Guard (Private/Loopback/Metadata Blocking)
// ---------------------------------------------------------------------------
test("Prod Readiness 4: Scheduled import URL validation blocks loopback, private, and metadata targets", async () => {
  const blocked = [
    "http://169.254.169.254/latest/meta-data/",
    "http://metadata.google.internal/computeMetadata/v1/",
    "http://127.0.0.1:3000/api/health",
    "http://localhost:3000/api/health",
    "http://10.0.0.1/internal",
    "http://172.16.0.5/erp",
    "http://192.168.1.10/feed.json",
    "http://[::1]:3000/",
    "file:///etc/passwd",
    "http://user:pass@example.com/data.json",
  ];
  for (const url of blocked) {
    await assert.rejects(assertSafeExternalUrl(url), `Expected URL to be blocked: ${url}`);
  }
});

// ---------------------------------------------------------------------------
// 4. All 12 Built-in Twins — S&OP Conservation & PP/DS Schedule Integrity
// ---------------------------------------------------------------------------
test("Prod Readiness 5: All 12 built-in twins preserve S&OP demand balance and PP/DS non-overlapping resource schedules", () => {
  const examples = listExamples();
  assert.ok(examples.length >= 12);
  for (const ex of examples) {
    const ds = getExample(ex.name)!;
    const sop = runSop(ds);
    assert.equal(sop.ok, true, `S&OP failed for ${ex.name}`);
    const k = sop.kpis;
    assert.ok(Math.abs(k.demand - (k.sales + k.lost + k.backlog_end)) <= Math.max(2, k.demand * 0.02),
      `S&OP demand conservation mismatch on ${ex.name}: ${JSON.stringify(k)}`);

    const sch = runSchedule(ds);
    assert.equal(sch.ok, true, `PP/DS schedule failed for ${ex.name}`);
    // Verify no two ops on the same resource unit overlap in time
    const byRes = new Map<string, { start: number; end: number; order: string }[]>();
    for (const op of sch.ops ?? []) {
      const rKey = `${op.resource}#${op.unit ?? 0}`;
      const list = byRes.get(rKey) ?? [];
      list.push({ start: op.setup_start, end: op.end, order: op.order });
      byRes.set(rKey, list);
    }
    for (const [rKey, list] of byRes.entries()) {
      list.sort((a, b) => a.start - b.start);
      for (let i = 1; i < list.length; i++) {
        assert.ok(
          list[i].start >= list[i - 1].end - 1e-4,
          `PP/DS overlap on ${ex.name} resource ${rKey}: ${list[i - 1].order} (${list[i - 1].end}) > ${list[i].order} (${list[i].start})`,
        );
      }
    }
  }
});

// ---------------------------------------------------------------------------
// 5. End-to-End Live HTTP & WebSocket Security Integration Suite
// ---------------------------------------------------------------------------
test("Prod Readiness 6: HTTP RBAC, API key scopes, supplier portal isolation, CSRF, session expiry, revision cap, and WS auth", async () => {
  const server = createHttpServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  const uniq = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

  const reqJson = async (
    method: string,
    p: string,
    opts: { body?: unknown; token?: string; cookie?: string; headers?: Record<string, string> } = {},
  ) => {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (opts.body !== undefined) headers["content-type"] = "application/json";
    if (opts.token) headers["authorization"] = `Bearer ${opts.token}`;
    if (opts.cookie) headers["cookie"] = opts.cookie;
    const res = await fetch(`${base}${p}`, {
      method,
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const text = await res.text();
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: res.status, headers: res.headers, json };
  };

  const extractSessionCookie = (headers: Headers): string => {
    const raw = headers.get("set-cookie") || "";
    const m = raw.match(/scp_session=([^;]+)/);
    return m ? decodeURIComponent(m[1]) : "";
  };

  try {
    // Sign up Owner, Viewer, and Outsider
    const ownerRes = await reqJson("POST", "/api/auth/signup", {
      body: { email: `owner-${uniq}@test.local`, name: "Owner User", password: "StrongPassword!1234" },
    });
    assert.equal(ownerRes.status, 200);
    const ownerTok = extractSessionCookie(ownerRes.headers);
    assert.ok(ownerTok);

    const viewerRes = await reqJson("POST", "/api/auth/signup", {
      body: { email: `viewer-${uniq}@test.local`, name: "Viewer User", password: "StrongPassword!1234" },
    });
    assert.equal(viewerRes.status, 200);
    const viewerTok = extractSessionCookie(viewerRes.headers);

    const outsiderRes = await reqJson("POST", "/api/auth/signup", {
      body: { email: `outsider-${uniq}@test.local`, name: "Outsider User", password: "StrongPassword!1234" },
    });
    assert.equal(outsiderRes.status, 200);
    const outsiderTok = extractSessionCookie(outsiderRes.headers);

    // Verify SCP_SIGNUP=closed blocks new signups once a user exists
    const prevSignupEnv = process.env.SCP_SIGNUP;
    process.env.SCP_SIGNUP = "closed";
    try {
      const closedSignup = await reqJson("POST", "/api/auth/signup", {
        body: { email: `blocked-${uniq}@test.local`, name: "Blocked", password: "StrongPassword!1234" },
      });
      assert.equal(closedSignup.status, 400);
    } finally {
      if (prevSignupEnv === undefined) delete process.env.SCP_SIGNUP;
      else process.env.SCP_SIGNUP = prevSignupEnv;
    }

    // Build a company with 2 distinct suppliers (SUP_A, SUP_B) and 2 POs
    const ds = JSON.parse(JSON.stringify(getExample("chennai_port_pumps")!)) as Dataset;
    ds.locations = [
      ...(ds.locations ?? []),
      { id: "SUP_ISO_A", name: "Supplier Alpha", type: "supplier" } as NonNullable<Dataset["locations"]>[number],
      { id: "SUP_ISO_B", name: "Supplier Beta", type: "supplier" } as NonNullable<Dataset["locations"]>[number],
    ];
    const prodId = ds.products![0].id;
    const plantId = ds.locations!.find((l) => l.type === "plant")!.id;
    ds.purchase_orders = [
      ...(ds.purchase_orders ?? []),
      { id: "PO-ISO-A", supplier: "SUP_ISO_A", order_date: ds.settings!.planning_start, currency: "INR" } as NonNullable<Dataset["purchase_orders"]>[number],
      { id: "PO-ISO-B", supplier: "SUP_ISO_B", order_date: ds.settings!.planning_start, currency: "INR" } as NonNullable<Dataset["purchase_orders"]>[number],
    ];
    ds.receipts = [
      ...(ds.receipts ?? []),
      { id: "REC-ISO-A", kind: "purchase", po: "PO-ISO-A", source: "SUP_ISO_A", location: plantId, product: prodId, qty: 100, ordered_qty: 100, due_date: ds.settings!.planning_start } as NonNullable<Dataset["receipts"]>[number],
      { id: "REC-ISO-B", kind: "purchase", po: "PO-ISO-B", source: "SUP_ISO_B", location: plantId, product: prodId, qty: 200, ordered_qty: 200, due_date: ds.settings!.planning_start } as NonNullable<Dataset["receipts"]>[number],
    ];

    const coRes = await reqJson("POST", "/api/companies", { token: ownerTok, body: { dataset: ds, note: "prod test" } });
    assert.equal(coRes.status, 200);
    const cid = (coRes.json as { id: string }).id;

    // Invite viewer user as read-only viewer
    const invRes = await reqJson("POST", `/api/companies/${cid}/members`, {
      token: ownerTok,
      body: { email: `viewer-${uniq}@test.local`, role: "viewer" },
    });
    assert.equal(invRes.status, 200);

    // 5a. Outsider gets 404 on company routes
    assert.equal((await reqJson("GET", `/api/companies/${cid}`, { token: outsiderTok })).status, 404);
    assert.equal((await reqJson("GET", `/api/companies/${cid}/keys`, { token: outsiderTok })).status, 404);

    // 5b. Viewer can read company, but receives 403 on ALL mutating company & ERP endpoints
    assert.equal((await reqJson("GET", `/api/companies/${cid}`, { token: viewerTok })).status, 200);
    assert.equal((await reqJson("PUT", `/api/companies/${cid}`, { token: viewerTok, body: { dataset: ds, base_revision: 1 } })).status, 403);
    assert.equal((await reqJson("POST", `/api/companies/${cid}/keys`, { token: viewerTok, body: { name: "hack", role: "planner" } })).status, 403);
    assert.equal((await reqJson("POST", `/api/companies/${cid}/portal-links`, { token: viewerTok, body: { supplier: "SUP_ISO_A" } })).status, 403);
    assert.equal((await reqJson("POST", `/api/companies/${cid}/imports`, { token: viewerTok, body: { name: "bad", kind: "orders" } })).status, 403);
    assert.equal((await reqJson("POST", `/api/companies/${cid}/commands`, { token: viewerTok, body: { kind: "test" } })).status, 403);
    assert.equal((await reqJson("POST", `/api/companies/${cid}/restore`, { token: viewerTok, body: { revision: 1 } })).status, 403);
    assert.equal((await reqJson("POST", `/api/companies/${cid}/merge`, { token: viewerTok, body: { dataset: ds, base_revision: 1 } })).status, 403);
    assert.equal((await reqJson("POST", `/api/companies/${cid}/mail`, { token: viewerTok, body: { to: "a@b.c" } })).status, 403);
    assert.equal((await reqJson("DELETE", `/api/companies/${cid}`, { token: viewerTok })).status, 403);
    assert.equal((await reqJson("POST", `/api/companies/${cid}/erp/stock`, { token: viewerTok, body: { items: [] } })).status, 403);
    assert.equal((await reqJson("GET", `/api/companies/${cid}/erp/purchase-orders`, { token: viewerTok })).status, 200);

    // 5c. Viewer API key can read ERP collections, cannot write ERP collections, and __proto__ collection is rejected
    const vKeyRes = await reqJson("POST", `/api/companies/${cid}/keys`, {
      token: ownerTok,
      body: { name: "ReadOnlyKey", role: "viewer" },
    });
    assert.equal(vKeyRes.status, 200);
    const viewerApiKey = (vKeyRes.json as { token: string }).token;
    assert.equal((await reqJson("GET", `/api/companies/${cid}/erp/records/products`, { headers: { "x-api-key": viewerApiKey } })).status, 200);
    assert.equal((await reqJson("GET", `/api/companies/${cid}/erp/records/__proto__`, { headers: { "x-api-key": viewerApiKey } })).status, 400);
    assert.equal((await reqJson("POST", `/api/companies/${cid}/erp/orders`, { headers: { "x-api-key": viewerApiKey }, body: { items: [] } })).status, 403);
    assert.equal((await reqJson("POST", `/api/companies/${cid}/erp/stock`, { headers: { "x-api-key": viewerApiKey }, body: { items: [] } })).status, 403);

    // 5d. Supplier A portal link CANNOT download or confirm/dispatch Supplier B's POs
    const linkRes = await reqJson("POST", `/api/companies/${cid}/portal-links`, {
      token: ownerTok,
      body: { supplier: "SUP_ISO_A", days: 30 },
    });
    assert.equal(linkRes.status, 200);
    const supAToken = (linkRes.json as { token: string }).token;

    // Own PO works
    const ownXml = await reqJson("GET", `/api/portal/order?po=PO-ISO-A`, { headers: { "x-portal-token": supAToken } });
    assert.equal(ownXml.status, 200);
    // Other supplier's PO is rejected!
    const foreignXml = await reqJson("GET", `/api/portal/order?po=PO-ISO-B`, { headers: { "x-portal-token": supAToken } });
    assert.equal(foreignXml.status, 404);
    // Other supplier's receipt confirm & dispatch are rejected!
    const foreignConfirm = await reqJson("POST", "/api/portal/respond", {
      headers: { "x-portal-token": supAToken },
      body: { lines: [{ order: "REC-ISO-B", qty: 50, date: ds.settings!.planning_start }] },
    });
    assert.equal(foreignConfirm.status, 400);
    const foreignDispatch = await reqJson("POST", "/api/portal/dispatch", {
      headers: { "x-portal-token": supAToken },
      body: { lines: [{ order: "REC-ISO-B", qty: 50 }] },
    });
    assert.equal(foreignDispatch.status, 400);

    // 5e. Cross-origin cookie-auth mutation blocked by CSRF origin guard
    const csrfBlocked = await reqJson("POST", `/api/companies/${cid}/commands`, {
      cookie: `scp_session=${encodeURIComponent(ownerTok)}`,
      headers: { origin: "https://evil.example.com" },
      body: { kind: "csrf-test" },
    });
    assert.equal(csrfBlocked.status, 403);

    // 5f. Revision snapshot cap keeps <= 50 snapshots after 55 commits
    for (let i = 0; i < 55; i++) {
      const rec = getCompanyRecord(cid)!;
      const saveRes = await reqJson("PUT", `/api/companies/${cid}`, {
        token: ownerTok,
        body: { dataset: rec.dataset, base_revision: rec.revision, note: `rev-${i}` },
      });
      assert.equal(saveRes.status, 200);
    }
    assert.ok(getCompanyRecord(cid)!.revisions.size <= 50, "Revision map must stay capped at 50");

    // 5g. WebSocket room isolation: outsider cannot join company room; member can
    const wsOutsider = new WebSocket(`ws://127.0.0.1:${port}/ws/collab`, {
      headers: { authorization: `Bearer ${outsiderTok}` },
    });
    const outsiderMsg = await new Promise<Record<string, unknown>>((resolve, reject) => {
      wsOutsider.once("open", () => {
        wsOutsider.send(JSON.stringify({ type: "join", room: `company:${cid}`, clientId: "out-1", name: "Outsider" }));
      });
      wsOutsider.once("message", (d) => resolve(JSON.parse(String(d))));
      wsOutsider.once("error", reject);
    });
    wsOutsider.close();
    assert.equal(outsiderMsg.type, "error");

    const wsOwner = new WebSocket(`ws://127.0.0.1:${port}/ws/collab`, {
      headers: { authorization: `Bearer ${ownerTok}` },
    });
    const ownerMsg = await new Promise<Record<string, unknown>>((resolve, reject) => {
      wsOwner.once("open", () => {
        wsOwner.send(JSON.stringify({ type: "join", room: `company:${cid}`, clientId: "own-1", name: "Owner" }));
      });
      wsOwner.once("message", (d) => resolve(JSON.parse(String(d))));
      wsOwner.once("error", reject);
    });
    wsOwner.close();
    assert.equal(ownerMsg.type, "presence:state");

    // 5h. Expired session token is rejected with 401
    assert.equal(updateSessionExpiry(outsiderTok, new Date(Date.now() - 60_000).toISOString()), true);
    const expiredMe = await reqJson("GET", "/api/auth/me", { token: outsiderTok });
    assert.equal(expiredMe.status, 401);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
