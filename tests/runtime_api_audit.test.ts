/** Anti-regression tests for Wave 1 runtime, API, realtime, storage, and ops audit fixes. */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import zlib from "node:zlib";
import { WebSocket } from "ws";
import { createApp, createHttpServer, validateEnv } from "../server.ts";
import { clientIp, inlineScriptHashes, parseTrustProxy } from "../server/api/request.ts";
import { diskFiles, memoryFiles, releaseDiskLock } from "../server/files.ts";
import { APPEND_PART, split } from "../server/firestore.ts";
import { plant } from "./access/plant.ts";

const root = path.resolve(import.meta.dirname, "..");
const PASSWORD = "correct horse battery";

function listen(server: http.Server): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    });
  });
}
function close(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}
async function rawReq(base: string, method: string, reqPath: string, body?: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const u = new URL(reqPath, base);
    const req = http.request(
      { host: u.hostname, port: u.port, path: u.pathname + u.search, method, headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (d: Buffer) => chunks.push(d));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}
async function spawnServer(env: Record<string, string>) {
  const probe = http.createServer();
  const url = await listen(probe);
  const port = new URL(url).port;
  await close(probe);
  const child = spawn(process.execPath, ["-e", `import("./server.ts").then((m) => m.run())`], {
    cwd: root,
    stdio: "pipe",
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", PORT: port, SCP_DISABLE_PERSIST: "1", SCP_THREADS: "1", ...env },
  });
  let out = "";
  for (const s of [child.stdout!, child.stderr!]) s.on("data", (d) => { out += String(d); });
  for (let i = 0; i < 200; i++) {
    if (child.exitCode !== null) throw new Error(`server exited early: ${out}`);
    try {
      const r = await fetch(`${url}/api/health`);
      if (r.status) return { url, stop: async () => { child.kill("SIGTERM"); await new Promise((r) => child.once("exit", r)); } };
    } catch { /* wait */ }
    await new Promise((r) => setTimeout(r, 50));
  }
  child.kill("SIGKILL");
  throw new Error(`server did not start: ${out}`);
}

let server: http.Server;
let base: string;
let ownerToken = "";
let plannerToken = "";
let companyId = "";

before(async () => {
  delete process.env.SCP_TRUST_PROXY;
  delete process.env.SCP_REQUIRE_SIGNIN;
  server = createHttpServer();
  base = await listen(server);
  const ownerRes = await rawReq(base, "POST", "/api/auth/signup", JSON.stringify({ email: "rt-owner@example.com", name: "Owner", password: PASSWORD }), { "content-type": "application/json" });
  assert.equal(ownerRes.status, 200, ownerRes.body);
  ownerToken = (JSON.parse(ownerRes.body) as { token: string }).token;
  const plannerRes = await rawReq(base, "POST", "/api/auth/signup", JSON.stringify({ email: "rt-planner@example.com", name: "Planner", password: PASSWORD }), { "content-type": "application/json" });
  assert.equal(plannerRes.status, 200, plannerRes.body);
  plannerToken = (JSON.parse(plannerRes.body) as { token: string }).token;
  const coRes = await rawReq(base, "POST", "/api/companies", JSON.stringify({ dataset: plant(), note: "init" }), { "content-type": "application/json", authorization: `Bearer ${ownerToken}` });
  assert.equal(coRes.status, 200, coRes.body);
  companyId = (JSON.parse(coRes.body) as { id: string }).id;
  const invRes = await rawReq(base, "POST", `/api/companies/${companyId}/members`, JSON.stringify({ email: "rt-planner@example.com", role: "planner" }), { "content-type": "application/json", authorization: `Bearer ${ownerToken}` });
  assert.equal(invRes.status, 200, invRes.body);
  const invMembers = JSON.parse(invRes.body) as { email: string; invite_link: string | null }[];
  const invLink = invMembers.find((m) => m.email === "rt-planner@example.com")?.invite_link ?? "";
  const invToken = invLink.split("/invite/")[1] ?? "";
  assert.ok(invToken, `expected invite link, got ${invRes.body}`);
  const accRes = await rawReq(base, "POST", "/api/auth/invites/accept", JSON.stringify({ token: invToken }), { "content-type": "application/json", authorization: `Bearer ${plannerToken}` });
  assert.equal(accRes.status, 200, accRes.body);
});
after(async () => { await close(server); });

test("RT-1: SCP_TRUST_PROXY defaults to false and blocks spoofed X-Forwarded-Host and X-Forwarded-For", async () => {
  assert.equal(parseTrustProxy(undefined), false);
  process.env.K_SERVICE = "on Google Cloud Run";
  try { assert.deepEqual([parseTrustProxy(undefined), parseTrustProxy("0"), parseTrustProxy("2")], [1, false, 2]); } finally { delete process.env.K_SERVICE; }
  assert.equal(parseTrustProxy("0"), false);
  assert.equal(parseTrustProxy("false"), false);
  assert.equal(parseTrustProxy("true"), true);
  assert.equal(parseTrustProxy("2"), 2);
  assert.equal(parseTrustProxy("loopback"), "loopback");
  assert.throws(() => parseTrustProxy("-1"), /non-negative/);

  const fakeReq = { socket: { remoteAddress: "10.0.0.1" }, headers: { "x-forwarded-for": "203.0.113.9, 198.51.100.7" } } as unknown as http.IncomingMessage;
  assert.equal(clientIp(fakeReq, undefined, false), "10.0.0.1");
  assert.equal(clientIp(fakeReq, undefined, 1), "198.51.100.7");

  const spoofOrigin = await rawReq(base, "POST", "/api/auth/signin", JSON.stringify({ email: "rt-owner@example.com", password: "wrong" }), {
    "content-type": "application/json",
    origin: "https://evil.example.com",
    "x-forwarded-host": "evil.example.com",
  });
  assert.equal(spoofOrigin.status, 403);

  const statuses: number[] = [];
  for (let i = 1; i <= 12; i++) {
    const r = await rawReq(base, "POST", "/api/auth/signin", JSON.stringify({ email: "xff-victim@example.com", password: "wrong-password" }), {
      "content-type": "application/json",
      "x-forwarded-for": `203.0.113.${i}`,
    });
    statuses.push(r.status);
  }
  assert.equal(statuses.slice(0, 10).every((s) => s === 401), true, `first 10 should be 401: ${statuses}`);
  assert.equal(statuses[10], 429, `11th spoofed XFF login should hit 429: ${statuses}`);
  assert.equal(statuses[11], 429);
});

test("BS-15: compression disabled case-insensitively on auth and secret-issuing company routes", async () => {
  const authRes = await rawReq(base, "GET", "/API/auth/config", undefined, { "accept-encoding": "gzip" });
  assert.equal(authRes.headers["content-encoding"], undefined);
  assert.doesNotMatch(String(authRes.headers.vary ?? ""), /accept-encoding/i);

  const keyRes = await rawReq(base, "POST", `/api/companies/${companyId}/keys`, JSON.stringify({ name: "TestKey", role: "viewer" }), {
    "content-type": "application/json",
    "accept-encoding": "gzip",
    authorization: `Bearer ${ownerToken}`,
  });
  assert.equal(keyRes.status, 200, keyRes.body);
  assert.equal(keyRes.headers["content-encoding"], undefined);
  assert.doesNotMatch(String(keyRes.headers.vary ?? ""), /accept-encoding/i);

  const portalRes = await rawReq(base, "GET", `/api/companies/${companyId}/portal-links`, undefined, {
    "accept-encoding": "gzip",
    authorization: `Bearer ${ownerToken}`,
  });
  assert.equal(portalRes.status, 200);
  assert.equal(portalRes.headers["content-encoding"], undefined);
});

test("BS-15 & RT-5: SCP_REQUIRE_SIGNIN=1 closes /api/HEALTH and rejects unauth WS upgrade with 401", async () => {
  const s = await spawnServer({ SCP_REQUIRE_SIGNIN: "1", SCP_SIGNUP: "open" });
  try {
    const okHealth = await fetch(`${s.url}/api/health`);
    assert.equal(okHealth.status, 200);
    const upperHealth = await fetch(`${s.url}/api/HEALTH`);
    assert.equal(upperHealth.status, 401);

    const wsStatus = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`${s.url.replace("http", "ws")}/ws/collab`);
      ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
      ws.on("open", () => { ws.close(); resolve(101); });
      ws.on("error", (err) => reject(err));
    });
    assert.equal(wsStatus, 401);
  } finally {
    await s.stop();
  }
});

test("BS-14: cursor:page is rejected and socket evicted after signout", async () => {
  const sRes = await rawReq(base, "POST", "/api/auth/signin", JSON.stringify({ email: "rt-owner@example.com", password: PASSWORD }), { "content-type": "application/json" });
  const wsTok = (JSON.parse(sRes.body) as { token: string }).token;
  const ws = new WebSocket(`${base.replace("http", "ws")}/ws/collab`, { headers: { authorization: `Bearer ${wsTok}` } });
  const messages: Record<string, unknown>[] = [];
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  ws.on("message", (raw) => messages.push(JSON.parse(String(raw)) as Record<string, unknown>));
  ws.send(JSON.stringify({ type: "join", room: `co:${companyId}`, clientId: "tab-1", page: "home" }));
  await new Promise((r) => setTimeout(r, 120));
  assert.ok(messages.some((m) => m.type === "presence:state"), `expected presence:state, got ${JSON.stringify(messages)}`);

  const before = messages.length;
  const outRes = await rawReq(base, "POST", "/api/auth/signout", "{}", { "content-type": "application/json", authorization: `Bearer ${wsTok}` });
  assert.equal(outRes.status, 200);

  const closed = await new Promise<{ code: number }>((resolve) => {
    ws.once("close", (code) => resolve({ code }));
    ws.send(JSON.stringify({ type: "cursor:page", page: "after-logout" }));
  });
  assert.equal(closed.code, 4401);
  assert.equal(messages.slice(before).some((m) => m.type === "presence:state"), false);
});

test("RT-6: emits hardened CSP with inline script hash and sends HSTS only over HTTPS", async () => {
  const page = await rawReq(base, "GET", "/");
  const csp = String(page.headers["content-security-policy"] ?? "");
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /script-src 'self'/);
  assert.match(csp, /script-src [^;]*https:\/\/apis\.google\.com/);
  assert.match(csp, /frame-src 'self' https:\/\/[a-z0-9.-]+\.firebaseapp\.com/);
  assert.match(csp, /style-src 'self' 'unsafe-inline'/);
  assert.match(csp, /object-src 'none'/);
  assert.match(csp, /base-uri 'self'/);
  assert.equal(page.headers["strict-transport-security"], undefined);
  for (const h of inlineScriptHashes(page.body)) assert.ok(csp.includes(h), `missing inline hash ${h} in ${csp}`);

  process.env.SCP_TRUST_PROXY = "1";
  const proxied = createApp();
  const ps = http.createServer(proxied);
  const pbase = await listen(ps);
  try {
    const httpsRes = await rawReq(pbase, "GET", "/api/health", undefined, { "x-forwarded-proto": "https" });
    assert.match(String(httpsRes.headers["strict-transport-security"] ?? ""), /max-age=31536000/);
  } finally {
    delete process.env.SCP_TRUST_PROXY;
    await close(ps);
  }
});

test("RT-7: 10 MB text/csv limit reports 10 MB instead of hardcoded 50 MB", async () => {
  const bigCsv = "a,b\n" + "x".repeat(10 * 1024 * 1024 + 4096);
  const res = await rawReq(base, "POST", "/api/validate", bigCsv, { "content-type": "text/csv" });
  assert.equal(res.status, 413);
  assert.match(res.body, /\(10 MB\)/);
  assert.doesNotMatch(res.body, /50 MB/);
});

test("RT-9: validateEnv rejects bad PORT and SCP_THREADS with clear errors", () => {
  assert.throws(() => validateEnv({ PORT: "abc" }), /Invalid PORT/);
  assert.throws(() => validateEnv({ PORT: "0" }), /Invalid PORT/);
  assert.throws(() => validateEnv({ PORT: "70000" }), /Invalid PORT/);
  assert.throws(() => validateEnv({ SCP_THREADS: "0" }), /Invalid SCP_THREADS/);
  assert.throws(() => validateEnv({ SCP_TRUST_PROXY: "-1" }), /Invalid SCP_TRUST_PROXY/);

  const badCli = spawnSync(process.execPath, ["server.ts"], { cwd: root, env: { ...process.env, PORT: "abc" }, encoding: "utf8", timeout: 10_000 });
  assert.equal(badCli.status, 1);
  assert.match(badCli.stderr, /Invalid PORT/);
});

test("BS-18: adaptive gzip chunk sizing, anchored ~a regex, exact remove, lockfile, and NDJSON newline repair", () => {
  const mixed = Buffer.concat([Buffer.alloc(4 * 1024 * 1024, 0), crypto.randomBytes(1_100_000)]);
  const parts = split("companies/co/workspace.json", mixed);
  assert.ok(parts.length >= 2);
  for (const p of parts) {
    const gzLen = zlib.gzipSync(p.raw).length;
    assert.ok(gzLen <= 900_000, `chunk ${p.id} gzip size ${gzLen} exceeds 900 KB`);
  }

  assert.equal(APPEND_PART.test("companies:co:my~archive.json.gz~0000"), false);
  assert.equal(APPEND_PART.test("companies:co:history.ndjson~a0000000001"), true);

  const mem = memoryFiles();
  mem.write("dir/child", "keep");
  mem.remove("dir");
  assert.equal(mem.read("dir/child")?.toString("utf8"), "keep");
  mem.append("log.ndjson", '{"id":1}\n{"id":2');
  mem.append("log.ndjson", '{"id":3}\n');
  const memLines = mem.read("log.ndjson")!.toString("utf8").trim().split("\n");
  assert.equal(memLines.length, 3);
  assert.deepEqual(JSON.parse(memLines[2]), { id: 3 });

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "scp-files-audit-"));
  try {
    const disk = diskFiles(tmp);
    assert.throws(() => diskFiles(tmp), /Another server process/);
    disk.write("dir/child", "keep");
    disk.append("log.ndjson", '{"id":1}\n{"id":2');
    disk.append("log.ndjson", '{"id":3}\n');
    const lines = disk.read("log.ndjson")!.toString("utf8").trim().split("\n");
    assert.equal(lines.length, 3);
    assert.deepEqual(JSON.parse(lines[2]), { id: 3 });
    assert.equal(disk.list("").includes(".scp.lock"), false);
    releaseDiskLock(tmp);
    fs.writeFileSync(path.join(tmp, ".scp.lock"), JSON.stringify({ pid: 999999, stamp: "stale", heartbeatAt: Date.now() }));
    const reclaimed = diskFiles(tmp);
    assert.equal(reclaimed.read("dir/child")?.toString("utf8"), "keep");
    releaseDiskLock(tmp);
  } finally {
    releaseDiskLock(tmp);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("UX-3, BS-17a, BS-4, RT-2, and ED-32f route contracts", async () => {
  const expPost = await rawReq(base, "POST", `/api/companies/${companyId}/supplier-payment-instructions/i1/export`, "{}", {
    "content-type": "application/json",
    authorization: `Bearer ${ownerToken}`,
  });
  assert.equal(expPost.status, 501);
  const expGet = await rawReq(base, "GET", `/api/companies/${companyId}/supplier-payment-instructions/i1/export`, undefined, {
    authorization: `Bearer ${ownerToken}`,
  });
  assert.equal(expGet.status, 404);

  const open = JSON.parse((await rawReq(base, "GET", `/api/companies/${companyId}`, undefined, { authorization: `Bearer ${ownerToken}` })).body) as { meta: { revision: number }; dataset: any };
  const ownerEdit = structuredClone(open.dataset);
  ownerEdit.products[0].unit_cost = 200;
  assert.equal((await rawReq(base, "PUT", `/api/companies/${companyId}`, JSON.stringify({ dataset: ownerEdit, base_revision: open.meta.revision }), { "content-type": "application/json", authorization: `Bearer ${ownerToken}` })).status, 200);

  const fakeBase = structuredClone(open.dataset);
  fakeBase.products[0].unit_cost = 200;
  const mine = structuredClone(open.dataset);
  mine.products[0].unit_cost = 300;
  const mergeRes = await rawReq(base, "POST", `/api/companies/${companyId}/merge`, JSON.stringify({ base: fakeBase, dataset: mine, base_revision: open.meta.revision, clean_only: true }), {
    "content-type": "application/json",
    authorization: `Bearer ${plannerToken}`,
  });
  assert.equal(mergeRes.status, 409, mergeRes.body);
  const mergeBody = JSON.parse(mergeRes.body) as { conflicts?: unknown[]; clashes?: unknown[]; report?: { clashes?: unknown[] }; saved?: boolean };
  const clashes = mergeBody.conflicts ?? mergeBody.report?.clashes ?? mergeBody.clashes ?? [];
  assert.ok(clashes.length >= 1, `forged base must not hide conflict: ${mergeRes.body}`);
  const afterMerge = JSON.parse((await rawReq(base, "GET", `/api/companies/${companyId}`, undefined, { authorization: `Bearer ${ownerToken}` })).body) as { dataset: any };
  assert.equal(afterMerge.dataset.products[0].unit_cost, 200);

  const restoreMissingBase = await rawReq(base, "POST", `/api/companies/${companyId}/restore`, JSON.stringify({ revision: 1 }), {
    "content-type": "application/json",
    authorization: `Bearer ${ownerToken}`,
  });
  assert.equal(restoreMissingBase.status, 422);

  const plannerImport = await rawReq(base, "POST", `/api/companies/${companyId}/imports`, JSON.stringify({ name: "Auto", kind: "orders", source_type: "url", source: "https://example.com/o.csv", every: "day", at: "06:00", enabled: true }), {
    "content-type": "application/json",
    authorization: `Bearer ${plannerToken}`,
  });
  assert.equal(plannerImport.status, 403);
  assert.match(plannerImport.body, /Only an owner can enable scheduled imports/);

  const badValidate = structuredClone(open.dataset);
  badValidate.settings.planning_start = "not-a-date";
  const valRes = await rawReq(base, "POST", "/api/validate", JSON.stringify(badValidate), { "content-type": "application/json" });
  assert.equal(valRes.status, 200, valRes.body);
  const valBody = JSON.parse(valRes.body) as { blocking: boolean; issues: { code: string }[] };
  assert.equal(valBody.blocking, true);
  assert.ok(valBody.issues.some((i) => i.code === "INVALID_VALUE"), valRes.body);

  // keepToken (#33/#34): changing email preserves caller session while revoking another session
  const s1Res = await rawReq(base, "POST", "/api/auth/signup", JSON.stringify({ email: "keep1@example.com", name: "Keep", password: PASSWORD }), { "content-type": "application/json" });
  assert.equal(s1Res.status, 200, s1Res.body);
  const s1 = (JSON.parse(s1Res.body) as { token: string }).token;
  const s2Res = await rawReq(base, "POST", "/api/auth/signin", JSON.stringify({ email: "keep1@example.com", password: PASSWORD }), { "content-type": "application/json" });
  const s2 = (JSON.parse(s2Res.body) as { token: string }).token;
  const chRes = await rawReq(base, "POST", "/api/auth/email", JSON.stringify({ password: PASSWORD, email: "keep2@example.com" }), { "content-type": "application/json", authorization: `Bearer ${s1}` });
  assert.equal(chRes.status, 200, chRes.body);
  assert.equal((await rawReq(base, "GET", "/api/auth/me", undefined, { authorization: `Bearer ${s1}` })).status, 200);
  assert.equal((await rawReq(base, "GET", "/api/auth/me", undefined, { authorization: `Bearer ${s2}` })).status, 401);
});
