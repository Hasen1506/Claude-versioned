/** The whole server with its data in Firestore, as it runs where the disk is wiped, behind a proxy that changes its host name. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { after, before, test } from "node:test";
import { WebSocket } from "ws";
import { plant } from "../access/plant.ts";
import { Google } from "./fake.ts";

const root = path.resolve(import.meta.dirname, "../.."), PASSWORD = "correct horse battery", BROWSER = { "x-browser-key": "a browser's own random key", "x-scp-session": "cookie" };
let google: Google, port = 5100 + Math.floor(Math.random() * 200);
before(async () => { google = await new Google().start(); });
/** Every server a test started. One left running by a test that failed would hold the whole run open. */
const running = new Set<ReturnType<typeof spawn>>();
after(() => { for (const child of running) child.kill("SIGKILL"); google.stop(); });

interface Server { url: string; exit: Promise<number | null>; stop(): Promise<number | null> }
/** All of the server except building the web client first. */
const RUN = `import("./server.ts").then((m) => m.run())`;
async function serve(env: Record<string, string> = {}, ...args: string[]): Promise<Server> {
  const p = ++port, child = spawn(process.execPath, ["-e", RUN, "--", ...args], { cwd: root, stdio: "pipe", env: { PATH: process.env.PATH!, HOME: process.env.HOME ?? "", PORT: String(p), SCP_THREADS: "1", ...google.env(env) } });
  running.add(child);
  child.once("exit", () => running.delete(child));
  let said = "";
  for (const s of [child.stderr!, child.stdout!]) s.on("data", (d) => { said += d; });
  const exit = new Promise<number | null>((done) => child.once("exit", done)), url = `http://127.0.0.1:${p}`;
  for (let i = 0; i < 300; i++) {
    if (child.exitCode !== null) throw new Error(`the server stopped: ${said}`);
    try { await fetch(`${url}/api/health`); return { url, exit, stop: () => { child.kill("SIGTERM"); return exit; } }; } catch { await new Promise((r) => setTimeout(r, 50)); }
  }
  child.kill("SIGKILL");
  throw new Error(`the server did not start: ${said}`);
}
async function send(url: string, method: string, body?: unknown, headers: Record<string, string> = {}) {
  const r = await fetch(url, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: r.status, body: await r.json().catch(() => null) as any, cookies: r.headers.getSetCookie() };
}
const signUp = async (url: string, email: string) => ({ authorization: `Bearer ${(await send(`${url}/api/auth/signup`, "POST", { email, name: "Someone", password: PASSWORD })).body.token}` });

test("accounts, companies, saved versions and histories are there after the server was put to sleep", async () => {
  let s = await serve();
  const me = await signUp(s.url, "a@example.com");
  const { id } = (await send(`${s.url}/api/companies`, "POST", { dataset: plant(), note: "" }, me)).body;
  const { dataset } = (await send(`${s.url}/api/companies/${id}`, "GET", undefined, me)).body;
  dataset.products[0].price = 123;
  assert.equal((await send(`${s.url}/api/companies/${id}`, "PUT", { dataset, base_revision: 1, note: "dearer" }, me)).body.saved, true);
  const mine = (await send(`${s.url}/api/versions`, "POST", { dataset, name: "Signed out", note: "" }, BROWSER)).body, theirs = (await send(`${s.url}/api/versions`, "POST", { dataset, name: "Company's", note: "" }, { ...me, "x-company": id })).body;
  assert.ok(mine.id && theirs.id);
  assert.equal(await s.stop(), 0);

  s = await serve();
  try {
    const health = await send(`${s.url}/api/health`, "GET");
    assert.deepEqual([health.status, health.body.database], [200, "firestore"]);
    const { token } = (await send(`${s.url}/api/auth/signin`, "POST", { email: "a@example.com", password: PASSWORD })).body, again = { authorization: `Bearer ${token}` };
    const get = async (p: string, h: Record<string, string> = again) => (await send(`${s.url}/api${p}`, "GET", undefined, h)).body;
    assert.equal((await get(`/companies/${id}`)).dataset.products[0].price, 123);
    assert.equal((await get(`/companies/${id}/revisions/1`)).products[0].price, 100);
    assert.deepEqual((await get(`/companies/${id}/history`)).map((h: any) => h.action), ["saved", "created"]);
    assert.deepEqual((await get("/versions", { ...again, "x-company": id })).map((v: any) => v.name), ["Company's"]);
    assert.deepEqual((await get("/versions", BROWSER)).map((v: any) => v.name), ["Signed out"]);
    // somebody else is told nothing, and makes the server read nothing
    const other = await signUp(s.url, "b@example.com"), reads = google.reads;
    assert.equal((await send(`${s.url}/api/companies/${id}`, "GET", undefined, other)).status, 404);
    assert.equal(google.reads, reads);
    // a planning call, which reads the company as saved
    assert.equal((await send(`${s.url}/api/plan`, "POST", { $ref: { revision: 1 } }, { ...again, "x-company": id })).body.ok, true);
  } finally { await s.stop(); }
});

test("a save that did not arrive is answered as not saved, signs nobody in, and the server starts again from what is kept", async () => {
  let s = await serve();
  const me = await signUp(s.url, "c@example.com");
  const { id } = (await send(`${s.url}/api/companies`, "POST", { dataset: plant(), note: "" }, me)).body;
  const { dataset } = (await send(`${s.url}/api/companies/${id}`, "GET", undefined, me)).body;
  dataset.products[0].price = 123;
  google.fail("quota");
  const save = send(`${s.url}/api/companies/${id}`, "PUT", { dataset, base_revision: 1, note: "" }, me), sign = send(`${s.url}/api/auth/signin`, "POST", { email: "c@example.com", password: PASSWORD }, BROWSER);
  const saved = await save, signed = await sign.catch(() => null);
  assert.equal(saved.status, 503);
  assert.match(saved.body.detail, /used up for today|used up.*Nothing was saved/);
  if (signed) assert.deepEqual([signed.status, signed.cookies], [503, []]);
  assert.equal(await s.exit, 1, "whoever runs the server starts it again");
  google.fail(null);
  s = await serve();
  try { assert.deepEqual((await send(`${s.url}/api/companies/${id}`, "GET", undefined, me)).body.dataset.products[0].price, 100); } finally { await s.stop(); }
});

test("without its database the server still plans, says what is missing, and takes nothing it can't keep", async () => {
  const s = await serve({ SCP_STORE_PASSWORD: "this is not its password" });
  try {
    const health = await send(`${s.url}/api/health`, "GET");
    assert.equal(health.status, 503);
    assert.match(health.body.detail, /server@demo-scp\.firebaseapp\.com/);
    assert.equal((await send(`${s.url}/api/plan`, "POST", plant(), BROWSER)).body.ok, true);
    assert.match((await send(`${s.url}/api/auth/config`, "GET")).body.notice, /not available right now/);
    const up = await send(`${s.url}/api/auth/signup`, "POST", { email: "d@example.com", name: "D", password: PASSWORD }, BROWSER);
    assert.deepEqual([up.status, up.cookies], [503, []]);
    assert.equal((await send(`${s.url}/api/versions`, "POST", { dataset: plant(), name: "x", note: "" }, BROWSER)).status, 503);
    // it can't know whether anybody has an account, so it doesn't say that nobody has
    assert.equal((await send(`${s.url}/api/auth/config`, "GET")).body.first_account, false);
    // somebody who is signed in, with a company of the server open, plans too: their page sends the company whole
    const mine = { ...BROWSER, cookie: "scp_session=abc; scp_csrf=def", "x-csrf-token": "def", "x-company": "co-1" };
    for (const path of ["/plan", "/validate", "/tower", "/promise"]) {
      assert.deepEqual([path, (await send(`${s.url}/api${path}`, "POST", plant(), mine)).status], [path, 200]);
      const short = await send(`${s.url}/api${path}`, "POST", { $ref: { revision: 3 } }, mine);
      assert.deepEqual([path, short.status, short.body.patch], [path, 409, "unfit"]);
    }
    // 100: the list of problems says that who follows them up can't be read, so nobody is shown as "Unassigned"
    assert.equal((await send(`${s.url}/api/tower`, "POST", plant(), mine)).body.records_away, true);
    assert.equal((await send(`${s.url}/api/examples`, "GET", undefined, mine)).status, 200);
    for (const [method, path] of [["GET", "/companies"], ["PUT", "/companies/co-1"], ["GET", "/versions"], ["POST", "/tower/items/x"]]) assert.equal((await send(`${s.url}/api${path}`, method, method === "GET" ? undefined : {}, mine)).status, 503, path);
    // somebody who is signed in is not told that they are not
    assert.equal((await send(`${s.url}/api/auth/me`, "GET", undefined, { cookie: "scp_session=abc" })).status, 503);
  } finally { await s.stop(); }
});

test("a server that works only for people it knows calculates for nobody while it can't look them up", async () => {
  const s = await serve({ SCP_STORE_PASSWORD: "this is not its password", SCP_REQUIRE_SIGNIN: "1" });
  try {
    for (const who of [BROWSER, { ...BROWSER, cookie: "scp_session=abc" }]) assert.equal((await send(`${s.url}/api/plan`, "POST", plant(), who)).status, 503);
  } finally { await s.stop(); }
});

test("AI Studio's preview keeps files of its own, says they don't last, and leaves the published app's data alone", async () => {
  const live = await serve(), preview = await serve({ SCP_STORE: "", K_SERVICE: "ais-dev", SCP_DATA_DIR: path.join(process.env.TMPDIR ?? "/tmp", `scp-preview-${process.pid}`) }, "--dev");
  try {
    assert.equal((await send(`${preview.url}/api/health`, "GET")).body.database, "file, until this server sleeps");
    assert.match((await send(`${preview.url}/api/auth/config`, "GET")).body.notice, /gone when it goes to sleep/);
    await signUp(preview.url, "e@example.com");
    assert.equal((await send(`${live.url}/api/auth/signup`, "POST", { email: "e@example.com", name: "E", password: PASSWORD })).status, 200);
  } finally { await preview.stop(); await live.stop(); }
});

test("on Cloud Run, with nothing switched on: behind the proxy that changes the host name the app's own pages can save, other sites can't, and visitors don't share one address", async () => {
  const s = await serve({ K_SERVICE: "scp" }), to = new URL(s.url), headers = (h: http.IncomingHttpHeaders) => ({ ...h, host: "inside.run.app" });
  const proxy = http.createServer((q, r) => { q.pipe(http.request({ host: to.hostname, port: to.port, path: q.url, method: q.method, headers: headers(q.headers) }, (a) => { r.writeHead(a.statusCode!, a.headers); a.pipe(r); })); });
  proxy.on("upgrade", (q, socket) => {
    const up = http.request({ host: to.hostname, port: to.port, path: q.url, headers: headers(q.headers) });
    up.on("upgrade", (a, back) => { socket.write(`HTTP/1.1 101 Switching Protocols\r\n${Object.entries(a.headers).map(([k, v]) => `${k}: ${v}`).join("\r\n")}\r\n\r\n`); back.pipe(socket).pipe(back); back.on("error", () => {}); socket.on("error", () => {}); });
    up.on("response", (a) => { socket.end(`HTTP/1.1 ${a.statusCode} No\r\n\r\n`); });
    up.end();
  });
  await new Promise<void>((done) => proxy.listen(0, "127.0.0.1", done));
  const at = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  const signUpFrom = (email: string, from: Record<string, string>) => new Promise<number>((done, no) => {    // fetch would set these headers itself
    const q = http.request(`${at}/api/auth/signup`, { method: "POST", headers: { "content-type": "application/json", ...from } }, (r) => { r.resume(); done(r.statusCode!); });
    q.on("error", no); q.end(JSON.stringify({ email, name: "F", password: PASSWORD }));
  });
  const live = (from: Record<string, string>) => new Promise<boolean>((done) => { const ws = new WebSocket(`${at.replace("http", "ws")}/ws/collab`, { headers: from }); ws.on("open", () => { ws.close(); done(true); }); ws.on("error", () => done(false)); });
  try {
    assert.equal(await signUpFrom("f1@example.com", { origin: "https://app.example", "sec-fetch-site": "same-origin" }), 200);
    assert.equal(await signUpFrom("f2@example.com", { origin: "https://app.example", "x-forwarded-host": "app.example" }), 200, "an older browser");
    assert.equal(await signUpFrom("f3@example.com", { origin: "https://evil.example", "sec-fetch-site": "cross-site", "x-forwarded-host": "app.example" }), 403);
    assert.equal(await signUpFrom("f4@example.com", { origin: "https://evil.example", "x-forwarded-host": "app.example" }), 403);
    assert.equal(await signUpFrom("f5@example.com", { origin: "https://other.ai.studio", "sec-fetch-site": "same-site", "x-forwarded-host": "app.ai.studio" }), 403);
    assert.deepEqual([await live({ origin: "https://app.example", "sec-fetch-site": "same-origin" }), await live({ origin: "https://evil.example", "sec-fetch-site": "cross-site" })], [true, false]);
    // one visitor who guesses passwords uses up their own tries, not everybody's; the proxy adds the real address last
    const wrong = (from: string) => new Promise<number>((done, no) => {
      const q = http.request(`${at}/api/auth/signin`, { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": from } }, (r) => { r.resume(); done(r.statusCode!); });
      q.on("error", no); q.end(JSON.stringify({ email: "f1@example.com", password: "not this one" }));
    });
    const guesses: number[] = [];
    for (let i = 0; i < 12; i++) guesses.push(await wrong(`203.0.113.${i}, 198.51.100.7`));
    assert.equal(guesses.at(-1), 429, "a made-up address in front doesn't help");
    assert.equal(await wrong("198.51.100.8"), 401, "somebody else can still sign in");
  } finally { proxy.closeAllConnections(); proxy.close(); await s.stop(); }
});
