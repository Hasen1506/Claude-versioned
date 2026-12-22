/** What the server keeps: written whole or reported, never overwritten when it can't be read, and moved from the old single file. */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { plant } from "./plant.ts";

// the server by itself: server.ts would build the web client first when there is none
const START = `import("./server.ts").then((m) => m.createHttpServer().listen(Number(process.env.PORT), "127.0.0.1"))`;
const root = path.resolve(import.meta.dirname, "../..");
const folder = () => fs.mkdtempSync(path.join(os.tmpdir(), "scp-"));
const envOf = (dir: string, more: Record<string, string> = {}) => ({ PATH: process.env.PATH!, HOME: process.env.HOME ?? "", SCP_DATA_DIR: dir, SCP_SIGNUP: "open", ...more });
let port = 4700 + Math.floor(Math.random() * 200);

async function serve(dir: string, more = {}): Promise<{ url: string; stop: (signal?: NodeJS.Signals) => Promise<void> }> {
  const p = ++port, child: ChildProcess = spawn(process.execPath, ["-e", START], { cwd: root, env: envOf(dir, { PORT: String(p), ...more }), stdio: "pipe" });
  let said = "";
  child.stderr!.on("data", (d) => { said += d; }); child.stdout!.on("data", (d) => { said += d; });
  const url = `http://127.0.0.1:${p}`;
  for (let i = 0; i < 200; i++) {
    if (child.exitCode !== null) throw new Error(`the server stopped: ${said}`);
    try { if ((await fetch(`${url}/api/health`)).ok) return { url, stop: (signal = "SIGTERM") => new Promise((done) => { child.once("exit", () => done()); child.kill(signal); }) }; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 50));
  }
  child.kill("SIGKILL");
  throw new Error(`the server did not start: ${said}`);
}
const send = async (url: string, method: string, body?: unknown, token = "") => {
  const r = await fetch(url, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: r.status, body: await r.json().catch(() => null) as any };
};
const PASSWORD = "correct horse battery";

test("a save answered as saved is there after the server is killed", async () => {
  const dir = folder();
  let s = await serve(dir);
  const { token } = (await send(`${s.url}/api/auth/signup`, "POST", { email: "a@example.com", name: "A", password: PASSWORD })).body;
  const { id } = (await send(`${s.url}/api/companies`, "POST", { dataset: plant(), note: "" }, token)).body;
  const { meta, dataset } = (await send(`${s.url}/api/companies/${id}`, "GET", undefined, token)).body;
  dataset.products[0].price = 123;
  assert.equal((await send(`${s.url}/api/companies/${id}`, "PUT", { dataset, base_revision: meta.revision, note: "" }, token)).body.saved, true);
  await s.stop("SIGKILL");
  s = await serve(dir);
  const again = await send(`${s.url}/api/companies/${id}`, "GET", undefined, token);
  await s.stop();
  assert.deepEqual([again.status, again.body?.dataset.products[0].price, again.body?.meta.revision], [200, 123, meta.revision + 1]);
});

test("a save the disk refuses is reported, and the company stays as it was", async () => {
  const dir = folder(), s = await serve(dir);
  try {
    const { token } = (await send(`${s.url}/api/auth/signup`, "POST", { email: "a@example.com", name: "A", password: PASSWORD })).body;
    const { id } = (await send(`${s.url}/api/companies`, "POST", { dataset: plant(), note: "" }, token)).body;
    const { meta, dataset } = (await send(`${s.url}/api/companies/${id}`, "GET", undefined, token)).body;
    // the company's folder becomes a file, so nothing can be written in it
    const at = path.join(dir, "companies", id);
    fs.renameSync(at, `${at}.away`); fs.writeFileSync(at, "");
    dataset.products[0].price = 123;
    const r = await send(`${s.url}/api/companies/${id}`, "PUT", { dataset, base_revision: meta.revision, note: "" }, token);
    assert.ok(r.status >= 500, `${r.status}`);
    fs.rmSync(at); fs.renameSync(`${at}.away`, at);
    assert.equal((await send(`${s.url}/api/companies/${id}`, "GET", undefined, token)).body.dataset.products[0].price, 100);
  } finally { await s.stop(); }
});

test("a file that can't be read stops the server instead of being replaced by an empty one", () => {
  const dir = folder(), file = path.join(dir, "accounts.json");
  fs.writeFileSync(file, '{"users": [{"email": "a@exa');
  const r = spawnSync(process.execPath, ["-e", START], { cwd: root, env: envOf(dir, { PORT: String(++port) }), timeout: 15_000, encoding: "utf8" });
  assert.notEqual(r.status, 0);
  assert.ok(r.status !== null, "it stopped by itself");
  assert.match(r.stderr + r.stdout, /accounts\.json/);
  assert.equal(fs.readFileSync(file, "utf8"), '{"users": [{"email": "a@exa');
});

test("people and companies saved by the version before still sign in and find their work", async () => {
  // written by the server of commit db650d9: two people, a company at revision 2, a saved plan and a change waiting for approval
  const dir = folder(), old = path.join(dir, "state.json");
  fs.copyFileSync(path.join(import.meta.dirname, "fixtures/old-state.json"), old);
  const before = fs.readFileSync(old, "utf8"), s = await serve(dir);
  try {
    const { token } = (await send(`${s.url}/api/auth/signin`, "POST", { email: "old@example.com", password: "their old password" })).body;
    assert.ok(token, "the old password still works");
    const get = async (p: string) => (await send(`${s.url}/api/companies${p}`, "GET", undefined, token)).body;
    const [{ id }, ...more] = await get("");
    assert.equal(more.length, 0);
    const co = await get(`/${id}`);
    assert.deepEqual([co.meta.name, co.meta.role, co.meta.revision, co.meta.approval, co.dataset.products[0].price], ["Test Plant", "owner", 2, true, 120]);
    assert.equal((await get(`/${id}/revisions/1`)).products[0].price, 100, "earlier revisions came along");
    assert.deepEqual((await get(`/${id}/members`)).map((m: any) => [m.email, m.role]), [["old@example.com", "owner"], ["mate@example.com", "planner"]]);
    const versions = await (await fetch(`${s.url}/api/versions`, { headers: { authorization: `Bearer ${token}`, "x-company": id } })).json() as any[];
    assert.deepEqual(versions.map((v) => v.name), ["Kept plan"]);
    const [held] = await get(`/${id}/held`);
    assert.equal(held.by, "Mate");
    assert.equal((await send(`${s.url}/api/companies/${id}/held/${held.id}`, "POST", { decision: "approve" }, token)).body.saved, true);
    assert.equal((await get(`/${id}`)).dataset.products[0].price, 1);
    assert.equal(fs.readFileSync(old, "utf8"), before, "the old file is only read");
  } finally { await s.stop(); }
});
