// What a visitor is told before they have any data of their own: the figures, the example names and dates must be true.
import test from "node:test";
import assert from "node:assert/strict";
import { datedNow, getExample, listExamples } from "../server/examples.ts";
import { runPlan } from "../server/engine/core.ts";
import { landingFigures } from "../scripts/landing-figures.ts";
import shown from "../scp/web/src/lib/landingFigures.json" with { type: "json" };
import { TWIN_CATALOG } from "../scp/web/src/lib/twins.ts";
import { filled, newerThanSeen } from "../scp/web/src/lib/googleCopy.ts";
import { buyListRows, planRows } from "../scp/web/src/lib/sheets.ts";
import { uncosted } from "../scp/web/src/lib/earnings.ts";
import { boardLines, BOARD_WIDTH, planFor } from "../scp/web/src/lib/frontText.ts";
import { pageAt } from "../server.ts";
import type { Dataset } from "../server/types.ts";

test("the landing page shows what the engine answers for the example it opens", () => {
  assert.deepEqual(landingFigures(), shown, "run `node scripts/landing-figures.ts` after a change to the planning or the example");
  const o = shown.order;
  assert.equal(o.need + o.safety + o.together, o.qty);
  assert.equal(planFor(0, false).week.find((w) => w.product === o.product)!.qty, o.qty, "the order explained is the one on the board");
});

test("the board has a line for every order of the week, in every case the page can show, and none is cut", () => {
  assert.equal(shown.plans.length, 12);
  for (const p of shown.plans) {
    const lines = boardLines(p);
    assert.deepEqual(new Set(lines.map((l) => l.length)), new Set([BOARD_WIDTH]), `${p.delay} ${p.shift}`);
    assert.equal(lines.slice(0, -1).filter((l) => l.trim()).length, p.week.length);
    assert.ok(lines.at(-1)!.includes(`${p.late} PUMPS LATE OF ${shown.demand}`));
  }
  assert.equal(boardLines(planFor(0, false))[0], "MAKE   60 EXPORT PUMP 10 HP   MON");
});

test("a server told its address names it in the page; one that was not, or was told nonsense, leaves the page alone", () => {
  const page = '<head><meta property="og:image" content="/share.png" /></head>';
  assert.match(pageAt(page, "https://plan.example/ "), /content="https:\/\/plan\.example\/share\.png".*rel="canonical" href="https:\/\/plan\.example\/"/s);
  assert.equal(pageAt(page, ""), page);
  assert.equal(pageAt(page, 'https://x"><script>'), page);
});

test("an example opens the company its card names", () => {
  assert.deepEqual(TWIN_CATALOG.map((t) => t.id).sort(), listExamples().map((e) => e.name).sort());
  for (const t of TWIN_CATALOG) {
    const opens = getExample(t.id)!.settings.company_name.toLowerCase();
    assert.ok(opens.includes(t.shortName.toLowerCase().split(" ").slice(0, 2).join(" ")), `${t.shortName} opens ${opens}`);
  }
});

test("an example starts this week and is otherwise the same company", () => {
  // the example starts Monday 2026-09-28; Thursday 2027-01-14 is in the week of Monday 01-11, 15 weeks later
  const made = getExample("chennai_port_pumps")!, now = datedNow(made, "2027-01-14");
  assert.equal(made.settings.planning_start, "2026-09-28");
  assert.equal(now.settings.planning_start, "2027-01-11");
  const days = (a: string, b: string) => (Date.parse(b) - Date.parse(a)) / 86_400_000;
  now.demand!.forEach((d, i) => assert.equal(days(made.demand![i].date, d.date), 105));
  assert.equal(runPlan(now).kpis.on_time_fill_rate, runPlan(made).kpis.on_time_fill_rate);
});

test("a copy another device saved later is never written over", () => {
  assert.equal(newerThanSeen("2026-12-22T10:00:00Z", "2026-12-22T10:00:00Z"), false);
  assert.equal(newerThanSeen("2026-12-22T10:05:00Z", "2026-12-22T10:00:00Z"), true);
  assert.equal(newerThanSeen("2026-12-22T10:00:00Z", null), true, "a copy this browser never opened");
});

test("a company or a person with a name of spaces only is saved to a Google account under another name", () => {
  // the rules of that account refuse a name with nothing in it
  assert.equal(filled(120, "   ", undefined, "Untitled Company"), "Untitled Company");
  assert.equal(filled(120, "  Plant 2 ", "Untitled Company"), "Plant 2");
  assert.equal(filled(8, "INR"), "INR");
});

test("products nobody has costed are named, so no page shows their cost as 0", () => {
  const ds = { products: [{ id: "BOUGHT" }, { id: "VALUED", standard_cost: 5 }, { id: "PRICED" }, { id: "MADE" }], location_products: [],
    purchasing_sources: [{ product: "BOUGHT", price: 0 }, { product: "PRICED", price: 12 }], production_sources: [{ product: "MADE" }] };
  assert.deepEqual(uncosted(ds as unknown as Dataset), ["BOUGHT"]);
});

test("the lists for Excel name the product and supplier, say what each part of a quantity is for, and leave an unknown price empty", () => {
  const ds = { products: [{ id: "P1", name: "Motor", base_uom: "EA" }], locations: [{ id: "S1", name: "Hosur works" }, { id: "L1", name: "Plant" }] } as unknown as Dataset;
  const r = { order_date: "2026-01-05", supplier: "S1", product: "P1", location: "L1", qty: 116, need_date: "2026-01-12", price: 0, currency: "INR", value: 0, late: true,
    why: { for_need: 34, for_buffer: 0, for_lot_size: 82 } };
  const [head, row] = buyListRows(ds, [r] as never, "INR");
  const at = (h: string) => row[head.indexOf(h)];
  assert.deepEqual([at("Product name"), at("Supplier name"), at("Quantity"), at("For demand"), at("For order size"), at("Price"), at("Late to order")], ["Motor", "Hosur works", 116, 34, 82, null, "yes"]);
  const [h2, o] = planRows(ds, [{ id: "O1", kind: "buy", product: "P1", location: "L1", origin: "S1", qty: 5, start_date: "a", available_date: "b", need_date: "c", delay_days: -1, total_cost: 0 }] as never, "INR");
  assert.equal(o[h2.indexOf("Days late")], "not covered");
});
