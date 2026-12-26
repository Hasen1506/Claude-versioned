// Files as companies really keep them, through both doors: "Use my own files" (workbook.ts) and Upload on a table
// (importer.ts). One test for each fault the testers found; every expected value is worked out from the file by hand.
import test from "node:test";
import assert from "node:assert/strict";
import { readWorkbook, type Answers } from "../scp/web/src/lib/workbook";
import { applyRows, columnsFor, exportRows, readRows, tableFor, type ImportKind } from "../scp/web/src/lib/importer";
import { parseDelimited, toCsv } from "../scp/web/src/lib/tabular";
import type { CollectionKey } from "../scp/web/src/model/collections";
import type { Dataset } from "../scp/web/src/api/types";
import type { JsonSchema } from "../scp/web/src/api/client";
import { getExample, getJsonSchema } from "../server/examples.ts";
import { validateDataset } from "../server/engine/validate.ts";
import { computePlanBundle, runPlan } from "../server/engine/core.ts";
import { runEntry } from "../server/engine/promise/run.ts";

const TODAY = "2026-12-22";
const csv = (name: string, text: string) => ({ name, grid: parseDelimited(text) });
const blank = () => ({ schema_version: "1", settings: { company_name: "T", currency: "INR", planning_start: TODAY, horizon_days: 84, bucket: "week", week_start: 0 }, calendars: [], locations: [], products: [], location_products: [], purchasing_sources: [], production_sources: [], lanes: [], demand: [], receipts: [], history: [], resources: [] }) as unknown as Dataset;
const start = (files: { name: string; grid: string[][] }[], answers: Answers = {}, into = blank()) => readWorkbook(files, into, { replace: true, ...answers }, TODAY);
const onHand = (ds: Dataset) => ds.location_products!.map((x) => [x.product, x.location, x.on_hand]);
const asked = (r: ReturnType<typeof start>, id: string) => r.questions.filter((q) => (q.id as string) === id);
const blocking = (ds: Dataset) => validateDataset(ds as never).issues.filter((i) => i.severity === "error").map((i) => i.message);

const schema = getJsonSchema() as unknown as JsonSchema;
function upload(ds: Dataset, ckey: CollectionKey, text: string, kind: ImportKind = "records", more: { replace?: boolean; place?: string } = {}) {
  const cols = columnsFor(schema, ckey, kind), t = tableFor(parseDelimited(text), cols, ckey, true);
  const res = readRows(t.grid, cols, ds, ckey, kind, { dayFirst: true, lines: t.lines, place: more.place } as never);
  if (!res.missing.length) applyRows(ds, ckey, kind, res.rows, !!more.replace);
  return { ...res, problems: res.rows.flatMap((r) => r.problems) };
}
/** One plant, one warehouse, a product in pieces, one in kg. */
const small = () => ({ ...blank(), locations: [{ id: "PUNE", name: "Pune", type: "plant" }, { id: "DELHI", name: "Delhi", type: "dc" }, { id: "S1", name: "Steel Co", type: "supplier" }],
  products: [{ id: "FG", name: "Pan", type: "FG", base_uom: "EA" }, { id: "RM", name: "Steel", type: "RM", base_uom: "kg" }] }) as unknown as Dataset;

const STOCK = csv("stock", "Item,Plant,Qty\nMG,Pune Plant,0");
const SUPPLIER = csv("suppliers", "Supplier,Item,Lead Time (Days),Price\nSteel Co,MG,7,Rs 100");

test("1: customers' orders with their own numbers plan, and keep the number", () => {
  const r = start([STOCK, SUPPLIER, csv("orders", "SO No,Customer,Item,Order Date,Delivery Date,Qty\nSO-101,Zenith,MG,20/12/2026,15/01/2027,12\nSO-101,Zenith,MG,20/12/2026,25/01/2027,5")]);
  assert.deepEqual(r.dataset.demand!.map((d) => [d.order, d.location, d.date, d.qty]), [["SO-101", "Zenith", "2027-01-15", 12], ["SO-101", "Zenith", "2027-01-25", 5]]);
  assert.deepEqual(r.dataset.sales_orders!.map((o) => [o.id, o.customer, o.order_date]), [["SO-101", "Zenith", "2026-12-20"]]);
  assert.deepEqual(blocking(r.dataset), []);
  assert.equal(runPlan(r.dataset as never).ok, true);
});

test("2: orders of the customers a forecast stands for are not planned twice", () => {
  // forecast 100 for January, orders of 30 in the same month: 100 to buy at Rs 100, not 130
  const r = start([STOCK, SUPPLIER, csv("forecast", "Item,Plant,Date,Qty\nMG,Pune Plant,18/01/2027,100"), csv("orders", "SO No,Customer,Item,Delivery Date,Qty\nSO-1,Zenith,MG,20/01/2027,30")]);
  assert.deepEqual(blocking(r.dataset), []);
  const orders = runPlan(r.dataset as never).orders.filter((o) => o.kind === "buy" && o.product === "MG");
  assert.equal(orders.reduce((s, o) => s + o.qty, 0), 100);
});

test("3: the same orders again, without numbers, change nothing", () => {
  const file = csv("orders", "Customer,Item,Delivery Date,Qty\nZenith,MG,15/01/2027,12\nZenith,MG,15/01/2027,5\nApex,MG,20/01/2027,7");
  const once = start([STOCK, SUPPLIER, file]).dataset, twice = start([file], { replace: false }, once).dataset;
  assert.deepEqual(twice.demand!.map((d) => d.qty), [12, 5, 7]);
  const po = csv("purchases", "Supplier,Item,Delivery Date,Qty\nSteel Co,MG,15/01/2027,12");
  const p1 = start([STOCK, SUPPLIER, po]).dataset;
  assert.equal(start([po], { replace: false }, p1).dataset.receipts!.length, 1);
});

test("4: the value of a stock or a sale is not its quantity", () => {
  assert.deepEqual(onHand(start([csv("stock", "Item,Plant,Stock Value (Rs),Closing Qty\nMG,Pune Plant,45000,1000")]).dataset), [["MG", "PUNE-PLANT", 1000]]);
  const sold = start([csv("sales", "Date,Item,Branch,Sales Amount,Billed Qty\n05/11/2026,MG,Pune Depot,45000,90")]).dataset;
  assert.deepEqual(sold.history!.map((h) => h.qty), [90]);
  const ds = small();
  upload(ds, "location_products", "Item,Plant,Stock Value (Rs),Closing Qty\nFG,Pune,45000,1000");
  assert.equal(ds.location_products![0].on_hand, 1000);
  upload(ds, "history", "Item,Branch,Date,Sales Amount,Billed Qty\nFG,Delhi,05/11/2026,45000,90");
  assert.equal(ds.history![0].qty, 90);
  // only the value: it is refused, not read as a quantity
  assert.deepEqual(upload(small(), "history", "Item,Branch,Date,Sales Amount\nFG,Delhi,05/11/2026,45000").missing.map((c) => c.path), ["qty"]);
});

test("5: units are turned into the product's own, or asked for", () => {
  const weeks = start([STOCK, csv("suppliers", "Supplier,Item,Lead Time (Weeks),Price\nSteel Co,MG,3,100")]).dataset;
  assert.equal(weeks.purchasing_sources![0].lead_time_days, 21);
  assert.deepEqual(onHand(start([csv("stock", "Item,Plant,Stock Qty (Dozen)\nMG,Pune Plant,10")]).dataset), [["MG", "PUNE-PLANT", 120]]);

  const mixed = [csv("stock", "Item,Plant,Qty,Unit\nMG,Pune Plant,100,pcs"), csv("orders", "Customer,Item,Delivery Date,Qty,Unit\nZenith,MG,15/01/2027,2,ctn")];
  const open = start(mixed), q = asked(open, "pack");
  assert.equal(q.length, 1);
  assert.match(q[0].ask, /How many pieces are in 1 ctn of MG/);
  assert.equal(open.dataset.demand!.length, 0);
  assert.match(open.files[1].skipped[0].why, /ctn/);
  const told = start(mixed, { other: { [`pack|${q[0].subject}`]: "24" } } as Answers).dataset;
  assert.deepEqual(told.demand!.map((d) => d.qty), [48]);

  const usd = [STOCK, csv("suppliers", "Supplier,Item,Lead Time (Days),Purchase Price (USD)\nSteel Co,MG,30,45")];
  const noRate = start(usd);
  assert.equal(asked(noRate, "rate").length, 1);
  assert.notEqual(noRate.dataset.purchasing_sources![0].price, 45);
  const rated = start(usd, { other: { "rate|USD": "84" } } as Answers).dataset;
  assert.deepEqual([rated.settings.currency, rated.purchasing_sources![0].price, rated.purchasing_sources![0].currency, (rated.settings as { fx_rates?: Record<string, number> }).fx_rates], ["INR", 45, "USD", { USD: 84 }]);
  assert.deepEqual(blocking(rated), []);

  const ds = small();
  upload(ds, "purchasing_sources", "id,Supplier,Plant,Item,Lead Time (Weeks),Purchase Price (USD)\nP1,Steel Co,Pune,FG,3,45");
  assert.deepEqual([ds.purchasing_sources![0].lead_time_days, ds.purchasing_sources![0].price, ds.purchasing_sources![0].currency], [21, 45, "USD"]);
  upload(ds, "location_products", "Item,Plant,Stock Qty (Dozen)\nFG,Pune,10");
  assert.equal(ds.location_products![0].on_hand, 120);
  assert.match(upload(ds, "location_products", "Item,Plant,Stock Qty,Unit\nFG,Pune,10,ctn").problems.join(), /ctn.*how many EA/);
  assert.deepEqual(upload(ds, "location_products", "Item,Plant,Stock Qty,Unit\nFG,Pune,10,pcs").problems, []);
  assert.equal(ds.location_products![0].on_hand, 10);
});

test("6: the same product and place twice is added up, and asked", () => {
  const f = [csv("stock", "Item,Plant,Qty\nMG,Pune Plant,10\nMG,Pune Plant,25")];
  const r = start(f), q = asked(r, "twice");
  assert.deepEqual([onHand(r.dataset)[0][2], q.length], [35, 1]);
  assert.match(q[0].why!, /10 and 25/);
  assert.equal(onHand(start(f, { other: { "twice|stock": "last" } } as Answers).dataset)[0][2], 25);
  assert.match(upload(small(), "location_products", "Item,Plant,Qty\nFG,Pune,10\nFG,Pune,25").problems.join(), /twice/);
});

test("7: a total row or column is left out and said", () => {
  const r = start([csv("stock", "Item,Plant,Qty\nMG,Pune Plant,10\nTS,Pune Plant,25\nTotal,,35"), csv("sales", "Item,Branch,Oct-26,Nov-26,Total\nMG,Pune Depot,100,120,220\nGrand Total,,100,120,220")]);
  assert.deepEqual(r.dataset.products!.map((p) => p.id), ["MG", "TS"]);
  assert.deepEqual(r.dataset.history!.map((h) => [h.date, h.qty]), [["2026-10-01", 100], ["2026-11-01", 120]]);
  assert.deepEqual(r.files[0].skipped.map((s) => s.line), [4]);
  assert.match(r.files[0].skipped[0].why, /total/i);
  for (const f of r.files) assert.equal(f.used + f.skipped.length, f.rows, f.name);
  const ds = small();
  const up = upload(ds, "history", "Item,Branch,Oct-26,Nov-26,Total\nFG,Delhi,100,120,220\nTotal,,100,120,220");
  assert.deepEqual(up.problems, []);
  assert.deepEqual(ds.history!.map((h) => h.qty), [100, 120]);
});

test("8: 0.5 under “Scrap %” is half a percent", () => {
  const parts = (head: string, v: string) => start([csv("bom", `Parent,Component,Qty per,${head},Plant\nFG,RM,2,${v},Works`)]);
  assert.equal(parts("Scrap %", "0.5").dataset.production_sources![0].components![0].scrap, 0.005);
  assert.equal(parts("Scrap", "4%").dataset.production_sources![0].components![0].scrap, 0.04);
  assert.equal(asked(parts("Scrap", "0.5"), "share").length, 1);
  const ds = small();
  upload(ds, "production_sources", "plant,product,component,qty,scrap_pct\nPune,FG,RM,2,0.5", "bom");
  assert.equal(ds.production_sources![0].components![0].scrap, 0.005);
  assert.match(upload(small(), "production_sources", "plant,product,component,qty,scrap\nPune,FG,RM,2,0.5", "bom").problems.join(), /50 % or 0\.5 %/);
});

test("9: rupees are read the same in a table's upload", () => {
  const price = (v: string) => { const ds = small(); const r = upload(ds, "products", `id\tname\ttype\tprice\nX\tX\tFG\t${v}`); assert.deepEqual(r.problems, []); return ds.products!.find((p) => p.id === "X")!.price; };
  assert.deepEqual(["Rs.2,450", "Rs.500", "1,23,456", "₹640/-", "2.5"].map(price), [2450, 500, 123456, 640, 2.5]);
});

for (const id of ["kitchenware_network", "chennai_port_pumps", "single_product_plant"]) test(`10: ${id}: every table downloaded and uploaded as it is changes nothing`, () => {
  const ds = structuredClone(getExample(id)!) as unknown as Dataset;
  const before = structuredClone(ds), lists = Object.keys(ds).filter((k) => Array.isArray((ds as unknown as Record<string, unknown>)[k]) && ((ds as unknown as Record<string, unknown[]>)[k]).length);
  const kinds = (k: string): ImportKind[] => (k === "production_sources" ? ["records", "bom", "routing"] : ["records"]);
  let tried = 0;
  for (const k of lists as CollectionKey[]) for (const kind of kinds(k)) {
    const cols = (() => { try { return columnsFor(schema, k, kind); } catch { return []; } })();
    if (!cols.length) continue;
    for (const replace of kind === "records" ? [false, true] : [false]) {
      const r = upload(ds, k, toCsv(exportRows(ds, k, cols, kind)), kind, { replace });
      assert.deepEqual([k, kind, r.missing.map((c) => c.path), r.problems.slice(0, 3)], [k, kind, [], []]);
      assert.deepEqual(ds, before, `${k} ${kind}${replace ? " replacing" : ""}`);
      tried++;
    }
  }
  assert.ok(tried > 8, `${tried} tables tried`);
});

test("11: a recipe for 100 kg is one for 100 kg", () => {
  // 100 kg takes 60 kg of RM; the order is 200 kg, so 120 kg are bought at Rs 50 = Rs 6,000
  const files = (head: string, extra = "") => [csv("products", "Item Code,Item Name,Unit,Type\nMIX,Mix,kg,FG\nRM,Powder,kg,RM"), csv("stock", "Item,Plant,Qty\nMIX,Works,0\nRM,Works,0"),
    csv("bom", `Parent,Component,${head},Plant\nMIX,RM,60${extra},Works`), csv("suppliers", "Supplier,Item,Lead Time (Days),Price\nChem Co,RM,3,Rs 50"),
    csv("orders", "Customer,Item,Delivery Date,Qty\nZenith,MIX,15/02/2027,200")];
  const bought = (ds: Dataset) => runPlan(ds as never).orders.filter((o) => o.kind === "buy" && o.product === "RM").reduce((s, o) => s + o.qty, 0);
  const head = start(files("Qty per 100 kg")).dataset, column = start(files("Qty,Batch Size", ",100")).dataset;
  assert.deepEqual([bought(head), bought(column)], [120, 120]);
  const batch = start(files("Qty per batch"));
  assert.equal(asked(batch, "batch").length, 1);
  assert.equal(batch.dataset.production_sources!.length, 0);
  assert.equal(bought(start(files("Qty per batch"), { other: { "batch|MIX": "100" } } as Answers).dataset), 120);
  const ds = small();
  upload(ds, "production_sources", "plant,product,component,Qty per 100\nPune,FG,RM,60", "bom");
  assert.deepEqual([ds.production_sources![0].output_qty, ds.production_sources![0].components![0].qty], [100, 60]);
  assert.match(upload(small(), "production_sources", "plant,product,component,Qty per batch\nPune,FG,RM,60", "bom").problems.join(), /makes/);
});

test("11: a title that says “for 100 kg batch” is read, and a recipe that can't be for 1 kg is asked", () => {
  const files = (name: string, bom: string) => [csv("products", "Item Code,Item Name,Unit,Type\nMIX,Mix,kg,FG\nRM,Powder,kg,RM\nOIL,Oil,kg,RM"), csv("stock", "Item,Plant,Qty\nMIX,Works,0\nRM,Works,0"), csv(name, bom)];
  const recipe = (r: ReturnType<typeof start>) => r.dataset.production_sources!.map((s) => [s.output_qty, s.components!.map((c) => c.qty)]);
  const lines = "Parent,Component,Qty,Plant\nMIX,RM,60,Works\nMIX,OIL,42,Works";
  for (const title of ["RECIPE - for 100 kg batch", "Recipe (Batch size: 100 kg)", "BOM per 100 kg", "Shree Foods\n100 KGS BATCH", "Recipe,for 0.1 MT"]) assert.deepEqual(recipe(start(files("bom", `${title}\n${lines}`))), [[100, [60, 42]]], title);
  // a title about something else changes nothing: 60 + 42 = 102 kg into 1 kg is asked, and not kept until it is answered
  for (const title of ["Recipe for 500 ml bottle", "As on 20/12/2026", "Plan for 12 weeks"]) {
    const r = start(files("bom", `${title}\n${lines}`)), q = asked(r, "batch");
    assert.deepEqual([recipe(r), q.length, q[0].unit], [[], 1, "kg"], title);
    assert.match(q[0].why!, /102 kg into 1 kg/);
    const f = r.files.find((x) => x.name === "bom")!;
    assert.equal(f.used + f.skipped.length, f.rows);
  }
  assert.deepEqual(recipe(start(files("bom", lines), { other: { "batch|MIX": "100" } } as Answers)), [[100, [60, 42]]]);
  assert.deepEqual(recipe(start(files("bom", lines), { other: { "batch|MIX": "1" } } as Answers)), [[1, [60, 42]]]);
  // an ordinary recipe for 1 kg is not asked
  const one = start(files("bom", "Parent,Component,Qty,Plant\nMIX,RM,0.6,Works\nMIX,OIL,0.42,Works"));
  assert.deepEqual([recipe(one), asked(one, "batch").length], [[[1, [0.6, 0.42]]], 0]);

  // the same in a table's own upload
  const ds = () => ({ ...small(), products: [{ id: "MIX", type: "FG", base_uom: "kg" }, { id: "RM", type: "RM", base_uom: "kg" }] }) as unknown as Dataset;
  const up = (text: string) => { const d = ds(), t = tableFor(parseDelimited(text), columnsFor(schema, "production_sources", "bom"), "production_sources", true);
    const res = readRows(t.grid, columnsFor(schema, "production_sources", "bom"), d, "production_sources", "bom", { dayFirst: true, lines: t.lines, above: t.above } as never);
    applyRows(d, "production_sources", "bom", res.rows, false); return [d.production_sources?.[0]?.output_qty, res.rows.flatMap((r) => r.problems).join()]; };
  assert.deepEqual(up("Recipe for 100 kg batch\nplant,product,component,qty\nPune,MIX,RM,60"), [100, ""]);
  assert.match(String(up("plant,product,component,qty\nPune,MIX,RM,60")[1]), /60 kg go into 1 kg/);
  assert.deepEqual(up("plant,product,component,qty,makes\nPune,MIX,RM,60,1"), [1, ""]);
});

test("7: “Total” is no item, whatever else its row says", () => {
  const r = start([csv("stock", "Item,Plant,Qty\nMG,Pune Plant,10\nTOTAL-LUBE,Pune Plant,25\nTotal,Pune Plant,35\nGrand Total,All plants,35"), csv("bom", "Parent,Component,Qty per\nMG,TOTAL-LUBE,2\nMG,Total,2"),
    csv("sales", "Item,Branch,Date,Qty\nMG,Pune Depot,2026-10-05,100\nMG,Total,2026-10-05,100")]);
  assert.deepEqual(r.dataset.products!.map((p) => p.id), ["MG", "TOTAL-LUBE"]);
  assert.deepEqual(onHand(r.dataset).filter((x) => x[2]), [["MG", "PUNE-PLANT", 10], ["TOTAL-LUBE", "PUNE-PLANT", 25]]);
  assert.deepEqual(r.files.map((f) => f.skipped.map((s) => s.line)), [[4, 5], [3], [3]]);
  assert.deepEqual([r.dataset.production_sources![0].components!.length, r.dataset.history!.length, r.dataset.locations!.some((l) => /total/i.test(l.name ?? ""))], [1, 1, false]);
  // an item with a code of its own may be called that
  assert.deepEqual(start([csv("products", "Item Code,Item Name,Unit\nT-1,Total,kg")]).dataset.products!.map((p) => p.id), ["T-1"]);
  const ds = small();
  assert.deepEqual(upload(ds, "location_products", "Item,Plant,Qty\nFG,Pune,10\nTotal,Pune,10").problems, []);
  assert.equal(ds.location_products!.length, 1);
});

test("14: a few units in a depot don't make the depot serve an order the factory covers", () => {
  // TODAY + 3: 500 at the factory are 2 days away, so 100 are on time; from the depot only its own 5 are, the rest needs 2 + 2 days
  const day = (n: number) => new Date(Date.parse(TODAY) + n * 864e5).toISOString().slice(0, 10);
  const files = (depot: number, orders = `SO-1,Zenith,MG,${day(3)},100`) => [csv("stock", `Item,Plant,Qty\nMG,Pune Plant,500\nMG,Delhi Depot,${depot}\nTS,Delhi Depot,80`),
    csv("suppliers", "Supplier,Item,Plant,Lead Time (Days),Price\nSteel Co,MG,Pune Plant,7,Rs 100\nSteel Co,TS,Pune Plant,7,Rs 100"), csv("orders", `SO No,Customer,Item,Delivery Date,Qty\n${orders}`)];
  const late = (r: ReturnType<typeof start>) => [...computePlanBundle(r.dataset as never).reqCoverage].filter(([id]) => id.startsWith("D:")).map(([, c]) => [c.onTimeQty, c.lateQty]);
  assert.deepEqual([late(start(files(5))), late(start(files(0))), late(start(files(100)))], [[[100, 0]], [[100, 0]], [[100, 0]]]);
  assert.equal(runEntry(start(files(5)).dataset as never).kpis.on_time_qty, 100);
  // who serves the customer is asked where the depot can't cover it, and the answer is used
  assert.deepEqual(asked(start(files(5)), "serves").map((q) => [q.subject, q.value, q.choices!.map((c) => c.value)]), [["Zenith", "PUNE-PLANT", ["DELHI-DEPOT", "PUNE-PLANT"]]]);
  assert.equal(asked(start(files(100)), "serves").length, 0);
  assert.deepEqual(late(start(files(5), { other: { "serves|Zenith": "DELHI-DEPOT" } } as Answers)), [[5, 95]]);
  // two customers want the depot's 100 on the same day: it has them once, the factory serves the other
  const two = start(files(100, `SO-1,Zenith,MG,${day(3)},100\nSO-2,Apex,MG,${day(3)},100`));
  assert.deepEqual(late(two), [[100, 0], [100, 0]]);
  // each product from its own place: MG from the factory, TS from the depot
  const both = start(files(5, `SO-1,Zenith,MG,${day(3)},100\nSO-1,Zenith,TS,${day(3)},80`));
  assert.deepEqual([late(both), asked(both, "serves").map((q) => q.value)], [[[100, 0], [80, 0]], ["each"]]);
});

test("12: the day an order was placed is not the day it is due", () => {
  const r = start([STOCK, csv("orders", "SO No,Customer,Item,Order Date,Deliver by,Qty\nSO-1,Zenith,MG,20/12/2026,15/01/2027,12")]);
  assert.deepEqual(r.dataset.demand!.map((d) => d.date), ["2027-01-15"]);
  const only = start([STOCK, csv("orders", "SO No,Customer,Item,Order Date,Qty\nSO-1,Zenith,MG,20/12/2026,12")]);
  assert.deepEqual([only.files[1].missing, only.dataset.demand!.length], [["date"], 0]);
  const ds = small();
  upload(ds, "demand", "Item,Location,Order Date,Deliver by,Qty\nFG,Delhi,20/12/2026,15/01/2027,12");
  assert.equal(ds.demand![0].date, "2027-01-15");
});

test("13: no place column, 28-Dec-26 and title rows are read, with what was understood", () => {
  const one = start([csv("stock", "Item,Closing Qty\nMG,40"), csv("orders", "Customer,Item,Delivery Date,Qty\nZenith,MG,28-Dec-26,12")]);
  assert.equal(onHand(one.dataset)[0][2], 40);
  assert.match(one.files[0].notes.join(), /one: “Main site”/);
  assert.equal(one.dataset.demand![0].date, "2026-12-28");
  const two = start([csv("places", "Code,Name,Type\nPUNE,Pune,Plant\nDELHI,Delhi,Warehouse"), csv("stock", "Item,Closing Qty\nMG,40")]);
  assert.deepEqual(asked(two, "where").map((q) => [q.subject, q.value, q.choices!.length]), [["stock", "PUNE", 2]]);
  assert.deepEqual(onHand(start([csv("places", "Code,Name,Type\nPUNE,Pune,Plant\nDELHI,Delhi,Warehouse"), csv("stock", "Item,Closing Qty\nMG,40")], { other: { "where|stock": "DELHI" } } as Answers).dataset), [["MG", "DELHI", 40]]);
  const titled = start([csv("stock", "Shree Metals Pvt Ltd\nStock statement as on 20/12/2026\n\nItem,Plant,Closing Qty\nMG,Pune Plant,40\nTS,Pune Plant,x")]);
  assert.deepEqual(onHand(titled.dataset), [["MG", "PUNE-PLANT", 40]]);
  assert.deepEqual(titled.files[0].skipped.map((s) => s.line), [6]);

  const ds = small();
  assert.deepEqual(upload(ds, "location_products", "Stock statement\n\nItem,Closing Qty\nFG,40", "records", { place: "DELHI" }).problems, []);
  assert.deepEqual(onHand(ds), [["FG", "DELHI", 40]]);
  assert.deepEqual(upload(ds, "demand", "Item,Location,Date,Qty\nFG,Delhi,28-Dec-26,12").problems, []);
  assert.equal(ds.demand![0].date, "2026-12-28");
});
