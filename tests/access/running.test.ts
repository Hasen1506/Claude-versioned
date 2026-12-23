/** The server while it works: others are not held up, a calculation that runs away is stopped, and it stops cleanly. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { Pool } from "../../server/api/pool.ts";
import { generateScaleDataset } from "../scale.ts";
import { call, origin, Person, start, stop } from "./app.ts";
import { plant } from "./plant.ts";

before(start);
after(stop);

/** Takes a second or more to plan and explain. */
const big = generateScaleDataset(1500);
const settledIn = async <T>(work: Promise<T>) => { const t = performance.now(), answer = await work; return { answer, ms: performance.now() - t }; };
const from = (who: string) => ({ who, about: who });
const job = (path: string, dataset: unknown) => ({ path, ask: { b: { dataset }, q: {}, by: "" }, kept: false, gzip: false });
const read = (r: { body: Uint8Array }) => JSON.parse(Buffer.from(r.body).toString("utf-8"));

test("SP-01: a long calculation holds up nobody else", async () => {
  let done = false, longest = 0;
  const others = (async () => {
    while (!done) {
      const { ms } = await settledIn(call("GET", "/api/health"));
      longest = Math.max(longest, ms);
      await new Promise((r) => setTimeout(r, 5));
    }
  })();
  const plan = await settledIn(call("POST", "/api/plan", big));
  done = true;
  await others;
  assert.equal(plan.answer.status, 200);
  assert.ok(longest < plan.ms / 3, `someone else waited ${longest.toFixed(0)} ms while a plan took ${plan.ms.toFixed(0)} ms`);
});

test("SP-02: a calculation that takes too long is stopped, says so, and the next one is answered", async () => {
  const pool = new Pool(1, 0.5);
  try {
    const small = await pool.run(from("a"), job("/network", plant()));   // the thread is up
    assert.equal(small.status, 200);
    await assert.rejects(pool.run(from("a"), job("/plan", generateScaleDataset(6000))), (e: Error & { status?: number }) => e.status === 503 && /longer than 0.5 seconds.*Nothing was changed/.test(e.message));
    assert.equal(pool.stats().stopped, 1);
  } finally { await pool.close(); }
  const again = new Pool(1, 30);
  try { assert.equal(read(await again.run(from("a"), job("/plan", plant()))).ok, true); } finally { await again.close(); }
});

test("SP-02: after a thread was stopped, whoever waited behind it still gets an answer", async () => {
  const pool = new Pool(1, 3);
  try {
    const endless = pool.run(from("a"), job("/plan", { ...generateScaleDataset(12_000) })), behind = pool.run(from("b"), job("/plan", plant()));
    const [first, second] = await Promise.allSettled([endless, behind]);
    assert.equal(second.status, "fulfilled");
    assert.equal(read((second as PromiseFulfilledResult<{ body: Uint8Array }>).value).ok, true);
    if (first.status === "rejected") assert.match(String(first.reason), /was stopped/);
  } finally { await pool.close(); }
});

test("SP-03: one person's calculations don't take every thread", async () => {
  const pool = new Pool(2, 60), order: string[] = [];
  try {
    await Promise.all([1, 2, 3].map((n) => pool.run(from("busy"), job("/plan", generateScaleDataset(800 + n))).then(() => order.push("busy")))
      .concat(pool.run(from("other"), job("/network", plant())).then(() => order.push("other"))));
    assert.ok(order.indexOf("other") <= 1, order.join(", "));
  } finally { await pool.close(); }
});

test("SP-03: a queue has an end, and leaving takes your question out of it", async () => {
  const pool = new Pool(1, 60);
  try {
    let leave = () => {};
    const running = pool.run(from("a"), job("/plan", plant()));
    const left = pool.run(from("a"), job("/plan", plant()), (stop) => { leave = stop; });
    leave();
    await assert.rejects(left, /Nobody is waiting/);
    const many = Array.from({ length: 31 }, () => pool.run(from("a"), job("/network", plant())));
    const answers = await Promise.allSettled([running, ...many]);
    assert.equal(answers.filter((a) => a.status === "rejected").length, 1);
    assert.match(String((answers.at(-1) as PromiseRejectedResult).reason), /busy with other calculations/);
  } finally { await pool.close(); }
});

/** The answer as it travels, not unpacked. */
const wire = (method: string, where: string, body?: unknown) => new Promise<{ encoding: string; bytes: number }>((done, failed) => {
  const r = http.request(origin + where, { method, headers: { "accept-encoding": "gzip", "content-type": "application/json" } }, (res) => {
    let bytes = 0;
    res.on("data", (d: Buffer) => { bytes += d.length; });
    res.on("end", () => done({ encoding: res.headers["content-encoding"] ?? "", bytes }));
  });
  r.on("error", failed);
  r.end(body === undefined ? undefined : JSON.stringify(body));
});

test("SP-04: answers are sent packed, and say the same as unpacked; sign-in answers are not packed", async () => {
  const plain = await call("POST", "/api/plan", plant(), { "accept-encoding": "identity" }), packed = await call("POST", "/api/plan", plant());
  assert.equal(plain.headers.get("content-encoding"), null);
  assert.deepEqual(packed.body, plain.body);
  const plan = await wire("POST", "/api/plan", big), whole = JSON.stringify((await call("POST", "/api/plan", big)).body).length;
  assert.equal(plan.encoding, "gzip");
  assert.ok(plan.bytes < whole / 5, `${plan.bytes} of ${whole} bytes`);
  assert.equal((await wire("GET", "/api/schema")).encoding, "gzip");
  assert.equal((await wire("GET", "/api/auth/config")).encoding, "");
});

test("SP-05: a problem somebody takes on while the tower is being worked out stays theirs", async () => {
  const planner = await Person.new("Planner"), late = generateScaleDataset(400);   // demand on day one that nothing can meet
  const id = await planner.company(late), at = { "x-company": id };
  const first = (await planner.do("POST", "/api/tower", late, at)).body, item = first.inbox[0] as string;
  let done = false;
  const again = planner.do("POST", "/api/tower", { ...late, settings: { ...late.settings, horizon_days: late.settings.horizon_days! + 7 } }, at).then(() => { done = true; });
  await new Promise((r) => setTimeout(r, 150));   // its list has been read, its answer is not there yet
  const took = await planner.do("POST", `/api/tower/items/${item}`, { note: "Calling the supplier", status: "acknowledged" }, at);
  assert.equal(took.status, 200);
  assert.equal(done, false);
  await again;
  const now = (await planner.do("POST", "/api/tower", late, at)).body.worklist.find((i: { id: string }) => i.id === item);
  assert.equal(now.note, "Calling the supplier");
  assert.equal(now.status, "acknowledged");
});

const START = `import("./server.ts").then((m) => { const s = m.createHttpServer(); m.stopOn(s); s.listen(Number(process.env.PORT), "127.0.0.1"); })`;
let port = 5100 + Math.floor(Math.random() * 200);
async function serve(dir: string) {
  const p = ++port, child = spawn(process.execPath, ["-e", START], { cwd: path.resolve(import.meta.dirname, "../.."), env: { PATH: process.env.PATH!, HOME: process.env.HOME ?? "", SCP_DATA_DIR: dir, PORT: String(p), SCP_SIGNUP: "open" }, stdio: "pipe" });
  const log: string[] = [];
  child.stdout.on("data", (d) => log.push(String(d))); child.stderr.on("data", (d) => log.push(String(d)));
  const exit = new Promise<number | null>((done) => child.once("exit", (code) => done(code)));
  const url = `http://127.0.0.1:${p}`;
  for (let i = 0; i < 200; i++) {
    try { if ((await fetch(`${url}/api/health`)).ok) return { url, child, exit, log }; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 50));
  }
  child.kill("SIGKILL");
  throw new Error(`the server did not start: ${log.join("")}`);
}
const folder = () => fs.mkdtempSync(path.join(os.tmpdir(), "scp-"));

test("OP-01: asked to stop, the server finishes what it is doing and takes nothing new", async () => {
  const s = await serve(folder());
  try {
    // not fetch: the one in Node 22.23 falls over when a line closes behind an answer it is still reading
    const plan = new Promise<string>((done, failed) => {
      const r = http.request(`${s.url}/api/plan`, { method: "POST", headers: { "content-type": "application/json" } }, (res) => {
        const parts: Buffer[] = [];
        res.on("data", (d: Buffer) => parts.push(d)); res.on("error", failed); res.on("end", () => done(Buffer.concat(parts).toString("utf-8")));
      });
      r.on("error", failed);
      r.end(JSON.stringify(big));
    });
    for (let i = 0; i < 200 && !(await (await fetch(`${s.url}/api/health`)).json()).calculations?.active; i++) await new Promise((r) => setTimeout(r, 5));
    s.child.kill("SIGTERM");
    assert.equal(JSON.parse(await plan).ok, true);
    assert.equal(await s.exit, 0);
    await assert.rejects(fetch(`${s.url}/api/health`));
  } finally { s.child.kill("SIGKILL"); }
});

test("OP-02: the health check fails when nothing can be saved", async () => {
  const dir = folder(), s = await serve(dir);
  try {
    fs.rmSync(dir, { recursive: true });
    fs.writeFileSync(dir, "in the way");
    const r = await fetch(`${s.url}/api/health`);
    assert.equal(r.status, 503);
    assert.equal((await r.json()).status, "failing");
  } finally { s.child.kill("SIGKILL"); }
});

test("75: with no time zone set, today is what the asking device says, and tomorrow is refused", async () => {
  // Kiritimati (+14) is a day ahead of Pago Pago (-11) at every hour of the year
  const day = (zone: string) => new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(Date.now());
  const ds = plant() as any;
  ds.settings.planning_start = "2026-01-05";
  delete ds.settings.timezone;
  const lp = ds.location_products[0], post = (d: unknown, zone: string, date: string) => call("POST", "/api/actuals/post", { dataset: d, action: "count", location: lp.location, product: lp.product, qty: 7, date }, { "X-Time-Zone": zone });
  const west = "Pacific/Pago_Pago", east = "Pacific/Kiritimati";
  assert.equal((await post(ds, west, day(east))).body.report.ok, false);
  assert.equal((await post(ds, west, day(west))).body.report.ok, true);
  assert.equal((await post(ds, east, day(east))).body.report.ok, true);
  // the company's own zone counts before anybody's device
  assert.equal((await post({ ...ds, settings: { ...ds.settings, timezone: west } }, east, day(east))).body.report.ok, false);
});
