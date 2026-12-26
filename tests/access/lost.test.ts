/** The answer to a save gets lost on its way back, and the browser sends the same work again: it is still done once. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import type { Dataset } from "../../server/types.ts";
import { postActual } from "../../server/engine/execution.ts";
import { runActuals } from "../../server/engine/journal.ts";
import { Person, start, stop, type Json } from "./app.ts";
import { plant } from "./plant.ts";

const DAY = "2026-01-05";
let asha: Person, bala: Person;
before(async () => { await start(); [asha, bala] = await Promise.all(["Asha", "Bala"].map((n) => Person.new(n))); });
after(stop);

/** 60 motors, and two lines of 50 on their way. */
const waiting = (): Dataset => {
  const ds = plant(), line = (n: number) => ({ id: `PO-00001-${n}0`, po: "PO-00001", kind: "purchase", location: "PLANT", product: "MOTOR", qty: 50, ordered_qty: 50, due_date: DAY, source: "BUY-MOTOR", price: 10 });
  ds.location_products = ds.location_products.map((r) => (r.product === "MOTOR" ? { ...r, on_hand: 60 } : r));
  return { ...ds, purchase_orders: [{ id: "PO-00001", kind: "standard", supplier: "ACME", location: "PLANT", order_date: DAY, currency: "INR", approved: true, approvals: [] }], receipts: [line(1), line(2)] } as unknown as Dataset;
};

/** One person's browser: the working copy, the save it was made from, and a mark on every posting made here. */
class Browser {
  ds!: Dataset; rev = 0; who: Person; id: string;
  constructor(who: Person, id: string) { this.who = who; this.id = id; }
  async open() { const c = await this.who.open(this.id); this.ds = c.dataset; this.rev = c.meta.revision as number; return this; }
  post(action: string, req: Json): string {
    const had = new Set((this.ds.movements ?? []).map((m) => m.id)), r = postActual(structuredClone(this.ds), { action, date: DAY, location: "PLANT", product: "MOTOR", note: "test", ...req } as never), mark: string = randomUUID();
    assert.ok(r.report.ok, r.report.message);
    this.ds = { ...r.dataset!, movements: r.dataset!.movements!.map((m) => (had.has(m.id) ? m : { ...m, mark })) } as Dataset;
    return mark;
  }
  /** Save, or join with what a colleague saved. When the answer is lost, the browser knows nothing of it. */
  async save(lost = false): Promise<{ status: number; body: Json }> {
    const path = `/api/companies/${this.id}`, body = { dataset: this.ds, base_revision: this.rev, note: "" };
    let r = await this.who.do("PUT", path, body);
    if (r.status === 409) r = await this.who.do("POST", `${path}/merge`, { ...body, clean_only: true });
    if (!lost && r.status === 200) { this.ds = r.body.dataset ?? this.ds; this.rev = r.body.meta.revision; }
    return r;
  }
}
const two = async () => { const id = await asha.company(waiting(), [[bala, "planner"]]); return Promise.all([asha, bala].map((p) => new Browser(p, id).open())); };
const saved = async (id: string) => {
  const ds = (await asha.open(id)).dataset, at = runActuals(ds).stock.find((r) => r.location === "PLANT" && r.product === "MOTOR")!;
  assert.equal(at.difference, 0);
  return { ds, stock: at.master_on_hand, scraps: ds.movements!.filter((m) => m.type === "scrap").length };
};

test("85: a posting whose save got no answer is made once, though a colleague saved in between", async () => {
  // 60 motors. Bala scraps 5, the answer is lost, Asha changes something else and saves, and Bala's browser sends it again: 55, one scrap
  const [a, b] = await two();
  b.post("scrap", { qty: 5 });
  assert.equal((await b.save(true)).status, 200);
  await a.open();
  a.ds.settings.company_name = "Renamed";
  assert.equal((await a.save()).status, 200);
  assert.equal((await b.save()).status, 200);
  const one = await saved(a.id);
  assert.deepEqual([one.stock, one.scraps, one.ds.settings.company_name], [55, 1, "Renamed"]);
  // two people who each scrap 5 did it twice: 45 are left
  a.post("scrap", { qty: 5 });
  b.post("scrap", { qty: 5 });
  assert.deepEqual([(await a.save()).status, (await b.save()).status], [200, 200]);
  const both = await saved(a.id);
  assert.deepEqual([both.stock, both.scraps], [45, 3]);
});

test("85: the answer to a merge can get lost as well, and what was posted since is kept", async () => {
  // Asha scraps 4, Bala 5: his is joined to hers, but he never hears of it. He scraps 2 more and sends all of it: 60 - 4 - 5 - 2
  const [a, b] = await two();
  a.post("scrap", { qty: 4 });
  b.post("scrap", { qty: 5 });
  await a.save();
  assert.equal((await b.save(true)).status, 200);
  b.post("scrap", { qty: 2 });
  assert.equal((await b.save()).status, 200);
  const now = await saved(a.id);
  assert.deepEqual([now.stock, now.scraps], [49, 3]);
});

test("85: however saves and lost answers follow each other, every posting is made once", async () => {
  let seed = 7;
  const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
  for (let n = 0; n < 25; n++) {
    const pair = await two(), id = pair[0].id, made = new Map<string, number>(), came = [0, 0];
    for (let step = 0; step < 14; step++) {
      const who = rnd(2), me = pair[who], what = rnd(6), qty = 1 + rnd(3);
      if (what === 0) made.set(me.post("scrap", { qty }), -qty);
      else if (what === 1) made.set(me.post("goods_in", { qty }), qty);
      else if (what === 2) { made.set(me.post("receive", { order: `PO-00001-${who + 1}0`, qty, location: null, product: null }), qty); came[who] += qty; }
      else { const r = await me.save(what === 3); assert.equal(r.status, 200, `company ${n}, step ${step}: ${JSON.stringify(r.body).slice(0, 300)}`); }
    }
    for (const me of pair) assert.equal((await me.save()).status, 200);
    const { ds, stock } = await saved(id);
    const marks = ds.movements!.map((m) => m.mark).filter(Boolean);
    assert.deepEqual([marks.length, new Set(marks).size], [made.size, made.size], `company ${n}`);
    assert.equal(stock, 60 + [...made.values()].reduce((s, q) => s + q, 0), `company ${n}`);
    assert.deepEqual(ds.receipts!.map((r) => r.qty), came.map((q) => 50 - q), `company ${n}`);
  }
});
